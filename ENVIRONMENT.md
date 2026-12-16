# Environment Variables

This document lists all environment variables used in the Kilo Code cloud monorepo.

## Core / System

- `NODE_ENV` - Node environment (`development`, `production`, `test`); used by virtually every package. [SERVER]
- `CI` - Set to `true` in CI environments; detected by Next.js, Playwright, Vitest, and various tooling to alter behavior (non-interactive, skip prompts, etc.). [SERVER]
- `PORT` - Port for local dev servers. Next.js defaults to 3000; used by `packages/web-shared/src/lib/constants.ts` and various test servers. [SERVER]
- `HOME` - User home directory; used by child processes spawned by services (OpenClaw resolves `~/.openclaw`, Expo devcert for mkcert certs). [SYSTEM]
- `PATH` - System executable search path; modified by tooling (OpenClaw, tsx, etc.) to locate CLIs. [SYSTEM]
- `TMUX` - Set when running inside a tmux session; used by `dev/local/tmux.ts` to detect tmux environment. [SYSTEM]
- `GITHUB_ACTIONS` - Set to `true` by GitHub Actions CI; detected by tooling (Rye log groups, Playwright, Vitest) to enable GitHub Actions-specific output/reporting. [SERVER]
- `NEXT_RUNTIME` - Set by Next.js to `'node'`, `'edge'`, or `'browser'`; used in `apps/web/src/instrumentation.ts` and `apps/ai-gateway/src/instrumentation.ts` to select appropriate Sentry instrumentation. [SERVER]
- `DOTENV_CONFIG_QUIET` - Set by dotenv to suppress load output; set to `'true'` in `dev/seed/lib/preflight.ts:9` during seeding. [SERVER]

## App (apps/web)

STS-backed secrets live in Infisical under the service's workload folder and are read through STS only when the target environment grants the name, the runtime enrolls it, and the reader uses STS; a credential that has not been migrated stays in its existing source. Non-secret configuration may still be set on the `kilocode-app` and `kilocode-ai-gateway` Vercel projects. See [DEVELOPMENT.md](DEVELOPMENT.md#b-add-or-rotate-a-production-secret).

### Personal access tokens and organization bot keys

- Web always issues and manages personal access tokens and organization bot keys through UTS for a signed-in UTS browser session; there is no legacy issuer. The organization member token route is unchanged.

Before enabling issuance, qualify the UTS browser sign-in and the matching inference credential reader, including revocation. When stopping issuance after activation, leave the reader and `manage` mode available for existing credentials.

### Web browser session cohort

What counts as a local Web deployment differs by subsystem, and no single local-mode verdict covers all three. The UTS browser-session classifier (`utsBrowserSessionServingEnvironment` in `packages/web-shared/src/lib/uts-bff/browser-session-config.ts`) accepts a process outside Vercel (`VERCEL` unset) whose labels are each unset or explicitly `development`, so explicit development labels still count as local there. The STS classifier (`stsEnvironmentOfRuntime` in `packages/web-shared/src/lib/sts-deployment.ts`) counts as local only a process with every Vercel marker absent (`VERCEL`, `VERCEL_ENV` and `VERCEL_TARGET_ENV` all unset); explicit `development` labels alone do not make it local. The account-import drain (`utsAccountImportDrain` in `packages/web-shared/src/lib/uts-bff/account-import-config.ts`) also checks the runtime mode: outside confirmed Vercel production it runs only with `NODE_ENV=development` and Web account copy enabled.

- `UTS_BROWSER_COHORT_KEY` - Web-only STS secret. Accepts a single key or a JSON object with `active` and optional `previous` keys. New cohort signatures use `active`, and browser retirement receipts are sealed under a key derived from `active` and opened with either configured key. Verification accepts either key. An assignment verified with `previous` is renewed with `active` without changing its cohort. Make both keys available to readers before promoting the new key, and keep the outgoing key until its launches, assignments, and retirement receipts have been renewed, completed, or expired. Rotating `NEXTAUTH_SECRET` does not affect those receipts. [SECRET]

### Legacy device sign-in retirement

- `RETIRE_LEGACY_DEVICE_ISSUANCE` - Unset and an open database barrier keep legacy device sign-in available. First deploy barrier-aware Web everywhere that handles legacy device approvals, then verify the replacement UTS sign-ins and credential readers. Activate using a separate reviewed migration through normal deployment CI to set `legacy_device_auth_issuance.retired` to `true` for row `1`; its commit is the approval cutoff. Confirm the row is retired with a read-only check, then set this variable to `on` and deploy. New legacy device codes, approvals, native sign-in, refresh, and exchange then return HTTP 410. Existing codes can still be checked or canceled; codes approved before the cutoff can be redeemed once until their original expiration. Existing legacy access tokens remain accepted by their API readers under the same rules. To roll back, reopen the barrier through a reviewed CI migration before unsetting this variable and redeploying. Do not roll back to a deployment that lacks the approval barrier while retirement is in effect. [SERVER]

### Personal Session Ingest

In confirmed production Web sends the `session-ingest:session-rename.notify` service bearer beside the UTS browser bearer. The receiver requires both proofs and advertises the scoped arm only when its STS verifier is configured. Verify the current scoped UTS browser session, the issuer’s Session Ingest resource, and the receiver’s UTS feed and acceptance. `SESSION_INGEST_WORKER_URL` must equal the registered Session Ingest origin. An eligible request fails rather than falling back if the selected session, issuer, or receiver cannot serve it. Organization sessions, bearer clients, and in-process callers keep their existing credentials. The receiver relays a personal rename only while the notification title equals the title committed in SQL and the session is the caller’s own personal row.

### UTS account import

- `UTS_ACCOUNT_IMPORT_SCRUB` - Set to `on` before enabling the first producer. Keep it on through pauses and rollbacks while import rows can still contain Web account IDs. Unset disables the import cleanup on account deletion and refuses live Web import work. See the [UTS import runbook](docs/uts-account-import.md). [SERVER]

### Admin MFA step-up

Passkey step-up is always enforced in a confirmed Vercel production deployment on admin tRPC procedures, `adminOnly` REST routes, admin pages, and staff actions inside endpoints that also serve ordinary users (such as acting on an organization without a membership). Previews, staging and local development leave step-up off so local admin browsing and tests do not require a passkey. Every staff action re-reads the current admin role and block state, requires a browser session (an API token or other bearer credential never gets staff authority), and checks `ADMIN_ALLOWED_NETWORKS`. The support-access writes `admin.supportAccess.request`, `approve` and `emergencyIssue` require a fresh proof bound to their organization whenever step-up is enforced, and fail closed without it. The bootstrap requests `stepUp.getStatus` and `POST /api/auth/step-up` (passkey options and verify) need no earlier proof, but still check the role, network and session. Ordinary user and organization-member permissions do not change. [SERVER]

### Admin network allowlist

- `ADMIN_ALLOWED_NETWORKS` - Comma-separated IPv4/IPv6 addresses and CIDR ranges allowed to reach admin surfaces (`/admin`, `/admin/api`, admin tRPC procedures, `adminOnly` REST routes, admin step-up) and to use staff authority inside endpoints that also serve ordinary users; ordinary requests to those endpoints are not checked. One invalid entry, or a range with host bits set (`192.0.2.10/24`), rejects the whole value. An IPv4 client matches IPv4 entries only and an IPv6 client IPv6 entries only; an IPv4-mapped entry or client address (`::ffff:192.0.2.1`) counts as IPv4, so an IPv6 range such as `::/0` never admits IPv4 clients. The check is skipped only in a local runtime (`VERCEL` unset, `VERCEL_ENV` unset or `development`, and `NODE_ENV` not `production`: local dev, tests, scripts); everywhere else it is enforced, with the client address taken only from the first hop of `x-vercel-forwarded-for` (missing means refused), and an unset, empty or invalid value refuses every admin request (fail closed). An enforcing runtime outside Vercel (`VERCEL` unset) refuses every admin request, because nothing there overwrites a client-sent `x-vercel-forwarded-for`, and reports it once as an error. The build check before `next build` runs only when `VERCEL` is set and `VERCEL_ENV` is `production` or `preview` (which includes staging); CI sets `VERCEL_ENV=production` without `VERCEL`, so CI builds skip it. When it runs, the build fails if the value is unset, empty or invalid; the message names entry positions only. No credential is exempt: every admin route, including `GET /api/private/users`, checks the network for every credential. A range broader than /8 (IPv4) or /32 (IPv6) is reported once per process as an error, without echoing the entries. The value is parsed once per process and a Vercel env change needs a redeploy, so the break-glass value `0.0.0.0/0,::/0` takes effect only after a redeploy and is reported as an error while set; the instant lever for the edge layer is disabling the firewall rule. The real list lives on the Confluence page "IP Address Permit List / Allow List"; never commit it. Set it per environment (Production, Preview, staging) before deploying. `pnpm --filter web -s script src/scripts/admin-network-firewall-rule.ts` prints the matching Vercel Firewall rule for `vercel firewall rules add --json`. That rule matches only `/admin` paths (including `/admin/api`) and the admin-only tRPC names in `ADMIN_ONLY_TRPC_NAMESPACES` and `ADMIN_ONLY_TRPC_PROCEDURES`; endpoints that also serve ordinary users stay out of it so it cannot refuse their batched calls, and the in-app check covers their staff authority. Whenever the admin-only procedure list changes, regenerate the firewall rule with that script and republish it. [SERVER]

### Code review health monitor

`CODE_REVIEW_HEALTH_SECRET` is a dedicated server-only monitor credential. `[SECRET]`
The monitor must send `Authorization: Bearer <configured value>`. An unset or empty
value disables access. Each running instance shares its cached health response
across authorized callers for 60 seconds; simultaneous refreshes share one evaluation.

Apply `packages/db/src/migrations/0307_review_window_index.sql` before deploying
the application.
For initial deployment or rotation, the owner adds a newly generated
`CODE_REVIEW_HEALTH_SECRET` in Infisical under `/workloads/web` (else `/shared`), grants the `web` STS workload read, and
coordinates the application deployment with the external monitor's header update.
Verify the monitor after the deployment and header update. Only one configured
secret is accepted; deployment and monitor configuration must agree.
Keep credentials out of tracked defaults. For local monitor development, generate
a separate value with `openssl rand -base64 32` and set it in the local environment;
ordinary local startup does not require this credential.

Production also accepts a scoped `web:code-reviews-health.read` token from the `web-health-check`
Worker (`services/web-health-check`), which probes this endpoint every minute. The legacy bearer
stays accepted in production until that Worker's alerts are verified and the external monitor is
disabled; `CODE_REVIEW_HEALTH_RECEIVER_AUTH` selects the arm outside production only (unset, empty
or `legacy` keeps the bearer, `dual` also accepts the token, `sts` accepts only the token).

### Cloud agent dispatch health monitor

Vercel production requires a `web:dispatch-health.read` STS token from the `web-health-check`
Worker. The endpoint never reads the shared secret in production.

Outside production, `CLOUD_AGENT_DISPATCH_HEALTH_SECRET` is the server-only credential for
`GET /api/cloud-agent/dispatch-health`. [SECRET] Send it as `Authorization: Bearer <configured value>`.
An unset or empty value disables access. For local monitor development, generate a separate value
with `openssl rand -base64 32`; ordinary local startup does not require this credential.

### Model health monitor

`MODELS_HEALTH_SECRET` is a dedicated server-only credential for the non-production legacy arm of `GET /api/models/up`. `[SECRET]`
The caller must send `Authorization: Bearer <configured value>`; an unset or empty value
answers `401` with `{ "healthy": false }`, and the endpoint accepts no other credential,
including request parameters. Every response carries `Cache-Control: no-store`.
Vercel production pins the route to STS: it requires a scoped `web:models-health.read` token
from the `models-health-check` workload and never reads `MODELS_HEALTH_SECRET`.
Outside production, the route accepts either credential.

For initial deployment or rotation of the non-production arm, the owner sets a newly generated
`MODELS_HEALTH_SECRET` as that deployment's environment value and coordinates the application
deployment with the external monitor's header update. Order the cutover so no
poll lands on an unroutable credential: set the secret first, then add the `Authorization:
Bearer` header to the external monitor, then deploy the application. Verify the monitor after
the deployment and header update. Only one configured secret is accepted; deployment and
monitor configuration must agree. Production rotates the `models-health-check` STS grant
instead: its monitor presents that scoped token, and neither Web production nor its STS policy
reads or grants the shared secret.

Keep the credential out of tracked defaults. For local monitor development, generate a
separate value with `openssl rand -base64 32` and set it in the local environment; ordinary
local startup does not require this credential.

### Uptime probe

`UPTIME_PROBE_SECRET` is a dedicated server-only credential for `GET /api/up`. `[SECRET]`
The caller must send `Authorization: Bearer <configured value>`; an unset or empty value
answers `401` with `{ "database": false, "recentAIActivity": false }`, and the endpoint
accepts no other credential, including request parameters. Every response, including the
`401`, carries `Cache-Control: no-store`. Each running instance shares one evaluation of
the probe across authorized callers for 60 seconds, and simultaneous requests share one
evaluation, so the endpoint performs at most one database read per instance per minute
whatever the caller's request rate.

Order the cutover so no poll lands on an unauthenticated endpoint: first add a newly generated
`UPTIME_PROBE_SECRET` in Infisical under `/workloads/web` (else `/shared`) and grant the `web` STS workload read, then add the
`Authorization: Bearer` header to the external monitor, then deploy the application. Verify
the monitor after the deployment. Only one configured secret is accepted; deployment and
monitor configuration must agree.

Keep the credential out of tracked defaults. For local probing, generate a separate value
with `openssl rand -base64 32` and set it in the local environment; ordinary local startup
does not require this credential.

Production also accepts a scoped `web:uptime.read` token from the `web-health-check` Worker,
which probes this endpoint every minute. The legacy bearer stays accepted in production until that
Worker's alerts are verified and the external monitor is disabled; `UPTIME_PROBE_RECEIVER_AUTH`
selects the arm outside production only (unset, empty or `legacy` keeps the bearer, `dual` also
accepts the token, `sts` accepts only the token).

### Configuration & Constant URLs

- `APP_URL_OVERRIDE` - Optional base application URL override in any environment; used in `packages/web-shared/src/lib/constants.ts` and `next.config.mjs`. When unset, Vercel production uses `https://app.kilo.ai`, and local development uses `PORT`. [SERVER]
- `AI_GATEWAY_URL` - Optional origin of the `apps/ai-gateway` app that `apps/web` rewrites its AI gateway routes to; read at build time in `apps/web/ai-gateway-rewrites.mjs`. When unset, Vercel's `production` target uses `https://ai-gateway.kilo.ai`, other Vercel targets fail the build, and outside Vercel it defaults to `http://localhost:<3010 + KILO_PORT_OFFSET>`. `apps/web` has no gateway routes of its own. `pnpm dev:start` sets it to the local ai-gateway app. [SERVER]
- `KILOCLAW_INSTANCE_URL_TEMPLATE` - URL template for per-instance KiloClaw hosts, containing `{label}`; used in `packages/web-shared/src/lib/config.server.ts`. `legacy` (any case) turns per-instance hosts off everywhere. In the production Vercel deployment (`VERCEL_ENV` and `VERCEL_TARGET_ENV` both `production`) unset means `https://{label}.kiloclaw.ai`. Anywhere else only an explicit `http(s)` template off the production KiloClaw hosts (`kiloclaw.ai`, `*.kiloclaw.ai`, `claw.kilosessions.ai`, `claw.kilo.ai`) is used; unset or refused keeps every instance on the legacy host (see `KILOCLAW_API_URL`). Local development: `http://{label}.kiloclaw.localhost:8795` (`apps/web/.env.development.local.example`). [SERVER]
- `NEXTAUTH_URL` - Base URL for NextAuth.js; used across many auth-related files. [SERVER]
- `NEXTAUTH_SECRET` - Secret key for NextAuth.js session encryption and five-minute, audience-bound user assertions verified by internal Workers such as user data export. `[SECRET]`
- `SESSION_SYNC_SECRET` - Signs short-lived grants for the native session sync service. Keep it separate from user credentials and `NEXTAUTH_SECRET`. `[SECRET]`
- `ORG_LOCAL_SESSION_SYNC_POLICY_ENABLED` - Show the organization local v2 session sync setting and allow owners and admins to edit it. Defaults to on for the production Vercel target and off elsewhere. Set `true` to opt in locally or `false` to hide the control and block edits without lifting stored denials. [SERVER]
- `PAGES_MEMBER_SEARCH_ENABLED` - On by default so Pages deployments can search organization members by name; set to exact `false` to turn it off (the exchange advertises no `member_search` in `directory.capabilities` and mints no `member_search_proof`, and `/api/pages-auth/organization-members` answers 404). Relies on the `kilocode-app` Vercel Firewall rules `pages-member-search-searcher` and `pages-member-search-deployment`, each over a 60 second window; without them every search answers 503. Set on the `kilocode-app` project on Vercel; changes take effect on redeploy. [SERVER]
- `DEBUG_SHOW_DEV_UI` - Enables dev-only UI elements (debug panels, admin buttons); checked in `packages/web-shared/src/lib/constants.ts` and `apps/web/src/app/(app)/profile/page.tsx`. [SERVER]
- `TRPC_TIMING_LOGGING` - Enables tRPC timing logs in development; checked in `packages/web-shared/src/lib/trpc/init.ts`. [SERVER]
- `TRPC_TIMING_SAMPLE_RATE` - Sample rate (`0`-`1`) for non-mobile request timing lines; mobile clients are always logged. Defaults to `0.01` when unset or malformed; read in `packages/web-shared/src/lib/observability/request-timing.ts`. [SERVER]
- `USAGE_RECORD_COMPLETION_SAMPLE_RATE` - Production success sample rate (`0`-`1`) for shared gateway/HTTP writer `usage_record_completion` logs; defaults to `1` (100%) when unset, blank, malformed or out of range. `0` disables recorded/duplicate completion logs; `1` logs every success. Not-recorded/errors and nonproduction completions always log. Set consistently on gateway and HTTP writer apps and redeploy to change it; read in `packages/web-shared/src/lib/ai-gateway/usage-record-diagnostics.ts`. [SERVER]
- `JEST_MAX_WORKERS` - Limits max worker threads for Jest; read in `apps/web/jest.config.ts`. [SERVER]
- `JEST_SILENT` - When `false`, shows verbose Jest output; read in `apps/web/jest.config.ts` and `apps/web/.env.test`. [SERVER]
- `JEST_WORKER_ID` - Set by Jest to identify the current worker thread; used by db connection pooling and libraries to handle worker-specific state. [SERVER]
- `IS_SCRIPT` - Set to `'true'` by `apps/web/src/scripts/index.ts` to indicate a script-mode run (bypasses web server logic). Used by Drizzle in `packages/db/src/database-url.ts`. [SERVER]
- `SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START` - Earliest ISO timestamp from which Security Agent Audit Report event coverage is reliable. [SERVER]

### Analytics & Monitoring

- `NEXT_PUBLIC_POSTHOG_KEY` - PostHog public project key for client analytics and server feature evaluation. Configure the same project for the web app and AI gateway. The web app has a tracked public default in `apps/web/.env`; verify runtime configuration in both deployments before rollout. [PUBLIC]
- `NEXT_PUBLIC_POSTHOG_DEBUG` - Enables PostHog debug logging; checked in `apps/web/src/components/PostHogProvider.tsx` and `apps/web/src/lib/stytch.ts`. [PUBLIC]
- `POSTHOG_PERSONAL_API_KEY` - PostHog personal API key used by user-deletion PostHog cleanup. `[SECRET]`
- `POSTHOG_ENVIRONMENT_ID` - PostHog project/environment ID used by user-deletion PostHog cleanup. [SERVER]
- `POSTHOG_HOST` - Optional PostHog API host override for user-deletion cleanup; defaults to `https://us.posthog.com`. [SERVER]
- `PYLON_API_KEY` - Pylon REST API key used by user-deletion contact and reply cleanup. `[SECRET]`
- `PYLON_HOST` - Optional Pylon API host override for local user-deletion cleanup; defaults to `https://api.usepylon.com`. [SERVER]
- `PYLON_FINAL_EMAIL_AUTHOR_USER_ID` - Optional Pylon staff user id used to match an already-posted deletion reply. [SERVER]
- `CUSTOMERIO_TRACK_BASE` - Optional Customer.io Track API base override for local user-deletion cleanup; defaults to `https://track.customer.io`. [SERVER]
- `ITERABLE_API_KEY` - Iterable API key used by user-deletion GDPR forget requests (`POST /api/users/forget`). `[SECRET]`
- `ITERABLE_API_BASE` - Optional Iterable API origin override for user-deletion GDPR forget requests. Defaults to `https://api.iterable.com` (the US project). Set `https://api.eu.iterable.com` for the EU project. Only these two origins are accepted, on the default HTTPS port. `http://127.0.0.1` or `http://localhost` is accepted outside production for the local deletion-provider mock. [SERVER]
- `SUBSTACK_PUBLICATION_URL` - Substack publication origin used by user-deletion subscriber cleanup; defaults to `https://blog.kilo.ai`. Must be `blog.kilo.ai` or a `*.substack.com` host. The Substack admin search URL is hardcoded to `https://kilocode.substack.com/publish/subscribers`, not this publication. [SERVER]
- `SENTRY_ORG` - Sentry organization slug for source map uploads; used in `apps/web/next.config.mjs` and `apps/ai-gateway/next.config.mjs`. `[SECRET]`
- `SENTRY_PROJECT` - Sentry project slug for source map uploads; used in `apps/web/next.config.mjs` and `apps/ai-gateway/next.config.mjs`. `[SECRET]`
- `SENTRY_AUTH_TOKEN` - Sentry auth token for source map uploads; used in `apps/web/next.config.mjs`, `apps/ai-gateway/next.config.mjs`, and Cloud Agent deployment CI. Cloud Agent uploads target `kilo-code/kilo-cloud-agent`; the token must never enter sandbox environments or image build arguments. `[SECRET]`
- `NEXT_PUBLIC_SENTRY_DSN` - Sentry DSN for server and Edge runtime error reporting; used in `apps/web/sentry.edge.config.ts` and `packages/web-shared/src/lib/observability/sentry-server.ts`. `[PUBLIC]`

### Marketing Tags

- `NEXT_PUBLIC_GTM_ID` - Google Tag Manager container ID; rendered in `apps/web/src/app/layout.tsx` and exposed via `apps/web/src/app/api/marketing-tags/gtm/route.ts`. [PUBLIC]
- `NEXT_PUBLIC_IMPACT_UTT_ID` - Impact.com UTT (Universal Tracking Token) ID; rendered in `apps/web/src/app/layout.tsx` and exposed via `apps/web/src/app/api/marketing-tags/impact/route.ts`. [PUBLIC]

### Vercel & Build Info

- `VERCEL_ENV` - Vercel environment (`development`, `preview`, `production`); used in `apps/web/next.config.mjs`, `packages/web-shared/src/lib/constants.ts`, and `apps/web/.env.test`. [SERVER]
- `VERCEL_TARGET_ENV` - Vercel system deployment environment (`development`, `preview`, `production`); used in `apps/web/ai-gateway-rewrites.mjs` to pick the AI gateway origin and in server runtime predicates to confirm Vercel production. [SERVER]
- `VERCEL_URL` - Auto-injected by Vercel; current deployment URL. Used in `apps/web/src/lib/buildInfo.ts`. [SERVER]
- `VERCEL_GIT_COMMIT_SHA` - Auto-injected by Vercel; Git commit SHA of the current deployment. Used in `apps/web/src/lib/buildInfo.ts`. [SERVER]
- `NEXT_PUBLIC_VERCEL_URL` - Client-exposed Vercel deployment URL from build info. [PUBLIC]
- `NEXT_PUBLIC_VERCEL_GIT_COMMIT_REF` - Client-exposed Git branch/ref from build info. [PUBLIC]
- `NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA` - Client-exposed Git commit SHA from build info. [PUBLIC]
- `NEXT_PUBLIC_VERCEL_GIT_REPO_OWNER` - Client-exposed Git repo owner from build info. [PUBLIC]
- `NEXT_PUBLIC_VERCEL_GIT_REPO_SLUG` - Client-exposed Git repo slug from build info. [PUBLIC]
- `GITHUB_SHA` - GitHub Actions commit SHA; used in `apps/web/src/lib/buildInfo.ts` during CI builds. [SERVER]

### Security & Auth

- `KILO_ORG_LOCK_ENABLED` - Default-off, server-side rollout switch for exclusive organization locks in Client Configuration. Set to exact `true` on the `kilocode-app` Vercel project only after Kilo CLI versions that enforce the lock are ready. Applies only to Enterprise organizations on the `org_permission_policy` allowlist. Turning it off hides the setting and stops returning active locks without deleting them. The v1 permission endpoint, plain `/api/profile`, and AI Gateway behavior are unchanged. [SERVER]
- `DEVICE_AUTH_POLL_SECRET_STORAGE` - `kilocode-app` only. Unset (or `dual_write`) preserves the old write format while all Web instances receive the new readers. Set to `hash_only` only after every serving Web deployment supports both formats; new requests then store only a digest and all clients keep the same sign-in flow. To roll back to a build without the new readers, unset the switch on a compatible build and wait 30 minutes after its promotion before rolling back. [SERVER]
- `LEGACY_GATEWAY_ORG_HEADER_POLICY` - `kilocode-ai-gateway` only. Unset, `allow`, or an unrecognized value preserves access and logs `legacy_gateway_org_header` without credential or organization identifiers. `reject_sso_orgs` refuses legacy bearers naming an organization that requires SSO or has a misconfigured SSO policy; an unavailable policy returns a retryable 503. `reject_all` refuses legacy bearers that name any organization in the request header. Legacy bearers without an organization header are unchanged. [SERVER]

- `NEXT_PUBLIC_TURNSTILE_SITE_KEY` - Cloudflare Turnstile public site key; used in `apps/web/src/components/auth/sign-in/TurnstileView.tsx`. [PUBLIC]
- `TURNSTILE_SECRET_KEY` - Cloudflare Turnstile secret key; used in test files. `[SECRET]`
- `EMAIL_SIGNUPS_ENABLED` - Set to exact `true` to allow new accounts via email (web magic link and mobile email code). Unset or any other value refuses them. Existing users keep email sign-in either way, and OAuth, passkey, and SSO sign-ups are unaffected. Jest's global setup (`apps/web/src/tests/setup/globalSetup.ts`) defaults it to `true`; keep it out of tracked dotenv files so each deployment sets its own value. Takes effect on redeploy. [SERVER]
- `NEXT_PUBLIC_STYTCH_PROJECT_ENV` - Stytch public project environment identifier; used in `apps/web/src/components/auth/StytchClient.tsx`. [PUBLIC]
- `NEXT_PUBLIC_STYTCH_PUBLIC_TOKEN` - Stytch public token for client SDKs; used in `apps/web/src/components/auth/StytchClient.tsx`. [PUBLIC]
- `STYTCH_PROJECT_ID` - Stytch project ID for server-side SDK calls (non-secret identifier; paired with `STYTCH_PROJECT_SECRET` in Infisical/STS). [SERVER]
- `STYTCH_PROJECT_SECRET` - Stytch project secret. `[SECRET]`
- `STYTCH_PUBLIC_TOKEN` - Stytch legacy public token alias used in some test fixtures. [PUBLIC]
- `INTERNAL_API_SECRET` - Shared secret for internal API calls between services; used in `apps/web/src/lib/kiloclaw/cli-runs.test.ts`, `kiloclaw-router.test.ts`, dev seed scripts, and other service routers. The shared Bouncer client never reads it (`BOUNCER_CLIENT_AUTH` below). `[SECRET]`
- Enrolled Vercel runtime secrets - `kilocode-app` and `kilocode-ai-gateway` read every name enrolled in `apps/web/src/production-secret-names.ts` or `apps/ai-gateway/src/instrumentation.ts` from the workload bundle on each read, with no environment fallback. Only the exact production target enrolls names; previews keep their environment values. Gateway production's enrolled names must all be available on its first request read. A denied, incomplete, or unavailable bundle never falls back to environment values and logs `sts_secret_read_failed` without secret names or values. For STS, `STS_URL` names `https://sts.kilo-sts.dev` in production and `http://localhost:8825` in local development. Vercel previews have no STS environment. A name the deployment does not enroll (previews, other targets) keeps its environment value. [SERVER]
  Web production also enrolls `CODE_REVIEW_HEALTH_SECRET` and `UPTIME_PROBE_SECRET` for its health endpoints. `MODELS_HEALTH_SECRET` is neither enrolled nor granted: production pins `GET /api/models/up` to STS. Previews keep each health endpoint’s environment credential.
- `BENCHMARK_BOT_MINT_RECEIVER_AUTH`, `BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES` - Removed. The marked Benchmark STS mint arm is retired: benchmark-marked callers use the ordinary shared secret only off production, and a Vercel production deployment answers `410 use_uts_bot_token` on `POST /api/internal/bot-token`. [SERVER]


Usage-accounting transport is selected from deployment labels alone: production with both `VERCEL_ENV` and `VERCEL_TARGET_ENV` exactly `production`. There is no per-region, per-payer or exposure switch, and no historical queue rollout variable is read. Eligibility is therefore not a runtime setting: stopping new production queue selection requires reverting this source change and redeploying the gateway, while already accepted work continues draining. Every production function region that runs the gateway queues; other deployments keep direct accounting. Selected events await one finalized event publication within the accounting lifetime. HTTP 202 skips the direct usage write and returns a queued identity, not a committed row; spend-watched Bouncer events are delivered by the writer after its outbox commits, with cron retry on failure. Missing or unparseable publisher configuration publishes nothing, so each selected event is written through the direct accounting path (including the SFO primary-region handoff), logs `publisher_not_configured` with its usage ID, and raises at most one Sentry error per instance per minute. A lifetime registration failure (no request scope or `waitUntil`) also publishes nothing and uses the same direct fallback, as does a `not_sent` outcome from the production STS publisher (no usable STS token before any request was launched). Any other unavailable publication or unexpected rejection logs the finalized usage ID and a failure category and returns a null accounting result without a direct write, because the queue may already hold the event. Apart from those three pre-launch fallbacks, no gateway billing writer is called on acceptance or failure. Failed accounting retains best-effort Bouncer reporting, which does not persist billing. Events not accepted by the queue have no durable recovery in this path and can be lost; a timeout can also hide an accepted event that the consumer later records. Cloudflare HTTP publication opts into up to four attempts for transient failures, with up to twenty seconds for the first confirmation and five seconds for each later one, within a 40-second overall elapsed budget. Retry waits use exponential full jitter from zero up to (excluding) 500 ms, 1,000 ms, then 2,000 ms; sleeps and attempt timeouts are clipped to remaining budget, with no new attempt after exhaustion. Runtime scheduling can delay deadline observation. Non-retry calls remain one two-second attempt. Publication occurs only for selected queue-only accounting. The obsolete background shadow publisher has been removed; historical shadow events already accepted by the queue must still be reconciled and drained before enabling a processing consumer. This code does not remove queued messages. Ambiguous retries may enqueue duplicates with the same usage ID; the writer deduplicates billing. Publisher logs carry `duplicate_possible: true` once any attempt timed out, lost its response or received a 5xx. Requires an independently verified processing consumer and authenticated writer; selection does not establish readiness or a durable production publication guarantee. [SERVER]

Confirmed Vercel production publishes LLM, Enkrypt, and Exa usage only with an STS service token. `USAGE_INGEST_URL` must be exactly `https://usage-ingest.engineering-e11.workers.dev/usage`; publication never falls back to the shared secret.

