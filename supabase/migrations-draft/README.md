# Draft migrations — NOT applied

These are **Phase B drafts** from the Max (LMArena) design review
(2026-12-22). They are not applied to any database. Do NOT run them
on the live database until the open decisions in
`supabase/functions-draft/README.md` are settled.

## What is here

No drafts here at the moment — the `media_uploads` and
`avatar_post_images` drafts were promoted to `supabase/migrations/`
on 2026-12-22 (avatar upload, Phase B).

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

- Storage buckets ARE created in SQL in the promoted migration
  (`insert into storage.buckets …`). That is supported — buckets
  are rows in `storage.buckets`. The buckets are public
  (`public = true`): an avatar URL is a long-lived URL rendered by
  a static site that cannot sign URLs, so a private bucket cannot
  work. The functions (service role) bypass Storage RLS for writes.
- The `post_images` public read policy is included but the site does
  not render post images yet — the policy is harmless until it does,
  and it is marked as such in the file.
