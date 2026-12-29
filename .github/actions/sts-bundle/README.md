# sts-bundle

Reads the job's secret bundle from Kilo STS and sets each requested secret as a step output. It is
a port of Kilo-Org/kilocode's `.github/actions/kilo-credentials` with this repository's outputs.

**Callers.**

| Workflow | Job | Workload | Keys |
|---|---|---|---|
| `.github/workflows/promote-vercel-deployment.yml` | `promote` | `ci-vercel-promote` | `AXIOM_ANNOTATION_TOKEN` (best-effort) |
| `.github/workflows/cloud-agent-sentry-sourcemaps.yml` | `upload` | `ci-cloud-agent-sentry` | `SENTRY_AUTH_TOKEN` |
| `.github/workflows/kilo-app-release.yml` | `preflight` | `ci-kilo-app-release-preflight` | `EXPO_TOKEN` |
| `.github/workflows/kilo-app-release.yml` | `build-and-submit` | `ci-kilo-app-release` | `EXPO_TOKEN` |
| `.github/workflows/kilo-app-release.yml` | `annotate-release` | `ci-kilo-app-release` | `AXIOM_ANNOTATION_TOKEN` (best-effort) |
| `.github/workflows/extension-store-release.yml` | `annotate-release` | `ci-cloud-extension-release` | `AXIOM_ANNOTATION_TOKEN` (best-effort) |
| `Kilo-Org/community-contributions-dashboard/.github/workflows/cron-sync.yml` | `sync` | `ci-community-dashboard-cron` | `COMMUNITY_CONTRIBUTIONS_APP_KEY`, `COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY`, `COMMUNITY_CONTRIBUTIONS_CRON_SECRET` |
| `Kilo-Org/bouncer/.github/workflows/deploy.yml` | `plan` | `ci-deploy-bouncer-plan` | `BOUNCER_DEPLOY_AXIOM_QUERY_TOKEN` |
| `Kilo-Org/bouncer/.github/workflows/deploy.yml` | `deploy` | `ci-deploy-bouncer` | `BOUNCER_DEPLOY_AXIOM_QUERY_TOKEN`, `KWF_SLACK_ALERT_WEBHOOK_URL` |
| `Kilo-Org/bouncer/.github/workflows/deploy.yml` | `alarm` | `ci-bouncer-alarm` | `KWF_SLACK_ALERT_WEBHOOK_URL` |
| `Kilo-Org/bouncer/.github/workflows/infra-apply.yml` | `apply` | `ci-infra-bouncer-apply` | one per run: `BOUNCER_INFRA_AXIOM_TOKEN`, `BOUNCER_INFRA_STRIPE_KEY` or `BOUNCER_INFRA_SUPABASE_TOKEN` |
| `Kilo-Org/byok_lambda/.github/workflows/infra-apply.yml` | `notify` | `ci-infra-byok-apply` | `KWF_SLACK_ALERT_WEBHOOK_URL` |
| `Kilo-Org/bouncer/.github/workflows/infra-drift.yml` | `drift` | `ci-infra-bouncer-drift` | one per step: `BOUNCER_INFRA_AXIOM_TOKEN`, `BOUNCER_INFRA_STRIPE_KEY`, `BOUNCER_INFRA_SUPABASE_TOKEN` |
| `Kilo-Org/bouncer/.github/workflows/infra-drift.yml` | `notify` | `ci-infra-bouncer-drift` | `KWF_SLACK_ALERT_WEBHOOK_URL` |

These callers are outside this repository:

- `cron-sync.yml` pins this action from `Kilo-Org/cloud` at a `main` SHA and requests
  `COMMUNITY_CONTRIBUTIONS_APP_KEY`, `COMMUNITY_CONTRIBUTIONS_SUPABASE_SECRET_KEY` and
  `COMMUNITY_CONTRIBUTIONS_CRON_SECRET`. Its policy `ci-community-dashboard-cron` pins
  `refs/heads/main`, the GitHub environment `community-dashboard-cron` and the events `schedule` and
  `workflow_dispatch`. Kilo-Org's GitHub IP allow-list blocks Vercel's dynamic egress, so the GitHub
  to Supabase sync runs on the allow-listed GitHub runner; the dedicated read-only GitHub App key
  and Supabase key live only in `/ci/ci-community-dashboard-cron` and never fall back to `/shared`.
  The cron secret reads from `/shared`: the dashboard's Vercel project
  (`community-contributions-dashboard`) reads the same value, so there is no `/ci` copy.
