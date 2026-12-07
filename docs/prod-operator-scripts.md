# Production operator scripts

One-time production database scripts run from CI through
`.github/workflows/prod-operator-script.yml`, never from a laptop holding `POSTGRES_URL`. Each run
gets a short-lived Postgres login from STS and every run is audited.

## Security model

- `workflow_dispatch` on `refs/heads/main` only, from `Kilo-Org/cloud`, through a protected GitHub
  environment. The workflow declares `permissions: {}` at the top; each job takes `contents: read`
  and `id-token: write` only.
- `dry-run` runs in the `production-operator-scripts-read` environment and gets an `app-readonly`
  lease: `kilo_ro_<runid>_<rand>` granted `kilo_operator_readonly` (`SELECT` on `public` minus the
  auth-fence tables, no `drizzle`, no `kilo_mig_lease`, no DDL). Its session defaults to
  `default_transaction_read_only = on`.
- `apply` runs in the `production-operator-scripts-write` environment and gets an `app-dml` lease:
  `kilo_op_<runid>_<rand>` granted `kilo_operator_dml` (`SELECT, INSERT, UPDATE, DELETE`, sequence
  `USAGE, SELECT`, no DDL, no `TRUNCATE`, no ownership).
- The workflow has no `secrets.*` reference at all. It reads `vars.DATABASE_CA`, installs
  dependencies with `--ignore-scripts` and the OIDC/GitHub token variables removed from the
  environment, and the connection URL comes from the STS lease action. The runner strips the
  remaining CI tokens from the child environment.
- `statement_timeout` on the lease is a session default, not a non-overridable server cap. The
  operator login inherits its least-privilege role (`CURRENT_USER` stays the ephemeral login), so a
  temporary table or large object it creates is owned by that login and is destroyed by
  `DROP OWNED BY` at revoke time.
- Supabase's `postgres` is a non-superuser with `CREATEROLE`/`CREATEDB`. `DROP OWNED BY` removes
  the login's own temporary objects and large objects; the separate `kilo_mig_lease` cleanup does
  not touch them.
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
`DATABASE_URL` username that does not match `DB_LEASE_ROLE_NAME`, and an effective TTL or
statement timeout above the request.

The notify dry run receives a fresh mode-`0700` state directory created under the runner's
`RUNNER_TEMP`; callers cannot supply `--state-dir`. The runner deletes it in a `finally` block.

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

Every run writes `operator-run-summary.json` (script id, mode, lane, reason, statement timeout,
lease TTL, command, exit code, and redacted stdout/stderr tails) and appends the same information
to the job summary. Connection URLs, lease passwords, and bearer tokens are redacted before
either write.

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
