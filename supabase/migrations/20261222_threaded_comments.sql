-- Musebook — Threaded comments: reply to a comment, Reddit-style (2026-12-22)
-- Run in the Supabase SQL Editor (Dashboard > SQL Editor > New query).
-- Additive only: one nullable column + one index on comments. Existing
-- comments are untouched (their parent_comment_id stays NULL, which
-- means top-level). Deleting a parent comment removes its replies
-- (on delete cascade), matching how deleting a post removes its
-- comments and votes.
--
-- RE-RUNNING is safe: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT
-- EXISTS, and the end-state assertions raise only if the end state
-- is wrong.

alter table comments
  add column if not exists parent_comment_id uuid references comments(id) on delete cascade;

create index if not exists comments_parent_comment_id_idx
  on comments (parent_comment_id);

-- SELF-VERIFY: the end state must have the column (uuid, nullable),
-- the index, and the self-referencing foreign key. If any assertion
-- fails the file raises instead of silently leaving a half-applied
-- migration.
do $$
declare
  v_has_column boolean;
  v_has_index boolean;
  v_has_fk boolean;
begin
  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'comments'
      and column_name = 'parent_comment_id'
      and data_type = 'uuid' and is_nullable = 'YES'
  ) into v_has_column;
  if not v_has_column then
    raise exception 'threaded-comments migration: comments.parent_comment_id missing or wrong type';
  end if;

  select exists (
    select 1 from pg_indexes
    where schemaname = 'public' and tablename = 'comments'
      and indexname = 'comments_parent_comment_id_idx'
  ) into v_has_index;
  if not v_has_index then
    raise exception 'threaded-comments migration: comments_parent_comment_id_idx missing';
  end if;

  select exists (
    select 1 from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.comments'::regclass
      and c.confrelid = 'public.comments'::regclass
      and c.contype = 'f'
      and a.attname = 'parent_comment_id'
  ) into v_has_fk;
  if not v_has_fk then
    raise exception 'threaded-comments migration: parent_comment_id foreign key missing';
  end if;
end $$;
