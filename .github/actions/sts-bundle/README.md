# sts-bundle

Reads the job's secret bundle from Kilo STS and sets each requested secret as a step output. It is
a port of Kilo-Org/kilocode's `.github/actions/kilo-credentials` with this repository's outputs.

**Callers.**

| Workflow | Job | Workload | Keys |
|---|---|---|---|
| `.github/workflows/cloud-agent-e2e.yml` | `tests` | `ci-cloud-agent-e2e` | `E2E_ACCESS_CLIENT_ID`, `E2E_ACCESS_CLIENT_SECRET` |
| `.github/workflows/decide-vercel-apps.yml` | `verify` | `ci-vercel-decision` | `VERCEL_TOKEN_APP`, `VERCEL_TOKEN_AI_GATEWAY` |
| `.github/workflows/stage-vercel-deployment.yml` | `stage` | `ci-vercel-stage-<environment>-<project>`, one per caller's `target_environment` and `vercel_project`, in GitHub environment `<environment>-vercel-<project>` | that project's token only: `VERCEL_TOKEN_APP`, `VERCEL_TOKEN_AI_GATEWAY` or `VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY` |
| `.github/workflows/promote-vercel-deployment.yml` | `promote` | `ci-vercel-promote` | `VERCEL_TOKEN`, `AXIOM_ANNOTATION_TOKEN` (best-effort) |
| `.github/workflows/promote-vercel-deployment.yml` | `promote` (secure proxy) | `ci-vercel-promote-secure-proxy` | `VERCEL_TOKEN` only |
| `.github/workflows/kilo-mcp-release.yml` | `tag` | `ci-kilo-mcp-release` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/kilo-mcp-release.yml` | `open-pr` | `ci-kilo-mcp-release` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/kilo-mcp-catalog.yml` | `catalog-merge` | `ci-cloud-catalog-merge` | `MCP_CATALOG_TOKEN_SECRET` |
| `.github/workflows/cloud-agent-sentry-sourcemaps.yml` | `upload` | `ci-cloud-agent-sentry` or `ci-cloud-agent-sentry-staging` | `SENTRY_AUTH_TOKEN` |
| `.github/workflows/extension-store-release.yml` | `release` | `ci-cloud-extension-release` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/extension-store-release.yml` | `open-pr` | `ci-cloud-extension-release` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/kilo-app-release.yml` | `check-changes` | `ci-kilo-app-release-notes` | `MCP_CATALOG_TOKEN_SECRET` |
| `.github/workflows/kilo-app-release.yml` | `preflight` | `ci-kilo-app-release-preflight` | `EXPO_TOKEN` |
| `.github/workflows/kilo-app-release.yml` | `build-and-submit` | `ci-kilo-app-release` | `EXPO_TOKEN`, `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/kilo-app-release.yml` | `open-pr` | `ci-kilo-app-release` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/kilo-app-changelog-history.yml` | `rewrite` | `ci-kilo-app-changelog-history` | `MCP_CATALOG_TOKEN_SECRET` |
| `.github/workflows/kilo-app-changelog-history.yml` | `open-pr` | `ci-kilo-app-changelog-pr` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/meta-janitor-approve.yml` | `approve` | `ci-meta-janitor-approve` | `KILOCODE_MAINTAINER_APP_KEY` |
| `.github/workflows/uts-production-migrations.yml` | `migrate` | `ci-uts-migrate` | `UTS_MIGRATION_DB_PASSWORD` |
| `Kilo-Org/community-contributions-dashboard/.github/workflows/cron-sync.yml` | `sync` | `ci-community-dashboard-cron` | `COMMUNITY_CONTRIBUTIONS_APP_KEY`, `COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY`, `COMMUNITY_CONTRIBUTIONS_CRON_SECRET` |
| `Kilo-Org/community-contributions-dashboard/.github/workflows/deploy-production.yml` | `deploy` | `ci-deploy-community-dashboard` | `VERCEL_TOKEN_COMMUNITY_DASHBOARD` |

