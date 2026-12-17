# Production operator scripts

One-time production database scripts run from CI through
`.github/workflows/prod-operator-script.yml`, never from a laptop holding `POSTGRES_URL`. Each run
gets a short-lived Postgres login from STS and every run is audited.

## Security model

- `workflow_dispatch` on `refs/heads/main` only, from `Kilo-Org/cloud`, through a protected GitHub
  environment. The workflow declares `permissions: {}` at the top; each job takes `contents: read`
  and `id-token: write` only.
- `dry-run` runs in the `production-operator-scripts-read` environment and gets an `app-readonly`
  lease: an ephemeral `kilo_ro_<runid>_<rand>` login that holds direct `SELECT` grants on `public`
  base tables minus the auth-fence tables (no `drizzle`, no `kilo_mig_lease`, no DDL) and **zero
  role memberships**. Its session defaults to `default_transaction_read_only = on`.
- `apply` runs in the `production-operator-scripts-write` environment and gets an `app-dml` lease:
  an ephemeral `kilo_op_<runid>_<rand>` login with direct `SELECT, INSERT, UPDATE, DELETE` table
  grants, sequence `USAGE, SELECT`, no DDL, no `TRUNCATE`, no ownership, and zero role memberships.
- The workflow has no `secrets.*` reference at all. It reads `vars.DATABASE_CA`, installs
  dependencies with `--ignore-scripts` and the OIDC/GitHub token variables removed from the
  environment, and the connection URL comes from the STS lease action. The runner strips the
  remaining CI tokens from the child environment.
- `statement_timeout` on the lease is a session default, not a non-overridable server cap. The
  operator login holds no role memberships, so its own grants are the whole of its access and a
  temporary table or large object it creates is owned by that login and is destroyed by
  `DROP OWNED BY` at revoke time.
- Supabase's `postgres` is a non-superuser with `CREATEROLE`/`CREATEDB`. `template0` and
  `template1` are owned by `supabase_admin` and marked as templates, so non-superuser `postgres`
  can neither alter their ACLs nor change `pg_hba.conf`, and setup fails closed unless every other
  connectable database grants no `CONNECT` to `PUBLIC`. A hostile script can still connect to
  `template1` (it accepts logins), but `block_lease` sets `NOLOGIN VALID UNTIL '-infinity'` and
  `end_sessions` terminates its backends across every database through cluster-wide
  `pg_stat_activity`. An object it created there survives the `DROP OWNED BY` of the application
  database, so `drop_lease` returns `kept` and STS records `unconfirmed` instead of falsely
  claiming the role was dropped.
- STS policies `ci-prod-operator-read` / `ci-prod-operator-write` allow only `workflow_dispatch`,
  `refs/heads/main`, the workflow ref, and their exact target. Both leases default to 1800
  seconds and clamp `statementTimeoutMs` to 120000..1800000 ms.
- Both protected GitHub environments are a **mandatory fail-closed prerequisite before the
  operator policies merge**: `production-operator-scripts-read` and
  `production-operator-scripts-write`, each `main`-only, `can_admins_bypass: false`,
  `prevent_self_review: true`, with required reviewers `Kilo-Org/cloud-codeowners`. Create and
  verify both, then merge. Without them the workflow cannot obtain approval, and the lease action
  fails closed on a missing OIDC token.

## The allowlist

`scripts/prod-operator/registry.mjs` is the only list of runnable scripts; the workflow's
`script_id` choices and the runner both read it, and `scripts/prod-operator-runner.test.mjs`
asserts they match. The initial allowlist is four counts-only scripts:

- `check-production-db-startup` (read lane, dry-run only)
- `notify-auto-routing-pool-users-dry-run` (read lane, dry-run only)
- `revoke-device-sessions-for-secret-rotation` (read lane for dry-run, write lane for apply)
- `backfill-free-trial-end-at` (write lane, apply only)
- `cleanup-stale-membership-removals` (read lane for dry-run, write lane for apply)
- `bind-directory-root-organization` (read lane for dry-run, write lane for apply)

Each entry declares:

- the modes it allows and the lane each mode runs in;
- its strict argument grammar;
- its install scope (`db` or `web`);
- the `pnpm` command it runs;
- a **structured parser** that reduces the child's stdout to an allowlisted counts object. The
  runner never replays stdout or stderr: a failed child, or a success with unexpected output,
  records only `parseStatus: unparsed`, the exit code, and the timeout/signal flags.

