-- Certificate emails and public certificate pages.
--
-- Run this once in Supabase: SQL Editor, New query, paste this file, Run.
-- It only adds things, so it is safe to run again and it does not change existing data.
-- Until it is run, the app hides the "Email certificates" button and explains why.

-- 1. Every participant gets a random certificate id. It is used in the public certificate link
--    that people put in their LinkedIn post, so the private ticket link is never shared.
alter table public.participants add column if not exists cert_id uuid not null default gen_random_uuid();
create unique index if not exists participants_cert_id_key on public.participants (cert_id);

-- 2. When the certificate email was sent. A certificate page only works after that.
alter table public.participants add column if not exists cert_sent_at timestamptz;

-- Signed-in organizers can already read this table; row level security still limits them to
-- their own events. This grant only matters if access is granted per column.
grant select (cert_id, cert_sent_at) on public.participants to authenticated;

-- 3. The public certificate page. Returns only what is printed on the certificate (name, event,
--    organisation or team, date and design), and only for certificates that were emailed, while
--    certificates are switched on, and, if the organizer chose so, for people who checked in.
create or replace function public.get_certificate(p_id text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'name', p.name,
    'issued_at', p.cert_sent_at,
    'event', jsonb_build_object('name', e.name, 'starts_on', e.starts_on, 'kind', to_jsonb(e) ->> 'kind'),
    'team', jsonb_build_object('name', t.name, 'university', t.university),
    'certificate', e.certificate
  )
  from public.participants p
  join public.events e on e.id = p.event_id
  join public.teams t on t.id = p.team_id
  where p.cert_id::text = p_id
    and p.cert_sent_at is not null
    and coalesce((e.certificate ->> 'enabled')::boolean, false)
    and (not coalesce((e.certificate ->> 'checked_in_only')::boolean, false) or p.checked_in_at is not null)
  limit 1;
$$;

revoke all on function public.get_certificate(text) from public;
grant execute on function public.get_certificate(text) to anon, authenticated;

-- 4. Certificate images. The organizer's browser draws each certificate and stores it here as
--    <cert_id>.jpg before emailing it. The bucket is public so email apps and LinkedIn can load
--    the image; the file names are random ids, so nobody can list or guess them.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('certificates', 'certificates', true, 5242880, array['image/jpeg'])
on conflict (id) do nothing;

-- Only organizers of the participant's event may add, replace or remove their certificate.
-- The check reads participants as the signed-in organizer, so row level security decides.
drop policy if exists "certificates: organizers add" on storage.objects;
drop policy if exists "certificates: organizers read" on storage.objects;
drop policy if exists "certificates: organizers replace" on storage.objects;
drop policy if exists "certificates: organizers remove" on storage.objects;
create policy "certificates: organizers add" on storage.objects for insert to authenticated
  with check (bucket_id = 'certificates' and exists (select 1 from public.participants p where p.cert_id::text || '.jpg' = objects.name));
create policy "certificates: organizers read" on storage.objects for select to authenticated
  using (bucket_id = 'certificates' and exists (select 1 from public.participants p where p.cert_id::text || '.jpg' = objects.name));
create policy "certificates: organizers replace" on storage.objects for update to authenticated
  using (bucket_id = 'certificates' and exists (select 1 from public.participants p where p.cert_id::text || '.jpg' = objects.name));
create policy "certificates: organizers remove" on storage.objects for delete to authenticated
  using (bucket_id = 'certificates' and exists (select 1 from public.participants p where p.cert_id::text || '.jpg' = objects.name));

-- Make the new columns and function visible to the app straight away.
notify pgrst, 'reload schema';
