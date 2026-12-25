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
   Guards run directly on the saved plan; `infra-plan.yml` keeps normal `tofu init`/`tofu validate` output for PR contributors.
6. **Provider tokens stay in plan and apply:** `infra-apply.yml` passes a provider token to its plan and apply steps only, and `plan-report.mjs` removes it from `tofu init` and `tofu show`.
7. **Daily drift detection is read-only:** the scheduled `infra-apply.yml` run plans each root in `INFRA_DRIFT_ROOTS` with `-lock=false`, never applies, and never writes state. It reports drift without changing any provider or state.

## Ownership Boundaries (Single Source of Truth)

|Layer|Owner|Excluded from OpenTofu|
|---|---|---|
|Secrets|Infisical Cloud EU + STS (`services/sts/policy/*.yaml`)|Never put secret values or `*_secret` resources in OpenTofu state|
|Non-secret env vars|`config/env/*.yaml` + `.github/workflows/reconcile-env-vars.yml`|Never manage `vercel_project_environment_variable` or `github_actions_variable` here|
|Database schema & RLS|Drizzle migrations (`packages/db/src/migrations/`)|Never manage tables, schemas, or RLS in OpenTofu|
|Worker deploys & bindings|`services/*/wrangler.jsonc` + `.github/workflows/deploy-workers.yml`|OpenTofu owns backing resources (D1, R2, KV, Queues, Hyperdrive), not Worker script uploads|

## Vercel root (`infra/vercel`)

The root declares five projects with their crons, rolling releases, analytics and domains, plus the team settings. `infra-apply.yml` signs in without a stored key: it exchanges the job's GitHub OIDC token through one Vercel OIDC policy.

These settings stay outside this public repository, whatever their live value:

|Setting|Reason|
|---|---|
|Environment variables, Blob store connections|`config/env/*.yaml` owns env vars; a Blob connection creates them|
|Firewall config and bypasses|`packages/web-shared/src/lib/vercel-firewall-rules.json` owns the rate-limit rules; the provider writes the whole config at once, including IP addresses|
|Project access settings: Vercel Authentication, Passport, password protection, trusted IPs, trusted sources, `OPTIONS` allowlist|Access rules are not public; every project ignores the same fields, so a plan neither changes nor reports them|
|Team default for deployment protection|Access rules are not public; the root ignores the field, so a plan neither changes nor reports it|
|Protection bypasses|Secrets|
|Log drains|Endpoints and headers are not public|
|Deployment retention|Reading this setting fails with the token of the sign-in policy; the cause is not known yet|
|Remote cache switch of the team|The sign-in used here does not see this setting, so a plan would try to turn it on although it is on|
|Blob stores|Vercel offers no read-only Blob permission for the token, and the sign-in used here gets a 403 for store settings|
|Static IPs|Egress addresses are not public|

## Daily drift detection

Every day at 06:00 UTC, `infra-apply.yml` runs a plan-only schedule for each root in its `INFRA_DRIFT_ROOTS` list (currently `infra/gcp` and `infra/vercel`). `infra` (Cloudflare) stays out until its scheduled STS token exists. Add a root there only after it has a proven no-change plan and a scheduled token.

The drift job signs in to GCP Workload Identity for state; when `infra/vercel` is listed it also exchanges a Vercel token only for that root, and only the plan step receives it. Each root runs `plan-report.mjs` into a private report printed to the job log, so the run log carries the full masked report, and writes one line in the job output `summary`: root, state (`clean`, `drift` or `unchecked`) and counts (`-` when unchecked). A missing root line counts as `unchecked`, and one failing root never stops the next. Manual plan dispatches are keyed by mode and run with `-lock=false`, so they cannot block or cancel an apply; an apply's own plan keeps the state lock.

