-- =============================================================================
-- Delete a tenant (company) and ALL its data, found by a user's email address.
--
-- Run in Supabase → SQL Editor (it runs as `postgres`). This CANNOT be undone,
-- so take a backup first if the data might be needed again.
--
--   1. Replace the email in BOTH places marked  <<< EMAIL >>>  below.
--   2. Run STEP 1 (preview) to see exactly what will be removed.
--   3. Run STEP 2 (delete).
--   4. Delete the files listed in the STEP 2 output from Storage
--      (buckets `branding` and `employee-documents`, folder = company id).
--      Supabase does not allow deleting Storage files with SQL.
--
-- What is removed:
--   • every company the email is a member of, and through ON DELETE CASCADE all
--     company data: subscriptions, invoices, payments, onboarding, branding,
--     employees, attendance, leave, payroll, documents, helpdesk, assets, …
--   • the login (auth.users → profiles, roles) of the email, plus every user of
--     those companies who belongs to no other company and has no staff role
--   • audit logs, notification logs and WhatsApp conversations of those companies
--   • CRM rows for the email: leads (+ activities, tasks), demo bookings, consents
-- Platform staff accounts (super_admin, sales_*, support_executive) are never deleted.
-- =============================================================================


-- ── STEP 1: preview ─────────────────────────────────────────────────────────
with target as (select lower(trim('owner@example.com')) as email),   -- <<< EMAIL >>>
companies as (
  select distinct c.id, c.name, c.tenant_code, c.status
  from public.companies c
  join public.company_memberships m on m.company_id = c.id
  join public.profiles p on p.id = m.user_id
  where lower(p.email) = (select email from target)
)
select 'company' as kind, c.id::text as id, c.name || ' (' || c.tenant_code || ', ' || c.status || ')' as detail
from companies c
union all
select 'user', u.id::text, u.email
from auth.users u
where lower(u.email) = (select email from target)
   or u.id in (
     select m.user_id from public.company_memberships m where m.company_id in (select id from companies)
     union
     select e.user_id from public.employees e where e.company_id in (select id from companies) and e.user_id is not null
   )
union all
select 'employees', null, count(*)::text from public.employees where company_id in (select id from companies)
union all
select 'lead', l.id::text, coalesce(l.email, '') from public.leads l
where l.email_normalized = (select email from target) or l.converted_company_id in (select id from companies)
union all
select 'storage file', o.id::text, o.bucket_id || '/' || o.name from storage.objects o
where o.bucket_id in ('branding', 'employee-documents')
  and split_part(o.name, '/', 1) in (select id::text from companies);


-- ── STEP 2: delete ──────────────────────────────────────────────────────────
do $$
declare
  v_email     text := lower(trim('owner@example.com'));                 -- <<< EMAIL >>>
  v_companies uuid[];
  v_users     uuid[];
  v_leads     uuid[];
  v_count     bigint;
  v_file      record;
begin
  select coalesce(array_agg(distinct m.company_id), '{}')
    into v_companies
  from public.company_memberships m
  join public.profiles p on p.id = m.user_id
  where lower(p.email) = v_email;

  -- Logins to remove: the email itself plus users of these companies who are not
  -- in any other company and hold no platform-staff role.
  select coalesce(array_agg(distinct u.id), '{}')
    into v_users
  from auth.users u
  where (
          lower(u.email) = v_email
          or u.id in (
            select m.user_id from public.company_memberships m where m.company_id = any (v_companies)
            union
            select e.user_id from public.employees e where e.company_id = any (v_companies) and e.user_id is not null
          )
        )
    and not exists (
      select 1 from public.user_roles r
      where r.user_id = u.id
        and r.role_key in ('super_admin', 'sales_admin', 'sales_executive', 'support_executive')
    )
    and not exists (
      select 1 from public.company_memberships o
      where o.user_id = u.id and not (o.company_id = any (v_companies))
    )
    and not exists (
      select 1 from public.employees o
      where o.user_id = u.id and not (o.company_id = any (v_companies))
    );

  if cardinality(v_companies) = 0 and cardinality(v_users) = 0 then
    raise exception 'Nothing found for %', v_email;
  end if;

  select coalesce(array_agg(id), '{}')
    into v_leads
  from public.leads
  where email_normalized = v_email or converted_company_id = any (v_companies);

  -- Files cannot be removed with SQL — list them so they can be deleted in Storage.
  for v_file in
    select bucket_id, name from storage.objects
    where bucket_id in ('branding', 'employee-documents')
      and split_part(name, '/', 1) = any (select unnest(v_companies)::text)
  loop
    raise notice 'Delete in Storage: %/%', v_file.bucket_id, v_file.name;
  end loop;

  -- Rows that only *point* at the company (ON DELETE SET NULL) — remove them first.
  delete from public.audit_logs where company_id = any (v_companies);
  delete from public.notification_logs
    where company_id = any (v_companies) or lower(recipient) = v_email or lead_id = any (v_leads);
  delete from public.whatsapp_conversations where company_id = any (v_companies);

  -- CRM data for this email.
  delete from public.demo_bookings where lower(email) = v_email or lead_id = any (v_leads);
  delete from public.communication_consents where lower(email) = v_email or lead_id = any (v_leads);
  delete from public.leads where id = any (v_leads);
  get diagnostics v_count = row_count;
  raise notice 'Leads deleted: %', v_count;

  -- The tenant: everything with company_id cascades from here.
  delete from public.companies where id = any (v_companies);
  get diagnostics v_count = row_count;
  raise notice 'Companies deleted: %', v_count;

  -- Logins: cascades to profiles, user_roles, memberships, MFA factors, sessions.
  delete from auth.users where id = any (v_users);
  get diagnostics v_count = row_count;
  raise notice 'Users deleted: %', v_count;
end $$;