- `USAGE_INGEST_URL` - Optional complete usage-ingest HTTP endpoint (for example, ending in `/usage`) for the gateway usage publisher helper. No default; outside confirmed production, a missing URL or secret, or a URL that is not an absolute `https` URL (plain `http` is accepted only for a loopback host, as in local fixtures; scheme-less values such as `localhost:3000/usage` are rejected), makes the helper report `publisher_not_configured` without a network call. Accepts only HTTP 202. Selected queue-only Cloudflare HTTP publication makes at most four attempts on timeout, transport failure, HTTP 408/429 or 5xx, reusing the same serialized event and ID. Missing/malformed configuration and other HTTP outcomes are not retried. Redirects are terminal 3xx outcomes and are never followed. The first confirmation allows up to twenty seconds and later ones up to five seconds, with full-jitter retry caps of 500/1,000/2,000 ms within a 40-second elapsed budget. Four full attempts plus the maximum waits take under 38.5 seconds, so the budget only shortens or skips a later attempt when runtime scheduling delays the loop. Timeouts and waits are clipped to remaining budget; runtime scheduling can delay deadline observation. Non-retry HTTP calls retain one two-second attempt. This budget excludes subsequent Bouncer reporting. Exhaustion returns failure without direct billing. For isolated local tests, use `http://127.0.0.1:<fixture-port>/usage` with the real usage-ingest Worker and a local queue. Configuring it alone does not activate gateway publication. [SERVER]
- `USAGE_QUEUE_TRANSPORT` - Removed. The staging Vercel Queues prototype is retired: new gateway builds have no Vercel publisher, queue callback or `queue/v2beta` trigger, and the gateway no longer reads this variable. A leftover value, including `vercel`, is ignored; eligible production accounting publishes through Cloudflare. Old staging builds that contain the prototype are not supported rollback targets after the writer compatibility cleanup: `queue_vercel` is now an unclassified caller and bypasses queue admission. Before deploying that cleanup, verify the old queue has no retained work and supported rollback builds omit the prototype. Source alone does not verify hosted drain. Leave the hosted variable, queue and writer credentials in place until an operator confirms those deployments no longer have work to drain. A developer checkout that ran a staging gateway build before the retirement may still hold the untracked generated callback `apps/ai-gateway/src/app/api/v1/internal/queues/usage/route.ts`, which imports the deleted `@kilocode/usage-queue/vercel/callback` and breaks the next gateway build. Check that file once: delete it only if it is that generated callback, then rebuild. Do not delete any other route, and do not use wildcards. [SERVER]
- `USAGE_WRITER_URL` - Complete LLM usage-writer endpoint (`/api/internal/usage/record`) used by the Cloudflare `usage-ingest` consumer. Production pins the Frankfurt-only `kilocode-app` writer. Development uses a loopback writer. The consumer derives the sibling Exa and Enkrypt writer endpoints by replacing the path suffix. No default. [SERVER]
- `USAGE_WRITER_SECRET` - Removed. The Cloudflare `usage-ingest` consumer authenticates to the writer with STS in production and development. `[SECRET]`
- Web usage record routes require each writer's scoped STS token in production. The token must match the writer's workload, route, and exact `x-usage-write-source`. Local and preview writers can still use the internal API secret instead. Do not send both credentials. [SERVER]
- `*_RECEIVER_AUTH` - `UPTIME_PROBE_RECEIVER_AUTH` and `CODE_REVIEW_HEALTH_RECEIVER_AUTH` apply only outside production. Unset, empty or `legacy` accepts the legacy credential; `dual` also accepts the scoped STS token; `sts` requires the token. Production accepts either credential on these two routes. Graduated receivers require STS in production; local and preview callers can still use legacy credentials on edges that support them. [SERVER]
- `USAGE_WRITER_PROTECTION_BYPASS` - Optional target-writer deployment-protection automation bypass read by the Cloudflare `usage-ingest` consumer. When configured, it sends `x-vercel-protection-bypass`. Set it only when the target writer requires deployment protection. `[SECRET]`
- `USAGE_INGEST_PUBLISH_SECRET` - Optional dedicated Bearer secret for the gateway usage publisher helper outside confirmed production; not used for STS requests. Must match the usage-ingest Worker's setting of the same name. Separate from `INTERNAL_API_SECRET` and user credentials. Use only a synthetic matching value in local fixtures. `[SECRET]`
- `ENKRYPT_USAGE_QUEUE_ENABLED` - Removed. Enkrypt guardrail usage now always goes through the usage queue in every region, like queued LLM accounting; there is no rollout selector to turn it off at runtime. Every Enkrypt usage write is published once, in every region, as the bare Enkrypt usage record to the `/enkrypt-usage` path that replaces the documented `/usage` path of `USAGE_INGEST_URL`. It uses STS in confirmed production and `USAGE_INGEST_PUBLISH_SECRET` elsewhere, with the same retries and budget as queued LLM accounting. HTTP 202 writes nothing directly. A missing publisher configuration (an unpinned URL in confirmed production, or a missing secret or invalid URL elsewhere), a `not_sent` outcome before any request launches, or a missing request lifetime publishes nothing, and the write takes today's direct path (SFO handoff, then a local write; a local write in Frankfurt). Any failure after a send attempt logs `[enkrypt-guardrail] usage queue publication failed; record dropped` with the usage ID and reason, with no direct write, because the queue may already hold it. To stop new production queue selection, revert this source change and redeploy the gateway; already accepted work continues draining. Do not remove the `USAGE_INGEST_URL`/`USAGE_INGEST_PUBLISH_SECRET` variables or the Worker-side publisher secret while old code that still reads this selector could be running, and reinstate the selector only if rolling back to source that still reads it. [SERVER]
- `EXA_USAGE_QUEUE_FALLBACK_ENABLED` - Removed. The usage queue is now always the durable fallback for Exa usage wherever the publisher configuration is valid (the pinned `USAGE_INGEST_URL` in confirmed production, or `USAGE_INGEST_URL` and `USAGE_INGEST_PUBLISH_SECRET` elsewhere); there is no rollout selector, so deploying this source enables the fallback in every such environment, including ones where the old selector was off. It matters only on the `kilocode-app` Vercel project (Frankfurt only), which serves `/api/exa`; `kilocode-ai-gateway` does not run that route. The direct Exa usage write stays first, and a successful direct write never publishes. The write is bounded against the invocation deadline, with a 45-second publication reserve taken only when the publisher configuration is valid; the writer receives the remaining budget as transaction-local lock, statement and idle-in-transaction timeouts. The route publishes the same record, with the same `id` and `occurredAt`, once inside the existing `after()` work after that direct write fails (stage `record_write`) or is skipped because the remaining budget cannot fit it (stage `write_skipped`); a cost-parse failure (stage `cost_parse`) publishes nothing. The route publishes to the `/exa-usage` path that replaces the documented `/usage` path of `USAGE_INGEST_URL`. It uses the same credentials, transient retries, and budget as Enkrypt publication. The Exa writer deduplicates by `id` and `occurredAt`, so a direct write that had in fact committed is answered `duplicate` with no second debit. The direct write is never repeated after a publish attempt. So the Bearer secret never travels in clear text, `USAGE_INGEST_URL` must be `https`, except plain `http` to a loopback host for local fixtures. A missing publisher configuration, a plain-`http` non-loopback URL or a `USAGE_INGEST_URL` of any other shape publishes nothing and makes no request. HTTP 400 is terminal. The outcome is a bounded `fallback` field on the existing `[exa] usage record failed; charge may be unrecorded` line: `not_configured`, `queued`, `rejected` (HTTP 400) or `publish_failed`, with a categorical `fallback_reason` and, for an unexpected rejection, only the error's name. To stop new Exa queue publication, either remove `kilocode-app`'s publisher configuration and redeploy, or revert this source change and redeploy with `EXA_USAGE_QUEUE_FALLBACK_ENABLED` absent or set to anything other than `true`, because the reverted source publishes whenever that value is `true`; already accepted work continues draining. [SERVER]
- The MCP broker's exchange-only scopes are verified like every other UTS route. A read token
  can read only the global preferred models and provider names. A call token (`kilo-api:mcp.call`)
  can run only the non-guarded catalog procedure named in its signed target. If the input names
  an organization, it must match the signed organization. The API checks revocation of the
  caller's consent or grant and, for an organization-bound token, current organization access.
  Legacy connections keep using the legacy bearer path.
- `INTERNAL_AUTH_OBSERVATION_ENABLED` - Default-on, observe-only item-9 measurement for internal shared secrets (`docs/token-issuance-policy.md` pattern; design section 9.4 item 9). Only the exact string `false` turns it off; a Worker whose compatibility date predates 2025-04-01 does not fill `process.env`, so it still writes lines but the opt-out is unavailable there (`ai-attribution`, `code-review-infra`). Read from `process.env` through `@kilocode/worker-utils/internal-auth-observation` by every internal receiver that compares a shared secret, so the same name applies to `kilocode-app`, `kilocode-ai-gateway` and each Worker named in the receiver table of the item-9 pull request (a Worker var or secret). It writes one or two aggregated `kilo_internal_auth` lines per receiver, route, authentication method, caller and minute. For `notifications` and `usage-ingest`, select only `source == "analytics_engine"` from the `o11y` relay. For other receivers, use direct lines only. Then use `sum(count)`, not `count()`. The lines carry counts and fixed labels only, and never change what a receiver accepts. Missing export coverage is unmeasured, not zero. [SERVER]
- `CALLBACK_TOKEN_SECRET` - Secret for signing callback tokens. Required for local development. `[SECRET]`
- `INTERNAL_SECRET` - Alias/fallback for `INTERNAL_API_SECRET`; used in KiloClaw E2E scripts (`services/kiloclaw/e2e/`). `[SECRET]`
- Native (mobile) credential rate limits are Vercel Firewall rules configured in the project's firewall configuration, not environment variables. `native-token-address` counts native credential exchanges per caller address before the admission gate at both `POST /api/auth/native/token` and `POST /api/auth/native/exchange`; `native-token-user` counts them per account after it. Both belong in that configuration, and `apps/web/src/lib/auth/native-token-rate-limit.ts` checks them through the shared firewall helper, which reports a rule that is not configured or an answer the firewall blocked at most once a minute. The address rule must answer: when it is absent, the exchange is refused before any provider call.
- Sign-in code email rate limits are Vercel Firewall rules configured in the project's firewall configuration, not environment variables. `magic-link-email` counts sends per normalized address; `sign-in-code-email-ip` counts sends per caller address. `apps/web/src/lib/auth/email-signin-eligibility.ts` sends a magic link or sign-in code only when both rules answer that the caller may proceed; an unconfigured or unevaluable rule refuses the send and is reported to Sentry at most once a minute, so both rules are required configuration.
- Native admission rate limiting is a Vercel Firewall rule configured in the project's firewall configuration, not an environment variable. `native-admission-challenge` counts challenge issuance per caller address at `POST /api/auth/native/admission-challenge`; it belongs in that configuration, because `apps/web/src/lib/auth/native-admission.ts` checks it through the shared helper and refuses the request when the rule is unconfigured or cannot be evaluated, reporting that answer to Sentry at most once a minute.

### Social OAuth Clients

- `ANACONDA_CLIENT_ID` - Anaconda OAuth app client ID. `[PUBLIC]`
- `ANACONDA_CLIENT_SECRET` - Anaconda OAuth app client secret. `[SECRET]`
- `OPENAI_CLIENT_ID` - OpenAI (Sign in with ChatGPT) public OAuth client ID (also managed for UTS as `SIGNIN_OPENAI_CLIENT_ID` in `config/env/workers.yaml`); paired secret `OPENAI_CLIENT_SECRET` stays in Infisical/STS. `[SERVER]`
- `OPENAI_CLIENT_SECRET` - OpenAI (Sign in with ChatGPT) OAuth client secret; server-side only, sent only in the token endpoint's HTTP Basic authorization header. `[SECRET]`
- `OPENAI_DISCOVERY_URL` - Optional override for the OpenAI OpenID Connect discovery document; defaults to the production issuer's document. [SERVER]
- `OPENAI_TOKEN_ENDPOINT` - Optional override for the OpenAI token endpoint; defaults to the production issuer's endpoint. [SERVER]
- `OPENAI_CHATGPT_API_URL` - Optional override for the base URL that token-sharing requests use with a "Sign in with ChatGPT" connection; defaults to `https://api.openai.com/v1`. Set it wherever `OPENAI_DISCOVERY_URL`/`OPENAI_TOKEN_ENDPOINT` are overridden, so delegated inference stays in the same environment as the token issuer. [SERVER]
- `CLAUDE_SIGN_IN_CLIENT_ID` - Client ID of the "Sign in with Claude" OAuth app in the Claude Console. Register `<APP_URL>/api/auth/callback/claude` as its redirect URI. The Claude provider is registered only when this value is set. Sign-in and account-link controls follow the configured provider list; email discovery excludes Claude when this value is absent. [SERVER]
- `CLAUDE_SIGN_IN_ASSERTION_AUDIENCE` - The audience that the sign-in app's **Client authentication** tab shows; the `aud` of its client assertions. [SERVER]
- `CLAUDE_FEDERATION_ISSUER` - The issuer URL of Kilo's federation issuer registered with Anthropic (inline JWKS); the `iss` of every Kilo-signed Claude JWT. [SERVER]
- `CLAUDE_FEDERATION_SUBJECT` - The `sub` of every Kilo-signed Claude JWT; must match the subject pattern of the OAuth apps and the federation rule. [SERVER]
- `CLAUDE_FEDERATION_KEY_ID` - The `kid` of the federation signing key, as registered in the inline JWKS. [SERVER]
- `CLAUDE_FEDERATION_PRIVATE_KEY` - PKCS#8 PEM of Kilo's P-256 federation signing key; `\n` escapes are accepted. Anthropic holds only the public key. `[SECRET]`
- `CLAUDE_OIDC_ISSUER` - Optional override for the Claude ID-token issuer and discovery base; defaults to `https://identity.anthropic.com/users`. Set it only for the local stub (`pnpm dev:mock-anthropic`). [SERVER]
- `CLAUDE_AUTH_BASE_URL` - Optional override for the Claude authorization server; defaults to `https://auth.claude.com`. Set it only for the local stub. [SERVER]
- `CLAUDE_API_BASE_URL` - Optional override for the Claude API; defaults to `https://api.anthropic.com`. Set it only for the local stub. [SERVER]
- `CLAUDE_BILLING_CLIENT_ID` - Client ID of the Claude OAuth app for Linked billing with Claude Platform. It links customer organizations. Register `<APP_URL>/claude/billing/callback` as its redirect URI. [SERVER]
- `CLAUDE_BILLING_ASSERTION_AUDIENCE` - The audience that the billing app's **Client authentication** tab shows. [SERVER]
- `CLAUDE_OPERATOR_FEDERATION_RULE_ID`, `CLAUDE_OPERATOR_ORGANIZATION_ID`, `CLAUDE_OPERATOR_SERVICE_ACCOUNT_ID` - Identify the Kilo operator service account and the federation rule that maps Kilo-signed JWTs to it. Without them, a linked owner's requests fail with an explicit error instead of falling back to Kilo credits. [SERVER]
- `CLAUDE_OPERATOR_WORKSPACE_ID` - Optional; needed only when the operator federation rule covers more than one workspace. [SERVER]
- `CLAUDE_OPERATOR_TOKEN_AUDIENCE` - The audience the operator federation rule expects on the identity JWT Kilo signs. [SERVER]
- `ANTHROPIC_USER_PROFILE_HASH_KEY` - Base64 HMAC key of at least 32 bytes for the `email_hash` and `reference_id` of Anthropic user profiles, read by `kilocode-app` and `kilocode-ai-gateway`. Both must hold the same value, and it must not change: Anthropic only matches hashes made with the same key. Without it, no profiles are created and **Admin > Gateway > Features > Anthropic Profiles** shows a warning. Optional in both production STS bundles, so it falls back to the environment value until Infisical holds it. `[SECRET]`

Claude sign-in, account linking, and Linked billing with Claude Platform require their app and operator credentials.
There is no separate release toggle: the provider is offered only when `CLAUDE_SIGN_IN_CLIENT_ID` is set.
Anthropic's ID token need not carry `email_verified`; sign-in still refuses a token that states the address is unverified, and only a `true` claim auto-links an existing account by email.
Explicit Claude account links require a matching pending link and a current browser session, including its revocation check.
They bind the verified provider subject, not the provider email, and preserve the initiating browser session.
An explicit link does not require an email-verification claim and cannot create an account or link accounts by email.
Claude authentication refusals log a fixed reason and allowlisted claim names, never identity values or tokens.
The submitted discovery email controls offered methods only; ordinary sign-in independently authorizes the verified provider email.

Customer-billed Claude requests check the link on every request, reading the region's database replica (`readDb`), so a link change can take a moment to apply.
A failed check returns a retryable error; it never selects another payer.
Provider billing failures remain customer failures, including spend-limit refusals.
A generic permission refusal does not disable the link. Only explicit profile refusals trigger that transition.
Account erasure retries temporary remote cleanup failures before deleting the stored profile identifier.

- `GITHUB_CLIENT_ID` - GitHub OAuth app client ID. `[PUBLIC]`
- `GITHUB_CLIENT_SECRET` - GitHub OAuth app client secret. `[SECRET]`
- `GITHUB_APP_ID` - GitHub App ID; used in integration adapter and tests. `[SECRET]`
- `GITHUB_APP_PRIVATE_KEY` - GitHub App private key (PEM); used in integration adapter and tests. `[SECRET]`
- `GITHUB_APP_CLIENT_ID` - GitHub OAuth Client ID for the app install/login flow; used in `apps/web/src/lib/integrations/platforms/github/app-selector.ts`. [PUBLIC]
- `GITHUB_LITE_APP_ID` - Lighter/secondary GitHub App ID for select integrations. `[SECRET]`
- `GITHUB_LITE_APP_PRIVATE_KEY` - Private key for the lite GitHub App. `[SECRET]`
- `GITHUB_LITE_APP_CLIENT_ID` - OAuth Client ID for the lite GitHub App install/login flow. [PUBLIC]
- `GITHUB_APP_WEBHOOK_SECRET` - Webhook signing secret of the standard GitHub App; `apps/web/src/lib/integrations/platforms/github/app-selector.ts` reads it for `/api/webhooks/github`, which refuses every delivery (401) while it is empty. `[SECRET]`
- `GITHUB_LITE_APP_WEBHOOK_SECRET` - Webhook signing secret of the lite GitHub App; read for `/api/webhooks/github-lite`, which refuses every delivery (401) while it is empty. `[SECRET]`
- `GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS` - Comma-separated Kilo organization UUIDs allowed to connect multiple GitHub App installations. Unset or empty disables multiple installations for all organizations. [SERVER]
- `GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS` - Comma-separated destination Kilo organization UUIDs allowed to create an association to a GitHub App installation already associated elsewhere. Unset or empty disables new shared associations without revoking existing ones. [SERVER]
- `GITHUB_EGRESS_ORG_IDS` - Deprecated transitional fallback during the GitHub egress admin-setting rollout. Comma-separated Kilo organization UUIDs with whitespace trimmed and no wildcard; the shared route is used when an organization has `organizations.settings.github_egress_enabled` enabled or its id is listed here. Remove this variable after every listed organization has the admin setting enabled. [SERVER]
- `GITHUB_EGRESS_ORIGIN` - The shared GitHub egress HTTPS origin with no path, query or credentials, such as `https://egress.example.com`. Required in every workload that can route through the shared egress: a call for an organization with the GitHub egress admin setting enabled fails closed, and never uses the direct path, while the origin is unset or invalid. The admin setting is `github_egress_enabled` in `organizations.settings`; it is off by default. Read through `packages/worker-utils/src/github-egress-route.ts`. Cloud Agent Next reads it for the hosted-workspace pull-request read, keyed by the workspace organization. The web app reads it for its installation-token calls and the App-JWT installation read, and Cloudflare Security Sync and Security Auto Analysis read it for their installation-token reads, keyed by the proven organization. Sandbox traffic keeps its provider route and never uses the shared egress. [SERVER]
- `GITHUB_FORGE_INSTALLATION_IDS` - Comma-separated GitHub installation ids (digits only) of the local forge fixture app, which `node src/forge-main.ts env` writes into a local stack. Read by `apps/web/src/lib/integrations/platforms/github/protected-installation.ts`; a listed installation is never offered for native uninstall and deleting one is refused before any GitHub call. Local stacks only: leave unset in production, where it protects nothing. Malformed entries are ignored. [SERVER]
- `USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS` - Optional JSON array of `{ keyId, privateKey }` decrypt-only slots for an earlier GitHub user-token wrapping key. `services/git-token-service` reads it through STS so a wrapping-key rotation keeps stored credentials (including personal commit signing keys) readable. Unset or unparsable yields no extra slots; the active key still decrypts. `[SECRET]`

Organizations already in `GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS` can create restricted secondary connections without another feature flag. The original connection retains workflow authority; secondaries support Slack and Cloud Agent only. Removing an organization from the allowlist prevents new admission without revoking active connections or promoting another owner. Do not roll Workers back to role-unaware authorization after admitting secondary connections.

Apply the role migrations and deploy the role-aware writers and consumers close together, including git-token-service before web/Cloud Agent consumers. The migration automatically classifies eligible existing associations. A rare in-flight legacy write after the backfill snapshot can remain unassigned and fail-closed; a later verified reconnect can recover an unambiguous legacy association without changing an existing role. This affects availability only and does not grant secondary access. No manual role repair is part of rollout. The broker authorization RPC must be available before consumers use pinned associations; a missing RPC intentionally fails closed, including for cached capabilities.

The connection-role migration preserves a sole eligible connection, prefers an unambiguous existing workflow binding, and otherwise uses the oldest eligible connection. Deduplication losers and unhealthy unbound legacy rows are excluded. Shared groups with conflicting workflow bindings, unbound eligible rows, or pending-request history without a unique workflow claimant remain unassigned and fail closed. Inspect them with the read-only `pnpm --filter web script src/scripts/backfill-github-installations.ts --reportRoles=true --limit=100` report (paginate with `--cursor=<last-integration-id>`). Review unresolved historical rows separately; timestamps are not proof of historical ownership. Never recalculate roles during normal reconnect or disconnect.

- `GITHUB_ADMIN_STATS_TOKEN` - Token for admin GitHub API stats lookups in local development and previews, and for `apps/web/src/scripts/backfill-pr-author-github-ids.ts`. A Vercel production deployment mints the Kilo Maintainer installation token from STS instead and never reads this value. `[SECRET]`
- `GH_TOKEN` - Short alias used by GitHub CLI processes. `[SECRET]`
- `GITHUB_USER_TOKEN_SOURCE_METADATA_ENABLED` - Enables App source/refresh metadata in git-token-service responses after tolerant web readers deploy. Defaults to disabled; provided-token responses always carry this metadata. `[SERVER]`
- `GIT_TOKEN` - Dynamic git credential token (often a GitHub App installation token) scoped for git clone/push; consumed by the Cloud Agent Next wrapper in `services/cloud-agent-next/wrapper/src/control-plane/prepare.ts`. `[SECRET]`
- `GOOGLE_WORKSPACE_OAUTH_CLIENT_ID` - Google Workspace OAuth client ID; used in tests and integration code. [PUBLIC]
- `GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET` - Google Workspace OAuth client secret. `[SECRET]`
- `GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI` - Redirect URI for Google Workspace OAuth flow. [SERVER]
- `GOOGLE_CLIENT_ID` - Primary Google OAuth client ID. `[PUBLIC]`
- `GOOGLE_CLIENT_SECRET` - Primary Google OAuth client secret. `[SECRET]`
- `GOOGLE_SERVICE_ACCOUNT_EMAIL` - Google service account email. `[SECRET]`
- `GOOGLE_WEB_RISK_API_KEY` - API key for Google Web Risk API. `[SECRET]`
- `GOOGLE_SHEETS_SPREADSHEET_ID` - ID of the Google Sheet used for specific app integrations. [SERVER]
- `GITLAB_CLIENT_ID` - GitLab OAuth app client ID. `[PUBLIC]`
- `GITLAB_CLIENT_SECRET` - GitLab OAuth app client secret. `[SECRET]`
- `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID` - Active platform-credential envelope key ID. The legacy name is shared by Bitbucket and encrypted GitLab credentials. [SERVER]
- `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY` - Base64-encoded active platform-credential RSA public key; available to web and `git-token-service`. The legacy name is shared by Bitbucket and GitLab. `[SECRET]`
- `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY` - Base64-encoded active platform-credential RSA private key; available only to `git-token-service`. The legacy name is shared by Bitbucket and GitLab. `[SECRET]`
- `LINKEDIN_CLIENT_ID` - LinkedIn OAuth app client ID. `[PUBLIC]`
- `LINKEDIN_CLIENT_SECRET` - LinkedIn OAuth app client secret. `[SECRET]`
- `DISCORD_CLIENT_ID` - Discord OAuth app client ID. `[PUBLIC]`
- `DISCORD_CLIENT_SECRET` - Discord OAuth app client secret. `[SECRET]`
- `DISCORD_BOT_TOKEN` - Discord bot token. `[SECRET]`
- `DISCORD_PUBLIC_KEY` - Discord app public key (for interactions). [PUBLIC]
- `DISCORD_OAUTH_CLIENT_ID` - Discord OAuth client ID for the bot/app. [PUBLIC]
- `DISCORD_OAUTH_CLIENT_SECRET` - Discord OAuth client secret for the bot/app. `[SECRET]`
- `DISCORD_OAUTH_BOT_TOKEN` - Discord bot OAuth token (separate from standard bot token). `[SECRET]`
- `DISCORD_SERVER_ID` - ID of the primary Discord guild/server. [SERVER]
- `DOLTHUB_APP_CLIENT_ID` - DoltHub OAuth app client ID. `[PUBLIC]`
- `DOLTHUB_APP_CLIENT_SECRET` - DoltHub OAuth app client secret. `[SECRET]`
- `DOLTHUB_APP_DEV_CLIENT_ID` - Dev-only DoltHub OAuth client ID; used in `apps/web/.env.test`. `[PUBLIC]`
- `DOLTHUB_APP_DEV_CLIENT_SECRET` - Dev-only DoltHub OAuth client secret; used in `apps/web/.env.test`. `[SECRET]`

### Billing & Stripe