The schedule deliberately has no deduplication: while any root is not clean or the drift job did not succeed, the separate `notify` job posts one Slack message to the repository secret `DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL`; a clean run posts nothing. The message has the repo label, the workflow run link, and one line per configured root; it contains no addresses and no artifacts are uploaded or downloaded. The notify job has no cloud credentials and only `contents: read`, and sharing `drift-notify.mjs` across repos uses `--label` and `--webhook-env`; `byok_lambda` obtains its webhook through the shared `.github/actions/sts-bundle` action. Pull requests, forks and manual runs never post or read the summary.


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

**Creation is switched off.** A merged request creates nothing until the step in "Switch on" is done.

Engineer steps:

1. Open a PR that edits `infra/self-serve/resources.auto.tfvars.json` only. Additions only: CI rejects a removed or changed entry, an unknown top-level key, a duplicate JSON key, a wrong or missing field, a duplicate KV name, and a new entry whose name is already used by any existing resource in `infra/*.tf` (names must be unique across all resource types).
2. The `infra-plan.yml` validate job runs on pull requests, including forks, with no secrets or OIDC. Its self-serve steps compare the base and head file, list additions, run `tofu test` against a mocked Cloudflare provider, and write both results to the job summary.
3. Wait for review. `/infra/` is owned by `@Kilo-Org/cloud-codeowners`; protected `main` requires their approval.
4. After the merge, start `infra-self-serve-apply.yml` on `main`. A reviewer of the `production-infra-apply` environment approves the run. The run creates every merged request that does not exist yet.
5. Add the binding to the worker's `wrangler.jsonc` in a second PR, only after step 4 succeeds: D1 `d1_databases[].database_id`, KV `kv_namespaces[].id`, R2 `r2_buckets[].bucket_name`, or Queue `queues.producers[].queue` / `queues.consumers[].queue`. Read the D1 and KV IDs with `wrangler d1 list` and `wrangler kv namespace list`.

What a run does, in this order:

1. It plans the request file against the state (`cloud-self-serve/v1`) without a Cloudflare token.
2. `check-plan-create-only.mjs` stops the run unless each change is `no-op`, `read`, or `create` of a D1 database, R2 bucket, KV namespace or Queue. It refuses delete, replace, update, forget, import, move and every other type.
3. It gets a 15-minute token from the STS policy `ci-cloud-self-serve-create`.
4. It compares the SHA-256 of the saved plan with the digest of the checked plan, applies that saved plan, and revokes the token. OpenTofu also refuses the saved plan if the state changed after the plan.

Cloudflare has no create-only permission, so this token can also delete. These controls prevent that: the token goes only to this workflow file on protected `main` in the approved environment, only the apply step receives it, that step applies only the checked plan, and the token ends after the run. `prevent_destroy = true` on every resource also makes OpenTofu refuse to plan a deletion. No control at Cloudflare itself limits the token to creation.

### Switch on

Do these steps in order. Only the last one switches creation on.

1. Create the GitHub environment `production-infra-apply`: required reviewers, no self-review, no administrator bypass, deployment branch `main` only. Do this before `infra-self-serve-apply.yml` is on `main`: GitHub creates a missing environment without protection when a workflow names it.
2. Deploy the STS policy `ci-cloud-self-serve-create`, then merge the workflow.
3. **Switch:** allow the environment `production-infra-apply` with the workflow `infra-self-serve-apply.yml` in the attribute condition of the Google sign-in provider `opentofu-cloud-iac/github-actions`. Until then, each run stops at the Google sign-in step, before the plan and before any Cloudflare token exists.

To switch creation off, remove that clause from the condition. Resources that already exist stay.

## Kilo-Org/cloud Infrastructure-to-OpenTofu Provider Map

Cross-matched against `config/env/targets.yaml`, `config/env/*.yaml`, `ENVIRONMENT.md`, and `services/*/wrangler.jsonc`:

