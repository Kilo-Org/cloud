# OpenTofu Infrastructure (`infra/`)

Declarative infrastructure-as-code for Kilo-Org/cloud platform resources using [OpenTofu](https://opentofu.org/).

## Safety Invariants

1. **No production deletions:** Every stateful resource (`cloudflare_d1_database`, `cloudflare_r2_bucket`, `vercel_project`, etc.) must include `lifecycle { prevent_destroy = true }`.
2. **CI no-destroy plan gate:** `infra/scripts/check-plan-no-destroy.mjs` inspects `tofu show -json tfplan` and fails closed on any `delete` action, including replacements (`["delete", "create"]` or `["create", "delete"]`).
3. **CODEOWNERS + protected `main`:** `/infra/` is owned by `@Kilo-Org/cloud-codeowners`. `infra-apply.yml` and `infra-self-serve-apply.yml` run only on `Kilo-Org/cloud` `refs/heads/main`.
4. **Remote state:** Private, versioned GCS bucket `gs://kilo-cloud-opentofu-state` (`US-CENTRAL1`, uniform bucket-level access, public access prevented), authenticated via keyless GCP Workload Identity Federation (`opentofu-cloud-iac@kilocode.iam.gserviceaccount.com`).
5. **Masked plan/apply output:** `infra/scripts/plan-report.mjs` captures `tofu init`, `tofu plan`, `tofu show` and `tofu apply` output in private `$RUNNER_TEMP` files removed at the end; raw output and values never print.
   It prints `clean`, `drift` or `unchecked`, action counts, changed attribute names, and sanitized addresses; failures print only stage, strict-shape status/permission/address, `not_enabled` for a Vercel feature that the API does not show as enabled, and the real exit code. Any other error prints `title=<hash>`, the first 12 characters of the SHA-256 of its title; compare it with the hashes of the titles in the provider source.
   A `for_each` key prints only when its literal appears in the root's `.tf` files (quoted or identifier before `=`); others print `["<redacted>"]`. `TF_LOG` set fails the script.
   The `not in plan: N` block lists live changes since the last saved state that the plan does not name. This includes declared attributes when someone changed both the configuration and the live setting to the same value. Attributes that `infra/vercel/*.tf` lists in `ignore_changes` are excluded from this block and an entry with no remaining attribute is omitted, because the Vercel access settings in the "Vercel root" table are never reported.
   Guards run directly on the saved plan; `infra-plan.yml` keeps normal `tofu init`/`tofu validate` output for PR contributors.
6. **Provider tokens stay in plan and apply:** `infra-apply.yml` passes a provider token to its plan and apply steps only, and `plan-report.mjs` removes it from `tofu init` and `tofu show`.
7. **Daily drift detection is read-only:** the scheduled `infra-apply.yml` run plans each root in `INFRA_DRIFT_ROOTS` with `-lock=false`, never applies, and never writes state. It reports drift without changing any provider or state.

## Ownership Boundaries (Single Source of Truth)

| Layer | Owner | Excluded from OpenTofu |
|---|---|---|
| Secrets | Infisical Cloud EU + STS (`services/sts/policy/*.yaml`) | Never put secret values or `*_secret` resources in OpenTofu state |
| Non-secret env vars | `config/env/*.yaml` + `.github/workflows/reconcile-env-vars.yml` | Never manage `vercel_project_environment_variable` or `github_actions_variable` here |
| Database schema & RLS | Drizzle migrations (`packages/db/src/migrations/`) | Never manage tables, schemas, or RLS in OpenTofu |
| Worker deploys & bindings | `services/*/wrangler.jsonc` + `.github/workflows/deploy-workers.yml` | OpenTofu owns backing resources (D1, R2, KV, Queues, Hyperdrive), not Worker script uploads |

## Envelope encryption (`infra/gcp`)

`kms.tf` declares the `kilo-envelopes` ring and its five keys. `kms_iam.tf` declares
individual grants, not whole policies. Daily drift checks cover these resources,
but do not detect additional grants or inherited access. Use the
[read-only permission check](../docs/security/gcp-cloud-kms-migration.md#3-verification)
to test what each service account can actually do.

## Vercel root (`infra/vercel`)

The root declares five projects with their crons, rolling releases, analytics and domains, plus the team settings. `infra-apply.yml` signs in without a stored key: it exchanges the job's GitHub OIDC token through one Vercel OIDC policy.

These settings stay outside this public repository, whatever their live value:

| Setting | Reason |
|---|---|
| Environment variables, Blob store connections | `config/env/*.yaml` owns env vars; a Blob connection creates them |
| Firewall config and bypasses | `packages/web-shared/src/lib/vercel-firewall-rules.json` owns the rate-limit rules; the provider writes the whole config at once, including IP addresses |
| Project access settings: Vercel Authentication, Passport, password protection, trusted IPs, trusted sources, `OPTIONS` allowlist | Access rules are not public; every project ignores the same fields, so a plan neither changes nor reports them |
| Team default for deployment protection | Access rules are not public; the root ignores the field, so a plan neither changes nor reports it |
| Protection bypasses | Secrets |
| Log drains | Endpoints and headers are not public |
| Deployment retention | Reading this setting fails with the token of the sign-in policy; the cause is not known yet |
| Remote cache switch of the team | The sign-in used here does not see this setting, so a plan would try to turn it on although it is on |
| Blob stores | Vercel offers no read-only Blob permission for the token, and the sign-in used here gets a 403 for store settings |
| Static IPs | Egress addresses are not public |

## Daily drift detection

Every day at 06:00 UTC, `infra-apply.yml` runs a plan-only schedule for each root in its `INFRA_DRIFT_ROOTS` list (currently `infra/gcp`, `infra/vercel` and `infra`). Add a root there only after it has a proven no-change plan and a scheduled token.

The drift job signs in to GCP Workload Identity for state. It mints a read-only Cloudflare token from STS for `infra` and exchanges a Vercel token for `infra/vercel`; only the plan step receives them, and it gives each token only to its own root. A failed sign-in shows that root as `unchecked` and the other roots still run. The job always revokes the Cloudflare token. Each root runs `plan-report.mjs` into a private report printed to the job log, so the run log carries the full masked report, and writes one line in the job output `summary`: root, state (`clean`, `drift` or `unchecked`) and counts (`-` when unchecked). A missing root line counts as `unchecked`, and one failing root never stops the next. Manual plan dispatches are keyed by mode and run with `-lock=false`, so they cannot block or cancel an apply; an apply's own plan keeps the state lock.

The daily run and a manual `infra` run share one STS policy, which allows one active Cloudflare token and six new tokens per hour. While one run holds the token, STS refuses the other. A refused daily run shows `infra` as `unchecked`, checks the other roots and posts to Slack; a refused manual run fails before its plan. Neither changes anything: start a manual `infra` plan after the other run ends. If a revoke fails, the token blocks new ones until it expires, at most 15 minutes after its creation.

The schedule deliberately has no deduplication: while any root is not clean or the drift job did not succeed, the separate `notify` job posts one Slack message to the repository secret `DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL`; a clean run posts nothing. The message has the repo label, the workflow run link, and one line per configured root; it contains no addresses and no artifacts are uploaded or downloaded. The notify job has no cloud credentials and only `contents: read`, and sharing `drift-notify.mjs` across repos uses `--label` and `--webhook-env`; `byok_lambda` obtains its webhook through the shared `.github/actions/sts-bundle` action. Pull requests, forks and manual runs never post or read the summary.

### Unmanaged-resource inventory

For the `infra` root only, the same scheduled run compares the live Cloudflare account with the saved plan (`tfplan.json`, before the plan folder is deleted) and the self-serve requests in `infra/self-serve/resources.auto.tfvars.json`. It covers D1, KV, R2 buckets (default, EU and US jurisdictions; Cloudflare refuses the fedramp jurisdictions for this account, so buckets there are not reported), Queues and Hyperdrive, plus the two R2 retention rules (`webhook-events`: 30 days, `ai-gateway-provider-metadata`: 360 days). The Slack message gains one fixed line per type with only a state and a count; an unreadable, denied, incomplete or malformed check is `unchecked` and fails the job, never clean. No resource name or ID enters the log, job output or Slack message.

To find the name behind a count, run locally with your own read login (never in CI logs):

```
CLOUDFLARE_API_TOKEN=<own-read-token> CLOUDFLARE_ACCOUNT_ID=<account id from infra/variables.tf> node infra/scripts/inventory.mjs --names --self-serve infra/self-serve/resources.auto.tfvars.json
```

Without `--plan`, `--names` drops every name declared in `infra/*.tf`, so only extras remain; this local mode matches by name. Self-serve requests also match by name (their IDs live in a separate state this job does not read), so a hand-made resource reusing a requested name would not be flagged.

## Change a Cloudflare setting

A settings run uses the same 15-minute token and the same approval as a creation run. To switch settings off, set `SETTINGS_ENABLED` to `'false'` in `.github/workflows/infra-self-serve-apply.yml`; creation is not affected.

Only databases in `infra/cloudflare_d1.tf` and queues in `infra/cloudflare_queues.tf` are covered. For changes to resources created through `infra/self-serve`, ask an infrastructure owner.

1. Edit `infra/cloudflare_settings.auto.tfvars.json`. Set D1 replication to `auto` or `disabled` (`auto` affects reads only for Workers using the D1 Sessions API; switching off can take up to 24 hours in Cloudflare). For a queue, increase `message_retention_period` (60–1,209,600 seconds; retention cannot be shortened again through this path), change `delivery_delay` (0–43,200 seconds), or both. Use whole seconds. Queues starting with `kilo-audit` must keep a zero delay.
2. Open a pull request changing only this file.
3. Get a code owner to review the final values, then merge.
4. Directly after the merge, run `infra-self-serve-apply.yml` on `main` with **settings** (the default, **create**, still creates resources). Until the run succeeds, the daily check reports `infra` as drift; if more than three resources are waiting, no settings run can proceed until some changes are reverted.
5. A member of `@Kilo-Org/cloud-codeowners` who did not start the run (the reviewer from step 3 can approve) checks the full list of pending changes and approves `production-infra-apply`. The list compares declarations with state; the workflow checks Cloudflare after approval.

One run can update up to three databases and queues combined. It refuses changes to paused queues (checked in state and live in Cloudflare before writing), shorter retention, other settings, newer infrastructure on `main`, retries and live settings that differ from state. Cancel or reject any settings run waiting for approval before starting a new one.

If a write is unconfirmed or Cloudflare differs from state:

1. Run `infra-apply.yml` with root `infra` and mode `apply`. When Cloudflare already has the declared value, this repairs the state without writing to Cloudflare.
2. If that run refuses an update, Cloudflare still has the old value. Start a new **settings** run.
3. If both runs refuse, one change reached Cloudflare and another one did not. The second can be the rest of the same run or a later merge. Compare Cloudflare with the settings file, revert only the change that Cloudflare does not have, repeat step 1, then merge that change again.
4. If the state has the declared value but Cloudflare has another one, ask an operator to set the declared value in Cloudflare.

## Self-serve Cloudflare resources (`infra/self-serve`)

Engineers request a new D1 database, R2 bucket, KV namespace or Queue by editing one file: `infra/self-serve/resources.auto.tfvars.json`. Every field is required; `null` omits that optional provider attribute. Start from the example shape below and add only new entries (removing or changing an existing entry fails the check):

```json
{
  "d1_databases": { "my-db": { "jurisdiction": null, "primary_location_hint": "weur" } },
  "r2_buckets": { "my-bucket": { "jurisdiction": "eu", "location": null } },
  "kv_namespaces": ["my-cache"],
  "queues": { "my-jobs": { "jurisdiction": null, "message_retention_seconds": 345600 } }
}
```

**Creation is switched on** since December 25, 2026. A merged request creates nothing until a code owner approves the run.

Engineer steps:

1. Open a PR that edits `infra/self-serve/resources.auto.tfvars.json` only. Additions only: CI rejects a removed or changed entry, an unknown top-level key, a duplicate JSON key, a wrong or missing field, a duplicate KV name, and a new entry whose name is already used by any existing resource in `infra/*.tf` (names must be unique across all resource types).
2. The `infra-plan.yml` validate job runs on pull requests, including forks, with no secrets or OIDC. Its self-serve steps compare the base and head file, list additions, run `tofu test` against a mocked Cloudflare provider, and write both results to the job summary.
3. Wait for review. `/infra/` is owned by `@Kilo-Org/cloud-codeowners`; protected `main` requires their approval.
4. After the merge, start `infra-self-serve-apply.yml` on `main`. The `plan` job lists the type, name and requested settings (region and retention) of each resource that the run creates: every merged request that is not in the state. A reviewer of the `production-infra-apply` environment reads that list in the run summary and approves the `create` job.
5. Add the binding to the worker's `wrangler.jsonc` in a second PR, only after step 4 succeeds: D1 `d1_databases[].database_id`, KV `kv_namespaces[].id`, R2 `r2_buckets[].bucket_name`, or Queue `queues.producers[].queue` / `queues.consumers[].queue`. Read the D1 and KV IDs locally with `wrangler d1 list` and `wrangler kv namespace list`. Never paste a provider ID, attribute or token into a public pull request or log.

What a run does, in this order:

1. `plan` compares the request file with the state (`cloud-self-serve/v1`), with a read-only Google account and no Cloudflare token.
2. `check-plan-no-destroy.mjs --create-only` stops the run unless each change is `no-op`, `read`, or `create` of a D1 database, R2 bucket, KV namespace or Queue. It refuses delete, replace, update, forget, import, move and every other type. It then prints the list, and the job stores the digest of the list. An empty list ends the run without an approval request.
3. After the approval, `create` plans and checks again, and stops if its list has another digest.
4. It gets a 15-minute token from the STS policy `ci-cloud-self-serve-create`.
5. It compares the SHA-256 of the saved plan with the digest of the checked plan, applies that saved plan, and revokes the token. OpenTofu also refuses the saved plan if the state changed after the plan.

 The run does not read Cloudflare. To compare the state with Cloudflare, run `infra-apply.yml` with root `infra/self-serve` and mode `plan`. The job summary lists only resource type, name and the settings from the request file (region and retention); the workflow never prints provider values (IDs, attributes or tokens).

### A resource exists but is not in the state

This can happen when Cloudflare created the resource but its answer or the state write was lost. Each later run then fails on that request; the log names it. To repair it:

1. Start `infra-self-serve-apply.yml` again, until only that request fails.
2. Find the ID in Cloudflare and make sure that the resource is the requested one.
3. Add an import block in a new file `infra/self-serve/imports.tf` in a reviewed PR. The ID is `<account_id>/<resource_id>`, and for R2 `<account_id>/<bucket_name>/<jurisdiction>`:

   ```hcl
   import {
     to = cloudflare_queue.self_serve["my-jobs"]
     id = "<account_id>/<queue_id>"
   }
   ```

4. Run `infra-apply.yml` with root `infra/self-serve` and mode `plan`, then `apply`. It uses a read-only Cloudflare token and refuses every change except imports.
5. Delete `imports.tf` in a PR.

While `imports.tf` exists and the import is not applied, `infra-self-serve-apply.yml` fails, because an import must read Cloudflare. If another request merges in that time, the import is refused: delete the file, create that request, and start again.

Cloudflare has no create-only permission, so this token can also delete. These controls prevent that: the token goes only to this workflow file on protected `main` in the approved environment, only the apply step receives it, that step applies only the checked plan with the approved list, and the token ends after the run. `prevent_destroy = true` on every resource also makes OpenTofu refuse to plan a deletion. No control at Cloudflare itself limits the token to creation.

### Switch on

These steps are done. Do them again, in this order, only after a switch-off. The `github-actions` change in step 4 switches creation on.

1. Deploy the STS policy `ci-cloud-self-serve-create`.
2. Merge `infra-self-serve-apply.yml`. Creation stays off because neither Google sign-in provider accepts it yet.
3. Create the GitHub environment `production-infra-apply` before the first run: required reviewers are the team `@Kilo-Org/cloud-codeowners`, self-review is off, administrator bypass is off, and the deployment branch policy allows only `main` (protected branches off, custom branch policies on, one `main` branch policy). GitHub creates a missing environment without protection when a workflow names it.
4. Apply the sign-in changes in the `Kilo-Org/bouncer` root `infra/gcp-private/wif_providers.tf`, keeping the condition text identical:
   - `github-actions-drift`: add this repository with workflow `infra-self-serve-apply.yml` on `refs/heads/main`, event `workflow_dispatch`, environment `production`. Existing scheduled runs of `infra-apply.yml` stay schedule-only. This lets the `plan` job list requests. The read-only account cannot write the first empty state, so run `infra-apply.yml` with root `infra/self-serve` and mode `plan` once first; that uses the existing writing account and creates the empty state.
   - `github-actions`: add this repository with workflow `infra-self-serve-apply.yml` on `refs/heads/main`, event `workflow_dispatch`, environment `production-infra-apply`. Keep the `workflow_dispatch` requirement on every clause, so a scheduled run can never reach the writing account. Read the environment back after applying: it must still have the four settings of step 3.
5. Test with one empty KV namespace (`infra/self-serve/resources.auto.tfvars.json`), approve the `production-infra-apply` run, and verify the namespace in Cloudflare. Then remove it by hand: delete the namespace in Cloudflare, merge a PR that removes the request entry, and run `infra-apply.yml` with root `infra/self-serve` and mode `apply`. That run finds the namespace gone and drops it from the state. Nobody needs direct access to the state. The additions-only check of that PR is red by design. It is not a required check, so the PR merges in the normal way after a code owner review. Do not print a provider value in a public log.

To switch creation off, remove the `production-infra-apply` clause from the `github-actions` condition (step 4); keep the environment and existing resources.

## Provider map: who manages what

Schema, tables and row-level security stay in Drizzle migrations, secret values in Infisical, and non-secret variables in `config/env/`.

| Provider | Managed in | Not managed there |
|---|---|---|
| Cloudflare: D1, R2, KV, Queues, Hyperdrive, zones, Access apps and the Bench Access policies | `infra/` | Worker code, bindings and custom domains (`services/*/wrangler.jsonc`); R2 lifecycle rules and CORS; Vectorize, Pipelines, Email Routing and Secrets Store |
| Cloudflare: resources that an engineer requests | `infra/self-serve/` | Changes and deletes of existing resources |
| Cloudflare: other zones, DNS records, zone settings, rulesets and other Access policies | `Kilo-Org/bouncer`, `infra/cloudflare-private/` and `infra/` | Turnstile widgets and account Logpush jobs: the provider would store their secrets in the state. DNS of `kilo.ai` and `kilocode.ai` is not hosted at Cloudflare. |
| Vercel: projects, domains, crons, team settings | `infra/vercel/` | See [Vercel root](#vercel-root-infravercel) |
| GitHub: settings, rulesets and environments of `cloud`, `bouncer`, `byok_lambda` and `kilo-workflow` | `Kilo-Org/bouncer`, `infra/github/` | Other repositories, organization settings, and fields that the read-only app cannot read |
| GCP project `kilocode`: APIs, service accounts, Workload Identity pools, KMS, state buckets | `infra/gcp/` | Service account keys: never put one in the state; use Workload Identity for a new sign-in |
| GCP project `kilocode`: project access, Workload Identity providers, network, virtual machines, schedulers, build buckets | `Kilo-Org/bouncer`, `infra/gcp-private/` | Google OAuth clients |
| GCP projects `kilo-app-expo` (Play Console, Play notifications) and `kilo-app-integrity` | `Kilo-Org/bouncer`, `infra/gcp-private/` | - |
| GCP: factory services, jobs and runners | Pulumi in `Kilo-Org/kilo-workflow` | - |
| AWS: BYOK | `Kilo-Org/byok_lambda`, `infra/` | - |
| AWS: release account for customer deployments, and GitHub egress CI account | CloudFormation: `services/cloud-agent-next/deploy/aws/template.release-account.json` and `services/github-egress/deploy/aws/template.ci-bootstrap.json` | - |
| Supabase project settings, Axiom, Infisical structure, Stripe webhook endpoints | `Kilo-Org/bouncer`, `infra/{supabase,axiom,infisical,stripe}/` | Stripe catalog and prices; notifiers and API tokens |
| PostHog, Sentry, Upstash, Stytch | Nothing, by decision of the owner | - |
| Expo/EAS, Mailgun, WorkOS, app stores, chat and support tools, model providers | Nothing | - |
