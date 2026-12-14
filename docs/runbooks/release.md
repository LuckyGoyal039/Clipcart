# Releasing to production

Workflow: `.github/workflows/release.yml`. It is the only way new code reaches `https://clipcart-murex.vercel.app`.

Why it exists: Vercel used to deploy `main` the moment it changed. Once that happened before the prod DB had the new
migrations, the new code asked for tables and columns that did not exist yet, and every page returned 500. Now the
order is fixed: **build, then migrate, then promote.**

## What happens on a release

A push to `main` (normally the `dev` -> `main` merge), or **Actions > Release > Run workflow** on `main`:

| Job | What it does | Secrets it can see |
|---|---|---|
| `build (staged, not live)` | Runs the migration guard, then `vercel pull --environment=production`, `vercel build --prod` and `vercel deploy --prebuilt --prod --skip-domain`. Result: a production deployment that is **not on the domain yet** (Vercel calls it "Staged"). The old deployment keeps serving. Its URL is in the job summary. | Vercel token and ids (environment `production-deploy`) |
| `migrate (prod DB, needs approval)` | Waits for your **Approve**. Then `pnpm --filter web db:migrate` against the prod DB (Neon direct URL). Forward-only. | `PROD_DATABASE_URL_DIRECT` only (environment `production`) |
| `promote + smoke` | Promotes the staged deployment through the Vercel REST API (`POST /v10/projects/<id>/promote/<deployment>?teamId=`) and waits until the project's production target is it: the domain now serves the new code. Then it calls `/` and `/api/v1/worker-status` on the domain and goes red on any 5xx (it retries for about a minute first). | Vercel token and ids (environment `production-deploy`) |

- If `build` fails, nothing changed: no DB change, the domain still serves the old deployment.
- If `migrate` fails, the domain still serves the old code. Old code + a half-applied expand-only migration is fine.
  Fix forward (a new PR) and release again.
