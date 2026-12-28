-- ════════════════════════════════════════════════════════════════════
-- 0019 — In-app notifications and phone push
--   • app_notifications: one row per person per event (the bell / inbox, and the
--     queue the push sender works through)
--   • device_tokens: the phones a person has signed in on (push registration)
--   • Triggers raise a notification when something important happens, so it works no
--     matter which screen or API made the change (security lives in the database):
--       leave, comp-off, encashment, attendance correction, documents, HR helpdesk,
--       payslips, assets, delegation, vendor support, payments, invoices, leads, demos
-- Rows store a `kind` + `params`; the app and the push sender turn them into text in
-- the person's language (shared/appNotifications.ts, i18n `inbox.*`).
-- ════════════════════════════════════════════════════════════════════

create table public.app_notifications (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  company_id    uuid references public.companies (id) on delete cascade,
  kind          text not null check (kind ~ '^[a-z_]+\.[a-z_]+$'),
  params        jsonb not null default '{}'::jsonb,
  link          text check (link is null or (link like '/%' and link not like '//%' and char_length(link) <= 200)),
  actor_id      uuid references public.profiles (id) on delete set null,
  read_at       timestamptz,
  -- Push queue: the sender claims a row ('sending') so two runs never send the same one twice.
  push_status     text not null default 'pending' check (push_status in ('pending', 'sending', 'sent', 'skipped', 'failed')),
  push_claimed_at timestamptz,
  pushed_at       timestamptz,
  push_attempts   smallint not null default 0,
  created_at    timestamptz not null default now()
);
create index app_notifications_user_idx on public.app_notifications (user_id, created_at desc);
create index app_notifications_unread_idx on public.app_notifications (user_id) where read_at is null;
create index app_notifications_push_idx on public.app_notifications (created_at) where push_status = 'pending';

create table public.device_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles (id) on delete cascade,
  token        text not null unique check (char_length(token) between 20 and 4096),
  platform     text not null check (platform in ('ios', 'android')),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index device_tokens_user_idx on public.device_tokens (user_id);

-- ── Row-level security ──────────────────────────────────────────────
alter table public.app_notifications enable row level security;
alter table public.device_tokens enable row level security;
revoke all on public.app_notifications, public.device_tokens from anon;
revoke all on public.app_notifications, public.device_tokens from authenticated;
-- People read their own notifications, mark them read and delete them. They cannot write them.
grant select, delete on public.app_notifications to authenticated;
grant update (read_at) on public.app_notifications to authenticated;
grant select, delete on public.device_tokens to authenticated;
grant all on public.app_notifications, public.device_tokens to service_role;

create policy app_notifications_select on public.app_notifications for select to authenticated using (user_id = auth.uid());
create policy app_notifications_update on public.app_notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy app_notifications_delete on public.app_notifications for delete to authenticated using (user_id = auth.uid());
create policy device_tokens_select on public.device_tokens for select to authenticated using (user_id = auth.uid());
create policy device_tokens_delete on public.device_tokens for delete to authenticated using (user_id = auth.uid());

create policy mfa_required on public.app_notifications as restrictive for all to authenticated
  using ((select public.mfa_ok())) with check ((select public.mfa_ok()));
create policy mfa_required on public.device_tokens as restrictive for all to authenticated
  using ((select public.mfa_ok())) with check ((select public.mfa_ok()));

-- Live updates for the bell (Supabase Realtime respects the policies above).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.app_notifications;
  end if;
end $$;

-- ── Phone registration ──────────────────────────────────────────────
-- A phone belongs to whoever signed in last: the token moves to the new person.
create or replace function public.register_device(p_token text, p_platform text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.mfa_ok() then raise exception 'not_allowed' using errcode = '42501'; end if;
  insert into public.device_tokens (user_id, token, platform)
  values (auth.uid(), p_token, p_platform)
  on conflict (token) do update set user_id = excluded.user_id, platform = excluded.platform, last_seen_at = now();
end $$;

create or replace function public.unregister_device(p_token text) returns void
language sql security definer set search_path = public as $$
  delete from public.device_tokens where token = p_token and user_id = auth.uid();
$$;

create or replace function public.mark_notifications_read(p_ids uuid[] default null) returns integer
language sql security definer set search_path = public as $$
  with u as (
    update public.app_notifications set read_at = now()
    where user_id = auth.uid() and read_at is null and (p_ids is null or id = any (p_ids))
    returning 1
  ) select count(*)::integer from u;
$$;

revoke execute on function public.register_device(text, text), public.unregister_device(text), public.mark_notifications_read(uuid[]) from public, anon;
grant execute on function public.register_device(text, text), public.unregister_device(text), public.mark_notifications_read(uuid[]) to authenticated, service_role;

-- ── Who should hear about it ────────────────────────────────────────
create or replace function public.n_hr_users(p_company uuid) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(distinct m.user_id), '{}')
  from public.company_memberships m join public.profiles p on p.id = m.user_id
  where m.company_id = p_company and m.role in ('customer_admin', 'hr_manager') and p.is_active;