- `STRIPE_SECRET_KEY` - Stripe secret API key (`sk_*`). `[SECRET]`
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` - Stripe publishable key for client-side 3DS and payment Element initialization. `[PUBLIC]`
- `STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID` - Stripe product ID for Teams subscription. [SERVER]
- `STRIPE_ENTERPRISE_SUBSCRIPTION_PRODUCT_ID` - Stripe product ID for Enterprise subscription. [SERVER]
- `STRIPE_TEAMS_MONTHLY_PRICE_ID` - Stripe price ID for Teams monthly plan (test). [SERVER]
- `STRIPE_TEAMS_ANNUAL_PRICE_ID` - Stripe price ID for Teams annual plan (test). [SERVER]
- `STRIPE_ENTERPRISE_MONTHLY_PRICE_ID` - Stripe price ID for Enterprise monthly plan (test). [SERVER]
- `STRIPE_ENTERPRISE_ANNUAL_PRICE_ID` - Stripe price ID for Enterprise annual plan (test). [SERVER]
- `STRIPE_TOP_UP_PRICE_ID` - Stripe price ID for credit top-up purchases. [SERVER]
- `STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID` - Stripe price ID for Kilo Pass $19/mo tier. [SERVER]
- `STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID` - Stripe price ID for Kilo Pass $19/yr tier. [SERVER]
- `STRIPE_KILO_PASS_TIER_49_MONTHLY_PRICE_ID` - Stripe price ID for Kilo Pass $49/mo tier. [SERVER]
- `STRIPE_KILO_PASS_TIER_49_YEARLY_PRICE_ID` - Stripe price ID for Kilo Pass $49/yr tier. [SERVER]
- `STRIPE_KILO_PASS_TIER_199_MONTHLY_PRICE_ID` - Stripe price ID for Kilo Pass $199/mo tier. [SERVER]
- `STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID` - Stripe price ID for Kilo Pass $199/yr tier. [SERVER]
- `STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID` - Legacy KiloClaw Standard intro price ID (pre-rollout). [SERVER]
- `STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID` - Legacy KiloClaw Standard recurring price ID (pre-rollout). [SERVER]
- `STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID` - Legacy KiloClaw Commit price ID (pre-rollout). [SERVER]
- `STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID` - Current KiloClaw Standard recurring price ID. [SERVER]
- `STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID` - Current KiloClaw Commit price ID. [SERVER]
- `STRIPE_KILOCLAW_EARLYBIRD_PRICE_ID` - KiloClaw early-bird price ID (test-only). [SERVER]
- `STRIPE_KILOCLAW_EARLYBIRD_COUPON_ID` - Coupon ID for KiloClaw early-bird pricing. [SERVER]
- `CHURNKEY_API_SECRET` - Secret for Churnkey (cancellation flows). `[SECRET]`
- `NEXT_PUBLIC_CHURNKEY_APP_ID` - Public app ID for Churnkey widget. [PUBLIC]

### Apple / Google Play Credit-Pack Purchases

- `APPLE_APP_APPLE_ID` - Apple App ID for credit-pack receipt and server-notification verification (public numeric App Store ID). [SERVER]
- `APPLE_IAP_ENVIRONMENT` - Apple credit-pack IAP environment (`Sandbox` or `Production`). [SERVER]
- `APPLE_IAP_KEY_ID` - Apple server API key identifier, retained for credit-pack consumption requests (non-secret identifier; paired with `APPLE_IAP_PRIVATE_KEY` in Infisical/STS). [SERVER]
- `APPLE_IAP_ISSUER_ID` - Apple server API issuer (team) ID, retained for credit-pack consumption requests (non-secret team UUID; paired with `APPLE_IAP_PRIVATE_KEY` in Infisical/STS). [SERVER]
- `APPLE_IAP_PRIVATE_KEY` - Apple server API private key (PEM/ES256), retained for credit-pack consumption requests. `[SECRET]`
- `APPLE_ROOT_CERTIFICATES_PEM` - Apple root CA certs (PEM) for validating credit-pack receipts and server notifications. [SERVER]
- `GOOGLE_PLAY_PUBLISHER_SERVICE_ACCOUNT_JSON` - Android Publisher service account JSON for credit-pack purchase verification, consumption, and refund order lookup. Kilo Pass subscription API access is no longer used. `[SECRET]`
- `GOOGLE_PLAY_RTDN_PUSH_AUDIENCE` - Expected OIDC audience for Play Real-time Developer Notification Pub/Sub push (the HTTPS URL of POST /api/kilo-pass/play/notifications). `[SERVER]`
- `GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL` - Expected service-account email for the Play RTDN Pub/Sub push OIDC token; the token `email` claim must match it. [SERVER]
- `APPLE_APP_BUNDLE_ID` - iOS app bundle ID for Apple App Attest and Sign In verification. [SERVER]
- `APPLE_JWKS_URL_OVERRIDE` - Apple JWKS endpoint override for local verification runs; applies only outside production deployments. [SERVER]
- `NATIVE_ADMISSION_DEV_SENTINEL` - When `true`, non-production accepts the fixed device-attestation sentinel from devices that cannot attest (simulator, emulator without Play Services). Ignored when `NODE_ENV=production`. The mobile build reads the same name. [SERVER]
- `GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY` - Service account JSON key for Play Integrity API. `[SECRET]`
- `GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME` - Android package name (`com.kilocode.kiloapp`), verified against the Play Integrity verdict. [SERVER]
- `GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS` - Comma-separated SHA-256 digests of accepted Play signing certificates. Use the base64url encoding from `certificateSha256Digest`, not the hex fingerprint. [SERVER]

### Ablation / Experimentation

- `ANALYZE` - Next.js bundle analyzer switch; enables `@next/bundle-analyzer` in `next.config.mjs`. [SERVER]

### Database

- `POSTGRES_URL` - Primary Postgres connection string. `[SECRET]`
- `POSTGRES_REPLICA_US_URL` - US read replica used by `readDb` in US Vercel regions (`sfo1`); see `packages/web-shared/src/lib/drizzle.ts`. When unset, `readDb` falls back to the primary, so it must be set on every project that runs in `sfo1`, including `kilocode-ai-gateway`. `[SECRET]`
- `POSTGRES_REPLICA_EU_URL`, `POSTGRES_REPLICA_EU_URL_2` - EU read replicas; in EU regions `readDb` picks one per request by hashing the client IP (per instance at random when there is no IP) and falls back to the primary when neither is set. `[SECRET]`
- `POSTGRES_REPLICAS_DISABLED` - Comma-separated read replica names to switch off without deleting their URLs: `us-west`, `eu-central-1`, `eu-central-2` (the names in replication health alerts). `readDb` skips them and falls back as if their URL were unset. The replication health check logs the disabled names and skips their probes. Disabling every replica is a health check error in production. An unknown name triggers a startup warning and a health check error. Set it on every project that reads replicas (`kilocode-app` and `kilocode-ai-gateway`) and redeploy; see `packages/web-shared/src/lib/read-replicas.ts`. [SERVER]
- `POSTGRES_SCRIPT_URL` - Alternate Postgres URL used by one-off scripts/backfills in `src/scripts/` and tests. `[SECRET]`
- `POSTGRES_URL_PRODUCTION` - Production Postgres connection string override; used by `packages/db/src/database-url.ts`. `[SECRET]`
- `POSTGRES_CONNECT_TIMEOUT` - Postgres connect timeout in ms (required; typical: 10000). [SERVER]
- `USE_PRODUCTION_DB` - Forces use of the production DB URL in non-production contexts; used by `packages/db/src/database-url.ts`. [SERVER]
- `DATABASE_CA` - CA certificate content (PEM) for TLS connections to Postgres; used by `packages/db/src/database-url.ts` in tests and scripts. When unset, the connection string's `sslmode` parameter decides: `require`/`prefer`/`no-verify` encrypt, `verify-ca`/`verify-full` also verify the server certificate against the system trust store, `disable` or no `sslmode` keeps TLS off for local development. [SERVER]
- `DATABASE_URL` - Generic/alternate Postgres URL used by E2E tests and some services (`cloud-agent-next`, `kiloclaw`). `[SECRET]`
- `DATA_EXPORT_POSTGRES_URL` - Connection string for the separate, read-only data export database, loaded out of band and read by `apps/web/src/lib/data-export/db.ts`. Optional: when unset, data export reads are disabled and the application still starts. `[SECRET]`
- `FACTORY_DATABASE_URL` - Optional limited-role connection to the dedicated `factory` PostgreSQL database. Store it under the production Web workload in STS. No shared DB fallback. `[SECRET]`
- `FACTORY_MIGRATION_DATABASE_URL` - Direct owner connection to the dedicated `factory` database for the Factory migration and grant/revoke commands. Operator shell only, not deployed. `[SECRET]`
- `FACTORY_BLOB_STORE_ID` - The dedicated Private Vercel Blob store ID for Factory on `kilocode-app` Production only. Blob requests use Vercel-managed OIDC, not a static read-write token.
- `FACTORY_ENABLED` - Set to `true` to enable Factory browser access for explicitly granted accounts. Off by default; Vercel deployments must also have both Production environment labels. This does not enable dispatch.
- `DATA_EXPORT_DATABASE_CA` - Optional CA certificate content (PEM) for the data export database, for when it does not share the primary's CA. Falls back to `DATABASE_CA`; remote connections require TLS either way. [SERVER]

### Redis & Queue

- `REDIS_URL` - Redis connection URL; used by `packages/web-shared/src/lib/redis.ts` and bot state. `[SECRET]`
- `UPSTASH_REDIS_REST_URL` - Shared Redis REST endpoint, including Discord message admission. Locally provided by `redis-http`. [SERVER]
- `UPSTASH_REDIS_REST_TOKEN` - Redis REST credential used by the shared client. `[SECRET]`

Discord message admission requires the shared Redis REST service. Accepted message
claims are scoped to the bot and message, expire after 15 minutes, and remain
accepted through background processing completion or failure. The gateway uses
eight forwarding slots, a 10-second request deadline, and primary-database
ownership checks with bounded retries. Listener availability is retained while
ownership reads recover. Capacity drops are counted in listener logs.
Forwarding slots cover the HTTP request lifecycle; background bot execution has a
separate lifecycle. HTTP recovery uses at most three attempts for temporary
admission responses within the same slot and deadline.

### Encryption & Secrets

- `BYOK_ENCRYPTION_KEY` - Base64 encryption key for Bring-Your-Own-Key encryption of sensitive app data. `[SECRET]`
- `BYOK_KMS_SERVICE_URL` - Base URL of the BYOK KMS envelope service. Required to create, update, or decrypt a BYOK key. `[SERVER]`
- `BYOK_KMS_SERVICE_TOKEN` - Bearer token for the BYOK KMS service; required when `BYOK_KMS_SERVICE_URL` is set, except in the confirmed Vercel production deployment (`VERCEL_ENV` and `VERCEL_TARGET_ENV` both `production`), which always authenticates with an STS BYOK KMS service token and never reads this value. `[SECRET]`
- `USER_DELETION_AUDIT_HMAC_KEY` - Base64 32-byte HMAC key for user-deletion email hashes and audit subjects. `[SECRET]`
- `USER_DATA_EXPORT_DISPATCH_SECRET` - Optional dedicated HMAC secret for the user-data-export dispatch target binding. Web signs with it when provisioned (Infisical `/shared`, granted to `web` and `user-data-export`) and falls back to `NEXTAUTH_SECRET` while absent; the Worker verifies against both. `[SECRET]`
- `CLOUD_AGENT_STREAM_TICKET_SECRET` - Optional dedicated HMAC secret for Cloud Agent stream and preview entry tickets. Web signs with it when provisioned (Infisical `/shared`, granted to `web` and `cloud-agent-next`) and falls back to `NEXTAUTH_SECRET` while absent; the Worker verifies against both. `[SECRET]`
- `CLOUD_AGENT_PREVIEW_SESSION_SECRET` - Optional dedicated HMAC secret for Cloud Agent preview session cookies (Infisical `/workloads/cloud-agent-next`). The Worker mints with it when provisioned and falls back to `NEXTAUTH_SECRET` while absent; it verifies against both so live preview cookies survive provisioning. `[SECRET]`
- `USER_DELETION_ENCRYPTION_KEY` - Base64 32-byte AES key for user-deletion effect checkpoints and provider credentials. `[SECRET]`
- `BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID` - Server-only BytePlus access key ID for Coding Plan seat resolution and quota usage APIs. STS-backed and runtime-enrolled: add it in Infisical under `/workloads/web` (else `/shared`) and grant the `web` STS workload read. `[SECRET]`
- `BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY` - Server-only BytePlus secret access key for Coding Plan seat resolution and quota usage APIs. STS-backed and runtime-enrolled: add it in Infisical under `/workloads/web` (else `/shared`) and grant the `web` STS workload read. `[SECRET]`
- `CREDIT_CATEGORIES_ENCRYPTION_KEY` - Legacy encryption key for credit category labels/values, retained during key rotation for deployments running older source. `[SECRET]`
- `CREDIT_CATEGORIES_ENCRYPTION_KEY_V2` - Active encryption key for credit category labels/values. Falls back to `CREDIT_CATEGORIES_ENCRYPTION_KEY` when unset. `[SECRET]`
- `AGENT_ENV_VARS_PUBLIC_KEY` - RSA public key (base64) used to encrypt agent environment variables. [SERVER]
- `AGENT_ENV_VARS_PRIVATE_KEY` - Legacy alias for the above — the actual private key used to decrypt agent env vars (kept server-side). `[SECRET]`

### Internal Services

- `WEBHOOK_AGENT_URL` - URL for the webhook agent worker. In the production Vercel deployment (`VERCEL_ENV` and `VERCEL_TARGET_ENV` both `production`) unset means `https://hooks.kilosessions.ai`. Anywhere else it must be set to a non-production `https` or loopback `http` URL; unset, the production host, or the production Worker's `workers.dev` host leaves webhook triggers unavailable (nothing is sent or written). [SERVER]
  Webhook Agent Ingest requires STS for the production trigger API. Restoring its legacy sender needs a receiver deployment that still accepts the old credential plus reverting this sender. Execution callbacks have separate authentication.
- `AUTO_ROUTING_BENCHMARK_WORKER_URL` - URL for the auto-routing benchmark worker. In the production Vercel deployment unset means `https://auto-routing-benchmark.kiloapps.io`. Anywhere else it must be set to a non-production `https` or loopback `http` URL; unset or the production host makes benchmark admin calls answer "not configured" and case admission answer `admission_unavailable` without a request. [SERVER]
- `BENCHMARK_BOT_TOKEN_SOURCE` - Retired: the auto-routing-benchmark Worker now always mints catalog and split-debug bot tokens directly at UTS over its `uts:bot-token.mint` STS token, one audience and one scope per mint, for exactly the `bot-internal-benchmark` account and the default benchmark organization, in every environment. UTS's `BOT_TOKEN_POLICIES` entry must name that account, organization, and the four scopes; a saved `benchmarkUserId` or `benchmarkOrgId` override is refused, and a failed mint never retries through Web. The grant in `services/sts/policy/auto-routing-benchmark.yaml` carries the scope, so `pnpm dev` mints at UTS too. [SERVER]
- `MODEL_EVAL_INGEST_URL` - URL for model evaluation ingest worker. [SERVER]
- `SECURITY_SYNC_WORKER_URL`, `SECURITY_AUTO_ANALYSIS_WORKER_URL`, `SESSION_SYNC_WORKER_URL` - the web app's senders to these Workers always send STS in Vercel production (no sender switch remains), so each must name its Worker's exact origin there, with or without one trailing slash: `https://security-sync.kilosessions.ai`, `https://security-auto-analysis.kilosessions.ai` and `https://session-sync.kiloapps.io`. [SERVER]
- `SESSION_INGEST_WORKER_URL` - URL for the session ingest worker. In Vercel production the STS sender requires `https://ingest.kilosessions.ai`, with or without one trailing slash. [SERVER]
- Session Ingest Worker: the scoped `session-ingest:sessions.delete-personal` bearer is always admitted beside the legacy credentials. It deletes only the caller's own personal subtree. To stop new scoped deletes, disable issuance first and wait for already-admitted deletes and pending erase work to finish. Retire the legacy bearer path only after every caller issues scoped credentials. **Do not retire the legacy bearer path in production** until organization sessions, workspace-managed fallbacks, and non-interactive DELETE callers have their own authorized path. The account-erasure credential must not be used for those callers. A committed delete with unfinished storage cleanup returns success with `cleanup: 'pending'`; cleanup resumes automatically. [SERVER]
- `SESSION_INGEST_WEB_ROUTES_SENDER_AUTH` - Web sender selector for active reads, rename notifications, and `POST /api/workspaces/notify`. Confirmed Vercel production always sends route-scoped STS proof beside the user credential and does not follow redirects. Outside production, unset, empty, or `legacy` sends the user credential alone; `sts` is for local development against a loopback Worker. [SERVER]
- Session Ingest requires route-scoped Web STS proof and separate user proof in production. Local development accepts the user proof alone and can also verify STS proof with its loopback issuer.
- `NOTIFICATIONS_WORKER_URL` - URL for the push-notifications worker internal dispatch endpoint. [SERVER]
- `AUTO_ROUTING_DECISION_SECRET` - HMAC secret the AI gateway uses to verify `x-kilo-auto-decision` custom router decisions signed by the auto-routing worker (ADR 0005). Must match the worker's `AUTO_ROUTING_DECISION_SECRET` Secrets Store binding. When unset, the gateway answers requests that carry the header with HTTP 503. `[SECRET]`
- `WEB_INTERNAL_AUTH` - The credential a Worker presents to web `/api/internal/*` routes (`packages/worker-utils/src/web-internal-credential.ts`). Production pins an STS service token of the route's scope: `auto-routing` (`web:usage.classifier.record`), `auto-routing-benchmark` (`web:usage.benchmark-grader.record`, `web:usage.receipts.read`, `web:auto-routing.pool-pins.write`, `web:auto-routing.production-profile.read`), `container-usage-meter` (`web:compute-balance-alert.send`), `cloudflare-scim-sync` (`web:scim.sync`), `cloudflare-security-sync` (`web:security-notifications.dispatch`), `security-auto-analysis` (`web:security-notifications.lifecycle`) and `user-data-export` (`web:user-data-exports.ready`). The switch therefore governs non-production deployments only: unset, empty or `legacy` sends the route's shared-secret header, and `sts` mints the token. Local development profiles set their own value. A refused or missing token sends nothing and never falls back to the secret. [SERVER]
- `USER_DATA_EXPORT_WORKER_URL` - Internal user data export Worker URL. Production: `https://user-data-export.kilosessions.ai`; local development is generated by `dev:env`. [SERVER]
  In Vercel production, STS requires `USER_DATA_EXPORT_WORKER_URL=https://user-data-export.kilosessions.ai`, with or without one trailing slash.