The runner rejects unknown flags, positionals, duplicate flags, control characters, out-of-range
numbers, mode/lane mismatches, a lease whose target or role-name prefix does not match the lane, a
`DATABASE_URL` username that does not match `DB_LEASE_ROLE_NAME`, an effective TTL or statement
timeout above the request, and a timestamp whose calendar fields do not exist. Every refusal prints
one fixed code (`prod-operator: refused (invalid_reason)`) and never an operator-supplied flag, value,
or reason.

The secret-rotation revoke script never sends a realtime socket close itself: the runner holds
no service credentials, so an `apply` run writes one durable
`device_session_realtime_closes` outbox row per receiver per revoked session under the
`app-dml` lease (zero direct `fetch` from GitHub Actions), and the web cron drainer
(`dispatch-device-session-realtime-closes`, every minute) delivers them with retry. Apply
always passes `--require-realtime-close` exactly once, which fails the run when any
secret-rotation session lacks outbox rows for a receiver or has a terminally failed close.
On a direct script run, `--retry-realtime-closes` enqueues rows for sessions an earlier run
revoked and reports the outbox pending/sending/failed counts; it is inert in dry-run. In
runner `apply` it adds nothing, because the forced `--require-realtime-close` already runs
the same authoritative enqueue pass and reports those counts. The parsed summary carries
`realtimeClosesEnqueued` and `realtimeClosesPending` (plus sending/failed) as counts only.

`--preflight` validates every input, including each script's full argument grammar and ISO
calendar, before the workflow asks STS for a production lease, and emits the script's install
filters to `GITHUB_OUTPUT`. The run step also passes `--job-deadline-ms`, recorded at the first
step of the job; the runner reserves four minutes of both the lease and the job limit, refuses
before spawning when fewer than 30 seconds remain, and caps the child's timeout at the stricter of
the two deadlines. That reserve covers the revoke step's own 120-second budget (`max-total-seconds`)
and the summary upload. A future `--created-before` fails preflight and execution validation, so no
lease is issued for a run the child would refuse.

The notify dry run receives a fresh mode-`0700` state directory created under the runner's
`RUNNER_TEMP` after every validation passes; callers cannot supply `--state-dir`. The runner deletes
it in a `finally` block.

## Authoring a script

1. Keep it a pure database script that reads `POSTGRES_URL` (and `POSTGRES_SCRIPT_URL` for
   `apps/web` scripts); the runner sets both from the lease.
2. Print a result the runner can reduce to counts. Do not print row contents, raw ids, emails,
   tokens, connection strings, or free-form error text.
3. Support a non-mutating form. A preview and its apply must share one fixed cutoff argument, never
   a "now" default: `--created-before=<ISO>` is required in both modes.
4. Keep connection concurrency within the lease's `CONNECTION LIMIT 4`.
5. Exit nonzero on any partial failure; never swallow transaction errors.
6. Take no caller-supplied audit actor. The reason is the only free text, and it comes from the
   workflow input.
7. Add the entry to `scripts/prod-operator/registry.mjs` with the narrowest grammar, the correct
   lane, and a counts-only parser.
8. Add the choice to `.github/workflows/prod-operator-script.yml` and a runner test case.

## PR review

A registry change is a security change. Reviewers check:

- the script is database-only and its dry-run path cannot write;
- every argument is validated in the registry, with no free-form pass-through;
- `apply` commands cannot run in the `dry-run` lane and vice versa;
- the script prints no secret, PII, or connection material;
- the workflow list and `SCRIPT_IDS` are identical;
- a new external API secret is not added to this workflow (see "External API secrets" below).

## Running

1. **Dry run first.** Dispatch `prod-operator-script.yml` with:
   - `script_id`;
   - `mode: dry-run`;
   - `args_json` (a JSON array, e.g. `["--as-of","2026-12-01T00:00:00Z"]`);
   - `statement_timeout_ms` (default `120000`);
   - `lease_ttl_seconds` (default `1800`);
   - `reason` (why now).
2. **Review the result.** Open the `operator-run-summary-read` artifact and the job summary.
3. **Approve and apply.** Dispatch again with `mode: apply`, the same reviewed arguments, and a
   reason that names the dry-run result. A peer approves
   `production-operator-scripts-write` in GitHub.