$$;

create or replace function public.n_admin_users(p_company uuid) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(distinct m.user_id), '{}')
  from public.company_memberships m join public.profiles p on p.id = m.user_id
  where m.company_id = p_company and m.role = 'customer_admin' and p.is_active;
$$;

create or replace function public.n_staff_users(p_roles text[]) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(distinct ur.user_id), '{}')
  from public.user_roles ur join public.profiles p on p.id = ur.user_id
  where ur.role_key = any (p_roles) and p.is_active;
$$;

create or replace function public.n_employee_user(p_employee uuid) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(e.user_id), '{}') from public.employees e where e.id = p_employee and e.user_id is not null;
$$;

-- The reporting manager, plus anyone covering for them today (approval delegation).
create or replace function public.n_manager_users(p_employee uuid) returns uuid[]
language sql stable security definer set search_path = public as $$
  with mgr as (
    select m.id, m.user_id from public.employees e join public.employees m on m.id = e.reporting_manager_id
    where e.id = p_employee and m.status = 'active'
  )
  select coalesce(array_agg(distinct u), '{}') from (
    select user_id as u from mgr where user_id is not null
    union
    select d.user_id from mgr join (
      select dd.manager_employee_id, de.user_id from public.approval_delegations dd
      join public.employees de on de.id = dd.delegate_employee_id
      where (now() at time zone 'Asia/Kolkata')::date between dd.from_date and dd.to_date
    ) d on d.manager_employee_id = mgr.id where d.user_id is not null
  ) x;
$$;

-- Writes one row per recipient. The person who made the change is not told about it,
-- and a notification can never stop the change itself (errors are only warnings).
create or replace function public.n_send(p_company uuid, p_users uuid[], p_kind text, p_params jsonb, p_link text) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.app_notifications (user_id, company_id, kind, params, link, actor_id)
  select distinct u, p_company, p_kind, p_params, p_link, auth.uid()
  from unnest(p_users) u
  join public.profiles p on p.id = u and p.is_active
  where u is distinct from auth.uid();
exception when others then
  raise warning 'notification % not written: %', p_kind, sqlerrm;
end $$;

revoke execute on function public.n_hr_users(uuid), public.n_admin_users(uuid), public.n_staff_users(text[]), public.n_employee_user(uuid),
  public.n_manager_users(uuid), public.n_send(uuid, uuid[], text, jsonb, text) from public, anon, authenticated;
grant execute on function public.n_hr_users(uuid), public.n_admin_users(uuid), public.n_staff_users(text[]), public.n_employee_user(uuid),
  public.n_manager_users(uuid), public.n_send(uuid, uuid[], text, jsonb, text) to service_role;

create or replace function public.n_is_me(p_employee uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.employees where id = p_employee and user_id = auth.uid());
$$;
revoke execute on function public.n_is_me(uuid) from public, anon, authenticated;
grant execute on function public.n_is_me(uuid) to service_role;

-- ── Leave ───────────────────────────────────────────────────────────
create or replace function public.leave_requests_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
  v_type text;
  v_p jsonb;
  v_link constant text := '/portal/leave';