|Platform|Provider `source`|Tier|Manage in OpenTofu|Keep outside OpenTofu|
|---|---|---|---|---|
|**Cloudflare** (35+ Workers, D1, R2, KV, Queues, DO, Hyperdrive, Vectorize, Pipelines, Turnstile, Logpush)|`cloudflare/cloudflare`|Partner (v5)|D1, R2, KV, Queues, Hyperdrive, DNS/Zones, Logpush, Access, Turnstile, Pipelines|Worker scripts/bindings (`wrangler.jsonc`), secrets (Infisical/STS), vars (`workers.yaml`)|
|**Vercel** (`kilocode-app`, `kilocode-ai-gateway`, `kilocode-ai-gateway-secure-proxy`, Firewall, Blob)|`vercel/vercel`|Partner|Projects, custom domains, team settings|Env vars (`config/env/vercel.yaml`), secrets (Infisical/STS), and the settings listed in "Vercel root"|
|**GitHub** (`Kilo-Org/cloud`, BYOC environments, OIDC trust)|`integrations/github`|Partner|Repo settings, branch rulesets, environment protection rules, org/team membership, Actions permissions|Actions vars (`config/env/github.yaml`), secrets (Infisical), workflow YAML|
|**GCP** (`kilocode` project `1000529458754`: WIF pools, SAs, GCS state, Pub/Sub RTDN)|`hashicorp/google`|Official|WIF pools/providers, service accounts + IAM bindings, GCS buckets, Pub/Sub topics/subscriptions|SA keys (use WIF only), ephemeral dev VMs|
|**AWS (Kilo-owned)** (accounts `481448018896` BYOC release, `098250135336` egress CI bootstrap)|`hashicorp/aws`|Official|IAM roles/instance profiles, S3 release/staging buckets, KMS keys/grants, bake SG/subnet refs|Customer-delivered BYOC CloudFormation templates (shipped product)|
|**Supabase** (primary Postgres + US/EU replicas)|`supabase/supabase`|Beta (official)|Import-only project settings: pooler, PITR/backups, network restrictions|Schema, tables, RLS, migrations (Drizzle), credentials (Infisical/STS)|
|**Infisical EU** (project `kilo`)|`Infisical/infisical`|Official|Optional structure only (projects, environments, machine identities)|Secret values (never in tfstate)|
|**PostHog / Axiom / Sentry / Upstash / Stytch**|Official (`PostHog/posthog`, `axiomhq/axiom`, `upstash/upstash`, `stytchauth/stytch`) & Sentry-sponsored (`jianyuan/sentry`)|Official / Sponsored|Optional later: project/dataset/alert-rule/database settings|API keys/tokens (Infisical), product flags/insights, release uploads|
|**Stripe**|`stripe/stripe`|Partner (young v0.4.x)|Optional later: webhook endpoints|Catalog/pricing (dashboard + `vercel.yaml`), keys (Infisical)|
|**Expo/EAS, Mailgun, WorkOS**|Unofficial community only|Unofficial|None recommended (manage Mailgun DNS in Cloudflare)|EAS env (`eas.yaml`), keys (Infisical)|
|**Customer.io, Iterable, Pylon, Churnkey, Blacksmith, Apple/Play Console, Slack, Discord, Milvus**|No official provider|—|None|Keys (Infisical), OAuth IDs (`config/env/`)|

### Recommended Adoption Phases

1. **Phase 1 (this setup):** Cloudflare (`cloudflare/cloudflare` v5) + Vercel (`vercel/vercel`) — start with `pages-auth`, `pages-usage`, `pages-assets` imported with `prevent_destroy = true`.
2. **Phase 2:** GitHub governance (`integrations/github`) — rulesets, repo settings, environment protection rules.
3. **Phase 3:** Identity/bootstrap plane (`hashicorp/google` + `hashicorp/aws`) — import GCP WIF pools/SAs and Kilo-owned AWS BYOC/egress bootstrap roles, S3 buckets, and KMS keys.
4. **Phase 4:** Supabase project-level settings (`supabase/supabase`, import-only) — pooler, PITR, network restrictions (Drizzle keeps schema).