- `NEXT_PUBLIC_SESSION_INGEST_WS_URL` - WebSocket URL for session ingest from the browser. [PUBLIC]
- `NEXT_PUBLIC_SESSION_SYNC_URL` - Optional development-only native remote preview relay URL, defaulting to `http://localhost:8817` for the isolated local session-sync Worker. `/native-remote`, its credential endpoint, and its CSP connection permissions require `NODE_ENV=development`; production feature flags cannot enable the preview. This does not change the native CLI or session-sync service endpoints. [PUBLIC]
- `CODE_REVIEW_WORKER_URL` - URL for the code review worker. In Vercel production the STS sender requires `https://kilo-code-review-worker.engineering-e11.workers.dev`, with or without one trailing slash. [SERVER]
- `KILOCLAW_API_URL` - Base URL for KiloClaw API; used heavily by `apps/web/src/routers/kiloclaw-router.ts` and tests. It is also the legacy host in the dashboard's KiloClaw Open link (`workerUrl`). In the production Vercel deployment an unset value there means `https://claw.kilo.ai`. Anywhere else the link uses only an explicit `http(s)` value off the production KiloClaw hosts; otherwise the dashboard shows no Open link. [SERVER]
- `CLOUD_AGENT_NEXT_API_URL` - URL for the Cloud Agent Next API. [SERVER]
- Organization pending-interactions rollout also requires a separate STS broker policy change granting the `web` workload exactly `uts:selected-organization-grants.current` (audience `uts`) and `cloud-agent-next:org-pending-interactions.forward` (audience `cloud-agent-next`). Both scopes are registered but ungranted. Keep the selectors off until the grants and both receivers are deployed and verified. [SERVER]
- `KILO_MCP_ORG_PENDING_INTERACTIONS` - `on`, with `KILO_MCP_AUTHORIZATION_SERVER=uts`, offers the separate consent and requires it to read pending questions and permissions in the selected organization. Enable the issuer and both receivers first. A scoped refusal does not fall back to legacy. [SERVER]
- `NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL` - WebSocket URL for Cloud Agent Next from the browser. [PUBLIC]
- `CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME` - R2 bucket for cloud agent file attachments. [SERVER]
- `O11Y_SERVICE_URL` - URL for the observability (O11Y) service. [SERVER]
- `O11Y_KILO_GATEWAY_CLIENT_SECRET` - Client secret for the O11Y Kilo Gateway. `[SECRET]`
- `BOUNCER_URL` - Bouncer Worker URL. Bouncer is production-only. It defaults to `https://bouncer.kiloapps.io` on a Vercel production deployment (`VERCEL_ENV=production`) and, outside Vercel, when `NODE_ENV=production`. A Vercel preview or the `staging` custom environment (`VERCEL_ENV=preview`) calls no Bouncer even when this is set: decide and charge-decide proceed without a verdict, signup admission is skipped as in development, and usage and credit outbox rows fail permanently as `bouncer_not_configured`. A production deployment whose `VERCEL_TARGET_ENV` is set to anything but `production` keeps calling Bouncer and logs one `[bouncer] config error` per instance. Every inference endpoint awaits one decide immediately before its provider request. [SERVER]
  - Decide has a 1,000 ms budget. Only a verdict with `enforced: true` rejects: `rate_limited` and `spend_limited` return 429 `rate_limit_exceeded` with `retry-after` and `retry-after-ms`, `restricted` returns 403 `account_restricted`. A timeout, error, non-2xx, unknown shape, or any other verdict sends the request. Verdict flags are logged server-side and never returned to the client.
  - Signup calls `/api/v1/signup-decide` only for new users, after account resolution and before Stripe customer creation. Existing sign-in and provider linking never consume signup quotas. The call has a 3,000 ms budget and authenticates with an STS token for `bouncer:signup.decide` alone.
  - Development, Vercel previews and staging skip admission. Elsewhere (Vercel production, and production processes outside Vercel), signup requires a usable IP and a validated Bouncer verdict. Missing configuration, timeouts, transport errors, HTTP errors, invalid JSON, and unknown response shapes fail closed with `SIGNUP-UNAVAILABLE`.
  - An unavailable verdict creates no Stripe customer, user, or auth provider. Web signup shows a retry message. Native token exchange returns HTTP 503 and releases the email-code reservation so the same code can be retried.
  - A validated enforced `signup_rate_limited` response returns `SIGNUP-RATE-LIMITED`. Cloud accepts at most eight merged IP, domain, and JA4 flags, including `signup:busy`, `signup:domain`, and `signup:ja4`, and never exposes internal flags to the user.
  - A validated enforced `signup_step_up` response returns `SIGNUP-STEP-UP` with its `methods` (1 to 8 values of `^[a-z0-9-]{1,32}$`). It creates no Stripe customer, user, or auth provider. Cloud shows only `google` and `apple`, in that order, and ignores other values. Web signup redirects to sign-in with `error=SIGNUP-STEP-UP&methods=<comma-separated>` and asks the user to continue with those methods; the copy never names a signal. Native token exchange returns HTTP 403 `{ error: "SIGNUP-STEP-UP", methods }`; the mobile app names the allowed Apple or Google button when that button is on its screen, and otherwise points to its browser sign-in options.
  - Signup sends `{ operationId, ip, ja4?, method?, emailDomain? }`. JA4 comes only from the original request's `x-vercel-ja4-digest` header, not the Cloud-to-Bouncer TLS fingerprint. It is trimmed, lowercased, and bounded to `^[a-z0-9_]{1,128}$`; missing or invalid values are omitted whole, never truncated, and IP admission still runs. `signupOperationId` hashes the existing normalized email with SHA-256 and prefixes the digest with `signup:`.
  - `method` is the signup's auth provider ID. `emailDomain` is the registrable domain (`tldts` `getDomain`, private suffixes included) of the normalized email's host, or the full host when it has none, so subdomains of one domain share a counter. It is sent for every method; Bouncer counts it only for email signups. Each field is omitted whole when invalid. Without `method`, Bouncer applies its method-less policy, as for an old Cloud build.
  - With `enforcement.signupStepUp` on, Bouncer steps up a risky signup instead of rejecting it: it asks for Google or Apple, and admits Apple and WorkOS on a shared IP. Deploy Bouncer with `enforcement.signupStepUp=false` before this Cloud change, measure the shadow `stepUp` audit field, and only then let Igor turn it on.
  - The identity helper lives in `packages/web-shared/src/lib/bouncer/signup.ts`.
  - Cloud validates the forwarded first-hop IP. Bouncer canonicalizes addresses and groups IPv6 by /64.
  - Bouncer defaults to 3 admissions per canonical IP per rolling 30 days. The shorter 24-hour limit is also 3.
  - JA4 defaults to 10 admissions per fingerprint per rolling 720 hours (30 days), independently of the IP limits. A shared TLS/HTTP fingerprint can cover unrelated people behind proxies or common clients: JA4 throttling risks false positives and must be evaluated separately from IP enforcement.
  - The Bouncer Exemptions tab accepts user IDs and IPs. Exempt requests bypass all Bouncer rules, not Cloud authentication or billing.
  - The Bouncer Bans tab bans an IP or an exact JA4 digest from signup. A ban returns an enforced `signup_rate_limited` verdict with one `signup:banned` flag and `until: null`. Cloud maps it to `SIGNUP-RATE-LIMITED`.
  - Signed-in decisions carry the actual actor's `userId` separately from the payer's `accountId`, including organization-paid requests.
  - IP exemptions cover signup and inference; IPv6 covers the whole /64. An exempt signup IP bypasses both IP and JA4 counters. Signup has no user ID before account creation; no JA4 exemption or user fingerprint field is added.
  - Admission and creation logs share the operation ID. They exclude raw email and distinguish completed creation, rejection, and Stripe or transaction failure.
  - Bouncer owns signup admission. Cloud keeps `signup_ip` as evidence and retains all authentication and identity guards.
  - Deploy Bouncer first with `enforcement.signup=false` and `enforcement.signupJa4=false`; all signup enforcement ships off. The existing `enforcement.signup` switch governs IP rejection, and `enforcement.signupJa4` independently governs JA4 rejection. The global `enforcement.enabled` switch gates both; no production switch is changed by deployment.
  - Bouncer evaluates IP first and skips JA4 if IP rejects. It counts admissions, including failed creations: an IP admission remains counted if JA4 later rejects, just as it remains counted after a later Cloud transaction or Stripe failure. There are no refunds. Stable operation IDs deduplicate each bucket independently. Limits and window lengths are configurable in the Bouncer admin panel.
  - If the IP is valid, missing or invalid JA4 does not skip IP admission. JA4 enforcement requires a valid fingerprint.
  - Signed-in decide requests carry the payer's `created_at`, `microdollars_used`, and `total_microdollars_acquired` (the organization's for an org request); `charge.attempted` carries the payer's `microdollars_used`.
  - Usage reports have a 30-second transport budget and carry the request's charged `costMicrodollars`. Every inference endpoint reports its API kind, with the same request id as its decide.
  - When the decide verdict says `spendWatch`, the usage event enters the durable `bouncer_usage_event_outbox` in the usage-write transaction, is delivered immediately after commit, and is retried by the cron drainer (eight attempts; delivered rows kept 1 day, failed rows 7 days).
  - For a spend-watched signed-in request, the gateway calls `/api/v1/release` with the request id and account once the response has closed, on every path, so Bouncer frees the request's concurrency lease. Release is best-effort and idempotent.
  - Anonymous usage uses the client IP, without a payer. Signed-in usage excludes shared infrastructure addresses for server-side Kilo features.
  - Usage, decide, and request-initiated `charge.attempted` events carry the Vercel `x-vercel-ja4-digest` client fingerprint when the request has a valid one, lowercased and bounded to `^[a-z0-9_]{1,128}$`; a missing or invalid header is omitted whole, never truncated. It describes the client TLS/HTTP characteristics of the peer that reached Kilo's edge (often shared proxy infrastructure), not a person or device, and is correlation evidence only — see https://vercel.com/docs/vercel-firewall/firewall-concepts.
  - Financial events enter the durable `bouncer_credit_event_outbox` before acknowledgment. The dispatcher sends `/api/v2/credit-event` with a 5-second transport budget.
  - Delivery retries use the same event ID and type. Eight failed attempts produce a visible terminal failure; terminal rows remain for 30 days.
  - Apple `originalTransactionId` identifies a subscription chain, not an Apple ID. Refund requests and declined requests use distinct event types.
  - Checkout calls `/api/v1/charge-decide` with `stage: "checkout"` before Stripe creates or reuses a Checkout session or updates a subscription: personal Kilo Pass and the KiloClaw upsell, KiloClaw subscription checkout, top-up, organization Kilo Pass, seat checkout, a seat-count increase, and personal or organization auto-top-up setup and payment-method change. Off-session background auto top-up is not gated. The call has a 1,500 ms budget.
  - Only an enforced charge verdict refuses the checkout: tRPC procedures return `FORBIDDEN` with "We could not start this payment. Contact support.", and the top-up route returns HTTP 403 with the same copy in `{ error }`. Flags are logged server-side and never returned to a client. A timeout, error, non-2xx (including an older Bouncer's 404), or unknown shape fails open and the checkout proceeds.
  - After a declined charge commits to `bouncer_credit_event_outbox`, the webhook delivers that row immediately, then calls `charge-decide` with `stage: "failure"` and the charge id as `requestId`. An enforced verdict expires every open Checkout session of the declined charge's Stripe customer, in payment or subscription mode; a charge without a customer falls back to the open session behind its payment intent. A failed immediate delivery leaves the sessions alone and the cron drainer retries it. These steps are bounded and never fail the webhook; a redelivered second Stripe event for the same charge finds the row already delivered and changes nothing.
  - Bouncer enforces no charge block until `enforcement.enabled` is on and a reason is listed in `enforcement.chargeBlockReasons`, which ships empty; user and IP exemptions still apply.
  - Deploy Bouncer v2 before this cloud change. Bouncer retains v1 for the current cloud deployment; the new outbox sends only v2.
- `BOUNCER_CLIENT_AUTH` - No longer read. The shared Bouncer client (`packages/web-shared/src/lib/bouncer/sts-auth.ts`, installed by `kilocode-app` and `kilocode-ai-gateway`) always authenticates with an STS token alone: `Authorization: Bearer <STS token>` with the route's scope (`bouncer:decide` for decide, charge-decide and release; `bouncer:usage.write` for usage and credit events; `bouncer:signup.decide` for signup, `kilocode-app` only), minted with the deployment's Vercel identity from production STS, and only to the origin `https://bouncer.kiloapps.io`: a `BOUNCER_URL` with any other origin gets no token and logs a `config` miss. No Bouncer call sends `x-internal-api-key`, and the client never reads `INTERNAL_API_SECRET`. Only a Vercel production deployment whose `STS_URL` is the production STS issuer mints; a Vercel preview calls no Bouncer at all (`BOUNCER_URL`), so it never mints. The token client is imported at startup (no network call); nothing is minted before the first call, because a function's OIDC token comes with its requests. The variable may stay set (`sts`) on both projects until the legacy-key removal (phase 7), so a revert of this change lands on `sts`. [SERVER]
  - Precondition: Bouncer runs `STS_AUTH=sts` (or `dual`, which verifies the token); Bouncer's `legacy` and `shadow` check only the legacy key, so every call from these apps is refused there. Roll back by putting Bouncer on `dual` first, then reverting this change; the reverted client follows `BOUNCER_CLIENT_AUTH` again.
  - Both apps always send `x-kilo-caller: kilocode-app` or `kilocode-ai-gateway`, the labels Bouncer's legacy-call counters accept; they are not STS workload names, and Bouncer attributes a call that carries a token by its `sub` (`service:web`, `service:ai-gateway`).
  - Every call carries the token it can get; a call without one is not sent, and fails locally with `sts_token_unavailable` as any failed call does (no verdict). A token Bouncer refuses (401 `invalid_token`, 403 `insufficient_scope`) stays held and keeps being sent until its normal renewal, about 80 % into its 5-minute life, because the token client has no way to drop a held token; no remint is attempted. Each refusal is counted in `bouncer_sts_tokens` `refused`, which has its own alert.
  - A call that carried a token and got Bouncer's pre-handler STS refusal (HTTP 503 with `retry-after` and the exact body `{"error":"temporarily_unavailable"}`: Bouncer could not load its verifier or check the token within its deadline, `jwks_deadline` or `verifier_unavailable`, or could not reach the key set) is sent once more at once, with the same token and the same serialized body bytes, inside the call's existing deadline (decide's 1,000 ms included), provided at least 150 ms of that deadline remain; with less, the first 503 is returned at once. Every route gets it, including the inline best-effort usage event, which has no durable retry but does get this one immediate resend. Bouncer answers that refusal from `authorize`, before any route handler runs, so the resend cannot repeat a decide or a usage or credit write. It is never repeated, and no other 503, 5xx, 401, 403 or network error gets a resend, so a call sends at most twice. Each refusal logs one `[bouncer] sts_retry` warning with `route`, `outcome` (`ok`, `sts_unavailable`, `http_<status>`, `skipped_budget`, or the error name such as `TimeoutError`) and `elapsed_ms` (the call's time when the resend began or was skipped), never the token or an id.
  - Tokens: the token client keeps each token (5-minute lifetime) in memory, and a read after 80 % of its lifetime starts its renewal in the background; a held token is served until 30 s before it expires. Nothing renews a token without a read: every Bouncer call reads all of the app's granted scopes (its own, then the others in the background once its own read settles, one read per scope at a time), so a scope used rarely is renewed by the others' traffic, and only an instance with no Bouncer call between 4 and 4.5 minutes after a mint mints again, on its next call. Each scope is its own STS call (one token per audience per call), so a renewal of all scopes is 3 STS calls for `kilocode-app` and 2 for `kilocode-ai-gateway`. A deployment's first mint waits a random 0 to 2 s after its first Vercel exchange, so its instances spread out, except a mint that an admission call waits for: it skips that jitter (or ends one already running), however long its exchange takes, so a deployment's first mints are then spread only by the exchange step (one instance exchanges, the others poll the Runtime Cache for its token with backoff). Background renewals keep the jitter.
  - Waits: a call waits for a token it does not hold out of its own transport budget (one deadline bounds the wait and the request, so no call takes longer than before), on a cold instance too. Decide and charge-decide wait at most 250 ms (they proceed without a verdict otherwise). Signup-decide waits 1,500 ms, inside its 3 s deadline, because it fails closed without a token. Release and the inline best-effort usage event (sent after the response; it has no outbox, so nothing retries it durably, beyond the one immediate resend after a pre-handler STS refusal) wait 250 ms too. Outbox deliveries (usage and credit events) never wait: a refused row is retried by the next drain, and a per-row wait would stall a drain of up to 200 rows. Whether the deployment's exchanged Vercel token is already held (instance memory or the Runtime Cache, read without exchanging; one check at a time, a miss remembered for 250 ms) only tells a cold start from a slow mint. While the breaker is closed, admission waits that run out with the exchange held (`timeout`) count at most once per their budget, so 10 counts take about 2.5 s of continuous decide timeouts; a token that arrives within a wait resets the count; a cold-start miss (`exchange_pending`) and a wait after the response never count. At 10 the breaker opens and the wait drops to 0 ms until any mint succeeds (`bouncer_sts_breaker_open`, `bouncer_sts_breaker_closed`, warn).
  - Counts: one info line `bouncer_sts_tokens` per instance per minute, written by the first call after the minute ends (an idle instance writes nothing; the instance's first counted call writes one at once), with `attached` (calls that sent a token, by scope), `missed` (calls without one, by scope and reason), `refused` (calls that carried a token and got 401 or 403, by scope and reason: `invalid_token`, `insufficient_scope`, `http_401` for a 401 naming no token error, `http_403` for a 403 naming none), `mint` (`ok` for an STS answer that issued a token, `failed` for a denial, any other answer or a failed request) and `last_mint_age_s` (seconds since the last successful mint, or null). Every line carries `instance`, a random id per process. Missed reasons: `timeout` and `breaker_open` (steady-state paths), `exchange_pending` (a wait that ran out before the deployment's Vercel exchange was held), `not_held` (a call that does not wait), `aborted` (the call's own deadline or caller ended the wait), `denied`, `unavailable`, `load`, `config`. No line carries a token.
- `CRON_SECRET` - Shared secret for authenticated cron endpoints; used in `dev/discord-gateway-cron.ts` and `.env.test`. If the root `.env.local` value is blank, `pnpm dev:env` fills it with a generated value and copies it to `apps/web/.env.development.local`. `[SECRET]`
- `dispatch-invite-email-outbox` - Vercel cron path (`/api/cron/dispatch-invite-email-outbox`) that drains the organization invite-email outbox; reuses `CRON_SECRET` for auth. [SERVER]
- `dispatch-bouncer-credit-event-outbox` - Vercel cron path (`/api/cron/dispatch-bouncer-credit-event-outbox`) that drains the Bouncer credit-event outbox every minute; reuses `CRON_SECRET` for auth. [SERVER]
- `dispatch-bouncer-usage-event-outbox` - Vercel cron path (`/api/cron/dispatch-bouncer-usage-event-outbox`) that retries the Bouncer usage-event outbox every minute; reuses `CRON_SECRET` for auth. [SERVER]
- `expire-credits` - Vercel cron path (`/api/cron/expire-credits`) that expires due personal and organization credit grants every 5 minutes; reuses `CRON_SECRET` for auth. It never triggers auto-top-up. [SERVER]
- `AUTO_ROUTING_USAGE_SCHEDULED_BUILDS_ENABLED` - Turns on the scheduled Auto routing hourly builds of the `auto-routing-usage-rollup` cron (`/api/cron/auto-routing-usage-rollup`, at minutes 12, 27, 42 and 57 UTC, five minutes after `usage-hourly-rollup`) only when exactly `true`. Unset, empty or any other value keeps it off: each invocation answers `{"skipped":"disabled"}` and builds no hours. To disable scheduled processing, unset it (or set it to anything but `true`) on the `kilocode-app` project and redeploy; the explicit backfill script is unaffected. When on, each run builds at most four missing or stale settled UTC hours, newest first, from the last 90 days but never before December 3, 2026, and stops early at its time budget. A failed or timed-out hour, including one cut short by the run's time budget, is not retried until 30 minutes after it failed; the wait doubles per repeated failure up to 24 hours and lives in an expiring Redis key, and other hours keep progressing meanwhile. If Redis cannot be read or written, the run logs `routing_usage_rollup_retry_unavailable` and continues without retry state, still capped at four hours. Each run logs a `routing_usage_rollup_run` line with progress, up to 20 coverage gap ranges and up to 20 deferred hours, each with its total count, runtime, failures and the request count and billed spend differences against general Usage for each mismatched hour; a difference is `null` when its read fails, and the explicit backfill reads and logs no differences. Enable it only with separate approval and production database load monitoring in place. [SERVER]
- `PAID_CREDIT_EXPIRATION_EFFECTIVE_AT` - ISO-8601 instant when new paid credits start receiving a one-calendar-year expiry. Unset or invalid keeps every new purchase non-expiring. Terms are captured at checkout or term start, so pending purchases and annual terms paid earlier keep legacy terms. Apple in-app purchases never expire. Create the `_1year_v2` Google Play credit products before setting it. [SERVER]
- `WORKOS_API_KEY` - WorkOS API key for enterprise SSO and for the `scim-sync` Worker’s Events API polling. The production Worker reads it from its STS bundle and pins `WORKOS_CLIENT_ID`. Local development uses a sandbox WorkOS key and client ID. The key, not the Worker’s `ENVIRONMENT` variable, selects the directory event stream. `[SECRET]`
- `WORKOS_CLIENT_ID` - WorkOS client ID for enterprise SSO. [PUBLIC]

The WorkOS Directory Sync (SCIM) write path is `apps/web/src/app/api/internal/scim/`, authenticated in production with a scoped `web:scim.sync` STS token and documented in `services/scim-sync/README.md`. The endpoints need no variable of their own: they are idempotent upserts keyed on WorkOS identifiers, and `preferredRegion = 'fra1'` puts them beside the PostgreSQL primary they write. `DELETE /api/internal/scim/users/{externalId}/memberships` is the one that is not an upsert — it revokes the directory memberships the bound account holds under the directory named in its required `{ directoryId }` body, for a `dsync.user.deleted` or an update reporting the user inactive, and converges rather than conflicting on an unknown directory user. The body is what scopes it: an account may also hold a membership another tenant's administrator or invitation created, and that is not the emitting directory's to revoke. The Worker holds no database binding and reaches these endpoints over `BACKEND_API_URL`: `https://app.kilo.ai` in production and the local Web server in development. The local profile sends `INTERNAL_API_SECRET` via `x-internal-api-key`.

### AI Providers

- `OPENROUTER_API_KEY` - Primary OpenRouter API key for model inference through the AI gateway; provider definition in `packages/web-shared/src/lib/ai-gateway/providers/definitions/openrouter.ts` pointing to `https://openrouter.ai/api/v1`. `[SECRET]`
- `OPENAI_API_KEY` - OpenAI API key supplied as a managed BYOK credential when managed inference requests route through the Vercel AI Gateway and permit the OpenAI provider. `[SECRET]`
- `OPENAI_CHATGPT_API_KEY` - Partner project key for the delegated "Sign in with ChatGPT" route (`packages/web-shared/src/lib/ai-gateway/openai-chatgpt/routing.ts`); sent as `Authorization: Bearer` alongside the user's `OpenAI-On-Behalf-Of-Token`. OpenAI requires this key to come from the project that owns the OAuth client (`oaiapp_Abz1xcqSQAvvIwtxyemZbXBJ`); a key from another project makes every delegated call fail with an opaque `400 Bad Request`. The web app's metadata cache refresh cron also uses it to store the project's served-model list, so set it on the web project too. `[SECRET]`
- `MISTRAL_API_KEY` - Mistral API key; used in `apps/web/src/lib/embeddings/embedding-providers.ts` for `codestral-embed-2505` embeddings, in the FIM completions proxy at `packages/web-shared/src/lib/ai-gateway/handlers/fim-completions.ts` (routes Mistral Codestral vs. La Plateforme keys), and as a provider config in `packages/web-shared/src/lib/config.server.ts`. `[SECRET]`
- `AI_ATTRIBUTION_ADMIN_SECRET` - Admin secret for the AI Attribution service; sent as `X-Admin-Secret` only outside confirmed production. Production runs `sts-only` and refuses the header. `[SECRET]`
- `ARTIFICIAL_ANALYSIS_API_KEY` - API key for Artificial Analysis (`apps/web/src/lib/model-stats/sync-artificial-analysis.ts`); sent as `x-api-key` header for model benchmarking data sync. `[SECRET]`
- `ENKRYPT_API_KEY` - Kilo-owned Enkrypt API key; sent only in the server-side `apikey` header. Used by Enkrypt score ingestion and by the opt-in organization input guardrail (`enkrypt.input_guardrail` in organization settings), which calls `POST /guardrails/detect` from the AI gateway chat endpoints. Required when Enkrypt ingestion is enabled or any organization enables the guardrail, but optional at application startup; when unset, guardrail-enabled organizations have every scanned request rejected as if Enkrypt were unavailable. Set it on `kilocode-ai-gateway` as well as the web app before enabling the guardrail. See [Enkrypt operations](docs/enkrypt-sync-operations.md) for release gates, monitoring, and independent shutdown controls. `[SECRET]`
- `FAKE_LLM_URL` - Local-only URL for the fake-llm service. Next.js uses it in development to list and route `fake-deterministic` through the real gateway (`apps/web/.env.development.local.example`, `packages/web-shared/src/lib/ai-gateway/local-fake-llm.ts`). The cloud-agent-next E2E driver uses the same var for `/test/*` side channels (`test/e2e/client.ts`, `test/e2e/fake-llm-server.ts`, `test/e2e/README.md`). Defaults to `http://localhost:8811`. Ignored on Vercel. [SERVER]
- `ZAI_CODING_API_URL` - Local-only base URL for the Z.ai Coding Plan direct-BYOK provider, so a mock upstream can refuse requests with the provider's concurrency error (`packages/web-shared/src/lib/ai-gateway/providers/direct-byok/zai-coding.ts`). Honored only in development and ignored on Vercel. [SERVER]

### Vector DBs

- `MILVUS_ADDRESS` - Milvus vector DB address. [SERVER]
- `MILVUS_TOKEN` - Milvus auth token. `[SECRET]`
- `CODE_INDEXING_ENABLED` - Set to `true` to enable cloud managed code indexing. Disabled by default; unset, empty, or any other value keeps the feature off. [SERVER]
- `CODE_INDEXING_ENABLED_USER_IDS` - Comma-separated Kilo user ids that may use code indexing without being an admin (`apps/web/src/lib/code-indexing/util.ts`). Unset or empty enables nobody beyond admins. Kept out of committed configuration because it lists real users. Set it on the `kilocode-app` project before merging the change that moved the list out of source; otherwise the next web deploy removes those users' access. Keep the ids out of the repository. [SERVER]

### Feature Rollouts

- `SANDBOX_V1_ENABLED_IDS` - Comma-separated Kilo user or organization IDs, or `*`. An empty list admits nobody. Configure the same eligible IDs in `services/cloud-agent-next/wrangler.jsonc`, `services/uts/wrangler.jsonc`, and the `kilocode-app` Vercel project. Deploy both Workers after changing their committed variables; a Wrangler deploy replaces dashboard-only values. The three inputs drive different checks and must not be read as one switch: the Web value (`packages/web-shared/src/lib/config.server.ts`, read by the credential form in `packages/web-shared/src/lib/uts-bff/credential-management.ts`) decides whether the Profile token form offers a sandbox credential; the UTS value (`services/uts/src/env.ts`, checked in `services/uts/src/account/routes.ts`) decides whether UTS mints a sandbox token at the account API; and the Cloud Agent Next value (`services/cloud-agent-next/src/v1/admission.ts`) decides whether the Worker admits Sandbox v1 compute. A form can therefore offer a capability that UTS then refuses or that the Worker declines, when the three lists differ. The Profile token form lets an allowed user create a personal sandbox token, or an eligible organization member create a token bound to that organization. Organization access remains subject to live membership and SSO policy. [SERVER]
- `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS` - Comma-separated Kilo user ids that may store a personal GitHub commit signing key. Empty disables it for everyone; `*` enables every user. Read by `apps/web/src/lib/integrations/platforms/github/personal-commit-signing.ts`, which refuses generation and replacement with `FORBIDDEN`, and by `services/git-token-service`, which withholds and refuses signing. Removing a user stops signing immediately, while they can still remove a stored key. Kept out of committed configuration because it lists real users. Set it as an environment variable on the `kilocode-app` Vercel project. On the `git-token-service` Worker, set it as a plain Worker secret with `wrangler secret put GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS`, not as a dashboard variable: a plain variable is not in `wrangler.jsonc`, so the next deploy removes it and silently disables Worker-side signing while Web still allows key setup. [SERVER]
- `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS` - Comma-separated Kilo organization ids whose members may store and use a personal GitHub commit signing key. There is no wildcard, so `*` enrolls no organization. Membership is read from `organization_memberships` for the requesting account, and an entry that is not a UUID is ignored. A member of any listed organization can configure the key in Web settings, and personal Cloud Agent sessions for that member sign commits with it. Removing the membership, by leaving the organization or removing the organization from this list, stops signing immediately, while the member can still remove a stored key. A missing database binding or a failed membership read refuses the account. Read by the same Web module and `services/git-token-service` paths as the user-id list. Kilo's own organization is enrolled in committed configuration: the Web app sets it in `packages/web-shared/src/lib/config.server.ts`, and `services/git-token-service/wrangler.jsonc` lists it in production `vars`. Do not set a Worker secret with the same name: a `vars` entry replaces it on deploy. [SERVER]

### Email & Notifications

- `MAILGUN_API_KEY` - Mailgun API key for transactional email. Used only when `VERCEL_TARGET_ENV` is `production`. `[SECRET]`
- `MAILGUN_DOMAIN` - Mailgun sending domain. Used only when `VERCEL_TARGET_ENV` is `production`. [SERVER]
- `LOCAL_EMAIL_OPEN_BROWSER` - Set to `false` to stop locally captured emails from opening in a browser tab. Defaults to opening each capture. Local development only. [SERVER]
- `LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST` - Set to `1` to capture automated-test emails under `dev/logs/emails/` instead of suppressing them, so browser end-to-end tests can read emailed codes. Ignored when `VERCEL_TARGET_ENV` or `VERCEL_ENV` is set. Only the Playwright web server sets it. [SERVER]

When `VERCEL_TARGET_ENV` is absent in local development or a script process, transactional messages are captured as owner-only clickable HTML under `dev/logs/emails/` instead of being sent. Automated tests (including `IS_IN_AUTOMATED_TEST`) and non-production Vercel targets suppress provider delivery and report successful no-op delivery. A production-mode process without `VERCEL_TARGET_ENV` fails delivery as a configuration error so retryable email markers are not consumed as successful sends.

### Slack

- `SLACK_CLIENT_ID` - Slack OAuth app client ID. [PUBLIC]
- `SLACK_CLIENT_SECRET` - Slack OAuth app client secret. `[SECRET]`
- `SLACK_SIGNING_SECRET` - Slack request signing secret for webhooks. `[SECRET]`
- `SLACK_ENCRYPTION_KEY` - Encrypts the Slack bot token at rest (AES-256-GCM) in the Chat SDK state store. Generate with `openssl rand -base64 32`; must decode to exactly 32 bytes or `apps/web` fails at startup. `[SECRET]`
- `SLACK_CREDENTIAL_KEYSET_JSON` - RSA keyset for encrypting Slack bot credentials at rest, as JSON or base64-encoded JSON: `{"active":{"keyId":"...","publicKeyPem":"..."},"decrypt":[{"keyId":"...","privateKeyPem":"..."}]}`. Web holds the private half because the Slack webhook decrypts in-process; the active key ID must also appear in `decrypt` with a private key. `[SECRET]`
- `SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL` - Slack incoming webhook used by server-side Admin UI code to send events, summaries, reminders, and actions. `[SECRET]`
- `SLACK_USER_FEEDBACK_WEBHOOK_URL` - Slack incoming webhook for user feedback. [SERVER]

### Feature Flags

- `ENKRYPT_SYNC_ENABLED` - Enables daily Enkrypt ingestion and mapped-model catalog enrollment only when exactly `true`; defaults to disabled. Does not enable publication. Configure the API key and an external monitor for the read-only health endpoint before enabling. [SERVER]
- `ENKRYPT_PUBLICATION_ENABLED` - Exposes stored Enkrypt scores through public model catalogs and model-statistics endpoints only when exactly `true`; defaults to disabled. Does not enable ingestion. Keep disabled until redistribution approval and the release gates in [Enkrypt operations](docs/enkrypt-sync-operations.md) are satisfied. Disabling suppresses existing and cached scores after the updated deployment is serving traffic; previously delivered client responses cannot be recalled. [SERVER]
- `KILOCLAW_BILLING_ENFORCEMENT` - Feature flag controlling KiloClaw billing enforcement. [SERVER]
- `BRIEFING_DEBUG` - Enables verbose debug logging for the KiloClaw morning briefing plugin; checked in `services/kiloclaw/plugins/kiloclaw-morning-briefing/src/index.ts`. [SERVER]
- `KILOCLAW_GOOGLE_LEGACY_MIGRATION_FAILED` - Set when the legacy Google migration flow fails in the KiloClaw controller. [SERVER]
- `KILOCLAW_GOOGLE_LEGACY_MIGRATION_REASON` - Human-readable reason for legacy Google migration failure in the KiloClaw controller. [SERVER]
- `IMPACT_ADVOCATE_DEBUG_LOGGING` - Enables verbose Impact Advocate debug logs. [SERVER]
- `IMPACT_REFERRAL_DEBUG` - Enables verbose Impact referral debug logs. [SERVER]

### Impact.com Affiliate/Advocate

- `CONTRIBUTOR_CHAMPION_TEAM_EMAILS` - Optional comma-separated list of internal team emails excluded from the Contributor Champions leaderboard. STS-backed and runtime-enrolled (optional when unset): stored in Infisical `/shared` and granted to `web`. `[SECRET]`
- `IMPACT_ACCOUNT_SID` - Impact.com account SID for API auth. STS-backed and runtime-enrolled: stored in Infisical `/shared` and granted to `web`. `[SECRET]`
- `IMPACT_AUTH_TOKEN` - Impact.com API auth token for affiliate/click events. `[SECRET]`
- `IMPACT_ADVOCATE_ACCOUNT_SID` - Impact.com account SID for Advocate (referral) API. STS-backed and runtime-enrolled: stored in Infisical `/shared` and granted to `web`. `[SECRET]`
- `IMPACT_ADVOCATE_AUTH_TOKEN` - Impact.com Advocate API auth token. `[SECRET]`
- `IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID` - Impact.com Advocate program ID for the Kilo Pass referral program. [SERVER]
- `IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID` - Impact.com Advocate widget ID for the Kilo Pass referral program. [SERVER]
- `IMPACT_ADVOCATE_TENANT_ALIAS` - Impact.com Advocate tenant alias. [SERVER]
- `IMPACT_ADVOCATE_API_BASE_URL` - Impact.com Advocate API base URL. Defaults to `https://app.referralsaasquatch.com`. [SERVER]
- `IMPACT_CAMPAIGN_ID` - Impact.com campaign ID for event tracking. [SERVER]

### Cloudflare Analytics

- `CLOUDFLARE_ACCOUNT_ID` - Cloudflare account ID used as the GraphQL `accountTag` for Containers Analytics queries and admin dashboard deep links; used in `packages/web-shared/src/lib/config.server.ts` and `apps/web/src/lib/cloudflare/container-usage-analytics.ts`. [SERVER]
- `CLOUDFLARE_ANALYTICS_API_TOKEN` - Cloudflare API token with **Account Analytics: Read** only, used by the web app to query `containersUsageAdaptiveGroups` for on-demand admin reconciliation; used in `packages/web-shared/src/lib/config.server.ts` and `apps/web/src/lib/cloudflare/container-usage-analytics.ts`. Optional at process start — missing values surface as actionable errors at point of use. `[SECRET]`

### R2 / Object Storage

- `R2_ACCOUNT_ID` - Cloudflare R2 account ID for CLI session storage. [SERVER]
- `R2_ACCESS_KEY_ID` - R2 access key ID for CLI session storage. `[SECRET]`
- `R2_SECRET_ACCESS_KEY` - R2 secret access key for CLI session storage. `[SECRET]`
- `R2_CLI_SESSIONS_BUCKET_NAME` - R2 bucket name for CLI session blobs. [SERVER]
- `R2_API_REQUEST_LOG_BUCKET_NAME` - R2 bucket for `api_request_log_2` request and response bodies, stored as `YYYY/MM/DD/<id>.json`. [SERVER]
- `R2_API_REQUEST_LOG_ACCESS_KEY_ID` - R2 access key ID used only for the API request log bucket; uses the `R2_ACCOUNT_ID` account. `[SECRET]`
- `R2_API_REQUEST_LOG_SECRET_ACCESS_KEY` - R2 secret access key paired with `R2_API_REQUEST_LOG_ACCESS_KEY_ID`. `[SECRET]`
- `R2_AI_PROVIDER_METADATA_BUCKET_NAME` - Optional R2 bucket for AI provider metadata; `<microdollar_usage id>.json` contains the version-1 gateway routing decision, optional `vercel: { metadata }`, and optional `enkrypt` (the organization's input guardrail settings and scan steps, without prompt text), and optional `byok_failover_attempts` (ordered upstream attempts for BYOK and partner failover, including provider, status, error code, and duration). [SERVER]
- `R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID` - Dedicated R2 access key ID for the AI provider metadata bucket; uses the `R2_ACCOUNT_ID` account. `[SECRET]`
- `R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY` - R2 secret access key paired with `R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID`. `[SECRET]`
- `R2_WEBHOOK_EVENTS_BUCKET_NAME` - Optional R2 bucket for the payload and headers of GitHub and GitLab `webhook_events_v2` rows, stored as one JSON object `{ payload, headers }` at `YYYY/MM/DD/<id>.json` (UTC date of `created_at`); the rows store NULL in both columns. Code never deletes these objects, so the bucket must have an R2 object lifecycle rule that deletes objects 30 days after upload, matching the table's partition retention; that rule is also the only deletion for released events and deleted users (see `apps/web/AGENTS.md`). While it is unset (local development and tests), or while its access key is not configured, the rows store the payload and headers instead and a warning is logged for each event. [SERVER]
- `R2_WEBHOOK_EVENTS_ACCESS_KEY_ID` - Dedicated R2 access key ID for the webhook events bucket, from an R2 API token with Object Read & Write on that bucket only; uses the `R2_ACCOUNT_ID` account. Required when `R2_WEBHOOK_EVENTS_BUCKET_NAME` is set; read through STS in production together with the secret access key. `[SECRET]`
- `R2_WEBHOOK_EVENTS_SECRET_ACCESS_KEY` - R2 secret access key paired with `R2_WEBHOOK_EVENTS_ACCESS_KEY_ID`, read through STS in production. `[SECRET]`

## AI Gateway Secure Proxy (apps/ai-gateway-secure-proxy)

The proxy accepts only STS service tokens. Non-secret configuration is set on the `kilocode-ai-gateway-secure-proxy` Vercel project. See [DEVELOPMENT.md](DEVELOPMENT.md#b-add-or-rotate-a-production-secret) for STS-backed credentials.

- `KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN` - This deployment environment's own canonical HTTPS origin: exactly `https://` plus host and optional port, with no path, query, fragment or credentials; read in `apps/ai-gateway-secure-proxy/src/lib/credential-admission.ts`. It is the `resource` of the STS protected-resource metadata at `/.well-known/oauth-protected-resource` and is named in every STS challenge. Never derived from the request host or `VERCEL_URL`. On Vercel, only `VERCEL_ENV=production` together with `VERCEL_TARGET_ENV=production` selects an STS environment. All other targets, including retired staging, are refused. When the deployment has no valid origin or STS environment, the proxy refuses requests with 500 and the metadata route returns 404. `[SERVER]`
- `KILO_AI_GATEWAY_SECURE_PROXY_LOCAL_STS_FIXTURE` - Local only: never set on the `kilocode-ai-gateway-secure-proxy` Vercel project. For a local test off Vercel, set to `1` to verify STS service tokens against the local issuer `sts-local` serves on loopback (`http://localhost:8825`, the development environment with its own keys); the origin defaults to the local `next dev` origin when `KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN` is unset. Any other value, or any value where `VERCEL`, `VERCEL_ENV` or `VERCEL_TARGET_ENV` is set, refuses every request that reaches the STS check with 500. `[SERVER]`

### AI Gateway sender (kilocode-ai-gateway)

- The gateway forwards to the Secure Proxy using an `ai-gateway-secure-proxy:request.forward` service token from its own STS environment and Vercel identity. If a cold mint does not finish within the request's wait budget, the request returns 503 `temporarily_unavailable` without forwarding. A misconfigured identity or origin, or a token denied by STS, returns 500 `secure_proxy_credential_misconfigured` without forwarding.
- `SECURE_PROXY_EXPECTED_ORIGIN` - The only proxy origin that may receive a forward token, exactly an `https:` origin with no path, query, fragment or credentials. Set it to the same value as the proxy deployment's `KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN`. An unset, invalid, or non-matching origin refuses the forward before any token read. `[SERVER]`

## Services

### Notifications Worker

- `APNS_TEAM_ID` - Apple Developer team ID for the token-based APNs key used to send Live Activity pushes. Set in `services/notifications/wrangler.jsonc` under `vars`. [SERVER]
- `APNS_KEY_ID` - APNs key identifier (`kid`) for the Live Activity push key. Set beside `APNS_TEAM_ID`. [SERVER]
- `APNS_PRIVATE_KEY` - PKCS#8 ES256 `.p8` private key contents for APNs provider-token signing. Stored as one line: the PEM decoder strips every whitespace character, so the newlines are not needed. Store the key in the Secrets Store first, then add its `secrets_store_secrets` binding; a binding for a missing secret fails the deploy. `[SECRET]`
- `APNS_TOPIC` - iOS app bundle id (`com.kilocode.kiloapp`); Live Activity pushes use `<topic>.push-type.liveactivity`. Already set in `vars`. [SERVER]
- `KILO_WEB_API_BASE_URL` - Base origin of the web app, used to reach the internal `glanceable-agents-snapshot` route; `https://app.kilo.ai` in production. [SERVER]

Until all four values reach the worker it logs `APNs Live Activity credentials missing` and skips Live Activity pushes. Every other glanceable delivery, including the Expo aggregate push, keeps working.

The key is team-scoped for all topics and valid in both the sandbox and production APNs environments. A backup of the `.p8` lives in Infisical (`kilo` project, `/workloads/notifications/NOTIFICATIONS_APNS_PRIVATE_KEY`); Apple never serves it a second time.

### KiloClaw Controller

- `KILOCODE_API_KEY` - API key used by the KiloClaw controller for internal gateway identity. `[SECRET]`
- `FLY_MACHINE_ID` - Fly.io machine ID; auto-injected by the Fly runtime, used in `services/kiloclaw/controller/src/checkin.ts` for machine identity. [SERVER]
- `KILOCLAW_MACHINE_CPU_KIND` - CPU architecture label used in KiloClaw gateway health checks/tests. [SERVER]
- `KILOCLAW_RUNTIME_PROVIDER` - Runtime provider identifier used in KiloClaw gateway tests (e.g. `fly`). [SERVER]
- `OPENCLAW_OAUTH_DIR` - Directory path for OpenClaw OAuth credentials; managed by OpenClaw runtime. [SERVER]
- `OPENCLAW_STATE_DIR` - Directory path for OpenClaw persistent state; managed by OpenClaw runtime. [SERVER]
- `GOG_KEYRING_PASSWORD` - Password for the legacy Google keyring migration in KiloClaw controller. `[SECRET]`
- `KILOCLAW_PROVISION_LOCK_POOL_MAX` - Max concurrency for KiloClaw provision locks; used in `apps/web/src/lib/kiloclaw/provision-lock.ts`. [SERVER]
- `OPENCLAW_GATEWAY_TOKEN` - Token for authenticating with the OpenClaw gateway. Used by `kiloclaw` plugins (kilo-chat, morning-briefing) and OpenClaw internals. `[SECRET]`
- `KILOCLAW_KILO_CLI` - Set by the KiloClaw controller route when the Kilo CLI is invoking a run; gates CLI-specific code paths in `services/kiloclaw/controller/src/routes/kilo-cli-run.ts`. [SERVER]
- `KILO_API_KEY` - API key for the Kilo API; used by CLI run route and customizer plugin tests. `[SECRET]`

### KiloClaw Plugins

- `KILOCLAW_CONTROLLER_URL` - Base URL for the KiloClaw controller service; used across plugins (kilo-chat, morning-briefing) and tests. [SERVER]
- `KILOCLAW_SANDBOX_ID` - Sandbox identifier for isolated KiloClaw execution environments; used by morning-briefing plugin. [SERVER]
- `KILOCLAW_USER_LOCATION` - User location string used by the morning briefing plugin for timezone-aware scheduling. [SERVER]
- `KILOCLAW_USER_TIMEZONE` - User timezone string used by the morning briefing plugin. [SERVER]
- `LINEAR_API_KEY` - Linear API key for issue integration in the morning briefing plugin. `[SECRET]`
- `KILOCHAT_BASE_URL` - Base URL for the KiloChat service. [SERVER]
- `KILO_API_URL` - Kilo API base URL used by the customizer Exa web search plugin. [SERVER]
- `KILOCODE_API_BASE_URL` - KiloCode API base URL for the customizer plugin. [SERVER]
- `KILOCODE_ORGANIZATION_ID` - Organization ID for KiloCode API calls. [SERVER]
- `OPENCODE_CONFIG_CONTENT` - JSON/Toml/YAML string containing OpenCode configuration injected into agent environments at runtime (used as an alternative to `KILO_CONFIG_CONTENT`). [SERVER]
- `KILO_CONFIG_CONTENT` - JSON/Toml/YAML string containing Kilo configuration injected into agent environments at runtime (session config, skills, etc.); read by `@kilocode/sdk`. [SERVER]

### Cloud Agent Services

Cloud Agent Sentry coverage is explicit, not blanket Durable Object instrumentation.
It captures unexpected Worker HTTP/tRPC, queue and scheduled exceptions,
control-plane wrapper startup/crash failures, and exceptions from the instrumented
exports in
`services/cloud-agent-next/src/index.ts`: `SandboxSession`, `SandboxControl`,
`SandboxContainers`, `StreamTicketNonceDO`, and `UserKiloFacade`.

`EnvironmentBuild` and `VercelSnapshotBuild` are outside this rollout. Their build
status, failure records and structured logs remain the investigation path;
unexpected standalone RPC/alarm exceptions in those classes are not guaranteed to
reach Sentry. Raw `SandboxContainment` and `SandboxSmallContainment` exports are also excluded: they
retain the SDK container lifecycle, billing hooks and outbound-handler registration
without Sentry wrapping. The control-plane wrapper's own crash reporting is
independent of these exports.
Abrupt OOM/SIGKILL failures and synthetic session failure events are not captured.

- `KILOCODE_TOKEN` - Auth token for KiloCode/Session service identity; used by the Cloud Agent Next wrapper. `[SECRET]`
- `KILOCODE_TOKEN_FILE` - Path to a file containing the KiloCode token (alternative to the env var). [SERVER]
- `KILO_SESSION_INGEST_URL` - URL used by the Cloud Agent Next wrapper to ingest session data. [SERVER]
- `KILO_PLATFORM` - Target platform identifier used by the Cloud Agent Next wrapper (`darwin`, `linux`, etc.). [SERVER]
- `WRAPPER_LOG_PATH` - File path for the Cloud Agent Next wrapper's log output. An empty or unset value means `/opt/kilo-cloud/logs/kilocode-control-wrapper.log`. [SERVER]
- `CLOUD_AGENT_SENTRY_DSN` - Optional Worker-owned Sentry DSN for the `kilo-code/kilo-cloud-agent` project, used for Cloud Agent exceptions and wrapper crashes. Forwarded only at wrapper launch, never taken from agent profiles. Missing or invalid disables reporting. [SERVER]
- `CLOUD_AGENT_SENTRY_ENVIRONMENT` - Cloud Agent Sentry environment label; defaults to `production` when absent. Invalid nonempty labels disable reporting. Configuration warnings name the variable once per process or Worker isolate, without its value. Use a separate label for nonproduction deployments. [SERVER]
- `KILO_BIN_PATH` - Path or name of the `kilo` CLI binary; used by `services/cloud-agent-next/scripts/update-default-slash-commands.mjs`. [SERVER]
- `WORKSPACE_PATH` - Filesystem path of the agent workspace. [SERVER]
- `SESSION_ID` - Reserved session identifier for the `cloud-agent-next` runtime; reserved in `RESERVED_ENV_VARS`. [SERVER]
- `SANDBOX_SELECTION_IDS` - Comma-separated user or org IDs allowed to choose a Cloud Agent sandbox size. Paid Cloud Agent billing enrollment and Vercel BYOC enrollment also enable selection without this allowlist. `*` includes personal accounts. Production `wrangler.jsonc` sets the allowlist, so a deploy overwrites the Cloudflare dashboard value. Wrangler `dev` and `.dev.vars.example` default to `*`. [SERVER]
- `WORKSPACE_SNAPSHOT_IDS` - User and organization IDs enrolled in private workspace snapshots, independent of prepared environment snapshots. `*` enrolls everyone. An empty value disables capture. Eligible registered workspaces use Cloudflare Containers or AWS EC2. Sibling sessions share one snapshot. Snapshots may contain workspace secrets. The production Wrangler default is `*`. The dev default is empty. [SERVER]
- `CLOUD_WAKEUP_ORG_IDS` - Comma-separated organization UUIDs permitted to schedule Cloud Agent chat wakeups. In production, set this as an encrypted secret on the `cloud-agent-next` Worker so the list survives routine deployments. Do not set it as a plain-text dashboard variable or in production `wrangler.jsonc` `vars`. Local and test configs default to empty. Surrounding whitespace is ignored. An unset, empty, or invalid list disables wakeups; there is no wildcard. Personal chats are not eligible. [SERVER] [SECRET]
- `RUNTIME_PROXY_ORIGIN_ENFORCE_IDS` - Comma-separated user or paying organization IDs whose Cloud Agent sandboxes require the runtime proxy origin proof. Matching either enables enforcement on providers whose platform egress adds the proof. `*` covers all owners on those providers (Cloudflare Containers and Vercel). AWS BYOC is not covered until its egress adds the proof. Empty or unset enforces nothing. The Sandbox DO reads it on each request, so removing an ID stops enforcement at once. `wrangler.jsonc` does not set it. Wrangler deploys remove plain-text dashboard variables, so set it as an encrypted secret to keep it across deploys. [SERVER]
- `WORKSPACE_ARTIFACTS_BUCKET` - Private R2 binding for synchronized workspace artifacts. Production uses `cloud-agent-workspace-artifacts`; dev uses `cloud-agent-workspace-artifacts-dev`. Objects are keyed `<sandboxId>/<uuid>` and are never served publicly. [SERVER]
- `WORKSPACE_ARTIFACTS_BUCKET_NAME` - Name of the artifacts bucket used as the S3 bucket in presigned download URLs. Must match the `WORKSPACE_ARTIFACTS_BUCKET` binding. Presigned downloads reuse the attachments read-only S3 key (`R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID` / `R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY`); the operator must add the artifacts bucket to that token's read scope. [SERVER]
  - Do not ship lifecycle retention until there is durable artifact cleanup for pending runtime deletions and account erasure. Pending deletions can fail before the Sandbox DO queues cleanup, and account erasure bypasses that DO. Both paths can leave index rows and R2 objects behind. Once cleanup is in place, remove the old 15-day R2 expiration rule from both artifact buckets before deploying. Deployment does not change bucket rules. An upload-age rule deletes files from live workspaces and leaves their index entries behind.
- `PREVIEW_HOST_SUFFIX` - Hostname suffix the Cloud Agent Next Worker dispatches preview hosts under; a preview host is `p<port>-<workspace-uuid-hex>.<suffix>`. Unset or empty disables preview dispatch and the `/preview/open` hop, and the web app hides the preview button (it reads availability from the Worker's `getPreviewOptions`). The web app needs no preview setting. Production `wrangler.jsonc` sets `cloud-agent.kiloapps.ai`. `services/cloud-agent-next/.dev.vars.example` sets `localhost`. [SERVER]
- `E2E_MODEL_VALIDATION_BASE_URL` - E2E-only base URL for Cloud Agent Next model validation. Only the deployed e2e Worker config sets it (`test/e2e/deploy/render-e2e-worker-config.mjs`), to point validation at the fake-LLM catalogue. It is honoured only when its origin equals the origin of `KILO_OPENROUTER_BASE`; otherwise validation uses `KILOCODE_BACKEND_BASE_URL`. Unset in production. [SERVER]
- `BYOC_VERCEL_IDS` - Comma-separated user or organization IDs enrolled in customer-paid Vercel compute. Empty is off; `*` enrolls both personal accounts and organizations. An enrolled owner fails closed when its ready credential is absent. [SERVER]

Cloud Agent Next uses binding identity for its scoped Session Ingest proxy and history export calls. The separate Session Ingest runtime-token mint requests an STS token for audience `uts` and scope `uts:session-ingest.runtime-mint` (`services/cloud-agent-next/src/session-ingest-runtime-token.ts`). UTS admits that scope at `POST /internal/session-ingest/runtime-tokens`, but the STS scope registry and policy files do not grant it. Sessions with no parent lease skip the mint.
- Production Cloud Agent Next requires route-scoped STS for internal HTTP and tRPC requests. Balance bypass requires its own scoped token, and mixed credentials are refused. Local development still accepts the shared key.
- Production Cloud Agent Next sends scoped STS to the canonical Web origins for BYOC credential lookup and pull request refresh, and for registered Web and Webhook Agent Ingest callback routes. Typed Security Auto Analysis callbacks use its service binding. Local HTTP callbacks keep their stored headers.
- `BYOC_AWS_IDS` - User or organization IDs enrolled in AWS EC2 compute, comma separated. An empty value disables enrollment. `*` enrolls all owners. `org:*` enrolls every organization and no personal account. Enrollment does not change Kilo-hosted container billing. [SERVER]
- `BYOC_RETAINED_DISK_IDLE_MS` - How long a stopped AWS EC2 chat workspace with no interactive session keeps its retained root disk before the Worker releases it, in milliseconds. A resume before the deadline cancels the release; a `sandbox_v1` workspace is never released. Unset or invalid keeps 10 minutes. Deleting a session starts the same grace period when it removes the last route. `wrangler.jsonc` does not set it, so the code default applies. See `services/cloud-agent-next/docs/aws-byoc.md`. [SERVER]
- `BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS` - The same release period for a stopped AWS EC2 workspace that ever had an interactive session (`cloud-agent-web`, `desktop`, `agent-manager`), in milliseconds. Unset or invalid keeps 14 days. The workspace records the classification when an interactive route attaches, so retiring routes on stop cannot shorten the period. `wrangler.jsonc` does not set it, so the code default applies. [SERVER]
- `CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE` - Default-off Cloud Agent Next Worker rollout gate for the dedicated `compute_account_limit_reached` failure classification when a BYOC AWS account quota refuses a sandbox create. Set to exact `1` only after the compatible report-queue consumer and Session DO report outbox readers are deployed on every active revision; absent or any other value keeps the legacy `container_limit_reached` classification. `wrangler.jsonc` does not set it. See `services/cloud-agent-next/docs/runtime-rollout.md`. [SERVER]
- `AWS_BYOC_KILO_ROLE_ARN` - Fixed Kilo role assumed before the customer role. [SERVER]
- `AWS_BYOC_CREDENTIALS` - Private bootstrap credentials that can only assume the Kilo role. [SERVER]
- `AWS_EC2_BYOC_RELEASE` - Operator JSON manifest for the private EC2 template and approved host AMI. A missing manifest disables EC2 setup. [SERVER]
- `AWS_EC2_HOST_AMI_IDS` - Comma-separated EC2 host AMI IDs approved for setup and runtime launch. [SERVER]
- `HOME` - Reserved in `RESERVED_ENV_VARS` for cloud-agent-next session home management. [SYSTEM]

### Auto Routing Worker

- `KILO_AI_GATEWAY_BASE_URL` - Origin of the AI gateway that `services/auto-routing` asks which custom router gateway entries the organization model policy denies (`/api/v1/internal/auto-routing/denied-models`). A `wrangler.jsonc` var for production; `pnpm dev:env` writes the local gateway port to `.dev.vars`. [SERVER]
- `AUTO_ROUTING_DECISION_SECRET` - HMAC secret that signs custom router decision IDs; the AI gateway verifies them with the same value. Production Secrets Store name `AUTO_ROUTING_DECISION_SECRET_PROD`; locally `pnpm dev:env` seeds it from `.env.local`. `[SECRET]`

### Other Services

- `DOCKER_SOCKET` - Path or URL for the Docker daemon socket; `services/cloud-agent-next/scripts/dev.sh` maps it to `DOCKER_HOST` for local Wrangler. [SERVER]
- `SECRET` - Generic secret env var used in `services/kiloclaw/src/auth/sandbox-id-adversarial.test.ts` for sandbox auth tests. `[SECRET]`
- `SESSION_SHARE_JWT_SECRET_PROD` - Secrets Store binding of `services/session-ingest` that signs and verifies public session share tokens. Only that Worker reads it, so `pnpm dev:env` generates a random local value (`@dev-generate base64 32`) and no `.env.local` key is needed. `[SECRET]`

## Browser Extension (apps/extension)

- `VITE_POSTHOG_API_KEY` - PostHog public project API key baked into extension builds; read in `apps/extension/src/shared/analytics.ts`; absent → analytics disabled. [PUBLIC]
- `VITE_KILO_API_BASE_URL` - Selects the Kilo API base URL at build time; read in `apps/extension/src/shared/auth.ts`. [PUBLIC]
- `VITE_CLOUD_AGENT_WS_URL` - WebSocket URL for Cloud Agent Next streaming from the extension; read in `apps/extension/src/shared/cloud-agent-config.ts`. Falls back to localhost during `wxt serve` and the production Cloud Agent endpoint otherwise. [PUBLIC]
- `VITE_SESSION_INGEST_WS_URL` - WebSocket URL for session ingest from the extension; read in `apps/extension/src/shared/cloud-agent-config.ts`. Falls back to localhost during `wxt serve` and the production session ingest endpoint otherwise. [PUBLIC]

## Mobile

- `API_BASE_URL` - Base HTTPS URL for the mobile app's API (e.g. `https://api.kilo.ai`). Bundled into the binary. [PUBLIC]
- `WEB_BASE_URL` - Base HTTPS URL for the mobile in-app web views (e.g. `https://app.kilo.ai`). Bundled into the binary. [PUBLIC]
- `CLOUD_AGENT_WS_URL` - WebSocket URL for Cloud Agent Next streaming in the mobile app. Bundled into the binary. [PUBLIC]
- `SESSION_INGEST_WS_URL` - WebSocket URL for session ingest from the mobile app. Bundled into the binary. [PUBLIC]
- `EXPO_PUBLIC_SESSION_SYNC_URL` - Native remote preview relay URL for development bundles, inlined into the JS bundle. The preview requires `__DEV__` and an explicit isolated Worker URL; `pnpm dev:env:mobile` writes the local session-sync Worker URL (`http://<host>:8817`), and `pnpm dev:start session-sync` starts that Worker. Release bundles ignore this setting and expose neither the Profile entry nor the `/native-remote` screen. [PUBLIC]
- `APPSFLYER_DEV_KEY` - AppsFlyer development key for mobile attribution. Bundled into the binary (not secret — it's a device-level SDK key). [PUBLIC]
- `APPSFLYER_APP_ID` - AppsFlyer app ID for mobile attribution tracking. [PUBLIC]
- `EVENT_SERVICE_URL` - WebSocket URL for the event service from mobile. Bundled into the binary. [PUBLIC]
- `NOTIFICATIONS_URL` - HTTP URL for the push-notifications backend from mobile. [PUBLIC]
- `POSTHOG_API_KEY` - PostHog public project key for the mobile app's analytics and feature-flag evaluation, read as `posthogApiKey` in `apps/mobile/src/lib/env-keys.js` and required at startup by `apps/mobile/src/lib/config.ts`. Use the same PostHog project as the web app's `NEXT_PUBLIC_POSTHOG_KEY`: one person's flag then evaluates identically on both clients. [PUBLIC]
- `GOOGLE_PLAY_INTEGRITY_PROJECT_NUMBER` - Google Cloud project number for Play Integrity, read only by the mobile build (`apps/mobile/app.config.ts` and `apps/mobile/src/lib/env-keys.js`); it ships in the bundle and is an identifier, not a secret. The web app's Play Integrity verifier does not read it. Required for a production mobile build, and an EAS production environment without it fails the release workflow check. [PUBLIC]
- `EXPO_PUBLIC_POSTHOG_DEV_HOST` - Development-only PostHog API host for flag evaluation, such as a local mock. A development build contacts no PostHog project and resolves every flag to its default unless this is set; a release build ignores it. Read in `apps/mobile/src/lib/analytics/posthog.ts`, inlined into the bundle. [PUBLIC]
- `MOBILE_DEV_HOST` - LAN host override for mobile dev (replaces `localhost` on physical devices); read in `dev/local/mobile-env.ts`. [SERVER]

## Tests / Dev

- `IS_IN_AUTOMATED_TEST` - Set to `1` to put the app in automated-test mode (e.g. skip Turnstile challenges). [SERVER]
- `CANDIDATE_TAG` - Tag string used by `scripts/test-rollout-bucket.mjs` to test rollout bucket assignment. [SERVER]
- `PERCENT` - Percentage value (0-100) used by `scripts/test-rollout-bucket.mjs` when testing rollout bucket logic. [SERVER]
- `CF_AE_TOKEN` - Cloudflare Account/Enterprise API token for the local dev CLI (`dev/local/cli.ts`). `[SECRET]`
- `KILO_PORT_OFFSET` - Port offset for the local dev tmux dashboard; applied by `dev/local/cli.ts` and `dev/local/services.ts` to prevent port conflicts. [SERVER]
- `COMPOSE_PROJECT_NAME` - Docker Compose project for the local infrastructure; written to `dev/.env` by `dev/local/infra-env.ts` so a worktree with a port offset owns its own containers and volumes. [SERVER]
- `KILO_POSTGRES_PORT`, `KILO_REDIS_PORT`, `KILO_REDIS_HTTP_PORT`, `KILO_GRAFANA_PORT` - Host ports for the local infrastructure containers; written to `dev/.env` by `dev/local/infra-env.ts`, read by `dev/docker-compose.yml`. Default to 5432, 6379, 8079, and 4000. [SERVER]
- `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` - Overrides the `localConnectionString` each `wrangler.jsonc` commits, so a worktree's workers reach that worktree's database; set on every worker command by `dev/local/services.ts`. [SERVER]
- `STS_LOCAL_IDENTITY_ENABLED` - Local only: set to exact `true` to let a non-development process present the loopback workload identity from `STS_LOCAL_IDENTITY_FILE`; read in `packages/web-shared/src/lib/sts-local-identity.ts`. A production-mode local web server (`next build` and `next start`, which set `NODE_ENV=production`) needs it to read the local STS bundle for interactive UTS browser sessions. Development runs present the identity without it. It never applies with `VERCEL=1`, and only the loopback issuer `sts-local` serves (`http://localhost:8825`) is accepted, so no deployment can present it. See [DEVELOPMENT.md](DEVELOPMENT.md#production-mode-web-server-for-server-sentry-qa). [SERVER]

## E2E

- `DATABASE_URL` - Postgres URL for E2E test runs across `cloud-agent-next` and `kiloclaw` E2E suites. `[SECRET]`
- `WORKER_URL` - Base URL of the worker under test (Kiloclaw E2E). [SERVER]
- `E2E_GIT_URL` - Git server URL for E2E tests (clones repos during runs). [SERVER]
- `E2E_MODEL` - Model identifier string for E2E inference tests (e.g. a fake/small model name). [SERVER]
- `KILOCLAW_USER_LOCATION` - User location parameter for lifecycle tests of the morning briefing plugin. [SERVER]
- `KILOCLAW_USER_TIMEZONE` - User timezone parameter for lifecycle tests of the morning briefing plugin. [SERVER]

## Centralized Non-Secret Environment Variables

<!-- BEGIN GENERATED NON-SECRET ENV CATALOG -->
<!-- Auto-generated from config/env/ by @kilocode/env-config. Do not edit manually. -->

| Variable | Targets | Dev | Production | Description |
|---|---|---|---|---|
| `AGENT_ENV_VARS_PUBLIC_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQklqQU5CZ2txaGtpRzl3M…` | Production non-secret Vercel config for AGENT_ENV_VARS_PUBLIC_KEY. |
| `ANACONDA_CLIENT_ID` | `vercel:kilocode-app` | — | `8272288e-e862-4a1d-b31f-f06974b24c3f` | Production Anaconda OAuth client identifier. |
| `API_URL` | `worker:code-review-infra` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `API_URL`. |
| `APNS_KEY_ID` | `worker:notifications` | — | `KRYMZL626P` | Cloudflare Worker Wrangler non-secret variable `APNS_KEY_ID`. |
| `APNS_TEAM_ID` | `worker:notifications` | — | `X96D76J65Z` | Cloudflare Worker Wrangler non-secret variable `APNS_TEAM_ID`. |
| `APNS_TOPIC` | `worker:notifications` | — | `com.kilocode.kiloapp` | Cloudflare Worker Wrangler non-secret variable `APNS_TOPIC`. |
| `APPLE_APP_APPLE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `6761193135` | Production non-secret Vercel config for APPLE_APP_APPLE_ID. |
| `APPLE_APP_BUNDLE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `com.kilocode.kiloapp` | Production non-secret Vercel config for APPLE_APP_BUNDLE_ID. |
| `APPLE_IAP_ENVIRONMENT` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `Production` | Production non-secret Vercel config for APPLE_IAP_ENVIRONMENT. |
| `APPLE_IAP_ISSUER_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `cb10bd2a-79e4-4162-8485-241b42909f42` | Production non-secret Vercel config for APPLE_IAP_ISSUER_ID. |
| `APPLE_IAP_KEY_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `KG897NQTQV` | Production non-secret Vercel config for APPLE_IAP_KEY_ID. |
| `APPLE_TEAM_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `X96D76J65Z` | Production non-secret Vercel config for APPLE_TEAM_ID. |
| `ATTEST_APPLE_BUNDLE_ID` | `worker:uts` | — | `com.kilocode.kiloapp` | Cloudflare Worker Wrangler non-secret variable `ATTEST_APPLE_BUNDLE_ID`. |
| `ATTEST_APPLE_TEAM_ID` | `worker:uts` | — | `X96D76J65Z` | Cloudflare Worker Wrangler non-secret variable `ATTEST_APPLE_TEAM_ID`. |
| `ATTEST_PLAY_INTEGRITY_CERT_DIGESTS` | `worker:uts` | — | `89:8E:D2:CA:DA:01:0D:76:D1:CE:B4:98:A1:40:0D:E4:51:42:D3:E0:4…` | Cloudflare Worker Wrangler non-secret variable `ATTEST_PLAY_INTEGRITY_CERT_DIGESTS`. |
| `ATTEST_PLAY_INTEGRITY_PACKAGE_NAME` | `worker:uts` | — | `com.kilocode.kiloapp` | Cloudflare Worker Wrangler non-secret variable `ATTEST_PLAY_INTEGRITY_PACKAGE_NAME`. |
| `AUDIT_DO_JURISDICTION` | `worker:audit-relay` | — | `none` | Cloudflare Worker Wrangler non-secret variable `AUDIT_DO_JURISDICTION`. |
| `AUDIT_ENVIRONMENT` | `worker:audit-relay-local` | — | `development` | Cloudflare Worker Wrangler non-secret variable `AUDIT_ENVIRONMENT`. |
| `AUDIT_ENVIRONMENT_AUDIT_RELAY` | `worker:audit-relay` (`AUDIT_ENVIRONMENT`) | — | `production` | Cloudflare Worker Wrangler non-secret variable `AUDIT_ENVIRONMENT`. |
| `AWS_BYOC_RELEASE_BAKE_SECURITY_GROUP_ID` | `github:repo` | — | `sg-08982d88be617ec6f` | Security group ID used when baking BYOC release images. |
| `AWS_BYOC_RELEASE_BAKE_SUBNET_ID` | `github:repo` | — | `subnet-01081354c59379bc2` | Subnet ID used when baking BYOC release images. |
| `AWS_BYOC_RELEASE_BUCKET` | `github:repo` | — | `kilo-byoc-release-481448018896` | S3 bucket for BYOC release image artifacts. |
| `AWS_BYOC_RELEASE_BUILDER_INSTANCE_PROFILE` | `github:repo` | — | `byoc-release-bootstrap-BuilderInstanceProfile-3iavA7JAXbWK` | IAM instance profile name for the BYOC release image builder. |
| `AWS_GITHUB_EGRESS_BAKE_BUCKET` | `github:repo` | — | `github-egress-ci-bootstrap-stagingbucket-wji43rxjyvyq` | Staging S3 bucket used when baking the GitHub egress AMI. |
| `AWS_GITHUB_EGRESS_BAKE_SG_ID` | `github:repo` | — | `sg-0cdde3eb79de0ecf4` | Security group ID used when baking the GitHub egress AMI. |
| `AWS_GITHUB_EGRESS_BAKE_SUBNET_ID` | `github:repo` | — | `subnet-0955281e67b3cbc51` | Subnet ID used when baking the GitHub egress AMI. |
| `AWS_GITHUB_EGRESS_BUILDER_INSTANCE_PROFILE_ARN` | `github:repo` | — | `arn:aws:iam::098250135336:instance-profile/github-egress-ci-b…` | IAM instance profile ARN for the GitHub egress AMI builder. |
| `AWS_GITHUB_EGRESS_DEPLOY_ROLE_ARN` | `github:repo` | — | `arn:aws:iam::098250135336:role/github-egress-ci-bootstrap-CiD…` | IAM deploy role ARN for the GitHub egress CI bootstrap stack. |
| `AXIOM_AUDIT_DATASET` | `worker:sts-local` | — | `kilo-audit-local` | Cloudflare Worker Wrangler non-secret variable `AXIOM_AUDIT_DATASET`. |
| `AXIOM_DATASET` | `worker:audit-relay` | — | `kilo-audit` | Cloudflare Worker Wrangler non-secret variable `AXIOM_DATASET`. |
| `AXIOM_DATASET_AUDIT_RELAY_LOCAL` | `worker:audit-relay-local` (`AXIOM_DATASET`) | — | `kilo-audit-local` | Cloudflare Worker Wrangler non-secret variable `AXIOM_DATASET`. |
| `AXIOM_EDGE_URL` | `worker:sts` | — | `https://us-east-1.aws.edge.axiom.co/v1/query/_apl` | Cloudflare Worker Wrangler non-secret variable `AXIOM_EDGE_URL`. |
| `AXIOM_RELAY_SCRIPT` | `worker:sts-local` | — | `audit-relay-local` | Cloudflare Worker Wrangler non-secret variable `AXIOM_RELAY_SCRIPT`. |
| `AXIOM_URL` | `worker:audit-relay`, `worker:audit-relay-local` | — | `https://api.axiom.co` | Cloudflare Worker Wrangler non-secret variable `AXIOM_URL`. |
| `BACKEND_API_URL` | `worker:kiloclaw`, `worker:scim-sync`, `worker:security-sync` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `BACKEND_API_URL`. |
| `BACKEND_API_URL_SECURITY_SYNC_DEV` | `worker:security-sync-dev` (`BACKEND_API_URL`) | — | `http://localhost:3000` | Cloudflare Worker Wrangler non-secret variable `BACKEND_API_URL`. |
| `BENCHMARK_CATALOG_BEARER_ACCEPT` | `vercel:kilocode-ai-gateway` | — | `legacy-and-uts` | Production non-secret Vercel configuration variable `BENCHMARK_CATALOG_BEARER_ACCEPT` for kilocode-ai-gateway. |
| `BENCHMARK_SCHEDULER_CONFIG` | `worker:auto-routing-benchmark` | — | `{}` | Cloudflare Worker Wrangler non-secret variable `BENCHMARK_SCHEDULER_CONFIG`. |
| `BENCH_RESULT_URL` | `worker:auto-routing-benchmark` | — | `https://auto-routing-benchmark.kiloapps.io/container/case-result` | Cloudflare Worker Wrangler non-secret variable `BENCH_RESULT_URL`. |
| `BITBUCKET_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `Jc3XkYW8EsEw8wGIu5j8CE3J0HjFN2V5` | Production non-secret Vercel config for BITBUCKET_CLIENT_ID. |
| `BITBUCKET_CLIENT_ID` | `worker:git-token-service` | — | `Jc3XkYW8EsEw8wGIu5j8CE3J0HjFN2V5` | Cloudflare Worker Wrangler non-secret variable `BITBUCKET_CLIENT_ID`. |
| `BITBUCKET_CLIENT_ID_GIT_TOKEN_SERVICE_DEV` | `worker:git-token-service-dev` (`BITBUCKET_CLIENT_ID`) | — | `local-bitbucket-client-id` | Cloudflare Worker Wrangler non-secret variable `BITBUCKET_CLIENT_ID`. |
| `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `bitbucket-oauth-prod-2026-06` | Production non-secret Vercel config for BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID. |
| `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID` | `worker:git-token-service` | — | `bitbucket-oauth-prod-2026-06` | Cloudflare Worker Wrangler non-secret variable `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID`. |
| `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQ0lqQU5CZ2txaGtpRzl3M…` | Production non-secret Vercel config for BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY. |
| `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY` | `worker:git-token-service` | — | `LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQ0lqQU5CZ2txaGtpRzl3M…` | Cloudflare Worker Wrangler non-secret variable `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY`. |
| `BLACKLIST_DOMAINS_AI_GATEWAY` | `vercel:kilocode-ai-gateway` (`BLACKLIST_DOMAINS`) | — | `hotanmi.com\|wangzhoxia.org\|dugi.tokyo\|soraka.edu.kg\|kryst…` | Production non-secret Vercel config for BLACKLIST_DOMAINS (kilocode-ai-gateway). |
| `BLACKLIST_DOMAINS_APP` | `vercel:kilocode-app` (`BLACKLIST_DOMAINS`) | — | `hotanmi.com\|wangzhoxia.org\|dugi.tokyo\|soraka.edu.kg\|kryst…` | Production non-secret Vercel config for BLACKLIST_DOMAINS (kilocode-app). |
| `BOT_TOKEN_POLICIES` | `worker:uts` | — | `bundled:production` | Cloudflare Worker Wrangler non-secret variable `BOT_TOKEN_POLICIES`. |
| `BYOC_AWS_IDS` | `worker:cloud-agent-next` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Cloudflare Worker Wrangler non-secret variable `BYOC_AWS_IDS`. |
| `BYOC_VERCEL_IDS` | `worker:cloud-agent-next-dev` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `BYOC_VERCEL_IDS`. |
| `BYOC_VERCEL_IDS_CLOUD_AGENT_NEXT` | `worker:cloud-agent-next` (`BYOC_VERCEL_IDS`) | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Cloudflare Worker Wrangler non-secret variable `BYOC_VERCEL_IDS`. |
| `BYOK_KMS_EXPECTED_ORIGIN` | `vercel:kilocode-app`, `vercel:kilocode-ai-gateway` | — | `https://3zd10mddkwkcfp6y.lambda-web.global.on.aws` | Production non-secret Vercel configuration variable `BYOK_KMS_EXPECTED_ORIGIN` shared by kilocode-app and kilocode-ai-gateway. |
| `BYOK_KMS_SERVICE_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://3zd10mddkwkcfp6y.lambda-web.global.on.aws` | Production non-secret Vercel config for BYOK_KMS_SERVICE_URL. |
| `CF_ACCESS_AUD` | `worker:kilo-ops-dev` | — | `7f6eda4c0714f6ea2afb74a3f055db65659b67571a913eab42468636a9b8c8be` | Cloudflare Worker Wrangler non-secret variable `CF_ACCESS_AUD`. |
| `CF_ACCESS_AUD_KILO_OPS` | `worker:kilo-ops` (`CF_ACCESS_AUD`) | — | `ff0440ec2c45e7188331f1430ddf35d2b11fa408ca9b3a58068b80816a0e1d80` | Cloudflare Worker Wrangler non-secret variable `CF_ACCESS_AUD`. |
| `CF_ACCESS_TEAM` | `worker:kilo-ops`, `worker:kilo-ops-dev` | — | `engineering-e11` | Cloudflare Worker Wrangler non-secret variable `CF_ACCESS_TEAM`. |
| `CF_ACCOUNT_ID` | `worker:kilo-ops`, `worker:kilo-ops-dev` | — | `e115e769bcdd4c3d66af59d3332cb394` | Cloudflare Worker Wrangler non-secret variable `CF_ACCOUNT_ID`. |
| `CF_CLICKHOUSE_URL` | `worker:kilo-ops`, `worker:kilo-ops-dev` | — | `https://api.cloudflare.com/client/v4/accounts/e115e769bcdd4c3…` | Cloudflare Worker Wrangler non-secret variable `CF_CLICKHOUSE_URL`. |
| `CF_DEPLOY_ACCOUNT_ID` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `CF_DEPLOY_ACCOUNT_ID`. |
| `CF_DEPLOY_ACCOUNT_ID_STS` | `worker:sts` (`CF_DEPLOY_ACCOUNT_ID`) | — | `e115e769bcdd4c3d66af59d3332cb394` | Cloudflare Worker Wrangler non-secret variable `CF_DEPLOY_ACCOUNT_ID`. |
| `CLAUDE_BILLING_ASSERTION_AUDIENCE` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://auth.claude.com` | Production non-secret Vercel config for CLAUDE_BILLING_ASSERTION_AUDIENCE. |
| `CLAUDE_BILLING_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `clid_01BrGh9dj8XafvpnfX21Zysy` | Production non-secret Vercel config for CLAUDE_BILLING_CLIENT_ID. |
| `CLAUDE_FEDERATION_ISSUER` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://app.kilo.ai` | Production non-secret Vercel config for CLAUDE_FEDERATION_ISSUER. |
| `CLAUDE_FEDERATION_KEY_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `kilo-production-b7c961a25957` | Production non-secret Vercel config for CLAUDE_FEDERATION_KEY_ID. |
| `CLAUDE_FEDERATION_SUBJECT` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `kilo-production` | Production non-secret Vercel config for CLAUDE_FEDERATION_SUBJECT. |
| `CLAUDE_OPERATOR_FEDERATION_RULE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `fdrl_018wzsRGWYKjhMTUrqietxhm` | Production non-secret Vercel config for CLAUDE_OPERATOR_FEDERATION_RULE_ID. |
| `CLAUDE_OPERATOR_ORGANIZATION_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `b74c782a-5b6c-4961-b612-175417155b71` | Production non-secret Vercel config for CLAUDE_OPERATOR_ORGANIZATION_ID. |
| `CLAUDE_OPERATOR_SERVICE_ACCOUNT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `svac_015ccrSYZrSUvqb5XsUzD56U` | Production non-secret Vercel config for CLAUDE_OPERATOR_SERVICE_ACCOUNT_ID. |
| `CLAUDE_OPERATOR_TOKEN_AUDIENCE` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://api.anthropic.com` | Production non-secret Vercel config for CLAUDE_OPERATOR_TOKEN_AUDIENCE. |
| `CLAUDE_OPERATOR_WORKSPACE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `wrkspc_01Go9QJXRf6wTHaSDjyjumqa` | Production non-secret Vercel config for CLAUDE_OPERATOR_WORKSPACE_ID. |
| `CLAUDE_SIGN_IN_ASSERTION_AUDIENCE` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://auth.claude.com` | Production non-secret Vercel config for CLAUDE_SIGN_IN_ASSERTION_AUDIENCE. |
| `CLAUDE_SIGN_IN_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `clid_01BXo7qdGuYMJ9nmxaJLSj7c` | Production non-secret Vercel config for CLAUDE_SIGN_IN_CLIENT_ID. |
| `CLAWBYTE_SIGNING_PUBLIC_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `-----BEGIN PUBLIC KEY----- MCowBQYDK2VwAyEA5JV1IiTR2JhGt8bo6U…` | Production non-secret Vercel config for CLAWBYTE_SIGNING_PUBLIC_KEY. |
| `CLI_TIMEOUT_SECONDS` | `worker:cloud-agent-next`, `worker:cloud-agent-next-dev` | — | `900` | Cloudflare Worker Wrangler non-secret variable `CLI_TIMEOUT_SECONDS`. |
| `CLOUDFLARE_ACCOUNT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `e115e769bcdd4c3d66af59d3332cb394` | Production non-secret Vercel config for CLOUDFLARE_ACCOUNT_ID. |
| `CLOUD_AGENT_NEXT_API_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://cloud-agent-next.kilosessions.ai` | Production non-secret Vercel config for CLOUD_AGENT_NEXT_API_URL. |
| `CLOUD_AGENT_NEXT_URL` | `worker:code-review-infra` | — | `https://cloud-agent-next.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `CLOUD_AGENT_NEXT_URL`. |
| `CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `cloud-agent-attachments` | Production non-secret Vercel config for CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME. |
| `CLOUD_AGENT_RUNTIME_ACCOUNT_ID` | `github:repo` | — | `e115e769bcdd4c3d66af59d3332cb394` | Cloudflare account ID hosting the Cloud Agent runtime bucket. |
| `CLOUD_AGENT_RUNTIME_BUCKET` | `github:repo` | — | `cloud-agent-runtime` | R2 bucket name for Cloud Agent runtime artifacts. |
| `CLOUD_AGENT_RUNTIME_R2_PARENT_ACCESS_KEY_ID` | `github:repo` | — | `5c09933f46876b026c7cb1e4dd40c7ac` | Public R2 access key identifier for the Cloud Agent runtime parent bucket. |
| `CLOUD_AGENT_SENTRY_DSN` | `worker:cloud-agent-next` | — | `https://df8ec0d2b1218b4445eabb7c18e14595@o4506633492365312.in…` | Cloudflare Worker Wrangler non-secret variable `CLOUD_AGENT_SENTRY_DSN`. |
| `CLOUD_WAKEUP_ORG_IDS` | `worker:cloud-agent-next-dev` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `CLOUD_WAKEUP_ORG_IDS`. |
| `CODE_REVIEW_WORKER_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://kilo-code-review-worker.engineering-e11.workers.dev` | Production non-secret Vercel config for CODE_REVIEW_WORKER_URL. |
| `CODING_PLANS_PURCHASE_ENABLED` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `true` | Production non-secret Vercel config for CODING_PLANS_PURCHASE_ENABLED. |
| `CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS` | `worker:container-usage-meter` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS`. |
| `CONTAINER_BILLING_HEARTBEAT_SECONDS` | `worker:cloud-agent-next` | — | `300` | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_HEARTBEAT_SECONDS`. |
| `CONTAINER_BILLING_HEARTBEAT_SECONDS_CLOUD_AGENT_NEXT_DEV` | `worker:cloud-agent-next-dev` (`CONTAINER_BILLING_HEARTBEAT_SECONDS`) | — | `60` | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_HEARTBEAT_SECONDS`. |
| `CONTAINER_BILLING_ORG_IDS` | `worker:container-usage-meter` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_ORG_IDS`. |
| `CONTAINER_BILLING_SERVICES` | `worker:container-usage-meter` | — | `cloud-agent-next` | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_SERVICES`. |
| `CONTAINER_BILLING_USER_IDS` | `worker:container-usage-meter` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_USER_IDS`. |
| `CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS` | `worker:container-usage-meter` | — | `10000000` | Cloudflare Worker Wrangler non-secret variable `CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS`. |
| `CRUD_MANAGER_IDENTITY_ID` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `CRUD_MANAGER_IDENTITY_ID`. |
| `CRUD_MANAGER_IDENTITY_ID_STS` | `worker:sts` (`CRUD_MANAGER_IDENTITY_ID`) | — | `f9b0b8c4-63ea-4ccc-90db-399108df97d5` | Cloudflare Worker Wrangler non-secret variable `CRUD_MANAGER_IDENTITY_ID`. |
| `CUSTOMERIO_SITE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `df4352aa36a2ec607b81` | Production non-secret Vercel config for CUSTOMERIO_SITE_ID. |
| `DATABASE_CA` | `github:repo` | — | `-----BEGIN CERTIFICATE----- MIIDxDCCAqygAwIBAgIUbLxMod62P2ktC…` | Public Supabase PostgreSQL root CA certificate for database TLS verification. |
| `DATABASE_CA` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `-----BEGIN CERTIFICATE----- MIIDxDCCAqygAwIBAgIUbLxMod62P2ktC…` | Production non-secret Vercel config for DATABASE_CA. |
| `DB_MIGRATION_LEASE_TARGETS` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `DB_MIGRATION_LEASE_TARGETS`. |
| `DB_MIGRATION_LEASE_TARGETS_STS` | `worker:sts` (`DB_MIGRATION_LEASE_TARGETS`) | — | `{"app":{"mode":"hyperdrive","binding":"DB_MIGRATION_LEASE_APP…` | Cloudflare Worker Wrangler non-secret variable `DB_MIGRATION_LEASE_TARGETS`. |
| `DEPLOY_RECONCILER_PAUSED` | `github:repo` | — | `false` | Emergency toggle to pause the scheduled deploy reconciler. |
| `DEVICE_AUTH_POLL_SECRET_STORAGE` | `vercel:kilocode-app` | — | `hash_only` | Production non-secret Vercel config for DEVICE_AUTH_POLL_SECRET_STORAGE. |
| `DEV_CRUD_MANAGER_IDENTITY_ID` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `DEV_CRUD_MANAGER_IDENTITY_ID`. |
| `DEV_CRUD_MANAGER_IDENTITY_ID_STS` | `worker:sts` (`DEV_CRUD_MANAGER_IDENTITY_ID`) | — | `02399a45-6ecc-497f-89af-24cf4be0ed68` | Cloudflare Worker Wrangler non-secret variable `DEV_CRUD_MANAGER_IDENTITY_ID`. |
| `DIRECT_INGEST_MAX_BYTES` | `worker:session-ingest` | — | `4194304` | Cloudflare Worker Wrangler non-secret variable `DIRECT_INGEST_MAX_BYTES`. |
| `DIRECT_INGEST_PERCENT` | `worker:session-ingest` | — | `100` | Cloudflare Worker Wrangler non-secret variable `DIRECT_INGEST_PERCENT`. |
| `DISCORD_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1476197785752698901` | Production non-secret Vercel config for DISCORD_CLIENT_ID. |
| `DISCORD_OAUTH_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1484640207750824058` | Production non-secret Vercel config for DISCORD_OAUTH_CLIENT_ID. |
| `DISCORD_PUBLIC_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `187dcb945aa74a3fc2faa54e7a005a29054014eabf0d95bdd825276bef34e346` | Production non-secret Vercel config for DISCORD_PUBLIC_KEY. |
| `DISCORD_SERVER_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1349288496988160052` | Production non-secret Vercel config for DISCORD_SERVER_ID. |
| `DISMISS_FINDING_COMMAND_ROUTING_ENABLED` | `worker:security-sync`, `worker:security-sync-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `DISMISS_FINDING_COMMAND_ROUTING_ENABLED`. |
| `DO_JURISDICTION` | `worker:internal-read-proxy`, `worker:sts`, `worker:uts` | — | `eu` | Cloudflare Worker Wrangler non-secret variable `DO_JURISDICTION`. |
| `DO_JURISDICTION_STS_LOCAL` | `worker:sts-local` (`DO_JURISDICTION`) | — | `none` | Cloudflare Worker Wrangler non-secret variable `DO_JURISDICTION`. |
| `EMAIL_SIGNUPS_ENABLED` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `true` | Production non-secret Vercel config for EMAIL_SIGNUPS_ENABLED. |
| `ENKRYPT_PUBLICATION_ENABLED` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `true` | Production non-secret Vercel config for ENKRYPT_PUBLICATION_ENABLED. |
| `ENKRYPT_SYNC_ENABLED` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `true` | Production non-secret Vercel config for ENKRYPT_SYNC_ENABLED. |
| `ENKRYPT_USAGE_QUEUE_ENABLED` | `vercel:kilocode-ai-gateway` | — | `true` | Production non-secret Vercel config for ENKRYPT_USAGE_QUEUE_ENABLED. |
| `ENVIRONMENT` | `worker:ai-attribution`, `worker:cloud-agent-next`, `worker:code-review-infra`, `worker:internal-read-proxy`, `worker:kilo-ops`, `worker:model-eval-ingest`, `worker:scim-sync`, `worker:security-auto-analysis`, `worker:security-sync`, `worker:session-sync`, `worker:webhook-agent-ingest` | — | `production` | Cloudflare Worker Wrangler non-secret variable `ENVIRONMENT`. |
| `ENVIRONMENT_GROUP_2` | `worker:ai-attribution-dev` (`ENVIRONMENT`), `worker:cloud-agent-next-dev` (`ENVIRONMENT`), `worker:kilo-ops-dev` (`ENVIRONMENT`), `worker:model-eval-ingest-dev` (`ENVIRONMENT`), `worker:security-auto-analysis-dev` (`ENVIRONMENT`), `worker:security-sync-dev` (`ENVIRONMENT`), `worker:session-sync-local` (`ENVIRONMENT`), `worker:webhook-agent-ingest-dev` (`ENVIRONMENT`) | — | `development` | Cloudflare Worker Wrangler non-secret variable `ENVIRONMENT`. |
| `ENV_SYNC_VERCEL_DRIFT_OIDC_POLICY_ID` | `github:repo` | — | `pol_8db3828e-3bb6-4da5-915d-6bd47d5c7af9` | Read-only Vercel OIDC policy ID used by sync-env-vars.yml drift-vercel job. |
| `ENV_SYNC_VERCEL_OIDC_POLICY_ID` | `github:repo` | — | `pol_313e47d0-dd41-4b77-8cf1-aa1c8413adca` | Production write Vercel OIDC policy ID used by deploy-production.yml sync-vercel-env job. |
| `EXA_USAGE_QUEUE_FALLBACK_ENABLED` | `vercel:kilocode-ai-gateway` | — | `true` | Production non-secret Vercel config for EXA_USAGE_QUEUE_FALLBACK_ENABLED. |
| `FLY_APP_NAME` | `worker:kiloclaw` | — | `kiloclaw-machines` | Cloudflare Worker Wrangler non-secret variable `FLY_APP_NAME`. |
| `FLY_IMAGE_TAG` | `worker:kiloclaw` | — | `latest` | Cloudflare Worker Wrangler non-secret variable `FLY_IMAGE_TAG`. |
| `FLY_ORG_SLUG` | `worker:kiloclaw` | — | `kilo-679` | Cloudflare Worker Wrangler non-secret variable `FLY_ORG_SLUG`. |
| `FLY_REGION` | `worker:kiloclaw` | — | `eu,us` | Cloudflare Worker Wrangler non-secret variable `FLY_REGION`. |
| `FLY_REGISTRY_APP` | `worker:kiloclaw` | — | `kiloclaw-machines` | Cloudflare Worker Wrangler non-secret variable `FLY_REGISTRY_APP`. |
| `GCP_GITHUB_APP_RELAY_DEPLOY_SERVICE_ACCOUNT` | `github:repo` | — | `github-relay-deploy@kilocode.iam.gserviceaccount.com` | Google service account used by the GitHub App relay deploy workflow. |
| `GCP_GITHUB_APP_RELAY_WORKLOAD_IDENTITY_PROVIDER` | `github:repo` | — | `projects/1000529458754/locations/global/workloadIdentityPools…` | Workload Identity Provider resource for GitHub App relay deploys. |
| `GF_SERVER_ROOT_URL` | `worker:kilo-ops` | — | `https://ops.kiloapps.io/` | Cloudflare Worker Wrangler non-secret variable `GF_SERVER_ROOT_URL`. |
| `GITHUB_APP_BOT_USER_ID` | `worker:cloud-agent-next`, `worker:git-token-service` | — | `240665456` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_BOT_USER_ID`. |
| `GITHUB_APP_BOT_USER_ID_GROUP_2` | `worker:cloud-agent-next-dev` (`GITHUB_APP_BOT_USER_ID`), `worker:git-token-service-dev` (`GITHUB_APP_BOT_USER_ID`) | — | `367816113` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_BOT_USER_ID`. |
| `GITHUB_APP_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `Iv23liqBUYl6hSadD9Us` | Production non-secret Vercel config for GITHUB_APP_CLIENT_ID. |
| `GITHUB_APP_CLIENT_ID` | `worker:git-token-service` | — | `Iv23liqBUYl6hSadD9Us` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_CLIENT_ID`. |
| `GITHUB_APP_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `2193792` | Production non-secret Vercel config for GITHUB_APP_ID. |
| `GITHUB_APP_ID` | `worker:git-token-service` | — | `2193792` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_ID`. |
| `GITHUB_APP_RELAY_URL` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_RELAY_URL`. |
| `GITHUB_APP_RELAY_URL_STS` | `worker:sts` (`GITHUB_APP_RELAY_URL`) | — | `https://github-app-relay.kiloapps.io/sts-github-app` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_RELAY_URL`. |
| `GITHUB_APP_SLUG` | `worker:cloud-agent-next-dev`, `worker:git-token-service-dev` | — | `kilo-code-local-dev` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_SLUG`. |
| `GITHUB_APP_SLUG_GROUP_2` | `worker:cloud-agent-next` (`GITHUB_APP_SLUG`), `worker:git-token-service` (`GITHUB_APP_SLUG`) | — | `kiloconnect` | Cloudflare Worker Wrangler non-secret variable `GITHUB_APP_SLUG`. |
| `GITHUB_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `Ov23liYC9Sh2k5RDeOML` | Production non-secret Vercel config for GITHUB_CLIENT_ID. |
| `GITHUB_EGRESS_ORG_IDS` | `vercel:kilocode-app` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Production non-secret Vercel config for GITHUB_EGRESS_ORG_IDS. |
| `GITHUB_EGRESS_ORG_IDS` | `worker:cloud-agent-next`, `worker:git-token-service`, `worker:security-auto-analysis`, `worker:security-sync` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Cloudflare Worker Wrangler non-secret variable `GITHUB_EGRESS_ORG_IDS`. |
| `GITHUB_EGRESS_ORIGIN` | `vercel:kilocode-app` | — | `https://ghe.kiloapps.io` | Production non-secret Vercel config for GITHUB_EGRESS_ORIGIN. |
| `GITHUB_EGRESS_ORIGIN` | `worker:cloud-agent-next`, `worker:git-token-service`, `worker:security-auto-analysis`, `worker:security-sync` | — | `https://ghe.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `GITHUB_EGRESS_ORIGIN`. |
| `GITHUB_LITE_APP_BOT_USER_ID` | `worker:cloud-agent-next-dev`, `worker:git-token-service-dev` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `GITHUB_LITE_APP_BOT_USER_ID`. |
| `GITHUB_LITE_APP_BOT_USER_ID_GROUP_2` | `worker:cloud-agent-next` (`GITHUB_LITE_APP_BOT_USER_ID`), `worker:git-token-service` (`GITHUB_LITE_APP_BOT_USER_ID`) | — | `257753004` | Cloudflare Worker Wrangler non-secret variable `GITHUB_LITE_APP_BOT_USER_ID`. |
| `GITHUB_LITE_APP_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `Iv23li5Qie6kZDXWtiiN` | Production non-secret Vercel config for GITHUB_LITE_APP_CLIENT_ID. |
| `GITHUB_LITE_APP_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `2745442` | Production non-secret Vercel config for GITHUB_LITE_APP_ID. |
| `GITHUB_LITE_APP_ID` | `worker:git-token-service` | — | `2745442` | Cloudflare Worker Wrangler non-secret variable `GITHUB_LITE_APP_ID`. |
| `GITHUB_LITE_APP_SLUG` | `worker:cloud-agent-next-dev`, `worker:git-token-service-dev` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `GITHUB_LITE_APP_SLUG`. |
| `GITHUB_LITE_APP_SLUG_GROUP_2` | `worker:cloud-agent-next` (`GITHUB_LITE_APP_SLUG`), `worker:git-token-service` (`GITHUB_LITE_APP_SLUG`) | — | `kiloconnect-lite` | Cloudflare Worker Wrangler non-secret variable `GITHUB_LITE_APP_SLUG`. |
| `GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56,30f1620a-4aad-4456-bf4d-…` | Production non-secret Vercel config for GITHUB_MULTIPLE_INSTALLATION_ORGANIZATION_IDS. |
| `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS` | `worker:git-token-service` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Cloudflare Worker Wrangler non-secret variable `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS`. |
| `GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56,30f1620a-4aad-4456-bf4d-…` | Production non-secret Vercel config for GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS. |
| `GITLAB_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1af99d7521316c04e99f06aceac76b6c7fe062825472ff336feccbf08cefe6ed` | Production non-secret Vercel config for GITLAB_CLIENT_ID. |
| `GITLAB_CLIENT_ID` | `worker:git-token-service` | — | `1af99d7521316c04e99f06aceac76b6c7fe062825472ff336feccbf08cefe6ed` | Cloudflare Worker Wrangler non-secret variable `GITLAB_CLIENT_ID`. |
| `GIT_TOKEN_DEV_SECRET_BINDINGS` | `worker:git-token-service-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `GIT_TOKEN_DEV_SECRET_BINDINGS`. |
| `GIT_TOKEN_SERVICE_API_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://git-token-service.kilosessions.ai` | Production non-secret Vercel config for GIT_TOKEN_SERVICE_API_URL. |
| `GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS` | `worker:git-token-service` | — | `{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"kilo-web-gts-202…` | Cloudflare Worker Wrangler non-secret variable `GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS`. |
| `GOOGLE_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1000529458754-rg853b6veuhcgfqqoqbh2gktpltljn5l.apps.googleuse…` | Production non-secret Vercel config for GOOGLE_CLIENT_ID. |
| `GOOGLE_IOS_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4.apps.googleuse…` | Production non-secret Vercel config for GOOGLE_IOS_CLIENT_ID. |
| `GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `iY7SytoBDXbRzrSYoUAN5FFC0-BHBwzOtg7L53M4nWs,OYcNOQ5FiE-4sC2lD…` | Production non-secret Vercel config for GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS. |
| `GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `com.kilocode.kiloapp` | Production non-secret Vercel config for GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME. |
| `GOOGLE_PLAY_INTEGRITY_PROJECT_NUMBER` | `eas:mobile` | — | `477580011579` | Google Cloud project number used for Android Play Integrity attestation in production EAS builds. |
| `GOOGLE_PLAY_INTEGRITY_PROJECT_NUMBER` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `477580011579` | Production non-secret Vercel config for GOOGLE_PLAY_INTEGRITY_PROJECT_NUMBER. |
| `GOOGLE_PLAY_RTDN_PUSH_AUDIENCE` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://app.kilo.ai/api/kilo-pass/play/notifications` | Production non-secret Vercel config for GOOGLE_PLAY_RTDN_PUSH_AUDIENCE. |
| `GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `kilo-pass-rtdn-push@kilo-app-expo.iam.gserviceaccount.com` | Production non-secret Vercel config for GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL. |
| `GOOGLE_WORKSPACE_OAUTH_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `187877862470-2bd82fhsarsuehminjqnt6cqepv02268.apps.googleuser…` | Production non-secret Vercel config for GOOGLE_WORKSPACE_OAUTH_CLIENT_ID. |
| `GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://app.kilo.ai/api/integrations/google/callback` | Production non-secret Vercel config for GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI. |
| `IMPACT_ADVOCATE_API_BASE_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://app.referralsaasquatch.com` | Production non-secret Vercel config for IMPACT_ADVOCATE_API_BASE_URL. |
| `IMPACT_ADVOCATE_DEBUG_LOGGING` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `false` | Production non-secret Vercel config for IMPACT_ADVOCATE_DEBUG_LOGGING. |
| `IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `52766` | Production non-secret Vercel config for IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID. |
| `IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `p/52766/w/referrerWidget` | Production non-secret Vercel config for IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID. |
| `IMPACT_ADVOCATE_PROGRAM_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `51699` | Production non-secret Vercel config for IMPACT_ADVOCATE_PROGRAM_ID. |
| `IMPACT_ADVOCATE_TENANT_ALIAS` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `auwqe12ietr6q` | Production non-secret Vercel config for IMPACT_ADVOCATE_TENANT_ALIAS. |
| `IMPACT_ADVOCATE_WIDGET_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `51699` | Production non-secret Vercel config for IMPACT_ADVOCATE_WIDGET_ID. |
| `IMPACT_CAMPAIGN_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `50754` | Production non-secret Vercel config for IMPACT_CAMPAIGN_ID. |
| `INBOUND_EMAIL_DOMAIN` | `worker:kiloclaw-inbound-email` | — | `kiloclaw.ai` | Cloudflare Worker Wrangler non-secret variable `INBOUND_EMAIL_DOMAIN`. |
| `INFISICAL_AUDIT_EXPORT_ENABLED` | `worker:audit-relay-local` | — | `false` | Cloudflare Worker Wrangler non-secret variable `INFISICAL_AUDIT_EXPORT_ENABLED`. |
| `INFISICAL_AUDIT_EXPORT_ENABLED_AUDIT_RELAY` | `worker:audit-relay` (`INFISICAL_AUDIT_EXPORT_ENABLED`) | — | `true` | Cloudflare Worker Wrangler non-secret variable `INFISICAL_AUDIT_EXPORT_ENABLED`. |
| `INFISICAL_AUDIT_URL` | `worker:audit-relay`, `worker:audit-relay-local` | — | `https://eu.infisical.com` | Cloudflare Worker Wrangler non-secret variable `INFISICAL_AUDIT_URL`. |
| `INTERNAL_CREDENTIAL_ACCEPT` | `worker:kiloclaw` | — | `legacy-and-sts` | Cloudflare Worker Wrangler non-secret variable `INTERNAL_CREDENTIAL_ACCEPT`. |
| `JWKS_SNAPSHOT_KEY_VERSION` | `worker:sts` | — | `d133-20261201-v1` | Cloudflare Worker Wrangler non-secret variable `JWKS_SNAPSHOT_KEY_VERSION`. |
| `JWKS_SNAPSHOT_PUBLIC_KEY` | `worker:sts` | — | `m20vha3SLAx_AW3SjzwVCKhX3oVX8a0SnVllDnibn4M` | Cloudflare Worker Wrangler non-secret variable `JWKS_SNAPSHOT_PUBLIC_KEY`. |
| `KEY_PREFIX` | `worker:kilo-chat`, `worker:kilo-chat-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `KEY_PREFIX`. |
| `KILOCHAT_BASE_URL` | `worker:kiloclaw` | — | `https://chat.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `KILOCHAT_BASE_URL`. |
| `KILOCLAW_API_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://claw.kilosessions.ai` | Production non-secret Vercel config for KILOCLAW_API_URL. |
| `KILOCLAW_API_URL` | `worker:webhook-agent-ingest-dev` | — | `http://localhost:8795` | Cloudflare Worker Wrangler non-secret variable `KILOCLAW_API_URL`. |
| `KILOCLAW_API_URL_WEBHOOK_AGENT_INGEST` | `worker:webhook-agent-ingest` (`KILOCLAW_API_URL`) | — | `https://claw.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `KILOCLAW_API_URL`. |
| `KILOCLAW_CHECKIN_URL` | `worker:kiloclaw` | — | `https://claw.kiloclaw.ai/api/controller/checkin` | Cloudflare Worker Wrangler non-secret variable `KILOCLAW_CHECKIN_URL`. |
| `KILOCLAW_INSTANCE_HOST_SUFFIX` | `worker:kiloclaw` | — | `.kiloclaw.ai` | Cloudflare Worker Wrangler non-secret variable `KILOCLAW_INSTANCE_HOST_SUFFIX`. |
| `KILOCLAW_INSTANCE_URL_SCHEME` | `worker:kiloclaw` | — | `https` | Cloudflare Worker Wrangler non-secret variable `KILOCLAW_INSTANCE_URL_SCHEME`. |
| `KILOCODE_BACKEND_BASE_URL` | `worker:cloud-agent-next`, `worker:container-usage-meter`, `worker:security-auto-analysis`, `worker:webhook-agent-ingest` | — | `https://api.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `KILOCODE_BACKEND_BASE_URL`. |
| `KILOCODE_BACKEND_BASE_URL_GROUP_2` | `worker:cloud-agent-next-dev` (`KILOCODE_BACKEND_BASE_URL`), `worker:security-auto-analysis-dev` (`KILOCODE_BACKEND_BASE_URL`), `worker:webhook-agent-ingest-dev` (`KILOCODE_BACKEND_BASE_URL`) | — | `http://localhost:3000` | Cloudflare Worker Wrangler non-secret variable `KILOCODE_BACKEND_BASE_URL`. |
| `KILOCODE_BACKEND_BASE_URL_KILOCLAW_BILLING` | `worker:kiloclaw-billing` (`KILOCODE_BACKEND_BASE_URL`) | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `KILOCODE_BACKEND_BASE_URL`. |
| `KILO_AI_GATEWAY_BASE_URL` | `worker:auto-routing` | — | `https://ai-gateway.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `KILO_AI_GATEWAY_BASE_URL`. |
| `KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN` | `vercel:kilocode-ai-gateway-secure-proxy` | — | `https://kilocode-ai-gateway-secure-proxy.vercel.app` | Production non-secret Vercel config for KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN. |
| `KILO_API_BEARER_ACCEPT` | `vercel:kilocode-app` | — | `legacy-and-uts-additive` | Production non-secret Vercel config for KILO_API_BEARER_ACCEPT. |
| `KILO_CHAT_INTERNAL_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://chat.kiloapps.io` | Production non-secret Vercel config for KILO_CHAT_INTERNAL_URL. |
| `KILO_CHAT_LOCAL_SECRET_BINDINGS` | `worker:kilo-chat-local` | — | `true` | Cloudflare Worker Wrangler non-secret variable `KILO_CHAT_LOCAL_SECRET_BINDINGS`. |
| `KILO_CLI_API_URL` | `worker:auto-routing-benchmark` | — | `https://api.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `KILO_CLI_API_URL`. |
| `KILO_GATEWAY_BEARER_ACCEPT` | `vercel:kilocode-ai-gateway` | — | `legacy-and-uts-additive` | Production non-secret Vercel config for KILO_GATEWAY_BEARER_ACCEPT. |
| `KILO_OPENROUTER_BASE` | `worker:cloud-agent-next-dev` | — | `http://localhost:3000/api` | Cloudflare Worker Wrangler non-secret variable `KILO_OPENROUTER_BASE`. |
| `KILO_ORG_LOCK_ENABLED` | `vercel:kilocode-app` | — | `true` | Production non-secret Vercel config for KILO_ORG_LOCK_ENABLED. |
| `KILO_SESSION_INGEST_URL` | `worker:cloud-agent-next-dev` | — | `http://localhost:8821` | Cloudflare Worker Wrangler non-secret variable `KILO_SESSION_INGEST_URL`. |
| `KILO_SESSION_INGEST_URL_CLOUD_AGENT_NEXT` | `worker:cloud-agent-next` (`KILO_SESSION_INGEST_URL`) | — | `https://ingest.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `KILO_SESSION_INGEST_URL`. |
| `KILO_WEB_API_BASE_URL` | `worker:auto-routing`, `worker:auto-routing-benchmark`, `worker:notifications` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `KILO_WEB_API_BASE_URL`. |
| `KILO_WEB_CLIENT_JWKS` | `worker:uts` | — | `{"keys":[{"kty":"OKP","crv":"Ed25519","alg":"EdDSA","use":"si…` | Cloudflare Worker Wrangler non-secret variable `KILO_WEB_CLIENT_JWKS`. |
| `KWF_IOS_UPLOAD_SERVICE_ACCOUNT` | `github:repo` | — | `kwf-explorer-ios-upload@kilocode.iam.gserviceaccount.com` | Google service account used by the KWF iOS upload workflow. |
| `KWF_IOS_WORKLOAD_IDENTITY_PROVIDER` | `github:repo` | — | `projects/1000529458754/locations/global/workloadIdentityPools…` | Workload Identity Provider resource for KWF iOS uploads. |
| `LINEAR_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `2862ce1d510393e7b853f24d11cc12ec` | Production non-secret Vercel config for LINEAR_CLIENT_ID. |
| `LINKEDIN_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `78089xi7ptev4z` | Production non-secret Vercel config for LINKEDIN_CLIENT_ID. |
| `LOCAL_MOBILE_API_BASE_URL` | `local:mobile` (`API_BASE_URL`) | `http://localhost:3000` | — | Local Next.js API base URL for Expo mobile dev client. |
| `LOCAL_MOBILE_APPSFLYER_APP_ID` | `local:mobile` (`APPSFLYER_APP_ID`) | `6761193135` | — | Public Apple App Store numeric app ID for AppsFlyer attribution. |
| `LOCAL_MOBILE_APPSFLYER_DEV_KEY` | `local:mobile` (`APPSFLYER_DEV_KEY`) | `jnoVs6KzXanpbKrqXckPu9` | — | Public client-side AppsFlyer SDK key bundled into the mobile app binary. |
| `LOCAL_MOBILE_CLOUD_AGENT_WS_URL` | `local:mobile` (`CLOUD_AGENT_WS_URL`) | `ws://localhost:8794` | — | Local Cloud Agent Next WebSocket URL for Expo mobile dev client. |
| `LOCAL_MOBILE_EVENT_SERVICE_URL` | `local:mobile` (`EVENT_SERVICE_URL`) | `ws://localhost:8809` | — | Local Event Service WebSocket URL for Expo mobile dev client. |
| `LOCAL_MOBILE_EXPO_PUBLIC_SESSION_SYNC_URL` | `local:mobile` (`EXPO_PUBLIC_SESSION_SYNC_URL`) | `http://localhost:8817` | — | Local Session Sync Worker URL for dev-only mobile remote preview relay. |
| `LOCAL_MOBILE_KILO_MCP_URL` | `local:mobile` (`KILO_MCP_URL`) | `http://localhost:8815` | — | Local Kilo MCP Worker URL for Expo mobile dev client. |
| `LOCAL_MOBILE_LATENCY_INGEST_URL` | `local:mobile` (`LATENCY_INGEST_URL`) | `http://localhost:8816` | — | Local Latency Ingest Worker URL for Expo mobile dev client. |
| `LOCAL_MOBILE_NATIVE_ADMISSION_DEV_SENTINEL` | `local:mobile` (`NATIVE_ADMISSION_DEV_SENTINEL`) | `true` | — | Local dev-only admission sentinel accepted by non-production servers for simulators/emulators. |
| `LOCAL_MOBILE_NOTIFICATIONS_URL` | `local:mobile` (`NOTIFICATIONS_URL`) | `http://localhost:8804` | — | Local Notifications Worker URL for Expo mobile dev client. |
| `LOCAL_MOBILE_POSTHOG_API_KEY` | `local:mobile` (`POSTHOG_API_KEY`) | `phc_GK2Pxl0HPj5ZPfwhLRjXrtdz8eD7e9MKnXiFrOqnB6z` | — | Public client-side PostHog project key bundled into mobile app builds. |
| `LOCAL_MOBILE_SESSION_INGEST_WS_URL` | `local:mobile` (`SESSION_INGEST_WS_URL`) | `ws://localhost:8821` | — | Local Session Ingest WebSocket URL for Expo mobile dev client. |
| `LOCAL_MOBILE_WEB_BASE_URL` | `local:mobile` (`WEB_BASE_URL`) | `http://localhost:3000` | — | Local Next.js web origin for Expo mobile dev client. |
| `LOCAL_WEB_AUTO_ROUTING_BENCHMARK_WORKER_URL` | `local:web` (`AUTO_ROUTING_BENCHMARK_WORKER_URL`) | `http://localhost:8814` | — | Local Auto-Routing Benchmark Worker URL for Next.js dev server. |
| `LOCAL_WEB_AUTO_ROUTING_WORKER_URL` | `local:web` (`AUTO_ROUTING_WORKER_URL`) | `http://localhost:8810` | — | Local Auto-Routing Worker URL for Next.js dev server. |
| `LOCAL_WEB_BENCHMARK_CATALOG_BEARER_ACCEPT` | `local:web` (`BENCHMARK_CATALOG_BEARER_ACCEPT`) | `legacy-and-uts` | — | Local benchmark catalog bearer acceptance mode for AI Gateway. |
| `LOCAL_WEB_BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL` | `local:web` (`BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL`) | _empty_ | — | Optional public HTTPS tunnel origin for local Bitbucket Code Reviewer webhooks. |
| `LOCAL_WEB_CLOUD_AGENT_NEXT_API_URL` | `local:web` (`CLOUD_AGENT_NEXT_API_URL`) | `http://localhost:8794` | — | Local Cloud Agent Next Worker URL for Next.js dev server. |
| `LOCAL_WEB_CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME` | `local:web` (`CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME`) | `cloud-agent-attachments-dev` | — | Local dev R2 attachments bucket override for Cloud Agent. |
| `LOCAL_WEB_CODE_REVIEW_WORKER_URL` | `local:web` (`CODE_REVIEW_WORKER_URL`) | `http://localhost:8789` | — | Local Code Review Infra Worker URL for Next.js dev server. |
| `LOCAL_WEB_FAKE_LLM_URL` | `local:web` (`FAKE_LLM_URL`) | `http://localhost:8811` | — | Local fake LLM stand-in URL for Next.js dev server. |
| `LOCAL_WEB_GIT_TOKEN_SERVICE_API_URL` | `local:web` (`GIT_TOKEN_SERVICE_API_URL`) | `http://localhost:8802` | — | Local Git Token Service Worker URL for Next.js dev server. |
| `LOCAL_WEB_KILOCLAW_API_URL` | `local:web` (`KILOCLAW_API_URL`) | `http://localhost:8795` | — | Local KiloClaw Worker API URL for Next.js dev server. |
| `LOCAL_WEB_KILOCLAW_INSTANCE_URL_TEMPLATE` | `local:web` (`KILOCLAW_INSTANCE_URL_TEMPLATE`) | `http://{label}.kiloclaw.localhost:8795` | — | Local per-instance KiloClaw host template. |
| `LOCAL_WEB_KILO_API_BEARER_ACCEPT` | `local:web` (`KILO_API_BEARER_ACCEPT`) | `legacy-and-uts-additive` | — | Local Kilo API bearer acceptance mode for Next.js dev server. |
| `LOCAL_WEB_KILO_CHAT_INTERNAL_URL` | `local:web` (`KILO_CHAT_INTERNAL_URL`) | `http://localhost:8808` | — | Local server-side Kilo Chat Worker URL for Next.js dev server. |
| `LOCAL_WEB_KILO_GATEWAY_BEARER_ACCEPT` | `local:web` (`KILO_GATEWAY_BEARER_ACCEPT`) | `legacy-and-uts-additive` | — | Local split inference bearer acceptance mode for AI Gateway. |
| `LOCAL_WEB_MODEL_EVAL_INGEST_URL` | `local:web` (`MODEL_EVAL_INGEST_URL`) | `http://localhost:8798` | — | Local Model Eval Ingest Worker URL for Next.js dev server. |
| `LOCAL_WEB_NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL` | `local:web` (`NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL`) | `ws://localhost:8794` | — | Local Cloud Agent Next WebSocket URL for Next.js browser clients. |
| `LOCAL_WEB_NEXT_PUBLIC_EVENT_SERVICE_URL` | `local:web` (`NEXT_PUBLIC_EVENT_SERVICE_URL`) | `ws://localhost:8809` | — | Local Event Service WebSocket URL for Next.js browser clients. |
| `LOCAL_WEB_NEXT_PUBLIC_KILO_CHAT_URL` | `local:web` (`NEXT_PUBLIC_KILO_CHAT_URL`) | `http://localhost:8808` | — | Local Kilo Chat Worker URL for Next.js browser clients. |
| `LOCAL_WEB_NEXT_PUBLIC_SESSION_INGEST_WS_URL` | `local:web` (`NEXT_PUBLIC_SESSION_INGEST_WS_URL`) | `ws://localhost:8821` | — | Local Session Ingest WebSocket URL for Next.js browser clients. |
| `LOCAL_WEB_NOTIFICATIONS_WORKER_URL` | `local:web` (`NOTIFICATIONS_WORKER_URL`) | `http://localhost:8804` | — | Local Notifications Worker URL for Next.js dev server. |
| `LOCAL_WEB_O11Y_SERVICE_URL` | `local:web` (`O11Y_SERVICE_URL`) | `http://localhost:8829` | — | Local Observability Worker URL for Next.js dev server. |
| `LOCAL_WEB_SANDBOX_V1_ENABLED_IDS` | `local:web` (`SANDBOX_V1_ENABLED_IDS`) | `*` | — | Local wildcard override enabling /v1 Sandbox API PAT minting for QA. |
| `LOCAL_WEB_SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START` | `local:web` (`SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START`) | `2026-06-17T00:00:00.000Z` | — | Earliest timestamp from which Security Agent Audit Report activity coverage is reliable. |
| `LOCAL_WEB_SECURITY_AUTO_ANALYSIS_WORKER_URL` | `local:web` (`SECURITY_AUTO_ANALYSIS_WORKER_URL`) | `http://localhost:8797` | — | Local Security Auto-Analysis Worker URL for Next.js dev server. |
| `LOCAL_WEB_SECURITY_SYNC_WORKER_URL` | `local:web` (`SECURITY_SYNC_WORKER_URL`) | `http://localhost:8812` | — | Local Security Sync Worker URL for Next.js dev server. |
| `LOCAL_WEB_SESSION_INGEST_WORKER_URL` | `local:web` (`SESSION_INGEST_WORKER_URL`) | `http://localhost:8821` | — | Local Session Ingest Worker URL for Next.js dev server. |
| `LOCAL_WEB_SESSION_SYNC_WORKER_URL` | `local:web` (`SESSION_SYNC_WORKER_URL`) | `http://localhost:8817` | — | Local Session Sync Worker URL for Next.js dev server. |
| `LOCAL_WEB_STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID` | `local:web` (`STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID`) | `price_test_kiloclaw_2026_03_19_commit` | — | Local test Stripe price ID for legacy KiloClaw 2026-03-19 Commit tier. |
| `LOCAL_WEB_STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID` | `local:web` (`STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID`) | `price_test_kiloclaw_2026_03_19_standard_intro` | — | Local test Stripe price ID for legacy KiloClaw 2026-03-19 Standard Intro tier. |
| `LOCAL_WEB_STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID` | `local:web` (`STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID`) | `price_test_kiloclaw_2026_03_19_standard` | — | Local test Stripe price ID for legacy KiloClaw 2026-03-19 Standard tier. |
| `LOCAL_WEB_STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID` | `local:web` (`STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID`) | `price_test_kiloclaw_2026_05_10_commit` | — | Local test Stripe price ID for current KiloClaw 2026-05-10 Commit tier. |
| `LOCAL_WEB_STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID` | `local:web` (`STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID`) | `price_test_kiloclaw_2026_05_10_standard` | — | Local test Stripe price ID for current KiloClaw 2026-05-10 Standard tier. |
| `LOCAL_WEB_USER_DATA_EXPORT_WORKER_URL` | `local:web` (`USER_DATA_EXPORT_WORKER_URL`) | `http://localhost:8818` | — | Local User Data Export Worker URL for Next.js dev server. |
| `LOCAL_WEB_WEBHOOK_AGENT_URL` | `local:web` (`WEBHOOK_AGENT_URL`) | `http://localhost:8793` | — | Local Webhook Agent Ingest Worker URL for Next.js dev server. |
| `LOGIN_ROTATION` | `worker:uts` | — | `off` | Cloudflare Worker Wrangler non-secret variable `LOGIN_ROTATION`. |
| `MAILGUN_DOMAIN` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `app.kilocode.ai` | Production non-secret Vercel config for MAILGUN_DOMAIN. |
| `MANAGER_BASE_URL` | `worker:sts-local` | — | `http://localhost:8826` | Cloudflare Worker Wrangler non-secret variable `MANAGER_BASE_URL`. |
| `MANAGER_BASE_URL_STS` | `worker:sts` (`MANAGER_BASE_URL`) | — | `https://eu.infisical.com` | Cloudflare Worker Wrangler non-secret variable `MANAGER_BASE_URL`. |
| `MANAGER_ENVIRONMENT_SLUG` | `worker:sts-local` | — | `local` | Cloudflare Worker Wrangler non-secret variable `MANAGER_ENVIRONMENT_SLUG`. |
| `MANAGER_ENVIRONMENT_SLUG_STS` | `worker:sts` (`MANAGER_ENVIRONMENT_SLUG`) | — | `production` | Cloudflare Worker Wrangler non-secret variable `MANAGER_ENVIRONMENT_SLUG`. |
| `MANAGER_IDENTITY_ID` | `worker:sts` | — | `c531ad9b-eec9-4f93-b173-e14d3d94f6ef` | Cloudflare Worker Wrangler non-secret variable `MANAGER_IDENTITY_ID`. |
| `MANAGER_IDENTITY_ID_STS_LOCAL` | `worker:sts-local` (`MANAGER_IDENTITY_ID`) | — | `sts-local` | Cloudflare Worker Wrangler non-secret variable `MANAGER_IDENTITY_ID`. |
| `MANAGER_PROJECT_ID` | `worker:sts` | — | `8cf601df-1c5a-4c8f-9e21-7e9af6728b06` | Cloudflare Worker Wrangler non-secret variable `MANAGER_PROJECT_ID`. |
| `MANAGER_PROJECT_ID_STS_LOCAL` | `worker:sts-local` (`MANAGER_PROJECT_ID`) | — | `kilo-local` | Cloudflare Worker Wrangler non-secret variable `MANAGER_PROJECT_ID`. |
| `MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED` | `worker:security-auto-analysis`, `worker:security-auto-analysis-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED`. |
| `MANUAL_SYNC_COMMAND_ROUTING_ENABLED` | `worker:security-sync`, `worker:security-sync-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `MANUAL_SYNC_COMMAND_ROUTING_ENABLED`. |
| `MAX_EMAIL_RAW_BYTES` | `worker:kiloclaw-inbound-email` | — | `1048576` | Cloudflare Worker Wrangler non-secret variable `MAX_EMAIL_RAW_BYTES`. |
| `MAX_EMAIL_TEXT_CHARS` | `worker:kiloclaw-inbound-email` | — | `32000` | Cloudflare Worker Wrangler non-secret variable `MAX_EMAIL_TEXT_CHARS`. |
| `MILVUS_ADDRESS` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://in01-5be7061c9f50e21.aws-eu-central-1.vectordb.zilliz…` | Production non-secret Vercel config for MILVUS_ADDRESS. |
| `MINTING_MANAGER_IDENTITY_ID` | `worker:sts` | — | `8b68c33e-49fe-4588-9fe8-9c4242337b42` | Cloudflare Worker Wrangler non-secret variable `MINTING_MANAGER_IDENTITY_ID`. |
| `MINTING_MANAGER_IDENTITY_ID_STS_LOCAL` | `worker:sts-local` (`MINTING_MANAGER_IDENTITY_ID`) | — | `sts-local-minting` | Cloudflare Worker Wrangler non-secret variable `MINTING_MANAGER_IDENTITY_ID`. |
| `MIN_APP_VERSION` | `worker:latency-ingest`, `worker:latency-ingest-local` | — | `1.0.11` | Cloudflare Worker Wrangler non-secret variable `MIN_APP_VERSION`. |
| `MODELS_HEALTH_CHECK_ENABLED` | `worker:models-health-check` | — | `true` | Cloudflare Worker Wrangler non-secret variable `MODELS_HEALTH_CHECK_ENABLED`. |
| `MODEL_EVAL_INGEST_URL` | `vercel:kilocode-app` | — | `https://model-eval-ingest.engineering-e11.workers.dev` | Production endpoint for the Model Eval Ingest Worker. |
| `NEXTAUTH_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://app.kilo.ai` | Production non-secret Vercel config for NEXTAUTH_URL. |
| `NEXT_PUBLIC_AXIOM_INGEST_ENDPOINT_AI_GATEWAY` | `vercel:kilocode-ai-gateway` (`NEXT_PUBLIC_AXIOM_INGEST_ENDPOINT`) | — | `https://us-east-1.aws.edge.axiom.co/v1/integrations/vercel/in…` | Vercel Axiom integration web-vitals ingest endpoint for kilocode-ai-gateway. |
| `NEXT_PUBLIC_AXIOM_INGEST_ENDPOINT_APP` | `vercel:kilocode-app` (`NEXT_PUBLIC_AXIOM_INGEST_ENDPOINT`) | — | `https://us-east-1.aws.edge.axiom.co/v1/integrations/vercel/in…` | Vercel Axiom integration web-vitals ingest endpoint for kilocode-app. |
| `NEXT_PUBLIC_AXIOM_INGEST_ENDPOINT_SECURE_PROXY` | `vercel:kilocode-ai-gateway-secure-proxy` (`NEXT_PUBLIC_AXIOM_INGEST_ENDPOINT`) | — | `https://us-east-1.aws.edge.axiom.co/v1/integrations/vercel/in…` | Vercel Axiom integration web-vitals ingest endpoint for kilocode-ai-gateway-secure-proxy. |
| `NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `wss://cloud-agent-next.kilosessions.ai` | Production non-secret Vercel config for NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL. |
| `NEXT_PUBLIC_GITHUB_APP_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `kilo-code-bot` | Production non-secret Vercel config for NEXT_PUBLIC_GITHUB_APP_NAME. |
| `NEXT_PUBLIC_GITHUB_LITE_APP_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `KiloConnect-Lite` | Production non-secret Vercel config for NEXT_PUBLIC_GITHUB_LITE_APP_NAME. |
| `NEXT_PUBLIC_GTM_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `GTM-MDRNZRFX` | Production non-secret Vercel config for NEXT_PUBLIC_GTM_ID. |
| `NEXT_PUBLIC_IMPACT_UTT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `A7138521-9724-4b8f-95f4-1db2fbae81141` | Production non-secret Vercel config for NEXT_PUBLIC_IMPACT_UTT_ID. |
| `NEXT_PUBLIC_POSTHOG_KEY` | `vercel:kilocode-ai-gateway` | — | `phc_GK2Pxl0HPj5ZPfwhLRjXrtdz8eD7e9MKnXiFrOqnB6z` | Production non-secret Vercel config for NEXT_PUBLIC_POSTHOG_KEY. |
| `NEXT_PUBLIC_POSTHOG_KEY` | `worker:kilo-mcp`, `worker:kiloclaw`, `worker:security-auto-analysis` | — | `phc_GK2Pxl0HPj5ZPfwhLRjXrtdz8eD7e9MKnXiFrOqnB6z` | Cloudflare Worker Wrangler non-secret variable `NEXT_PUBLIC_POSTHOG_KEY`. |
| `NEXT_PUBLIC_PYLON_APP_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `19cc3f23-67b7-4da5-b496-a8fa26adf313` | Production non-secret Vercel config for NEXT_PUBLIC_PYLON_APP_ID. |
| `NEXT_PUBLIC_SENTRY_DSN` | `vercel:kilocode-app` | — | `https://27ef80847dcd5e044283c8f88d95ffc9@o4506633492365312.in…` | Production non-secret Vercel config for NEXT_PUBLIC_SENTRY_DSN. |
| `NEXT_PUBLIC_SESSION_INGEST_WS_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `wss://ingest.kilosessions.ai` | Production non-secret Vercel config for NEXT_PUBLIC_SESSION_INGEST_WS_URL. |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `pk_live_51R1ePOJ7A6SsvrfSK6C0EYj96njppEmkd7sm3thgLiLunhxo7kAq…` | Production non-secret Vercel config for NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY. |
| `NEXT_PUBLIC_STYTCH_PROJECT_ENV` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `live` | Production non-secret Vercel config for NEXT_PUBLIC_STYTCH_PROJECT_ENV. |
| `NEXT_PUBLIC_STYTCH_PUBLIC_TOKEN` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `public-token-live-6ab193e7-c5b6-49a7-b782-d2fd729298e1` | Production non-secret Vercel config for NEXT_PUBLIC_STYTCH_PUBLIC_TOKEN. |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `0x4AAAAAAB1etOa0J3__watr` | Production non-secret Vercel config for NEXT_PUBLIC_TURNSTILE_SITE_KEY. |
| `NF_DEPLOYMENT_PLAN` | `worker:kiloclaw` | — | `nf-compute-200` | Cloudflare Worker Wrangler non-secret variable `NF_DEPLOYMENT_PLAN`. |
| `NF_EDGE_HEADER_NAME` | `worker:kiloclaw` | — | `x-kiloclaw-northflank-edge-prod` | Cloudflare Worker Wrangler non-secret variable `NF_EDGE_HEADER_NAME`. |
| `NF_IMAGE_CREDENTIALS_ID` | `worker:kiloclaw` | — | `kiloclaw` | Cloudflare Worker Wrangler non-secret variable `NF_IMAGE_CREDENTIALS_ID`. |
| `NF_IMAGE_PATH_TEMPLATE` | `worker:kiloclaw` | — | `ghcr.io/kilo-org/kiloclaw:{tag}` | Cloudflare Worker Wrangler non-secret variable `NF_IMAGE_PATH_TEMPLATE`. |
| `NF_REGION` | `worker:kiloclaw` | — | `us-central` | Cloudflare Worker Wrangler non-secret variable `NF_REGION`. |
| `NF_TEAM_ID` | `worker:kiloclaw` | — | `kilo-prod` | Cloudflare Worker Wrangler non-secret variable `NF_TEAM_ID`. |
| `NODE_ENV` | `vercel:kilocode-ai-gateway` | — | `production` | Production non-secret Vercel config for NODE_ENV. |
| `NOTEBOOK_CLOUD_ANACONDA_API_KEY_PRINCIPAL_NAMESPACE` | `worker:pages` | — | `kilo-pages-dev-anaconda` | Cloudflare Worker Wrangler non-secret variable `NOTEBOOK_CLOUD_ANACONDA_API_KEY_PRINCIPAL_NAMESPACE`. |
| `NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL` | `worker:pages` | — | `https://anaconda.com/api/auth/sessions/whoami` | Cloudflare Worker Wrangler non-secret variable `NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL`. |
| `NOTEBOOK_CLOUD_OIDC_FLOW` | `worker:pages` | — | `server` | Cloudflare Worker Wrangler non-secret variable `NOTEBOOK_CLOUD_OIDC_FLOW`. |
| `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` | `worker:pages` | — | `https://pages-dev.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`. |
| `NOTIFICATIONS_WORKER_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://notifications.kiloapps.io` | Production non-secret Vercel config for NOTIFICATIONS_WORKER_URL. |
| `O11Y_API_BASE_URL` | `worker:o11y`, `worker:o11y-local` | — | `https://api.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `O11Y_API_BASE_URL`. |
| `O11Y_CF_ACCOUNT_ID` | `worker:auto-routing`, `worker:o11y`, `worker:o11y-local` | — | `e115e769bcdd4c3d66af59d3332cb394` | Cloudflare Worker Wrangler non-secret variable `O11Y_CF_ACCOUNT_ID`. |
| `O11Y_ENVIRONMENT` | `worker:o11y-local` | — | `local` | Cloudflare Worker Wrangler non-secret variable `O11Y_ENVIRONMENT`. |
| `O11Y_SERVICE_URL_AI_GATEWAY` | `vercel:kilocode-ai-gateway` (`O11Y_SERVICE_URL`) | — | `https://o11y.kiloapps.io` | Production non-secret Vercel config for O11Y_SERVICE_URL (kilocode-ai-gateway). |
| `O11Y_SERVICE_URL_APP` | `vercel:kilocode-app` (`O11Y_SERVICE_URL`) | — | `https://o11y.kiloapps.io` | Production non-secret Vercel config for O11Y_SERVICE_URL (kilocode-app). |
| `OIDC_AUDIENCE_BASE` | `worker:gmail-push` | — | `https://kiloclaw-gmail.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `OIDC_AUDIENCE_BASE`. |
| `OPENAI_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `oaiapp_Abz1xcqSQAvvIwtxyemZbXBJ` | Production OpenAI OAuth client identifier. |
| `OPENCLAW_ALLOWED_ORIGINS` | `worker:kiloclaw` | — | `https://claw.kilosessions.ai,https://kilo.ai,https://www.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `OPENCLAW_ALLOWED_ORIGINS`. |
| `OPENROUTER_ORG_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `org_2uwFc1szZKyZweUX7pX97kXQf2O` | Production non-secret Vercel config for OPENROUTER_ORG_ID. |
| `ORGANIZATION_TENANT_BYTES` | `worker:session-sync`, `worker:session-sync-local` | — | `2199023255552` | Cloudflare Worker Wrangler non-secret variable `ORGANIZATION_TENANT_BYTES`. |
| `ORGANIZATION_TENANT_SESSIONS` | `worker:session-sync`, `worker:session-sync-local` | — | `200000` | Cloudflare Worker Wrangler non-secret variable `ORGANIZATION_TENANT_SESSIONS`. |
| `PAGES_ACCOUNT_LINKS` | `worker:pages` | — | `[{"label":"Profile","href":"https://app.kilo.ai/profile"}]` | Structured non-string Wrangler variable `PAGES_ACCOUNT_LINKS`. |
| `PAGES_CATALOG_INDEX` | `worker:pages` | — | `1` | Cloudflare Worker Wrangler non-secret variable `PAGES_CATALOG_INDEX`. |
| `PAGES_COMMENT_INBOX` | `worker:pages` | — | `true` | Cloudflare Worker Wrangler non-secret variable `PAGES_COMMENT_INBOX`. |
| `PAGES_DEFAULT_PAGE_QUOTA` | `worker:pages` | — | `250` | Cloudflare Worker Wrangler non-secret variable `PAGES_DEFAULT_PAGE_QUOTA`. |
| `PAGES_KILO_APP_URL` | `worker:pages` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `PAGES_KILO_APP_URL`. |
| `PAGES_KILO_AUDIENCE` | `worker:pages` | — | `pages-dev` | Cloudflare Worker Wrangler non-secret variable `PAGES_KILO_AUDIENCE`. |
| `PAGES_KILO_SCOPED_DIRECTORY` | `worker:pages` | — | `true` | Cloudflare Worker Wrangler non-secret variable `PAGES_KILO_SCOPED_DIRECTORY`. |
| `PAGES_KILO_SCOPED_EXCHANGE` | `worker:pages` | — | `true` | Cloudflare Worker Wrangler non-secret variable `PAGES_KILO_SCOPED_EXCHANGE`. |
| `PAGES_OAUTH_METADATA_EGRESS` | `worker:pages` | — | `public-https` | Cloudflare Worker Wrangler non-secret variable `PAGES_OAUTH_METADATA_EGRESS`. |
| `PAGES_RENDER_LINKS` | `worker:pages` | — | `true` | Cloudflare Worker Wrangler non-secret variable `PAGES_RENDER_LINKS`. |
| `PAGES_SEARCH_INDEX` | `worker:pages` | — | `1` | Cloudflare Worker Wrangler non-secret variable `PAGES_SEARCH_INDEX`. |
| `PAGES_SLACK_TEAM_ID` | `worker:pages` | — | `TB84ZLMDM` | Cloudflare Worker Wrangler non-secret variable `PAGES_SLACK_TEAM_ID`. |
| `PAGES_SOCIAL_CARD` | `worker:pages` | — | `brand/social-card-bd333d89160d.png` | Cloudflare Worker Wrangler non-secret variable `PAGES_SOCIAL_CARD`. |
| `PAID_CREDIT_EXPIRATION_EFFECTIVE_AT` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `2026-10-27T12:00:00Z` | Production non-secret Vercel config for PAID_CREDIT_EXPIRATION_EFFECTIVE_AT. |
| `PAT_LOOKUP_CONNECTIONS` | `worker:uts` | — | `32` | Cloudflare Worker Wrangler non-secret variable `PAT_LOOKUP_CONNECTIONS`. |
| `POSTGRES_CONNECT_TIMEOUT` | `vercel:kilocode-ai-gateway` | — | `10000` | Production non-secret Vercel config for POSTGRES_CONNECT_TIMEOUT. |
| `POSTHOG_ENVIRONMENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `141915` | Production non-secret Vercel config for POSTHOG_ENVIRONMENT_ID. |
| `PREVIEW_HOST_SUFFIX` | `worker:cloud-agent-next` | — | `cloud-agent.kiloapps.ai` | Cloudflare Worker Wrangler non-secret variable `PREVIEW_HOST_SUFFIX`. |
| `PROACTIVE_REFRESH_THRESHOLD_HOURS` | `worker:kiloclaw` | — | `72` | Cloudflare Worker Wrangler non-secret variable `PROACTIVE_REFRESH_THRESHOLD_HOURS`. |
| `R2_ACCOUNT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `e115e769bcdd4c3d66af59d3332cb394` | Production non-secret Vercel config for R2_ACCOUNT_ID. |
| `R2_ACCOUNT_ID` | `worker:kilo-chat`, `worker:kilo-chat-local`, `worker:user-data-export` | — | `e115e769bcdd4c3d66af59d3332cb394` | Cloudflare Worker Wrangler non-secret variable `R2_ACCOUNT_ID`. |
| `R2_AI_PROVIDER_METADATA_BUCKET_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `ai-gateway-provider-metadata` | Production non-secret Vercel config for R2_AI_PROVIDER_METADATA_BUCKET_NAME. |
| `R2_API_REQUEST_LOG_BUCKET_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `ai-gateway-api-request-log` | Production non-secret Vercel config for R2_API_REQUEST_LOG_BUCKET_NAME. |
| `R2_ATTACHMENTS_BUCKET` | `worker:cloud-agent-next` | — | `cloud-agent-attachments` | Cloudflare Worker Wrangler non-secret variable `R2_ATTACHMENTS_BUCKET`. |
| `R2_ATTACHMENTS_BUCKET_CLOUD_AGENT_NEXT_DEV` | `worker:cloud-agent-next-dev` (`R2_ATTACHMENTS_BUCKET`) | — | `cloud-agent-attachments-dev` | Cloudflare Worker Wrangler non-secret variable `R2_ATTACHMENTS_BUCKET`. |
| `R2_BUCKET_NAME` | `worker:kilo-chat`, `worker:kilo-chat-local` | — | `kilo-chat-media` | Cloudflare Worker Wrangler non-secret variable `R2_BUCKET_NAME`. |
| `R2_BUCKET_NAME_USER_DATA_EXPORT` | `worker:user-data-export` (`R2_BUCKET_NAME`) | — | `user-data-export` | Cloudflare Worker Wrangler non-secret variable `R2_BUCKET_NAME`. |
| `R2_CLI_SESSIONS_BUCKET_NAME` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `kilocode-cli-sessions` | Production non-secret Vercel config for R2_CLI_SESSIONS_BUCKET_NAME. |
| `R2_ENDPOINT` | `worker:cloud-agent-next` | — | `https://e115e769bcdd4c3d66af59d3332cb394.r2.cloudflarestorage…` | Cloudflare Worker Wrangler non-secret variable `R2_ENDPOINT`. |
| `R2_WEBHOOK_EVENTS_BUCKET_NAME` | `vercel:kilocode-app` | — | `webhook-events` | Production non-secret Vercel config for R2_WEBHOOK_EVENTS_BUCKET_NAME. |
| `REAPER_INTERVAL_MS` | `worker:cloud-agent-next`, `worker:cloud-agent-next-dev` | — | `300000` | Cloudflare Worker Wrangler non-secret variable `REAPER_INTERVAL_MS`. |
| `RELEASE_SMOKE_PAYER_ORGANIZATION_ID` | `vercel:kilocode-app` | — | `94947e28-8963-4217-9d15-da7c0531023a` | Production non-secret Vercel configuration variable `RELEASE_SMOKE_PAYER_ORGANIZATION_ID` for kilocode-app. |
| `REQUIRE_PROXY_TOKEN` | `worker:kiloclaw` | — | `true` | Boolean flag enabling proxy token enforcement on the Worker (not a secret token value). |
| `RUNNER_DEFAULT_LABEL` | `github:repo` | — | `blacksmith-2vcpu-ubuntu-2404` | Default GitHub Actions runner label. |
| `RUNNER_LARGE_LABEL` | `github:repo` | — | `blacksmith-8vcpu-ubuntu-2404` | Large GitHub Actions runner label. |
| `RUNNER_MEDIUM_LABEL` | `github:repo` | — | `blacksmith-4vcpu-ubuntu-2404` | Medium GitHub Actions runner label. |
| `RUNTIME_HANDLE_ISSUER` | `worker:cloud-agent-next` | — | `legacy` | Cloudflare Worker Wrangler non-secret variable `RUNTIME_HANDLE_ISSUER`. |
| `SANDBOX_GRANT_ISSUER` | `worker:cloud-agent-next` | — | `legacy` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_GRANT_ISSUER`. |
| `SANDBOX_SELECTION_IDS` | `worker:cloud-agent-next-dev` | — | `*` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_SELECTION_IDS`. |
| `SANDBOX_SELECTION_IDS_CLOUD_AGENT_NEXT` | `worker:cloud-agent-next` (`SANDBOX_SELECTION_IDS`) | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56,30f1620a-4aad-4456-bf4d-…` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_SELECTION_IDS`. |
| `SANDBOX_TRANSPORT` | `worker:cloud-agent-next-dev` | — | `rpc` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_TRANSPORT`. |
| `SANDBOX_V1_ENABLED_IDS` | `vercel:kilocode-app` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Production non-secret Vercel config for SANDBOX_V1_ENABLED_IDS. |
| `SANDBOX_V1_ENABLED_IDS` | `worker:cloud-agent-next`, `worker:uts` | — | `9d278969-5453-4ae3-a51f-a8d2274a7b56` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_V1_ENABLED_IDS`. |
| `SANDBOX_V1_ENABLED_IDS_CLOUD_AGENT_NEXT_DEV` | `worker:cloud-agent-next-dev` (`SANDBOX_V1_ENABLED_IDS`) | — | `*` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_V1_ENABLED_IDS`. |
| `SANDBOX_V1_MANAGED_COMPUTE_IDS` | `worker:cloud-agent-next-dev` | — | `*` | Cloudflare Worker Wrangler non-secret variable `SANDBOX_V1_MANAGED_COMPUTE_IDS`. |
| `SCIM_POLL_INTERVAL_SECONDS` | `worker:scim-sync` | — | `60` | Cloudflare Worker Wrangler non-secret variable `SCIM_POLL_INTERVAL_SECONDS`. |
| `SECRET_CRUD_STAFF` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `SECRET_CRUD_STAFF`. |
| `SECRET_CRUD_STAFF_STS` | `worker:sts` (`SECRET_CRUD_STAFF`) | — | `f255e8f9-4073-4cf9-917a-3222ed53d299,3ddeda1e-f1fe-497a-8d0e-…` | Cloudflare Worker Wrangler non-secret variable `SECRET_CRUD_STAFF`. |
| `SECRET_CRUD_SUPER_ADMINS` | `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `SECRET_CRUD_SUPER_ADMINS`. |
| `SECRET_CRUD_SUPER_ADMINS_STS` | `worker:sts` (`SECRET_CRUD_SUPER_ADMINS`) | — | `bdec2a94-2beb-4486-906e-cae1e1c15bec,ce12ef3d-ae95-4d77-b4f0-…` | Cloudflare Worker Wrangler non-secret variable `SECRET_CRUD_SUPER_ADMINS`. |
| `SECURE_PROXY_EXPECTED_ORIGIN` | `vercel:kilocode-ai-gateway` | — | `https://kilocode-ai-gateway-secure-proxy.vercel.app` | Production non-secret Vercel config for SECURE_PROXY_EXPECTED_ORIGIN. |
| `SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START` | `vercel:kilocode-app` | — | `2026-06-22T00:00:00.000Z` | Production non-secret Vercel config for SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START. |
| `SECURITY_AGENT_COMMAND_ACCEPTED_TIMEOUT_MS` | `worker:security-auto-analysis`, `worker:security-auto-analysis-dev` | — | `300000` | Cloudflare Worker Wrangler non-secret variable `SECURITY_AGENT_COMMAND_ACCEPTED_TIMEOUT_MS`. |
| `SECURITY_AGENT_COMMAND_RETENTION_DAYS` | `worker:security-auto-analysis`, `worker:security-auto-analysis-dev` | — | `30` | Cloudflare Worker Wrangler non-secret variable `SECURITY_AGENT_COMMAND_RETENTION_DAYS`. |
| `SECURITY_AGENT_COMMAND_RUNNING_TIMEOUT_MS` | `worker:security-auto-analysis`, `worker:security-auto-analysis-dev` | — | `1800000` | Cloudflare Worker Wrangler non-secret variable `SECURITY_AGENT_COMMAND_RUNNING_TIMEOUT_MS`. |
| `SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL` | `worker:security-auto-analysis-dev` | — | `http://localhost:3000` | Cloudflare Worker Wrangler non-secret variable `SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL`. |
| `SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL_SECURITY_AUTO_ANALYSIS` | `worker:security-auto-analysis` (`SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL`) | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL`. |
| `SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL` | `worker:security-auto-analysis-dev` | — | `http://localhost:8797` | Cloudflare Worker Wrangler non-secret variable `SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL`. |
| `SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL_SECURITY_AUTO_ANALYSIS` | `worker:security-auto-analysis` (`SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL`) | — | `https://security-auto-analysis.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL`. |
| `SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED` | `worker:security-auto-analysis`, `worker:security-auto-analysis-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED`. |
| `SECURITY_AUTO_ANALYSIS_WORKER_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://security-auto-analysis.kilosessions.ai` | Production non-secret Vercel config for SECURITY_AUTO_ANALYSIS_WORKER_URL. |
| `SECURITY_NOTIFICATION_DISPATCH_ENABLED` | `worker:security-sync`, `worker:security-sync-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `SECURITY_NOTIFICATION_DISPATCH_ENABLED`. |
| `SECURITY_NOTIFICATION_MATERIALIZATION_ENABLED` | `worker:security-sync`, `worker:security-sync-dev` | — | `true` | Cloudflare Worker Wrangler non-secret variable `SECURITY_NOTIFICATION_MATERIALIZATION_ENABLED`. |
| `SECURITY_SYNC_WORKER_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://security-sync.kilosessions.ai` | Production non-secret Vercel config for SECURITY_SYNC_WORKER_URL. |
| `SENTRY_ORG` | `vercel:kilocode-app` | — | `anaconda-nq` | Production non-secret Vercel config for SENTRY_ORG. |
| `SENTRY_PROJECT` | `vercel:kilocode-app` | — | `kilocode-web` | Production non-secret Vercel config for SENTRY_PROJECT. |
| `SESSION_INGEST_LIVE_ROSTER` | `vercel:kilocode-app` | — | `on` | Production non-secret Vercel config for SESSION_INGEST_LIVE_ROSTER. |
| `SESSION_INGEST_LIVE_ROSTER` | `worker:session-ingest` | — | `on` | Cloudflare Worker Wrangler non-secret variable `SESSION_INGEST_LIVE_ROSTER`. |
| `SESSION_INGEST_WORKER_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://ingest.kilosessions.ai` | Production non-secret Vercel config for SESSION_INGEST_WORKER_URL. |
| `SESSION_INGEST_WORKER_URL` | `worker:security-auto-analysis-dev` | — | `http://localhost:8821` | Cloudflare Worker Wrangler non-secret variable `SESSION_INGEST_WORKER_URL`. |
| `SESSION_INGEST_WORKER_URL_SECURITY_AUTO_ANALYSIS` | `worker:security-auto-analysis` (`SESSION_INGEST_WORKER_URL`) | — | `https://ingest.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `SESSION_INGEST_WORKER_URL`. |
| `SESSION_SHARE_TOKEN_MIN_IAT` | `worker:session-ingest` | — | `0` | Cloudflare Worker Wrangler non-secret variable `SESSION_SHARE_TOKEN_MIN_IAT`. |
| `SESSION_SYNC_LOCAL_SECRET_BINDINGS` | `worker:session-sync-local` | — | `true` | Cloudflare Worker Wrangler non-secret variable `SESSION_SYNC_LOCAL_SECRET_BINDINGS`. |
| `SIGNIN_ANACONDA_CLIENT_ID` | `worker:uts` | — | `e71c4d81-129a-483b-aacc-706bfa923035` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_ANACONDA_CLIENT_ID`. |
| `SIGNIN_ANTHROPIC_ASSERTION_AUDIENCE` | `worker:uts` | — | `https://auth.claude.com` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_ANTHROPIC_ASSERTION_AUDIENCE`. |
| `SIGNIN_ANTHROPIC_ASSERTION_ISSUER` | `worker:uts` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_ANTHROPIC_ASSERTION_ISSUER`. |
| `SIGNIN_ANTHROPIC_ASSERTION_KEY_ID` | `worker:uts` | — | `kilo-production-b7c961a25957` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_ANTHROPIC_ASSERTION_KEY_ID`. |
| `SIGNIN_ANTHROPIC_ASSERTION_SUBJECT` | `worker:uts` | — | `kilo-production` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_ANTHROPIC_ASSERTION_SUBJECT`. |
| `SIGNIN_ANTHROPIC_CLIENT_ID` | `worker:uts` | — | `clid_01BXo7qdGuYMJ9nmxaJLSj7c` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_ANTHROPIC_CLIENT_ID`. |
| `SIGNIN_APPLE_CLIENT_ID` | `worker:uts` | — | `ai.kilo.web` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_APPLE_CLIENT_ID`. |
| `SIGNIN_APPLE_ENABLED` | `worker:uts` | — | `true` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_APPLE_ENABLED`. |
| `SIGNIN_APPLE_KEY_ID` | `worker:uts` | — | `H8XABLNQ68` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_APPLE_KEY_ID`. |
| `SIGNIN_APPLE_TEAM_ID` | `worker:uts` | — | `X96D76J65Z` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_APPLE_TEAM_ID`. |
| `SIGNIN_DISCORD_CLIENT_ID` | `worker:uts` | — | `1576007028156006440` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_DISCORD_CLIENT_ID`. |
| `SIGNIN_GITHUB_CLIENT_ID` | `worker:uts` | — | `Ov23lie6u5czgxYlcfcO` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_GITHUB_CLIENT_ID`. |
| `SIGNIN_GITLAB_CLIENT_ID` | `worker:uts` | — | `1d7b8acf64d4298f8438f0d7019e91c17c205832c19151f73460fc224e1d3f56` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_GITLAB_CLIENT_ID`. |
| `SIGNIN_GOOGLE_CLIENT_ID` | `worker:uts` | — | `1000529458754-3qjv67tvqek9r5q1u8ico35mng699t96.apps.googleuse…` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_GOOGLE_CLIENT_ID`. |
| `SIGNIN_LINKEDIN_CLIENT_ID` | `worker:uts` | — | `78089xi7ptev4z` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_LINKEDIN_CLIENT_ID`. |
| `SIGNIN_OPENAI_CLIENT_ID` | `worker:uts` | — | `oaiapp_Abz1xcqSQAvvIwtxyemZbXBJ` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_OPENAI_CLIENT_ID`. |
| `SIGNIN_WORKOS_CLIENT_ID` | `worker:uts` | — | `client_01K1V7KF5MXBPGS665QA5JRXSX` | Cloudflare Worker Wrangler non-secret variable `SIGNIN_WORKOS_CLIENT_ID`. |
| `SLACK_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `8567408556726.10024151689174` | Production non-secret Vercel config for SLACK_CLIENT_ID. |
| `STRIPE_ENTERPRISE_ANNUAL_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1Tc45WJ7A6SsvrfSO9wRaG1z` | Production non-secret Vercel config for STRIPE_ENTERPRISE_ANNUAL_PRICE_ID. |
| `STRIPE_ENTERPRISE_MONTHLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TGcUnJ7A6SsvrfS7RMU7f9q` | Production non-secret Vercel config for STRIPE_ENTERPRISE_MONTHLY_PRICE_ID. |
| `STRIPE_ENTERPRISE_SUBSCRIPTION_PRODUCT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `prod_TRmUL3j8pp95i9` | Production non-secret Vercel config for STRIPE_ENTERPRISE_SUBSCRIPTION_PRODUCT_ID. |
| `STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TCzaOJ7A6SsvrfSUxJtVRzj` | Production non-secret Vercel config for STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID. |
| `STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TE1qrJ7A6SsvrfSRcJySbHR` | Production non-secret Vercel config for STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID. |
| `STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TCzZKJ7A6SsvrfSCCw5IOyF` | Production non-secret Vercel config for STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID. |
| `STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TWfWJJ7A6SsvrfSbhpxhK5E` | Production non-secret Vercel config for STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID. |
| `STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TWfZaJ7A6SsvrfSVHYKKf9W` | Production non-secret Vercel config for STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID. |
| `STRIPE_KILOCLAW_EARLYBIRD_COUPON_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `9t4tl1Iv` | Production non-secret Vercel config for STRIPE_KILOCLAW_EARLYBIRD_COUPON_ID. |
| `STRIPE_KILOCLAW_EARLYBIRD_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1T6anPJ7A6SsvrfSTYG1S1Ru` | Production non-secret Vercel config for STRIPE_KILOCLAW_EARLYBIRD_PRICE_ID. |
| `STRIPE_KILO_PASS_TIER_199_MONTHLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1SndudJ7A6SsvrfSO6kovxjG` | Production non-secret Vercel config for STRIPE_KILO_PASS_TIER_199_MONTHLY_PRICE_ID. |
| `STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1SndueJ7A6SsvrfSUWOd2qfb` | Production non-secret Vercel config for STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID. |
| `STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1SnduXJ7A6SsvrfSqtzdngea` | Production non-secret Vercel config for STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID. |
| `STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1SnduYJ7A6SsvrfSgFygGrjP` | Production non-secret Vercel config for STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID. |
| `STRIPE_KILO_PASS_TIER_49_MONTHLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1SnduaJ7A6SsvrfSDDCMjiQv` | Production non-secret Vercel config for STRIPE_KILO_PASS_TIER_49_MONTHLY_PRICE_ID. |
| `STRIPE_KILO_PASS_TIER_49_YEARLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1SndubJ7A6SsvrfS9SfoGVxk` | Production non-secret Vercel config for STRIPE_KILO_PASS_TIER_49_YEARLY_PRICE_ID. |
| `STRIPE_TEAMS_ANNUAL_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1ST6x4J7A6SsvrfSS2YvUAXT` | Production non-secret Vercel config for STRIPE_TEAMS_ANNUAL_PRICE_ID. |
| `STRIPE_TEAMS_MONTHLY_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1TGcWBJ7A6SsvrfSCp5UHOOG` | Production non-secret Vercel config for STRIPE_TEAMS_MONTHLY_PRICE_ID. |
| `STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `prod_TPwq581Bd634jF` | Production non-secret Vercel config for STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID. |
| `STRIPE_TOP_UP_PRICE_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `price_1RnCCOJ7A6SsvrfSd4kZhb2j` | Production non-secret Vercel config for STRIPE_TOP_UP_PRICE_ID. |
| `STS_CANARY_ENABLED` | `worker:usage-ingest` | — | `true` | Cloudflare Worker Wrangler non-secret variable `STS_CANARY_ENABLED`. |
| `STS_ENVIRONMENT` | `worker:ai-attribution`, `worker:auto-routing`, `worker:auto-routing-benchmark`, `worker:cloud-agent-next`, `worker:code-review-infra`, `worker:event-service`, `worker:git-token-service`, `worker:kilo-chat`, `worker:kiloclaw`, `worker:model-eval-ingest`, `worker:notifications`, `worker:o11y`, `worker:security-auto-analysis`, `worker:security-sync`, `worker:session-ingest`, `worker:session-sync`, `worker:sts`, `worker:usage-ingest`, `worker:user-data-export`, `worker:webhook-agent-ingest` | — | `production` | Cloudflare Worker Wrangler non-secret variable `STS_ENVIRONMENT`. |
| `STS_ENVIRONMENT_GROUP_2` | `worker:cloud-agent-next-dev` (`STS_ENVIRONMENT`), `worker:o11y-local` (`STS_ENVIRONMENT`), `worker:sts-local` (`STS_ENVIRONMENT`) | — | `development` | Cloudflare Worker Wrangler non-secret variable `STS_ENVIRONMENT`. |
| `STS_ISSUER` | `worker:cloud-agent-next-dev`, `worker:o11y-local`, `worker:sts-local` | — | `http://localhost:8825` | Cloudflare Worker Wrangler non-secret variable `STS_ISSUER`. |
| `STS_ISSUER_GROUP_2` | `worker:internal-read-proxy` (`STS_ISSUER`), `worker:sts` (`STS_ISSUER`) | — | `https://sts.kilo-sts.dev` | Cloudflare Worker Wrangler non-secret variable `STS_ISSUER`. |
| `STS_RESOURCE_ORIGIN` | `worker:ai-attribution` | — | `https://ai-attribution.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_EVENT_SERVICE` | `worker:event-service` (`STS_RESOURCE_ORIGIN`) | — | `https://events.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_GIT_TOKEN_SERVICE` | `worker:git-token-service` (`STS_RESOURCE_ORIGIN`) | — | `https://git-token-service.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_KILOCLAW` | `worker:kiloclaw` (`STS_RESOURCE_ORIGIN`) | — | `https://claw.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_MODEL_EVAL_INGEST` | `worker:model-eval-ingest` (`STS_RESOURCE_ORIGIN`) | — | `https://model-eval-ingest.engineering-e11.workers.dev` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_NOTIFICATIONS` | `worker:notifications` (`STS_RESOURCE_ORIGIN`) | — | `https://notifications.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_SECURITY_AUTO_ANALYSIS` | `worker:security-auto-analysis` (`STS_RESOURCE_ORIGIN`) | — | `https://security-auto-analysis.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_SECURITY_SYNC` | `worker:security-sync` (`STS_RESOURCE_ORIGIN`) | — | `https://security-sync.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_SESSION_SYNC` | `worker:session-sync` (`STS_RESOURCE_ORIGIN`) | — | `https://session-sync.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_USER_DATA_EXPORT` | `worker:user-data-export` (`STS_RESOURCE_ORIGIN`) | — | `https://user-data-export.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_RESOURCE_ORIGIN_WEBHOOK_AGENT_INGEST` | `worker:webhook-agent-ingest` (`STS_RESOURCE_ORIGIN`) | — | `https://hooks.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `STS_RESOURCE_ORIGIN`. |
| `STS_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://sts.kilo-sts.dev` | Production non-secret Vercel config for STS_URL. |
| `STS_URL` | `worker:usage-ingest`, `worker:uts-feed` | — | `https://sts.kilo-sts.dev` | Cloudflare Worker Wrangler non-secret variable `STS_URL`. |
| `STS_URL_UTS_FEED_LOCAL` | `worker:uts-feed-local` (`STS_URL`) | — | `http://localhost:8825` | Cloudflare Worker Wrangler non-secret variable `STS_URL`. |
| `STYTCH_PROJECT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `project-live-bdf52f59-22b0-4c78-b241-c7ae9feb5e6e` | Production non-secret Vercel config for STYTCH_PROJECT_ID. |
| `SUPABASE_DATABASE_REFS` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `nfgbhsncmleckmvzblyn,nfgbhsncmleckmvzblyn-rr-us-west-1-drobh,…` | Production non-secret Vercel config for SUPABASE_DATABASE_REFS. |
| `TOKEN_SIGNING_KIDS_REVOKED` | `worker:sts`, `worker:sts-local` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `TOKEN_SIGNING_KIDS_REVOKED`. |
| `TOOL_CGROUP_CPU_WEIGHT` | `worker:cloud-agent-next` | — | `50` | Cloudflare Worker Wrangler non-secret variable `TOOL_CGROUP_CPU_WEIGHT`. |
| `TOOL_CGROUP_RESERVE_MB` | `worker:cloud-agent-next` | — | `2048` | Cloudflare Worker Wrangler non-secret variable `TOOL_CGROUP_RESERVE_MB`. |
| `TOOL_CGROUP_SERVER_CPU_WEIGHT` | `worker:cloud-agent-next` | — | `75` | Cloudflare Worker Wrangler non-secret variable `TOOL_CGROUP_SERVER_CPU_WEIGHT`. |
| `TRPC_TIMING_LOGGING` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `1` | Production non-secret Vercel config for TRPC_TIMING_LOGGING. |
| `UPSTASH_REDIS_REST_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://vocal-donkey-63721.upstash.io` | Production Upstash Redis REST endpoint. |
| `USAGE_INGEST_HEDGE_DELAY_MS` | `worker:usage-ingest` | — | `1000` | Cloudflare Worker Wrangler non-secret variable `USAGE_INGEST_HEDGE_DELAY_MS`. |
| `USAGE_INGEST_HEDGE_MODE` | `worker:usage-ingest` | — | `on` | Cloudflare Worker Wrangler non-secret variable `USAGE_INGEST_HEDGE_MODE`. |
| `USAGE_INGEST_HEDGE_PERCENT` | `worker:usage-ingest` | — | `100` | Cloudflare Worker Wrangler non-secret variable `USAGE_INGEST_HEDGE_PERCENT`. |
| `USAGE_INGEST_PARALLELISM` | `worker:usage-ingest` | — | `2` | Cloudflare Worker Wrangler non-secret variable `USAGE_INGEST_PARALLELISM`. |
| `USAGE_INGEST_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://usage-ingest.engineering-e11.workers.dev/usage` | Production non-secret Vercel config for USAGE_INGEST_URL. |
| `USAGE_QUEUE_ONLY_ENABLED` | `vercel:kilocode-ai-gateway` | — | `true` | Production non-secret Vercel config for USAGE_QUEUE_ONLY_ENABLED. |
| `USAGE_RECORD_COMPLETION_SAMPLE_RATE` | `vercel:kilocode-ai-gateway` | — | `1` | Production non-secret Vercel config for USAGE_RECORD_COMPLETION_SAMPLE_RATE. |
| `USAGE_WRITER_URL` | `worker:usage-ingest` | — | `https://app.kilo.ai/api/internal/usage/record` | Cloudflare Worker Wrangler non-secret variable `USAGE_WRITER_URL`. |
| `USER_BEARER_ACCEPT` | `worker:cloud-agent-next` | — | `legacy-and-uts` | Cloudflare Worker Wrangler non-secret variable `USER_BEARER_ACCEPT`. |
| `USER_DATA_EXPORT_WEB_URL` | `worker:user-data-export` | — | `https://api.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `USER_DATA_EXPORT_WEB_URL`. |
| `USER_DATA_EXPORT_WORKER_URL` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `https://user-data-export.kilosessions.ai` | Production non-secret Vercel config for USER_DATA_EXPORT_WORKER_URL. |
| `USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `github-user-token-prod-v1` | Production non-secret Vercel config for USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID. |
| `USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID` | `worker:git-token-service` | — | `github-user-token-prod-v1` | Cloudflare Worker Wrangler non-secret variable `USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID`. |
| `USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQ0lqQU5CZ2txaGtpRzl3M…` | Production non-secret Vercel config for USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY. |
| `USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY` | `worker:git-token-service` | — | `LS0tLS1CRUdJTiBQVUJMSUMgS0VZLS0tLS0KTUlJQ0lqQU5CZ2txaGtpRzl3M…` | Cloudflare Worker Wrangler non-secret variable `USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY`. |
| `USER_TENANT_BYTES` | `worker:session-sync`, `worker:session-sync-local` | — | `107374182400` | Cloudflare Worker Wrangler non-secret variable `USER_TENANT_BYTES`. |
| `USER_TENANT_SESSIONS` | `worker:session-sync`, `worker:session-sync-local` | — | `10000` | Cloudflare Worker Wrangler non-secret variable `USER_TENANT_SESSIONS`. |
| `UTS_ACCOUNT_IMPORT_DRAIN` | `vercel:kilocode-app` | — | `all` | Production UTS account import drain mode. |
| `UTS_ACCOUNT_IMPORT_PROVIDERS` | `vercel:kilocode-app` | — | `apple,claude,openai,anaconda,linkedin` | Production non-secret Vercel config for UTS_ACCOUNT_IMPORT_PROVIDERS. |
| `UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS` | `worker:uts` | — | `{"apple":{"sourceEnvironment":"production","basis":"same_regi…` | Cloudflare Worker Wrangler non-secret variable `UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS`. |
| `UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS` | `worker:uts` | — | `{"apple":"sha256:2ad932c7c220f3d6c0a8b0a743f2f0cb0ae2c74fb70f…` | Cloudflare Worker Wrangler non-secret variable `UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS`. |
| `UTS_ACCOUNT_IMPORT_SCRUB` | `vercel:kilocode-app` | — | `on` | Production non-secret Vercel config for UTS_ACCOUNT_IMPORT_SCRUB. |
| `UTS_BROWSER_SESSIONS` | `vercel:kilocode-app` | — | `on` | Production non-secret Vercel config for UTS_BROWSER_SESSIONS. |
| `UTS_ENVIRONMENT` | `worker:uts`, `worker:uts-feed` | — | `production` | Cloudflare Worker Wrangler non-secret variable `UTS_ENVIRONMENT`. |
| `UTS_ENVIRONMENT_UTS_FEED_LOCAL` | `worker:uts-feed-local` (`UTS_ENVIRONMENT`) | — | `development` | Cloudflare Worker Wrangler non-secret variable `UTS_ENVIRONMENT`. |
| `UTS_MAILGUN_DOMAIN` | `worker:uts` | — | `app.kilocode.ai` | Cloudflare Worker Wrangler non-secret variable `UTS_MAILGUN_DOMAIN`. |
| `UTS_MAIL_FROM` | `worker:uts` | — | `Kilo Code <hi@app.kilocode.ai>` | Cloudflare Worker Wrangler non-secret variable `UTS_MAIL_FROM`. |
| `UTS_PERSONAL_DOMAIN_SSO_MODE` | `worker:uts` | — | `observe` | Cloudflare Worker Wrangler non-secret variable `UTS_PERSONAL_DOMAIN_SSO_MODE`. |
| `UTS_SIGNUP_JA4_FORWARDING` | `vercel:kilocode-app` | — | `on` | Production non-secret Vercel config for UTS_SIGNUP_JA4_FORWARDING. |
| `UTS_STAFF_ACCOUNT_IDS` | `worker:uts` | — | `bdec2a94-2beb-4486-906e-cae1e1c15bec,ce12ef3d-ae95-4d77-b4f0-…` | Cloudflare Worker Wrangler non-secret variable `UTS_STAFF_ACCOUNT_IDS`. |
| `UTS_TURNSTILE_SITE_KEY` | `worker:uts` | — | `0x4AAAAAAGf6ms6rusQO-TwK` | Cloudflare Worker Wrangler non-secret variable `UTS_TURNSTILE_SITE_KEY`. |
| `VERCEL_FIREWALL_OIDC_POLICY_ID` | `github:repo` | — | `pol_d0ece356-de3e-496a-8720-1692b9ae8ed3` | Vercel firewall OIDC policy identifier used by deploy workflows. |
| `VERCEL_ORG_ID` | `github:repo` | — | `team_ItxRShuUkJaEd9GmXMEEgunb` | Vercel team ID for the Kilo organization. |
| `VERCEL_PROJECT_ID` | `github:repo` | — | `prj_iGmNl2t9tMQbxzsO6beeTn4LLIwg` | Default Vercel project ID used by deployment workflows. |
| `VERCEL_PROJECT_ID_AI_GATEWAY` | `github:repo` | — | `prj_cFtsRYRBCm4qa8D35LC2j183FohC` | Vercel project ID for kilocode-ai-gateway. |
| `VERCEL_PROJECT_ID_AI_GATEWAY_SECURE_PROXY` | `github:repo` | — | `prj_7DqM6zcZkUdAwNXLciEtmQBBYjVd` | Vercel project ID for kilocode-ai-gateway-secure-proxy. |
| `VERCEL_PROJECT_ID_APP` | `github:repo` | — | `prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR` | Vercel project ID for kilocode-app. |
| `VERCEL_PROJECT_ID_GLOBAL_APP` | `github:repo` | — | `prj_6fLUNUuIEpERH9Al1V4U17SdHAnK` | Vercel project ID for the global app deployment. |
| `VERCEL_SANDBOX_EXTEND_DURATION_MS` | `worker:cloud-agent-next`, `worker:cloud-agent-next-dev` | — | `600000` | Cloudflare Worker Wrangler non-secret variable `VERCEL_SANDBOX_EXTEND_DURATION_MS`. |
| `VERCEL_SANDBOX_INITIAL_TIMEOUT_MS` | `worker:cloud-agent-next`, `worker:cloud-agent-next-dev` | — | `300000` | Cloudflare Worker Wrangler non-secret variable `VERCEL_SANDBOX_INITIAL_TIMEOUT_MS`. |
| `VERCEL_SANDBOX_RUNTIME` | `worker:cloud-agent-next`, `worker:cloud-agent-next-dev` | — | `node24` | Cloudflare Worker Wrangler non-secret variable `VERCEL_SANDBOX_RUNTIME`. |
| `VERCEL_SUPPORT_LARGE_REQUEST_BODY` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-ai-gateway-secure-proxy` | — | `1` | Production non-secret Vercel config for VERCEL_SUPPORT_LARGE_REQUEST_BODY. |
| `VITE_POSTHOG_API_KEY` | `github:repo` | — | `phc_GK2Pxl0HPj5ZPfwhLRjXrtdz8eD7e9MKnXiFrOqnB6z` | Public PostHog project API key embedded into browser extension release builds. |
| `WEBAUTHN_ANDROID_ORIGINS` | `worker:uts` | — | `android:apk-key-hash:OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24…` | Cloudflare Worker Wrangler non-secret variable `WEBAUTHN_ANDROID_ORIGINS`. |
| `WEBAUTHN_ORIGINS` | `worker:uts` | — | `https://uts.kiloapps.io` | Cloudflare Worker Wrangler non-secret variable `WEBAUTHN_ORIGINS`. |
| `WEBAUTHN_RP_ID` | `worker:uts` | — | `app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `WEBAUTHN_RP_ID`. |
| `WEBHOOK_AGENT_URL` | `worker:webhook-agent-ingest-dev` | — | `http://localhost:8793` | Cloudflare Worker Wrangler non-secret variable `WEBHOOK_AGENT_URL`. |
| `WEBHOOK_AGENT_URL_WEBHOOK_AGENT_INGEST` | `worker:webhook-agent-ingest` (`WEBHOOK_AGENT_URL`) | — | `https://hooks.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `WEBHOOK_AGENT_URL`. |
| `WEB_APP_ORIGIN` | `worker:models-health-check`, `worker:web-health-check` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `WEB_APP_ORIGIN`. |
| `WEB_BASE_URL` | `worker:kilo-mcp-dev` | — | `http://localhost:3000` | Cloudflare Worker Wrangler non-secret variable `WEB_BASE_URL`. |
| `WEB_BASE_URL_KILO_MCP` | `worker:kilo-mcp` (`WEB_BASE_URL`) | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `WEB_BASE_URL`. |
| `WEB_HEALTH_CHECK_ENABLED` | `worker:web-health-check` | — | `true` | Cloudflare Worker Wrangler non-secret variable `WEB_HEALTH_CHECK_ENABLED`. |
| `WEB_INTERNAL_AUTH` | `worker:security-auto-analysis-dev`, `worker:security-sync-dev` | — | `legacy` | Cloudflare Worker Wrangler non-secret variable `WEB_INTERNAL_AUTH`. |
| `WEB_ORIGIN` | `worker:internal-read-proxy` | — | `https://app.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `WEB_ORIGIN`. |
| `WEB_STS_CANARY_URL` | `worker:usage-ingest` | — | `https://app.kilo.ai/api/internal/sts-canary` | Cloudflare Worker Wrangler non-secret variable `WEB_STS_CANARY_URL`. |
| `WORKER_ENV` | `worker:auto-routing`, `worker:container-usage-meter`, `worker:event-service`, `worker:git-token-service`, `worker:gmail-push`, `worker:kilo-chat`, `worker:kilo-chat-local`, `worker:kilo-mcp`, `worker:kiloclaw`, `worker:kiloclaw-billing`, `worker:kiloclaw-inbound-email`, `worker:latency-ingest`, `worker:notifications`, `worker:session-ingest`, `worker:user-data-export` | — | `production` | Cloudflare Worker Wrangler non-secret variable `WORKER_ENV`. |
| `WORKER_ENV_GROUP_2` | `worker:git-token-service-dev` (`WORKER_ENV`), `worker:kilo-mcp-dev` (`WORKER_ENV`), `worker:latency-ingest-local` (`WORKER_ENV`) | — | `development` | Cloudflare Worker Wrangler non-secret variable `WORKER_ENV`. |
| `WORKER_URL` | `worker:cloud-agent-next-dev` | — | `http://localhost:8794` | Cloudflare Worker Wrangler non-secret variable `WORKER_URL`. |
| `WORKER_URL_CLOUD_AGENT_NEXT` | `worker:cloud-agent-next` (`WORKER_URL`) | — | `https://cloud-agent-next.kilosessions.ai` | Cloudflare Worker Wrangler non-secret variable `WORKER_URL`. |
| `WORKFLOW_TOKEN_POLICIES` | `worker:uts` | — | `[{"workload":"web","purpose":"git-forge","scopes":["git-token…` | Cloudflare Worker Wrangler non-secret variable `WORKFLOW_TOKEN_POLICIES`. |
| `WORKOS_CLIENT_ID` | `vercel:kilocode-ai-gateway`, `vercel:kilocode-app` | — | `client_01K1V7KF5MXBPGS665QA5JRXSX` | Production non-secret Vercel config for WORKOS_CLIENT_ID. |
| `WORKOS_CLIENT_ID` | `worker:scim-sync` | — | `client_01K1V7KF5MXBPGS665QA5JRXSX` | Cloudflare Worker Wrangler non-secret variable `WORKOS_CLIENT_ID`. |
| `WORKOS_EVENT_CURSOR` | `worker:scim-sync` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `WORKOS_EVENT_CURSOR`. |
| `WORKSPACE_ARTIFACTS_BUCKET_NAME` | `worker:cloud-agent-next` | — | `cloud-agent-workspace-artifacts` | Cloudflare Worker Wrangler non-secret variable `WORKSPACE_ARTIFACTS_BUCKET_NAME`. |
| `WORKSPACE_ARTIFACTS_BUCKET_NAME_CLOUD_AGENT_NEXT_DEV` | `worker:cloud-agent-next-dev` (`WORKSPACE_ARTIFACTS_BUCKET_NAME`) | — | `cloud-agent-workspace-artifacts-dev` | Cloudflare Worker Wrangler non-secret variable `WORKSPACE_ARTIFACTS_BUCKET_NAME`. |
| `WORKSPACE_SNAPSHOT_IDS` | `worker:cloud-agent-next-dev` | — | _empty_ | Cloudflare Worker Wrangler non-secret variable `WORKSPACE_SNAPSHOT_IDS`. |
| `WORKSPACE_SNAPSHOT_IDS_CLOUD_AGENT_NEXT` | `worker:cloud-agent-next` (`WORKSPACE_SNAPSHOT_IDS`) | — | `*` | Cloudflare Worker Wrangler non-secret variable `WORKSPACE_SNAPSHOT_IDS`. |
| `WS_ALLOWED_ORIGINS` | `worker:cloud-agent-next-dev` | — | `http://localhost:3000,http://host.docker.internal:3000` | Cloudflare Worker Wrangler non-secret variable `WS_ALLOWED_ORIGINS`. |
| `WS_ALLOWED_ORIGINS_CLOUD_AGENT_NEXT` | `worker:cloud-agent-next` (`WS_ALLOWED_ORIGINS`) | — | `https://app.kilo.ai,https://api.kilo.ai` | Cloudflare Worker Wrangler non-secret variable `WS_ALLOWED_ORIGINS`. |

<!-- END GENERATED NON-SECRET ENV CATALOG -->