begin
  select full_name into v_name from public.employees where id = new.employee_id;
  select name into v_type from public.leave_types where id = new.leave_type_id;
  v_p := jsonb_build_object('employee', v_name, 'type', v_type, 'from', new.start_date, 'to', new.end_date,
    'days', new.days, 'hours', new.hours, 'note', coalesce(new.decision_note, new.manager_note));

  if tg_op = 'INSERT' then
    if new.status = 'pending' then
      perform public.n_send(new.company_id, public.n_hr_users(new.company_id) || public.n_manager_users(new.employee_id), 'leave.requested', v_p, v_link);
      if not public.n_is_me(new.employee_id) then
        perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'leave.logged_for_you', v_p, v_link);
      end if;
    elsif new.status = 'approved' then
      perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'leave.approved', v_p, v_link);
    end if;
    return null;
  end if;

  if new.status = 'pending' and old.status = 'pending' and new.approval_step = 2 and old.approval_step = 1 then
    perform public.n_send(new.company_id, public.n_hr_users(new.company_id), 'leave.awaiting_hr', v_p, v_link);
    perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'leave.manager_approved', v_p, v_link);
  elsif new.status is distinct from old.status then
    if new.status = 'approved' then
      perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'leave.approved', v_p, v_link);
    elsif new.status = 'rejected' then
      perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'leave.rejected', v_p, v_link);
    elsif new.status = 'cancelled' then
      if public.n_is_me(new.employee_id) then
        perform public.n_send(new.company_id, public.n_hr_users(new.company_id) || public.n_manager_users(new.employee_id), 'leave.cancelled', v_p, v_link);
      else
        perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'leave.cancelled_by_hr', v_p, v_link);
      end if;
    end if;
  end if;
  return null;
end $$;
create trigger leave_requests_notify after insert or update on public.leave_requests
  for each row execute function public.leave_requests_notify();

-- ── Comp-off, encashment, attendance correction (same request → decision shape) ──
create or replace function public.requests_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name text;
  v_prefix text := tg_argv[0];
  v_link text := tg_argv[1];
  v_p jsonb;
  v_who uuid[];
begin
  select full_name into v_name from public.employees where id = new.employee_id;
  v_p := jsonb_build_object('employee', v_name, 'note', new.decision_note);
  if v_prefix = 'compoff' then
    v_p := v_p || jsonb_build_object('date', new.work_date, 'days', new.days);
    v_who := public.n_hr_users(new.company_id) || public.n_manager_users(new.employee_id);
  elsif v_prefix = 'encashment' then
    v_p := v_p || jsonb_build_object('days', new.days, 'year', new.year);
    v_who := public.n_hr_users(new.company_id);
  else
    v_p := v_p || jsonb_build_object('date', new.work_date);
    v_who := public.n_hr_users(new.company_id) || public.n_manager_users(new.employee_id);
  end if;

  if tg_op = 'INSERT' then
    if new.status = 'pending' then
      perform public.n_send(new.company_id, v_who, v_prefix || '.requested', v_p, v_link);
    end if;
  elsif new.status is distinct from old.status and new.status in ('approved', 'rejected') then
    perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), v_prefix || '.' || new.status, v_p, v_link);
  end if;
  return null;
end $$;
create trigger comp_off_credits_notify after insert or update on public.comp_off_credits
  for each row execute function public.requests_notify('compoff', '/portal/leave');
create trigger leave_encashments_notify after insert or update on public.leave_encashments
  for each row execute function public.requests_notify('encashment', '/portal/leave');
create trigger attendance_regularizations_notify after insert or update on public.attendance_regularizations
  for each row execute function public.requests_notify('regularization', '/portal/attendance');

-- ── Documents ───────────────────────────────────────────────────────
create or replace function public.employee_documents_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_name text; v_p jsonb;
begin
  select full_name into v_name from public.employees where id = new.employee_id;
  v_p := jsonb_build_object('employee', v_name, 'title', new.title, 'note', new.decision_note);
  if tg_op = 'INSERT' then
    if new.status = 'pending' and public.n_is_me(new.employee_id) then
      perform public.n_send(new.company_id, public.n_hr_users(new.company_id), 'document.uploaded', v_p, '/portal/employees/' || new.employee_id);
    end if;
  elsif new.status is distinct from old.status and new.status in ('approved', 'rejected') then
    perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'document.' || new.status, v_p, '/portal/documents');
  end if;
  return null;
end $$;
create trigger employee_documents_notify after insert or update on public.employee_documents
  for each row execute function public.employee_documents_notify();

-- ── HR helpdesk ─────────────────────────────────────────────────────
create or replace function public.hr_tickets_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_name text; v_p jsonb; v_link text := '/portal/helpdesk/' || new.id;
begin
  select full_name into v_name from public.employees where id = new.employee_id;
  v_p := jsonb_build_object('employee', v_name, 'no', new.ticket_no, 'category', new.category, 'priority', new.priority);
  if tg_op = 'INSERT' then
    if public.n_is_me(new.employee_id) then
      perform public.n_send(new.company_id,
        case when new.assigned_to is not null then array[new.assigned_to] else public.n_hr_users(new.company_id) end,
        'ticket.created', v_p, v_link);
    else
      perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'ticket.opened_for_you', v_p, v_link);
    end if;
    return null;
  end if;
  if new.assigned_to is distinct from old.assigned_to and new.assigned_to is not null then
    perform public.n_send(new.company_id, array[new.assigned_to], 'ticket.assigned', v_p, v_link);
  end if;
  if new.status is distinct from old.status and new.status in ('resolved', 'closed') and not public.n_is_me(new.employee_id) then
    perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'ticket.' || new.status, v_p, v_link);
  end if;
  return null;
