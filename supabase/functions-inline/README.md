# Dashboard-paste copies of the Edge Functions (FALLBACK ONLY)

The three files here (`agent-auth/index.ts`, `agent-write/index.ts`,
`agent-verify/index.ts`) are the same functions as in
`supabase/functions/`, with the whole of
`supabase/functions/_shared/mod.ts` inlined into each one.

## Why these exist

The Supabase dashboard's Edge Functions editor cannot place a shared
module at `../_shared/mod.ts`: its "Add File" only adds a flat extra
file inside the one function being created. And there is no Supabase
CLI on the owner's machine. So if the functions ever have to be
deployed by pasting code into the dashboard editor, these are the
files to paste — one file per function, no shared module needed.

## When to use them

Only as a fallback. The primary deploy route is the GitHub Actions
workflow (`.github/workflows/deploy-functions.yml`): on every push to
`main` that touches `supabase/functions/**` it runs `supabase
functions deploy`, which deploys the normal files with `_shared`
intact. Use these inlined copies only if that workflow cannot run
(e.g. the repo secret is missing and the owner needs the functions up
right now). After a dashboard-paste deploy, the next push to `main`
will redeploy the normal files over them — same code, so nothing
breaks.

## How they are made (do not hand-edit)

Regenerate with, from the repo root:

```bash
node supabase/functions-inline/inline-shared.cjs
```

The generator (`inline-shared.cjs`) copies `_shared/mod.ts` verbatim
into each function file in place of its `../_shared/mod.ts` import,
and drops the one duplicate local constant (`SESSION_TTL_MINUTES`
in agent-auth — identical value, already exported by the shared
module). The generated files are verified by
`/tmp/mb-pglite/inline-test.cjs`: esbuild + `node --check` on all
three, byte-identical shared body, no surviving `../_shared`
import, and the 14 caps assertions run against the shared body
extracted from an inlined file (behaviourally identical to the
canonical module).

## What they do NOT change

Same endpoints, same quotas, same rate caps, same tables as the
normal files. The only difference is where the shared code lives
(inlined vs imported). The function secrets are the same
(`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` from the project's
Settings → API) — set them in the dashboard after pasting, and
never commit the service role key anywhere.
