-- Workshops and lunch.
--
-- Run this once in Supabase: SQL Editor, New query, paste this file, Run.
-- It only adds things, so it is safe to run again and it does not change existing data.
-- The app keeps working before this is run; it just hides workshops and lunch until then.

-- 1. Each event is a hackathon (the default, so existing events stay as they are) or a workshop.
alter table public.events add column if not exists kind text not null default 'hackathon';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'events_kind_check' and conrelid = 'public.events'::regclass) then
    alter table public.events add constraint events_kind_check check (kind in ('hackathon', 'workshop'));
  end if;
end $$;

-- 2. When a participant had lunch. Empty means no lunch yet.
alter table public.participants add column if not exists lunch_at timestamptz;

-- Lunch is only for people who checked in. The app also checks this, and it only records lunch
-- when lunch_at is still empty, so the same ticket cannot be used for lunch twice.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'participants_lunch_needs_checkin' and conrelid = 'public.participants'::regclass) then
    alter table public.participants add constraint participants_lunch_needs_checkin check (lunch_at is null or checked_in_at is not null);
  end if;
end $$;

-- Signed-in organizers can already read and update these tables; row level security still
-- limits them to their own events. These grants only matter if access is granted per column.
grant select (kind), update (kind) on public.events to authenticated;
grant select (lunch_at), update (lunch_at) on public.participants to authenticated;

-- 3. Public pages (registration form and ticket) use these to tell a workshop from a hackathon.
-- They return only 'hackathon', 'workshop' or nothing.
create or replace function public.event_kind_for_slug(p_slug text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select e.kind from public.events e where e.slug::text = p_slug limit 1;
$$;

create or replace function public.event_kind_for_token(p_token text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select e.kind
  from public.teams t
  join public.events e on e.id = t.event_id
  where t.token::text = p_token
  limit 1;
$$;

revoke all on function public.event_kind_for_slug(text) from public;
revoke all on function public.event_kind_for_token(text) from public;
grant execute on function public.event_kind_for_slug(text) to anon, authenticated;
grant execute on function public.event_kind_for_token(text) to anon, authenticated;

-- Make the new columns and functions visible to the app straight away.
notify pgrst, 'reload schema';
