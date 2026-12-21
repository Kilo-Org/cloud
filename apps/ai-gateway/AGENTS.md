# ai-gateway

Next.js app that serves the AI gateway API on its own. It deploys to the
`kilocode-ai-gateway` Vercel project, whose functions run in `fra1` and `sfo1`
(`vercel.mjs`), at `ai-gateway.kilo.ai`.

This app is the only server of the gateway API. `apps/web` has no gateway routes;
it rewrites its legacy gateway paths here (`apps/web/ai-gateway-rewrites.mjs`) in
every environment: the production gateway on Vercel's production target,
`AI_GATEWAY_URL` when set, and otherwise the local app on its `dev:start` port.
`apps/web/ai-gateway-rewrites.test.mjs` checks that every route here is reachable
through those paths and that no `apps/web` route is shadowed by a rewrite.

- Every route lives under `/api/v1`, except Gemini `generateContent` and
  `streamGenerateContent`, which also serve under `/api/v1beta`: Google's SDKs default their
  API version to `v1beta`. The `v1beta/[...path]` route is the same LLM proxy handler. The
  legacy `apps/web` prefixes have no `v1beta` rewrite. Other APIs stay `/api/v1` only. There are no `/api/gateway` or `/api/openrouter`
  aliases. Each `apps/web` route maps to the path without that prefix, and the
  `v1` variants in `apps/web` collapse into the same route: `/api/gateway/v1/models`
  and `/api/openrouter/models` both become `/api/v1/models`. `/api/fim`,
  `/api/organizations` and the typesafe `/api/gateway/typesafe/v1/systemone`
  move under `/api/v1` too; the latter becomes `/api/v1/systemone`.
- Tests live next to the routes and run in the `apps/web` Jest suite, which
  includes this app as a root. Import from this app and `@kilocode/web-shared`
  only; `@/` resolves to `apps/web` there.
- `sfo1` is far from the Frankfurt primary database and web app; follow "AI
  gateway database and Redis access" in `packages/web-shared/AGENTS.md`, which
  covers reading routing and payer settings from the replica.
- Route files are thin facades over handlers in `packages/web-shared`. Keep the
  `apps/web` `maxDuration` and `withRestTiming` usage, with route patterns that
  match this app's paths. Import them as `@kilocode/web-shared/…`; see
  `packages/web-shared/AGENTS.md`.
- AI gateway requests generally accept unknown fields by design. This keeps
  newer SDKs and provider APIs working without a gateway update. Follow the
  [request compatibility guidance](../../packages/web-shared/AGENTS.md#ai-gateway-request-compatibility)
  when changing validation or forwarding.
- Callers authenticate by bearer token only. `next.config.mjs` inlines
  `KILO_BROWSER_SESSIONS=disabled` at build time, so the shared auth code never
  reads the NextAuth session cookie here: a request without a bearer is
  anonymous, even when the `apps/web` rewrite forwards a signed-in browser's
  cookie. The Jest setup applies the same value to this app's tests.
  `NEXTAUTH_SECRET` must stay granted in `services/sts/policy/ai-gateway.yaml` and enrolled in
  `packages/web-shared/src/lib/ai-gateway/production-secret-names.ts`: the exact production
  target reads it from the STS bundle to verify HS256 bearer tokens. Preview
  targets keep the `kilocode-ai-gateway` project's environment value; local development
  reads the web app's env files through `scripts/dev.sh`, which links `apps/web`'s `.env*` files
  (repo-root fallback) and lets an exported variable win. It is no longer checked at boot, so a
  missing value shows up as every bearer token being refused.
- `next.config.mjs` also inlines `KILO_STS_WORKLOAD=ai-gateway`, the workload
  STS grants the secure-proxy forward scope and the web internal sender scopes
  to; a build without it sends nothing rather than ask for a token it cannot
  hold. The forward to the Secure Proxy uses only an STS token, and the
  forward is refused before any token read unless the proxy URL's origin is
  exactly `SECURE_PROXY_EXPECTED_ORIGIN` (the same value as the proxy's
  `KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN`). The US-region usage handoffs use STS
  in confirmed production; STS refuses `kilocode-app` a token for
  its own `web` audience. These handoffs are deferred work, off the request
  path.
- Requests only arrive here under `/api/v1`, or `/api/v1beta` for Gemini. The LLM proxy's
  path validation accepts only those and rejects the legacy `apps/web` prefixes. It also
  rejects a Gemini model path that starts with an API version (`/api/v1/v1beta/models/x`), which
  is an SDK base URL that already carries the version.
- `pnpm dev` runs with the web app's environment files. `pnpm dev:start`
  starts it with the web app and points the web app's rewrites at it.
- The automatic `deploy-production.yml` pipeline
  deploys this app with the web app, from the same CI-green commit. Production
  promotes the gateway only after the migrations finish. A release is only
  recorded as complete once the gateway is live too.
  `redeploy-web.yml` does not touch this app. Crons stay on the web app; do not
  add them to this app's `vercel.mjs`.
- Server-side Sentry and OpenTelemetry come from
  `packages/web-shared/src/lib/observability`, registered in
  `src/instrumentation.ts` with the `kilocode-ai-gateway` service name. The app
  has no client or Edge runtime code, so it has no client or Edge Sentry config.
- Runtime secret reads come from STS on the exact production target for every name enrolled in
  `src/instrumentation.ts`; there is no per-project source selector. Previews keep their
  environment values. Before promoting code that enrolls more names, verify the deployed STS
  policy serves a complete bundle for `src/instrumentation.ts`. The first request read rejects an
  incomplete bundle without env fallback; `sts_secret_read_failed` reports the failure reason.
- `src/instrumentation.ts` also installs the shared Bouncer auth
  (`installBouncerAuth('kilocode-ai-gateway')`, `packages/web-shared/src/lib/bouncer/sts-auth.ts`):
  every Bouncer call names this app in `x-kilo-caller` and authenticates with an STS token for
  `bouncer:decide` or `bouncer:usage.write` alone (`ENVIRONMENT.md`); no Bouncer call sends
  `x-internal-api-key`. The scopes come from `BOUNCER_APP_SCOPES`,
  which a test keeps equal to the production grant of `services/sts/policy/ai-gateway.yaml`. Only a
  Vercel production deployment calls Bouncer at all.
- External OAuth 2.1 documentation lives in `Kilo-Org/kilocode` at
  `packages/kilo-docs/pages/gateway/oauth.md` (published at `https://kilo.ai/docs/gateway/oauth` and
  linked from `/.well-known/oauth-protected-resource` via `resource_documentation`). Keep that
  guide up to date whenever gateway OAuth discovery, `WWW-Authenticate`, CORS,
  `X-KiloCode-OrganizationId`, or `/api/v1/profile` changes.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