4. **Confirm cleanup.** The workflow always uploads the summary and always revokes the lease
   (`if: always() && steps.db-lease.outputs.LEASE_ID != ''`). The alarm drops a lease whose
   revoke did not reach STS when it expires.

## Evidence

Every run that reaches lease issuance writes `operator-run-summary.json` (script id, mode, lane,
reason for a run that started, requested and effective lease identity, command, exit code, parse
status, and the allowlisted counts) and appends the same information to the job summary. A refusal
after the lease exists records `status: 'refused'` with a fixed `refusalCode`; a failed summary
write fails the step even when the child exited 0, and the artifact upload uses
`if-no-files-found: error` behind a lease-id check. Connection URLs, lease passwords, bearer
tokens, child output, and operator-supplied strings are never written to either file.

The STS audit stream records issuance and drop in Axiom (`kilo-audit`):

```kusto
['kilo-audit']
| where type == 'ai.kilo.sts.db_migration_lease.issued'
| where tostring(column_ifexists('data.attributes.workload', '')) in ('ci-prod-operator-read', 'ci-prod-operator-write')
| project _time,
    workload = tostring(column_ifexists('data.attributes.workload', '')),
    target = tostring(column_ifexists('data.attributes.target', '')),
    leaseId = tostring(column_ifexists('data.attributes.leaseId', '')),
    roleName = tostring(column_ifexists('data.attributes.roleName', '')),
    statementTimeoutMs = tostring(column_ifexists('data.attributes.statementTimeoutMs', '')),
    runId = tostring(column_ifexists('data.attributes.runId', ''))
| order by _time desc
```

For the drop side, use the same filters with `type == 'ai.kilo.sts.db_migration_lease.dropped'`;
for refusals, `type == 'ai.kilo.sts.db_migration_lease.denied'` in the denial dataset query the
STS README documents. A lease that is not dropped by the caller is dropped by the alarm at
`expiresAt`.

## Retirement

When a script is done:

1. Remove its `apply` capability first (or keep it dry-run-only), then remove the entry from
   `registry.mjs`, its choice from the workflow, and its test case in the same PR.
2. Run the full `ci-wiring` suite; the workflow choice list and registry must stay identical.
3. Keep the dated script file in `apps/web/src/scripts/` until a separate cleanup PR. Removing an
   entry from the allowlist ends CI access immediately even while the file remains.

## Unified HTTP operator routes (default for new jobs)

For any new operator job — DB-only or DB + external APIs (WorkOS, Stripe, Mailgun), whether it
takes 10 seconds or 3 days — prefer an internal operator route on `apps/web`
(`apps/web/src/app/api/internal/operator/<op>/route.ts`) wrapped with `createOperatorRouteHandler`:

- **Control plane (GitHub Actions):** `run-http-read` (`dry-run`, `web:operator.read`) and
  `run-http-write` (`apply`, peer-approved, `web:operator.write`) run
  `scripts/prod-operator/http-loop.mjs` with zero `pnpm install`, zero DB credentials, and zero raw
  vendor secrets. Before each batch, the loop exchanges a fresh GitHub OIDC JWT at STS for a
  short-lived token, calls `POST https://app.kilo.ai/api/internal/operator/<op>`, prints the opaque
  `nextCursor` and counts, and loops until `nextCursor === null`.
- **Secret & domain plane (`apps/web`):** `apps/web` already holds Postgres and external API keys
  and domain helpers. Each route enforces the STS scope (`read` rejects `apply`), validates args
  with Zod, executes one bounded idempotent batch, and returns counts + opaque cursor only.
- **Keep direct STS DB-lease scripts** (`run-read-only` / `run-write`) only for bootstrap or
  recovery probes that must run when `apps/web` itself is unavailable (such as
  `check-production-db-startup`).

## External API secrets

The operator workflow carries no external API secret. A script that needs one (a mail provider, a
payment API, GitHub App installation token) must opt into a scoped STS bundle:

- add the secret to a dedicated STS policy that serves only the exact `prod-operator-script.yml`
  job, environment, and ref, with the narrowest audience and secret list;
- add an `sts-bundle` step to that job that fetches only that bundle;
- keep the DB lease separate from the bundle, and keep the runner's environment stripping: the
  child sees only the DB connection and the bundle's own variables.

Do not add the secret to the workflow's `secrets.*`, and do not paste it into `args_json` or the
reason.