- If `promote + smoke` goes red, see [Rolling back](#rolling-back).
- Releases run one at a time (`concurrency: release-prod`) and are never cancelled half-way. If you push to `main`
  again while one is waiting for approval, the new one waits behind it; GitHub keeps only the newest waiting run.
- Between `migrate` and `promote` (minutes, or longer if you approve late) the **old code runs on the new schema**.
  That is why migrations must only expand (next section).

`apps/web/vercel.json` has `"git": { "deploymentEnabled": { "main": false } }`, so Vercel no longer builds `main` from
git. Every other branch (including `dev` and PR branches) still gets its preview deployment as before.

## The expand/contract rule

A migration that ships in a release may only **add**:

- new tables, new indexes, new nullable columns, new columns `NOT NULL` **with** a `DEFAULT`;
- wider constraints (drop a CHECK and add it back under the same name with more allowed values, like
  `0010_usage_media_kinds`).

It may not remove or change anything the code that is live right now still uses: no `DROP TABLE`, `DROP COLUMN`,
`RENAME`, `TRUNCATE`, `DELETE FROM`, `ALTER COLUMN ... TYPE`, `SET NOT NULL`, `DROP DEFAULT`, a `DROP CONSTRAINT` that
is not added back, and no new `NOT NULL` column without a default (the old code's inserts would fail).

`scripts/ci/migration_guard.py` checks this on every PR (CI job `migrations (expand-only guard)`, part of `ci-ok`) and
again at the start of every release. It also checks that `meta/_journal.json` lists every `.sql` file with `when`
rising (drizzle skips a migration whose `when` is older than the last one applied).

- Migrations `0000`-`0010` shipped before the guard. They are baselined (not re-checked) and may never be edited:
  the guard stores their hashes. A change always goes in a new migration.
- A backfill `UPDATE` is fine when you mean it: add a line `-- data-ok: <why>` to the file.
- **A planned contract release** (really removing something): add a line `-- contract-ok: <why>` to the file. It
  waives every rule for that file, so only do it when the code that is live today no longer touches the thing you
  remove (see the rename example).

### Example: renaming `videos.fps` to `videos.frame_rate`

A plain `RENAME COLUMN` breaks the old code for the minutes between migrate and promote. Do it over three releases:

1. **Expand.** Migration: `ALTER TABLE "videos" ADD COLUMN "frame_rate" integer;` Code: write both `fps` and
   `frame_rate`, read `frame_rate` and fall back to `fps`. Release.
2. **Backfill and switch.** Migration with `-- data-ok: copy fps into frame_rate`:
   `UPDATE "videos" SET "frame_rate" = "fps" WHERE "frame_rate" IS NULL;` Code: read and write only `frame_rate`.
   Release. Nothing live uses `fps` any more.
3. **Contract.** Migration with `-- contract-ok: fps unused since release 2`:
   `ALTER TABLE "videos" DROP COLUMN "fps";` Release.

Each step is safe with the code from the step before it.

## One-time setup (owner)

Do this **before the next `dev` -> `main` merge**. If you forget, that release fails at `build` (no token) and nothing
goes live; the old deployment keeps serving. Finish the setup, then **Re-run all jobs**.

### 1. A Vercel token

1. Go to https://vercel.com/account/settings/tokens (avatar > **Account Settings** > **Tokens**).
2. **Create Token**. Name `github-release-clipcart`. **Scope**: the team that owns the `clipcart` project.
   **Expiration**: 1 year (put a reminder in your calendar to rotate it).
3. Copy the token now (Vercel shows it once). You paste it into GitHub in step 3 and nowhere else.

### 2. The Vercel ids

- **Project ID** (`prj_...`): Vercel > `clipcart` project > **Settings** > **General** > **Project ID**.
- **Org ID**: the id of the team that owns the project. Vercel > team switcher (top left) > the team >
  **Settings** > **General** > **Team ID** (`team_...`). Use the id, not the team's name or slug.
  (Another way to get both: run `vercel link` in the repo once; it writes them into `.vercel/project.json` as
  `orgId` and `projectId`. That file is git-ignored; delete it afterwards.)

### 3. Two GitHub Environments

GitHub > the repo > **Settings** > **Environments** > **New environment**.

**`production`** (the approval gate, holds the DB secret):

1. Name `production` > **Configure environment**.
2. Tick **Required reviewers**, add yourself. Leave **Prevent self-review** OFF (you push `main` yourself).
3. **Deployment branches and tags** > **Selected branches and tags** > **Add deployment branch or tag rule** >
   `main` > **Add rule**.
4. **Save protection rules**.
5. **Environment secrets** > **Add environment secret**: name `PROD_DATABASE_URL_DIRECT`, value = the prod Neon
   **direct** URL: Neon console > the ClipCart project > the production branch > **Connect** > turn **Connection
   pooling** OFF > copy the URL (its host has no `-pooler`). Migrations need the direct URL.

**`production-deploy`** (no approval, holds the Vercel values):

1. Name `production-deploy` > **Configure environment**. No reviewers.
2. **Deployment branches and tags** > **Selected branches and tags** > rule `main` (same as above).
3. Environment secrets: `VERCEL_TOKEN` (step 1), `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` (step 2).

Why two environments: GitHub asks for approval on every job that uses an environment with reviewers. With the
Vercel token in `production` too, you would click Approve three times (build, migrate, promote). Splitting them
gives exactly one click, on `migrate`, and keeps the DB URL out of the build and promote jobs.

If the Neon project has an IP allow list, GitHub-hosted runners must be allowed, or `migrate` cannot connect.

### 4. Check it once (the dry run)

The workflow only runs on `main`, so its PR could not run it. After this PR has reached `main`:

1. Actions > **Release** > **Run workflow** > branch `main` > **Run workflow**. This re-releases what `main` already
   has, so it is a safe test.
2. `build` should end green with a staged URL in its summary. On Vercel > Deployments the new production
   deployment shows as **Staged**, and the domain still serves the old one.
3. Approve `migrate` (below). With nothing new to apply it ends green in seconds.
4. `promote + smoke` should print `-> HTTP 200` (or 3xx/401) for both paths. On Vercel the new deployment is
   **Current**.
5. Push something trivial to a branch and check Vercel still makes its preview.

## Approving a release

1. GitHub emails you "Review pending deployments" (or open Actions > the **Release** run).
2. Open the `build` summary: the staged URL and the commit. Check what the release migrates: the new files under
   `apps/web/src/db/migrations/` since the last release.
3. **Review deployments** > tick `production` > **Approve and deploy**. `migrate` and then `promote + smoke` run.
4. Don't want it after all? **Reject**. Nothing changes; the staged deployment is never served.

To change a Vercel environment variable for production: change it in Vercel, then Actions > **Release** > **Run
workflow** on `main` (a build reads the values when it runs; Vercel no longer redeploys `main` by itself).

## Rolling back

The code rolls back; the database does not (migrations are forward-only). Because every migration is expand-only,
the previous code still works on the new schema.

1. Vercel > `clipcart` > **Deployments** > the deployment that was Current before > **...** > **Instant Rollback**
   (or `vercel rollback <that deployment url>`). It is instant; nothing rebuilds.
2. Fix forward: a PR into `dev` with the fix (and, if a migration was wrong, a NEW migration that repairs it), then
   `dev` -> `main` and release as usual.
3. After an Instant Rollback Vercel may stop assigning the domain to new production deployments by itself. That
   does not matter here: the pipeline always promotes explicitly (Vercel REST API promote).

Never "roll back" a migration by hand on prod. Never edit a shipped migration file (the guard refuses).

## Notes

- `build` has no GitHub DB secret, but `vercel pull` downloads the Vercel project's Production env values into the
  runner (like Vercel's own builder). The runner is thrown away after the job and nothing uploads `.vercel/`.
- The Vercel CLI is pinned (`VERCEL_CLI_VERSION` in the workflow). Upgrade it on purpose, in a PR.
- `ai_worker/worker/tests/test_ci_workflow.py` guards the workflow: the order, the approval environment on `migrate`
  only, the DB secret only on the migrate step, pinned actions, the concurrency group, no PR triggers.