- `Kilo-Org/bouncer/.github/workflows/deploy.yml` must run directly on protected `main`.
  The scheduled `bouncer-plan` job can read only the health query token from
  `/ci/ci-deploy-bouncer-plan`. The scheduled `bouncer-alarm` job can read only the alert
  webhook from `/shared`. The `production` jobs use `/ci/ci-deploy-bouncer` for health
  queries and `/shared` for alerts. During the transition only `production` also accepts `push`.
- `Kilo-Org/bouncer/.github/workflows/infra-apply.yml` pins this action from `Kilo-Org/cloud` at a
  `main` SHA. A person runs one OpenTofu root, and the run requests only the key of that root:
  `BOUNCER_INFRA_AXIOM_TOKEN` (`infra/axiom`), `BOUNCER_INFRA_STRIPE_KEY` (`infra/stripe`) or
  `BOUNCER_INFRA_SUPABASE_TOKEN` (`infra/supabase`). The action also supports
  `BOUNCER_INFRA_INFISICAL_TOKEN` (`infra/infisical`); the bouncer apply and drift callers will
  request it in a later change. STS delivers all available keys in the bundle; the
  action masks them and sets only the requested one as an output. The policy
  `ci-infra-bouncer-apply` pins `refs/heads/main`, the GitHub environment `production-infra-apply`
  and the `workflow_dispatch` event. The values live only in `/ci/ci-infra-bouncer-apply`.
- `Kilo-Org/byok_lambda/.github/workflows/infra-apply.yml` pins this action from `Kilo-Org/cloud` at a
  `main` SHA in its `notify` job and requests `KWF_SLACK_ALERT_WEBHOOK_URL`. Its policy
  `ci-infra-byok-apply` pins `refs/heads/main`, the GitHub environment `production` and the
  `schedule` event only; it reads the webhook from `/shared` and grants no Cloudflare token.
- `Kilo-Org/bouncer/.github/workflows/infra-drift.yml` pins this action from `Kilo-Org/cloud` at a
  `main` SHA. Its `drift` job reads each of the `BOUNCER_INFRA_*` keys in a step of its own,
  so a missing key leaves only its root unchecked; its `notify` job requests
  `KWF_SLACK_ALERT_WEBHOOK_URL`. The policy `ci-infra-bouncer-drift` pins `refs/heads/main`, the
  GitHub environment `infra-drift` (no reviewer, so scheduled runs never wait) and the `schedule`
  event only. The provider keys live only in `/ci/ci-infra-bouncer-drift` and are separate from those
  of `ci-infra-bouncer-apply`; the webhook comes from `/shared`. The drift job mints its read-only
  Cloudflare token directly from STS and signs in to Google Cloud via WIF.

Each policy (`services/sts/policy/`) pins its one workflow file at `refs/heads/main`, the GitHub
environment and events it runs on; values live in Infisical production under `/ci/<workload>`
or `/shared`. The two Expo release policies split the token readers by GitHub environment:
`ci-kilo-app-release-preflight` binds `release-expo-preflight` to the `preflight` job, and
`ci-kilo-app-release` binds `release` to the `build-and-submit` job. Both accept `schedule`
and `workflow_dispatch`. Both jobs read `EXPO_TOKEN` from their own bundle and keep no stored GitHub
secret as a fallback. Release tag and pull-request tokens are minted directly by
`.github/actions/sts-github-app-token` (`POST /v1/ci/github-app-token`) rather than reading an App
private key from the bundle.

**Vercel reads Vercel OIDC policies; STS serves only the Axiom token.** The decision, stage and
promote jobs exchange their GitHub OIDC token for a short-lived Vercel token through
`.github/actions/vercel-oidc-token` (one policy per GitHub environment), so no Vercel token comes
from this bundle. The promote job still reads `AXIOM_ANNOTATION_TOKEN` here, and the secure proxy
reads no bundle at all. The Cloud Agent Sentry upload job reads its bundle on every run, on
`refs/heads/main`. A refused or failed read fails its job.