end $$;
create trigger hr_tickets_notify after insert or update on public.hr_tickets
  for each row execute function public.hr_tickets_notify();

create or replace function public.hr_ticket_messages_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare t public.hr_tickets; v_name text; v_p jsonb;
begin
  if new.internal then return null; end if;
  select * into t from public.hr_tickets where id = new.ticket_id;
  select full_name into v_name from public.employees where id = t.employee_id;
  v_p := jsonb_build_object('employee', v_name, 'no', t.ticket_no);
  if new.from_hr then
    perform public.n_send(t.company_id, public.n_employee_user(t.employee_id), 'ticket.reply', v_p, '/portal/helpdesk/' || t.id);
  else
    perform public.n_send(t.company_id,
      case when t.assigned_to is not null then array[t.assigned_to] else public.n_hr_users(t.company_id) end,
      'ticket.employee_reply', v_p, '/portal/helpdesk/' || t.id);
  end if;
  return null;
end $$;
create trigger hr_ticket_messages_notify after insert on public.hr_ticket_messages
  for each row execute function public.hr_ticket_messages_notify();

-- ── Payslips ready ──────────────────────────────────────────────────
create or replace function public.payroll_runs_notify() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'finalized' and old.status is distinct from 'finalized' then
    insert into public.app_notifications (user_id, company_id, kind, params, link, actor_id)
    select e.user_id, new.company_id, 'payslip.ready', jsonb_build_object('period', new.period, 'net', s.net_pay), '/portal/payslips/' || s.id, auth.uid()
    from public.payslips s join public.employees e on e.id = s.employee_id
    join public.profiles p on p.id = e.user_id and p.is_active
    where s.run_id = new.id and e.user_id is distinct from auth.uid();
  end if;
  return null;
exception when others then
  raise warning 'payslip notifications not written: %', sqlerrm;
  return null;
end $$;
create trigger payroll_runs_notify after update on public.payroll_runs
  for each row execute function public.payroll_runs_notify();

-- ── Assets and delegation ───────────────────────────────────────────
create or replace function public.asset_assignments_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_asset text;
begin
  select name into v_asset from public.company_assets where id = new.asset_id;
  if tg_op = 'INSERT' then
    perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'asset.assigned', jsonb_build_object('asset', v_asset), '/portal');
  elsif new.returned_on is not null and old.returned_on is null then
    perform public.n_send(new.company_id, public.n_employee_user(new.employee_id), 'asset.returned', jsonb_build_object('asset', v_asset), '/portal');
  end if;
  return null;
end $$;
create trigger asset_assignments_notify after insert or update on public.asset_assignments
  for each row execute function public.asset_assignments_notify();

create or replace function public.approval_delegations_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_mgr text;
begin
  select full_name into v_mgr from public.employees where id = new.manager_employee_id;
  perform public.n_send(new.company_id, public.n_employee_user(new.delegate_employee_id), 'delegation.assigned',
    jsonb_build_object('manager', v_mgr, 'from', new.from_date, 'to', new.to_date), '/portal/leave');
  return null;
end $$;
create trigger approval_delegations_notify after insert on public.approval_delegations
  for each row execute function public.approval_delegations_notify();

-- ── Vendor support (customer ↔ our staff) ───────────────────────────
create or replace function public.support_tickets_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_p jsonb := jsonb_build_object('no', new.ticket_number, 'status', new.status, 'priority', new.priority);
begin
  if tg_op = 'INSERT' then
    perform public.n_send(new.company_id,
      case when new.assigned_to is not null then array[new.assigned_to] else public.n_staff_users(array['super_admin', 'support_executive']) end,
      'support.created', v_p, '/admin/support/' || new.id);
    return null;
  end if;
  if new.assigned_to is distinct from old.assigned_to and new.assigned_to is not null then
    perform public.n_send(new.company_id, array[new.assigned_to], 'support.assigned', v_p, '/admin/support/' || new.id);
  end if;
  if new.status is distinct from old.status and new.created_by is not null then
    perform public.n_send(new.company_id, array[new.created_by], 'support.status', v_p, '/portal/support/' || new.id);
  end if;
  return null;