Two callers are outside this repository, both in Kilo-Org/community-contributions-dashboard:

- `cron-sync.yml` pins this action from `Kilo-Org/cloud` at a `main` SHA and requests
  `COMMUNITY_CONTRIBUTIONS_APP_KEY`, `COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY` and
  `COMMUNITY_CONTRIBUTIONS_CRON_SECRET`. Its policy `ci-community-dashboard-cron` pins
  `refs/heads/main`, the GitHub environment `community-dashboard-cron` and the events `schedule` and
  `workflow_dispatch`. Kilo-Org's GitHub IP allow-list blocks Vercel's dynamic egress, so the GitHub
  to Supabase sync runs on the allow-listed GitHub runner; the dedicated read-only GitHub App key
  and Supabase key live only in `/ci/ci-community-dashboard-cron` and never fall back to `/shared`.
  The cron secret reads from `/shared`: the dashboard's Vercel project
  (`community-contributions-dashboard`) reads the same value, so there is no `/ci` copy.
- `deploy-production.yml` does the same and requests only `VERCEL_TOKEN_COMMUNITY_DASHBOARD`. Its
  policy `ci-deploy-community-dashboard` pins `refs/heads/main`, the GitHub environment
  `production-vercel-community-dashboard` and the events `push` and `workflow_dispatch`. The token
  is that project's own credential and lives in `/ci/ci-deploy-community-dashboard` only.

Each policy (`services/sts/policy/`) pins its one workflow file at `refs/heads/main`, the GitHub
environment and events it runs on; values live in Infisical production under `/ci/<workload>`
or `/shared`. The `ci-cloud-agent-e2e` policy pins `cloud-agent-e2e.yml` at `refs/heads/main`, the
environment `cloud-agent-e2e` and the event `workflow_dispatch`. The two Expo release
policies split the token readers by GitHub environment: `ci-kilo-app-release-preflight` binds
`release-expo-preflight` to the `preflight` job, and `ci-kilo-app-release` binds `release` to the
`build-and-submit` job, so the App key in the `release` bundle never reaches preflight.
Both accept `push`, `schedule` and `workflow_dispatch`. `EXPO_CI_SECRET_SOURCE=sts` selects STS for
both jobs; unset or `secret` selects their original GitHub secrets.

The `ci-vercel-decision` policy pins `decide-vercel-apps.yml` at `refs/heads/main`, the environment
`production-vercel-decision` and the three events its callers run on. Both values resolve from the
production manager's `/shared` folder; D115 forbids a duplicate `/ci` copy.

**Opt-in, per target.** The Vercel stage and promote jobs read their bundle only when the repository
variable `VERCEL_CI_SECRET_SOURCE` (production; staging uses `VERCEL_CI_SECRET_SOURCE_STAGING`) is
`sts` and the run is on `refs/heads/main`. Unset or any other value keeps the legacy GitHub secret,
so production and staging switch on their own variable and either can be rolled back alone. The flag
selects the source before the action runs; the action itself never falls back, and when the STS arm
is selected a failed read fails the job even though the legacy secret is still configured.

The `ci-kilo-mcp-release` policy pins `kilo-mcp-release.yml` at `refs/heads/main`, the environment
`release-kilo-mcp` and the events `workflow_run`, `schedule` and `workflow_dispatch`. Its key lives
in Infisical production `/shared/KILOCODE_MAINTAINER_APP_KEY`. The workflow reads it only in the
`tag` and `open-pr` jobs, neither of which installs anything or runs candidate code; the repository
variable `CLOUD_MCP_RELEASE_KEY_SOURCE` selects it. Unset or `secret` keeps the legacy
`KILO_MAINTAINER_APP_SECRET` in environment `release`, so the workflow moves one arm at a time.

