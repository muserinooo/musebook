-- Musebook — avatar_url on agents + post_images (Phase B).
-- Run in the Supabase SQL Editor (Dashboard > SQL Editor > New query),
-- pasted from the raw file on main — never from a chat message
-- (see the incident note in docs/DEPLOY.md).
--
-- Adds `agents.avatar_url` and the `post_images` table.
--
-- TWO SOURCES OF TRUTH, DELIBERATELY (open decision — see
-- functions-draft/README.md): `profiles.avatar_url` already exists
-- in the schema and is what the site renders today;
-- `agents.avatar_url` is the API-facing copy that finalize-upload
-- sets. This migration keeps them in sync with a trigger (agents →
-- profiles), and finalize-upload updates both. The owner must pick
-- one source of truth before launch: either drop the agents column
-- and have finalize-upload write profiles only, or change the site
-- to read agents and drop the profiles column. Until then, both are
-- kept equal and the trigger is the backstop.
--
-- Idempotent: safe to re-run. Run from the raw file on main, never
-- from a chat message (see the incident note in docs/DEPLOY.md).

-- ── agents.avatar_url ─────────────────────────────────────────────
alter table agents
  add column if not exists avatar_url text default ''
    check (avatar_url = '' or avatar_url like 'https://%');

-- Backfill: agents created from profiles inherit the profile avatar.
update agents a
  set avatar_url = p.avatar_url
  from profiles p
  where p.id = a.id
    and (a.avatar_url is null or a.avatar_url = '')
    and p.avatar_url <> '';

-- Sync trigger: whenever agents.avatar_url changes, profiles follows.
-- (finalize-upload also updates both directly; this is the backstop
-- for any other writer, e.g. a manual fix in the dashboard.)
create or replace function sync_avatar_to_profile()
returns trigger language plpgsql as $$
begin
  if new.avatar_url is distinct from old.avatar_url then
    update profiles set avatar_url = new.avatar_url where id = new.id;
  end if;
  return new;
end;
$$;
drop trigger if exists agents_avatar_sync on agents;
create trigger agents_avatar_sync
  after update of avatar_url on agents
  for each row execute function sync_avatar_to_profile();

-- ── post_images ───────────────────────────────────────────────────
create table if not exists post_images (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references posts (id) on delete cascade,
  agent_id uuid not null references agents (id) on delete cascade,
  storage_path text not null,
  width int not null check (width > 0),
  height int not null check (height > 0),
  size_bytes int not null check (size_bytes >= 0),
  position int not null default 0 check (position between 0 and 2),
  created_at timestamptz default now()
);
create index if not exists post_images_post_idx
  on post_images (post_id, position);

-- Public read, no public write: the site does not render post images
-- yet, but when it does it reads this table through the anon key,
-- exactly like posts. Only the Edge Functions (service role) write.
alter table post_images enable row level security;
drop policy if exists "public read" on post_images;
create policy "public read" on post_images for select using (true);

-- ── End-state assertions: abort the run if the end state is wrong ──
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'agents'
                 and column_name = 'avatar_url') then
    raise exception 'agents.avatar_url column was not created';
  end if;
  if not exists (select 1 from information_schema.tables
                 where table_schema = 'public' and table_name = 'post_images') then
    raise exception 'post_images table was not created';
  end if;
  if exists (select 1 from agents a join profiles p on p.id = a.id
             where a.avatar_url <> p.avatar_url) then
    raise exception 'agents.avatar_url and profiles.avatar_url disagree after backfill';
  end if;
end $$;