end $$;
create trigger support_tickets_notify after insert or update on public.support_tickets
  for each row execute function public.support_tickets_notify();

create or replace function public.support_messages_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare t public.support_tickets; v_staff boolean; v_p jsonb;
begin
  if new.is_internal then return null; end if;
  select * into t from public.support_tickets where id = new.ticket_id;
  v_p := jsonb_build_object('no', t.ticket_number);
  v_staff := exists (select 1 from public.user_roles ur join public.roles r on r.key = ur.role_key where ur.user_id = new.author_id and r.is_staff);
  if v_staff then
    perform public.n_send(t.company_id, case when t.created_by is not null then array[t.created_by] else public.n_admin_users(t.company_id) end,
      'support.reply', v_p, '/portal/support/' || t.id);
  else
    perform public.n_send(t.company_id,
      case when t.assigned_to is not null then array[t.assigned_to] else public.n_staff_users(array['super_admin', 'support_executive']) end,
      'support.customer_reply', v_p, '/admin/support/' || t.id);
  end if;
  return null;
end $$;
create trigger support_messages_notify after insert on public.support_messages
  for each row execute function public.support_messages_notify();

-- ── Billing ─────────────────────────────────────────────────────────
create or replace function public.payments_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_company text; v_p jsonb;
begin
  select name into v_company from public.companies where id = new.company_id;
  v_p := jsonb_build_object('company', v_company, 'amount', new.amount, 'currency', new.currency);
  if tg_op = 'INSERT' then
    if new.status = 'pending' then
      perform public.n_send(new.company_id, public.n_staff_users(array['super_admin', 'sales_admin']), 'payment.submitted', v_p, '/admin/subscriptions');
    end if;
  elsif new.status is distinct from old.status and new.status in ('verified', 'failed') then
    perform public.n_send(new.company_id, public.n_admin_users(new.company_id), 'payment.' || new.status, v_p, '/portal/billing');
  end if;
  return null;
end $$;
create trigger payments_notify after insert or update on public.payments
  for each row execute function public.payments_notify();

create or replace function public.invoices_notify() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'issued' and (tg_op = 'INSERT' or old.status is distinct from 'issued') then
    perform public.n_send(new.company_id, public.n_admin_users(new.company_id), 'invoice.issued',
      jsonb_build_object('number', new.invoice_number, 'amount', new.total, 'currency', new.currency), '/portal/billing');
  end if;
  return null;
end $$;
create trigger invoices_notify after insert or update on public.invoices
  for each row execute function public.invoices_notify();

-- ── Sales: leads and demos ──────────────────────────────────────────
create or replace function public.leads_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_p jsonb := jsonb_build_object('company', new.company_name, 'contact', new.contact_person);
begin
  if new.assigned_to is not null and (tg_op = 'INSERT' or new.assigned_to is distinct from old.assigned_to) then
    perform public.n_send(null, array[new.assigned_to], 'lead.assigned', v_p, '/admin/leads/' || new.id);
  elsif tg_op = 'INSERT' and new.assigned_to is null then
    perform public.n_send(null, public.n_staff_users(array['super_admin', 'sales_admin']), 'lead.new', v_p, '/admin/leads/' || new.id);
  end if;
  return null;
end $$;
create trigger leads_notify after insert or update on public.leads
  for each row execute function public.leads_notify();

create or replace function public.demo_bookings_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_p jsonb := jsonb_build_object('company', new.company_name, 'contact', new.contact_name, 'at', new.starts_at);
begin
  if new.salesperson_id is null then return null; end if;
  if tg_op = 'INSERT' then
    perform public.n_send(null, array[new.salesperson_id], 'demo.booked', v_p, '/admin/demos');
  elsif new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    perform public.n_send(null, array[new.salesperson_id], 'demo.cancelled', v_p, '/admin/demos');
  elsif new.starts_at is distinct from old.starts_at then
    perform public.n_send(null, array[new.salesperson_id], 'demo.rescheduled', v_p, '/admin/demos');
  end if;
  return null;
end $$;
create trigger demo_bookings_notify after insert or update on public.demo_bookings
  for each row execute function public.demo_bookings_notify();
