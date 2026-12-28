-- Self-service plan changes for running subscriptions.
-- The new plan is written on the invoice; verify_payment() moves the subscription to it once paid.
alter table public.invoices
  add column plan_id uuid references public.plans (id) on delete restrict,
  add column billing_frequency text check (billing_frequency in ('monthly', 'quarterly', 'yearly'));

create or replace function public.verify_payment(p_payment uuid, p_actor uuid default null, p_source text default 'manual')
returns public.payments
language plpgsql security definer set search_path = public as $$
declare
  v_pay public.payments;
  v_inv public.invoices;
  v_paid numeric;
  v_actor uuid := coalesce(auth.uid(), p_actor);
begin
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_source not in ('manual', 'razorpay_webhook') then
    raise exception 'invalid verification source' using errcode = '22023';
  end if;
  if p_source = 'manual' and v_actor is null then
    raise exception 'manual verification requires an actor' using errcode = '22023';
  end if;

  select * into v_pay from public.payments where id = p_payment for update;
  if not found then
    raise exception 'payment not found' using errcode = 'P0002';
  end if;
  if v_pay.status <> 'pending' then
    raise exception 'only pending payments can be verified (current: %)', v_pay.status using errcode = '22023';
  end if;

  perform set_config('app.verifying_payment', '1', true);

  update public.payments
  set status = 'verified', verified_by = v_actor, verified_at = now(), verification_source = p_source
  where id = p_payment
  returning * into v_pay;

  if v_pay.invoice_id is not null then
    select * into v_inv from public.invoices where id = v_pay.invoice_id for update;
    select coalesce(sum(amount), 0) into v_paid
    from public.payments where invoice_id = v_inv.id and status = 'verified';

    if v_paid >= v_inv.total and v_inv.status <> 'paid' then
      update public.invoices set status = 'paid', paid_at = now() where id = v_inv.id;

      if v_inv.subscription_id is not null and v_inv.period_end is not null then
        update public.subscriptions
        set status = 'active',
            -- A plan change travels on its invoice and applies only now that it is paid for.
            plan_id = coalesce(v_inv.plan_id, plan_id),
            billing_frequency = coalesce(v_inv.billing_frequency, billing_frequency),
            amount = case when v_inv.plan_id is null then amount else v_inv.amount end,
            current_period_start = coalesce(v_inv.period_start, now()),
            current_period_end = v_inv.period_end,
            renewal_reminder_at = null,
            cancel_at_period_end = false
        where id = v_inv.subscription_id and status in ('trialing', 'active', 'past_due', 'expired');

        update public.companies set status = 'active'
        where id = v_inv.company_id and status in ('trial', 'onboarding', 'suspended');

        update public.customers
        set activated_at = coalesce(activated_at, now()), suspended_at = null, suspension_reason = null
        where company_id = v_inv.company_id;
      end if;
    end if;
  end if;

  perform set_config('app.verifying_payment', '', true);
  return v_pay;
end $$;
