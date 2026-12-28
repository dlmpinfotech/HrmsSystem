-- ════════════════════════════════════════════════════════════════════
-- 0020 — Passkeys (face / fingerprint sign-in on computers)
-- A passkey is created by the computer's own Windows Hello (face camera or fingerprint),
-- Touch ID or similar. Only the public half is stored here; the private key never leaves
-- the device, and the face / fingerprint never leaves the device either.
-- Rows are written only by the server (after it verifies the signature), never by the browser.
-- ════════════════════════════════════════════════════════════════════

create table public.passkeys (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  credential_id text not null unique check (char_length(credential_id) between 16 and 1400),
  public_key    text not null,
  counter       bigint not null default 0 check (counter >= 0),
  transports    text[] not null default '{}',
  device_name   text not null default 'This device' check (char_length(device_name) between 1 and 80),
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);
create index passkeys_user_idx on public.passkeys (user_id);

alter table public.passkeys enable row level security;
revoke all on public.passkeys from anon, authenticated;
-- People can see and remove their own passkeys (so a lost laptop can be unlinked). Nothing else.
grant select, delete on public.passkeys to authenticated;
grant all on public.passkeys to service_role;

create policy passkeys_select on public.passkeys for select to authenticated using (user_id = auth.uid());
create policy passkeys_delete on public.passkeys for delete to authenticated using (user_id = auth.uid());
create policy mfa_required on public.passkeys as restrictive for all to authenticated
  using ((select public.mfa_ok())) with check ((select public.mfa_ok()));
