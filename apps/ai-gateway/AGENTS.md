# ai-gateway

`kilocode-ai-gateway` (`ai-gateway.kilo.ai`) serves the gateway API. Keep
`vercel.mjs` aligned with the [function regions](../../AGENTS.md#vercel-function-regions).
Route files are thin facades over `@kilocode/web-shared` handlers. Follow the
[gateway policies](../../packages/web-shared/AGENTS.md#gateway-policy-changes)
even when changing only a route or its dependencies.

- Serve `/api/v1` here. Only Gemini `generateContent` and `streamGenerateContent`
  also use `/api/v1beta` (Google SDK default), through the same LLM proxy. Reject
  doubled versions such as `/api/v1/v1beta/models/x` and legacy prefixes.
- `apps/web/ai-gateway-rewrites.mjs` owns the legacy paths, including `/api/gateway`,
  `/api/openrouter`, organization model routes and System One. These rewrite to
  `/api/v1`, never `/api/v1beta`. Keep `ai-gateway-rewrites.test.mjs` checking
  reachability and shadowing. `AI_GATEWAY_URL` overrides the default. Without it,
  production uses the production gateway, other Vercel targets fail the build and
  local development uses the `dev:start` port. The retired staging target always fails.
- Preserve `maxDuration` and `withRestTiming` with this app's route patterns.
- Tests live next to the routes and run in the `apps/web` Jest suite, which
  includes this app as a root. Import from this app and `@kilocode/web-shared`
  only; `@/` resolves to `apps/web` there.
- Callers authenticate by bearer token only. `next.config.mjs` inlines
  `KILO_BROWSER_SESSIONS=disabled` at build time, so the shared auth code never
  reads the NextAuth session cookie here: a request without a bearer is
  anonymous, even when the `apps/web` rewrite forwards a signed-in browser's
  cookie. The Jest setup applies the same value to this app's tests.
  Keep `NEXTAUTH_SECRET` enrolled for HS256 bearer verification. A missing
  secret can break requests without failing the build.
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
- `pnpm dev` uses `scripts/dev.sh` to link the web app's `.env*` files (repo-root
  fallback); exported variables win. `pnpm dev:start` also starts the web app
  and points its rewrites here.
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
- `src/instrumentation.ts` installs the production STS bundle. Keep
  `packages/web-shared/src/lib/ai-gateway/production-secret-names.ts` aligned
  with the deployed grant in `services/sts/policy/ai-gateway.yaml` before promotion.
  The first secret read rejects an incomplete bundle without environment fallback
  (`sts_secret_read_failed`). Previews use the project's environment values.
- `src/instrumentation.ts` also installs the shared Bouncer auth
  (`installBouncerAuth('kilocode-ai-gateway')`, `packages/web-shared/src/lib/bouncer/sts-auth.ts`):
  every Bouncer call names this app in `x-kilo-caller` and authenticates with an STS token for
  `bouncer:decide` or `bouncer:usage.write` alone (`ENVIRONMENT.md`); no Bouncer call sends
  `x-internal-api-key`. The scopes come from `BOUNCER_APP_SCOPES`,
  which a test keeps equal to the production grant of `services/sts/policy/ai-gateway.yaml`. Only a
  Vercel production deployment calls Bouncer at all.
- Follow the [external OAuth documentation rule](../../AGENTS.md#external-oauth-documentation).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