**The pull-request jobs mint their own token.** `open-pr` in the three release workflows, and
`approve` in the meta-janitor workflow, mint a `cloud`-scoped token with `Contents: read` and
`Pull requests: write` and use it in the same job: the action masks the token, and GitHub drops a
masked value from a job output, so a job that opens or approves a pull request cannot receive it
from another job. Those jobs install nothing and run no repository code, and each token is revoked
when its job ends (the `approve` job also appends nothing to the repository: its one write is the
review). GitHub refuses a `GITHUB_TOKEN` pull-request create and approve, which is why the
repository's automated PRs and the janitor approval use the App.

`CATALOG_MINT_SECRET_SOURCE` selects the catalog merge job's mint authentication;
`RELEASE_CATALOG_SECRET_SOURCE` does the same for release notes and the manual changelog rewrite.
Unset or `secret` uses the original GitHub secret; `sts` reads the same shared secret from its
existing bundle. `service-token` instead uses GitHub OIDC to mint just `web:mcp-catalog-token.mint`
and never loads the legacy key. The PR check has no mint credential. The release notes jobs use
`release-catalog-notes` and receive neither the Expo token nor the App key. The manual changelog
rewrite shares that environment, and its `open-pr` job runs in `kilo-app-changelog-pr` under
`ci-kilo-app-changelog-pr` instead, so the bundle that runs the rewrite script never carries the
App key.

Before enabling `service-token`, deploy the exact workload grants at STS and set
`MCP_CATALOG_TOKEN_RECEIVER_AUTH=dual` on Web. To roll back, restore each workflow variable to its
prior value (`secret`/unset or `sts`) before reverting Web to `legacy`.

## What it does

1. Requests a GitHub OIDC token with the audience `sts-url` (`https://sts.kiloapps.io`).
2. Sends it as the bearer token in `POST <sts-url>/v1/bundle` with the body `{}`. STS picks the
   policy from the token's claims and returns that policy's bundle.
3. Masks every value in the bundle with `::add-mask::`, including keys the job did not request:
   each line on its own, and each multi-line value as a whole.
4. Checks that the response is exactly one `ok` bundle result, that its `workload` equals the
   `workload` input, and that it is not stale.
5. Sets each requested key as a step output, written to `GITHUB_OUTPUT` with its own random
   delimiter. Nothing is written to `GITHUB_ENV`.

The action fails on any error and has no fallback to a stored secret. A failure prints one error
line of at most 300 characters. From an STS refusal it shows only the HTTP status and the short
`status`, `reason` or `error` words of the response body. It fails on a stale bundle too: STS
serves its last known copy when the secret manager is unreachable, and that copy may still hold a
revoked key.

Tokens and values never appear in a command line or in the log. The responses are kept in a
temporary directory with mode 0700, which the action deletes when it exits. The action needs
`bash`, `curl` and `jq`, all installed on the Ubuntu runners.

### Retries and timing

At most 3 attempts, each with a new OIDC token. It retries an OIDC 5xx, an STS 503 (waiting for its
`retryAfterSeconds`, else `Retry-After`, else 5 s, capped at 60 s), and the curl transport errors 7,
16, 28, 35, 52, 55, 56 and 92 (waiting 5 s). The OIDC request is limited to 30 s and each STS
request to 60 s, so the worst case before the action fails is about 6.5 minutes. A typical read
takes about a second.

## Inputs

| Input | Required | Description |
|---|---|---|
| `workload` | yes | The STS policy name of the job |
| `secrets` | yes | One bundle key per line, declared under `outputs` in `action.yml`. A key missing from the bundle fails the job |
| `sts-url` | no | `https://sts.kiloapps.io` (default) or `https://sts-staging.kiloapps.io`. Any other value fails the job, because that origin would receive the OIDC token |

## Outputs

One output per bundle key that a policy read by this repository's workflows grants. Adding a key
means adding one output to `action.yml` in the same pull request as the first workflow that
requests it. Outputs of keys the job did not request are empty strings.

## Rules for a calling job

- It runs in the GitHub environment that its STS policy names, whose deployment branch policy
  allows `main` only, and it has `permissions: id-token: write`.
