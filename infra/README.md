# OpenTofu Infrastructure (`infra/`)

Declarative infrastructure-as-code for Kilo-Org/cloud platform resources using [OpenTofu](https://opentofu.org/).

## Safety Invariants

1. **No production deletions:** Every stateful resource (`cloudflare_d1_database`, `cloudflare_r2_bucket`, `vercel_project`, etc.) must include `lifecycle { prevent_destroy = true }`.
2. **CI no-destroy plan gate:** `infra/scripts/check-plan-no-destroy.mjs` inspects `tofu show -json tfplan` and fails closed on any `delete` action, including replacements (`["delete", "create"]` or `["create", "delete"]`).
3. **CODEOWNERS + protected `main`:** `/infra/` is owned by `@Kilo-Org/cloud-codeowners`. `infra-apply.yml` runs only on `Kilo-Org/cloud` `refs/heads/main`.
4. **Remote state:** Private, versioned GCS bucket `gs://kilo-cloud-opentofu-state` (`US-CENTRAL1`, uniform bucket-level access, public access prevented), authenticated via keyless GCP Workload Identity Federation (`opentofu-cloud-iac@kilocode.iam.gserviceaccount.com`).
5. **Masked plan/apply output:** `infra/scripts/plan-report.mjs` captures `tofu init`, `tofu plan`, `tofu show` and `tofu apply` output in private `$RUNNER_TEMP` files removed at the end; raw output and values never print.
   It prints `clean`, `drift` or `unchecked`, action counts, changed attribute names, and sanitized addresses; failures print only stage, strict-shape status/permission/address, and the real exit code.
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

The root declares five projects with their crons, deployment retention, rolling releases, analytics and domains, plus the team settings and Blob stores. `infra-apply.yml` signs in without a stored key: it exchanges the job's GitHub OIDC token through one Vercel OIDC policy.

These settings stay outside this public repository, whatever their live value:

|Setting|Reason|
|---|---|
|Environment variables, Blob store connections|`config/env/*.yaml` owns env vars; a Blob connection creates them|
|Firewall config and bypasses|`packages/web-shared/src/lib/vercel-firewall-rules.json` owns the rate-limit rules; the provider writes the whole config at once, including IP addresses|
|Project access settings: Vercel Authentication, Passport, password protection, trusted IPs, trusted sources, `OPTIONS` allowlist|Access rules are not public; every project ignores the same fields, so a plan neither changes nor reports them|
|Team default for deployment protection|Access rules are not public; the root ignores the field, so a plan neither changes nor reports it|
|Protection bypasses|Secrets|
|Log drains|Endpoints and headers are not public|
|Static IPs|Egress addresses are not public|

## Daily drift detection

Every day at 06:00 UTC, `infra-apply.yml` runs a plan-only schedule for each root in its one-line `INFRA_DRIFT_ROOTS` list (currently `infra/gcp`). `infra/vercel` joins after a manual plan on main proves the token exchange and the policy owner confirms the `schedule` event; `infra` (Cloudflare) stays out until its scheduled STS token exists. Add a root there only after it has a proven no-change plan and a scheduled token.

The drift job signs in to GCP Workload Identity for state; when `infra/vercel` is listed it also exchanges a Vercel token only for that root, and only the plan step receives that token. Each root writes a masked `plan-report.mjs` report and ends in exactly one state: `clean`, `drift` or `unchecked`. Scheduled plans pass `--hash-attributes`, so a public report carries a short hash of changed attribute names instead of the names; manual plans print the names as before. The public attribute hash only detects a change and does not hide the attribute names, which are guessable from provider schemas. A missing report counts as `unchecked`, and one failing root never stops the next. The uploaded report artifact includes the workflow run attempt, so a re-run cannot reuse an earlier attempt's report. Manual plan dispatches are keyed by mode and run with `-lock=false`, so they cannot block or cancel an apply; an apply's own plan keeps the state lock.

A separate `notify` job has no cloud credentials, only `contents: read` and `actions: read`. It posts one Slack message to the repository secret `DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL` when the combined fingerprint changes, or every Monday as a reminder. An unchecked root is never deduplicated: it posts on every scheduled run until it is checked again, and one message can carry an unchecked root beside unchanged drift. Slack text puts every root state and the run link first, then the changes, and ends with `... and N more` within Slack's 40,000-character text limit. The fingerprint covers roots, states, stages, addresses, actions, a hash of sorted attribute names, and sorted failure errors; the attribute hash never appears in Slack, and all-clean results share one constant fingerprint so adding a root while clean posts nothing. Report artifacts hold only masked reports; the stored artifact holds only the fingerprint. Only completed scheduled runs on `main` are searched for the previous fingerprint, so pull requests, forks and manual runs cannot influence it.

## Kilo-Org/cloud Infrastructure-to-OpenTofu Provider Map

Cross-matched against `config/env/targets.yaml`, `config/env/*.yaml`, `ENVIRONMENT.md`, and `services/*/wrangler.jsonc`:

|Platform|Provider `source`|Tier|Manage in OpenTofu|Keep outside OpenTofu|
|---|---|---|---|---|
|**Cloudflare** (35+ Workers, D1, R2, KV, Queues, DO, Hyperdrive, Vectorize, Pipelines, Turnstile, Logpush)|`cloudflare/cloudflare`|Partner (v5)|D1, R2, KV, Queues, Hyperdrive, DNS/Zones, Logpush, Access, Turnstile, Pipelines|Worker scripts/bindings (`wrangler.jsonc`), secrets (Infisical/STS), vars (`workers.yaml`)|
|**Vercel** (`kilocode-app`, `kilocode-ai-gateway`, `kilocode-ai-gateway-secure-proxy`, Firewall, Blob)|`vercel/vercel`|Partner|Projects, custom domains, team settings, Blob stores|Env vars (`config/env/vercel.yaml`), secrets (Infisical/STS), and the settings listed in "Vercel root"|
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
