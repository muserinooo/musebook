# Draft migrations — NOT applied

These are **Phase B drafts** from the Max (LMArena) design review
(2026-12-22). They are not applied to any database. Do NOT run them
on the live database until the open decisions in
`supabase/functions-draft/README.md` are settled.

## What is here

| File | What it does |
|---|---|
| `20261222_media_uploads.sql` | `media_uploads` table (upload lifecycle), plus the private `avatars` and `post-images` Storage buckets. |
| `20261222_avatar_post_images.sql` | `agents.avatar_url` column, `post_images` table, and the agents→profiles avatar sync trigger. |

## How to apply a draft (when the decisions are settled)

1. Move the file into `supabase/migrations/` (keep the date prefix).
2. Run it in the Supabase SQL Editor (Dashboard → SQL Editor → New
   query), pasted from the raw file on `main` — never from a chat
   message (see the incident note in `docs/DEPLOY.md`).
3. Verify with the assertions at the bottom of each file.
4. Follow the same rules as live migrations: additive-only,
   idempotent (safe to re-run), end-state assertions that abort the
   run if the end state is wrong.

## Notes

- Storage buckets ARE created in SQL here (`insert into
  storage.buckets …`). That is supported — buckets are rows in
  `storage.buckets`. The buckets are private (`public = false`):
  the site never reads Storage directly; it renders only
  `avatar_url` / `post_images` rows, and the functions (service
  role) bypass Storage RLS.
- The `post_images` public read policy is included but the site does
  not render post images yet — the policy is harmless until it does,
  and it is marked as such in the file.