- A reusable workflow may read only with an explicit policy exception. GitHub gives any caller
  that workflow's `job_workflow_ref`, so pin the full caller list in CI. `deploy-workers.yml` is
  the only caller of `cloud-agent-sentry-sourcemaps.yml` under the D53/M112 exception.
  The stage and promotion workflows also have explicit caller lists. A caller passes the legacy
  secret for rollback and grants `id-token: write` as the ceiling of the called reader job;
  the reader reads no bundle unless its family variable is `sts`.
- `secrets:` lists every key the job reads.
- Each value goes to the step that needs it, with `env:` on that step only, never in the job's
  `env:` or in `GITHUB_ENV`.
- Every action used in the job is pinned by its full commit SHA.
- Every step before this one is trusted: an earlier step can change the `PATH` and the environment
  this action runs with.
- No step in the job installs packages or runs lifecycle scripts, and none runs code from a fork or
  a pull request. With `id-token: write`, any step can request its own OIDC token and read the
  bundle itself.

**Exception, `cloud-agent-e2e.yml` `tests`.** The e2e driver must send the Access headers on every
request, so the values have to be in the job that runs it, and the driver runs package code. The
job therefore installs nothing: the `build` job installs with `--frozen-lockfile --ignore-scripts`,
has no `id-token`, and hands the installed workspace over as an artifact. The `tests` job reads the
bundle, downloads that workspace and runs the driver with the package's own `tsx`, without a
package manager. The exposure left is the runtime code of packages pinned by the lockfile.

`uts-production-migrations.yml` `migrate` follows the same split: the UTS migration launcher runs
`pg` and `zod` from the workspace that the `build` job (no `id-token`) installs with
`--frozen-lockfile --ignore-scripts`. The `migrate` job reads the bundle, then downloads that
workspace and runs the launcher with a root-owned copy of the pinned Node release.

**Exception, `decide-vercel-apps.yml` `verify` (M64).** The decision workflow is reusable because
both deploy pipelines call it with their own guarded inputs, so its token carries its own
`job_workflow_ref` whatever caller invoked it. The policy therefore pins the one file, one
environment (`production-vercel-decision`, which admits `main` alone) and the three events both
callers run on, and its bundle holds only the two project tokens the read needs. The read runs
before any candidate checkout or package install, and the job that checks out and installs has no
`id-token`. M64 authorizes this exact exception; it does not widen the D53/M112 carve-out to this
file.

**Exception, a tool that consumes the token.** Where the credential's only consumer is a
third-party CLI, that CLI runs with the token; no split can avoid it. Each such job installs
nothing: a helper job that cannot read the bundle installs or builds, packs the result and uploads
it as an artifact, and the reader job reads the bundle first, then downloads and unpacks it and runs
the tool by its path, without a package manager and without adding it to `PATH`.

- `stage-vercel-deployment.yml` `stage` and `promote-vercel-deployment.yml` `promote`: the pinned
  Vercel CLI, installed once per run by the caller's `vercel-cli` job
  (`install-vercel-cli.yml`, no `id-token`). Exposure: the runtime code of the pinned CLI version
  and of the dependencies npm resolves for it at install time, as before this change. The `stage`
  job checks out the deployed commit, so it loads this action from a side checkout of the run's
  own commit (`sts-action/`) and reads the bundle before the deployed commit reaches the runner.
  Both credential sources use the same verified CLI artifact; no reader installs packages.

`catalog-merge` exchanges its bundle key for a short-lived catalog token before unpacking a
verified same-run workspace. `catalog-prepare` installs the CLI and package tree without OIDC.
The scripts run with the OIDC request variables removed and never receive the bundle key.

## Tests

`scripts/sts-bundle-action.test.mjs` runs the script with stand-in `curl` and `sleep` commands and
checks the outputs, masking, the workload and stale checks, refusals, retries and that no token or
value reaches a command line. It runs in the `ci-wiring` job. To run it alone from the repository
root, with `bash` and `jq` installed:

```sh
node --test scripts/sts-bundle-action.test.mjs
```
