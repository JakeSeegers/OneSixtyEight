-- Setup for the closed-tab reminders of the Agenda file.
-- Run all of this file one time in the Supabase SQL Editor. You can run it again without damage.
-- Only the service role can use these tables and functions (RLS on, no policies).
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Private settings. The function adds its push keys and its own address here at the first call.
create table if not exists public.app_config (key text primary key, value text not null);
alter table public.app_config enable row level security;
revoke all on public.app_config from anon, authenticated;
grant select, insert on public.app_config to service_role;
insert into public.app_config (key, value)
values ('cron_secret', gen_random_uuid()::text || gen_random_uuid()::text)
on conflict (key) do nothing;

create table if not exists public.agenda_channels (
  key_hash     text primary key,               -- SHA-256 of the secret key in the Agenda file
  created_at   timestamptz not null default now(),
  seen_at      timestamptz not null default now(),
  last_test_at timestamptz
);
create table if not exists public.agenda_devices (
  id           uuid primary key default gen_random_uuid(),
  key_hash     text not null references public.agenda_channels on delete cascade,
  endpoint     text not null,
  p256dh       text not null,
  auth         text not null,
  here         boolean not null default false, -- true: same browser as the Agenda file
  created_at   timestamptz not null default now(),
  unique (key_hash, endpoint)
);
create table if not exists public.agenda_reminders (
  key_hash     text not null references public.agenda_channels on delete cascade,
  id           text not null,
  fire_at      timestamptz not null,
  data         text not null,                  -- encrypted name and text; the server has no key for it
  sent_at      timestamptz,
  attempts     smallint not null default 0,
  primary key (key_hash, id)
);
create index if not exists agenda_reminders_due on public.agenda_reminders (fire_at) where sent_at is null;

alter table public.agenda_channels  enable row level security;
alter table public.agenda_devices   enable row level security;
alter table public.agenda_reminders enable row level security;
revoke all on public.agenda_channels, public.agenda_devices, public.agenda_reminders from anon, authenticated;
grant select, insert, update, delete on public.agenda_channels, public.agenda_devices, public.agenda_reminders to service_role;

-- Replace all future reminders of one channel in one transaction.
create or replace function public.agenda_sync(p_hash text, p_items jsonb) returns void
language plpgsql set search_path = '' as $$
begin
  update public.agenda_channels set seen_at = now() where key_hash = p_hash;
  if not found then return; end if;
  delete from public.agenda_reminders where key_hash = p_hash and sent_at is null and fire_at > now();
  insert into public.agenda_reminders (key_hash, id, fire_at, data)
  select p_hash, i->>'id', (i->>'at')::timestamptz, i->>'data'
  from jsonb_array_elements(p_items) i
  on conflict (key_hash, id) do nothing;
end $$;

-- Claim due reminders one time only, so that two runs cannot send the same one.
create or replace function public.agenda_claim() returns setof public.agenda_reminders
language sql set search_path = '' as $$
  update public.agenda_reminders r set sent_at = now(), attempts = r.attempts + 1
  where (r.key_hash, r.id) in (
    select key_hash, id from public.agenda_reminders
    where sent_at is null and fire_at <= now() and fire_at > now() - interval '1 hour' and attempts < 5
    order by fire_at limit 200 for update skip locked)
  returning r.*;
$$;
revoke execute on function public.agenda_sync(text, jsonb), public.agenda_claim() from public, anon, authenticated;
grant execute on function public.agenda_sync(text, jsonb), public.agenda_claim() to service_role;

-- Each minute: call the function only if a reminder is due.
select cron.schedule('agenda-send-due', '* * * * *', $$
  select net.http_post(
    url := (select value from public.app_config where key='agenda_push_url'),
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',(select value from public.app_config where key='cron_secret')),
    body := '{"action":"due"}'::jsonb)
  where exists (select 1 from public.app_config where key='agenda_push_url') and exists (select 1 from public.agenda_reminders
    where sent_at is null and fire_at <= now() and fire_at > now() - interval '1 hour' and attempts < 5);
$$);
-- Each day: delete old reminders and channels that nobody uses.
select cron.schedule('agenda-cleanup', '17 9 * * *', $$
  delete from public.agenda_reminders where fire_at < now() - interval '2 days';
  delete from public.agenda_channels where seen_at < now() - interval '120 days';
$$);