The GitHub App installation-token callers (`extension-store-release.yml`, `kilo-app-release.yml`,
`kilo-app-changelog-history.yml`, `kilo-mcp-release.yml`, and `meta-janitor-approve.yml`) no longer
read `KILOCODE_MAINTAINER_APP_KEY` from `sts-bundle`: each job mints a short-lived installation
token for its exact repositories and permissions through `.github/actions/sts-github-app-token`
(`POST /v1/ci/github-app-token`). `open-pr` in the three release workflows and
`kilo-app-changelog-history.yml` mints `Kilo-Org/cloud` with `contents: read` and
`pull_requests: write`, and `approve` in `meta-janitor-approve.yml` mints `Kilo-Org/cloud` with
`pull_requests: write` alone. Each job mints and uses its own token because GitHub drops masked
values from job outputs. GitHub refuses a `GITHUB_TOKEN` pull-request create and approve, which is
why the repository's automated PRs and the janitor approval use the App.
`catalog-verify`, the release notes job and the manual changelog rewrite mint their
`web:mcp-catalog-token.mint` token directly through STS with GitHub OIDC and read no secret bundle.
The release notes jobs use `release-catalog-notes` and receive neither the Expo token nor a
GitHub App token grant. The manual changelog rewrite shares that environment, and its `open-pr`
job runs in `kilo-app-changelog-pr` under `ci-kilo-app-changelog-pr` instead, so the job that runs
the rewrite script cannot mint a GitHub App token.

## What it does

1. Requests a GitHub OIDC token with the audience `sts-url` (`https://sts.kilo-sts.dev`).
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
| `sts-url` | no | The STS origin, `https://sts.kilo-sts.dev` (default). Any other value fails the job, because that origin would receive the OIDC token |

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
  The promotion workflow also has an explicit caller list. A caller grants `id-token: write` as
  the ceiling of the called reader job. The promotion and Cloud Agent Sentry readers read their
  bundle unconditionally; the release workflows select theirs with a repository variable.
- `secrets:` lists every key the job reads.
- Each value goes to the step that needs it, with `env:` on that step only, never in the job's
  `env:` or in `GITHUB_ENV`.
- Every action used in the job is pinned by its full commit SHA.
- Every step before this one is trusted: an earlier step can change the `PATH` and the environment
  this action runs with.
- No step in the job installs packages or runs lifecycle scripts, and none runs code from a fork or
  a pull request. With `id-token: write`, any step can request its own OIDC token and read the
  bundle itself.

**Exception, a tool that consumes the token.** Where the credential's only consumer is a
third-party CLI, that CLI runs with the token; no split can avoid it. Each such job installs
nothing: a helper job that cannot read the bundle installs or builds, packs the result and uploads
it as an artifact, and the reader job reads the bundle first, then downloads and unpacks it and runs
the tool by its path, without a package manager and without adding it to `PATH`.

- `promote-vercel-deployment.yml` `promote`: the pinned Vercel CLI, installed once per run by the
  caller's `vercel-cli` job (`install-vercel-cli.yml`, no `id-token`). The job's Vercel token comes
  from the Vercel OIDC exchange, and its one bundle read is the Axiom annotation token. Exposure:
  the runtime code of the pinned CLI version and of the dependencies npm resolves for it at
  install time. The stage job uses the same verified CLI artifact; neither job installs packages.

`catalog-verify` mints a short-lived catalog token through STS before unpacking a verified same-run
workspace. `catalog-prepare` installs the CLI and package tree without OIDC. The scripts run with
the OIDC request variables removed and never receive a secret bundle. `catalog-merge` reports
the result without any token permissions. The required check is `catalog (PR)`.

## Tests

`scripts/sts-bundle-action.test.mjs` runs the script with stand-in `curl` and `sleep` commands and
checks the outputs, masking, the workload and stale checks, refusals, retries and that no token or
value reaches a command line. It runs in the `ci-wiring` job. To run it alone from the repository
root, with `bash` and `jq` installed:

```sh
node --test scripts/sts-bundle-action.test.mjs
```
