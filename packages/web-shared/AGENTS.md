# web-shared

Server code shared by `apps/web` and `apps/ai-gateway`, moved out of `apps/web/src`.
The usage wire contract lives in `@kilocode/usage-contracts`. Import it directly;
`usage-record-contract-alignment.ts` checks alignment with DB types.

## Module resolution

- Import this package as `@kilocode/web-shared/<path under src>`, both from
  consumers and from inside this package. `@/` always means the importing app's
  own `src` and never resolves here.
- `@kilocode/web-shared/*` maps to `packages/web-shared/src/*` in every consumer
  tsconfig, the web Jest config, the `@kilocode/trpc` rollup resolver, and the
  Storybook webpack alias. Keep those entries in sync.
- Code here, including tests and `src/tests/helpers`, must only import from this
  package. `pnpm --filter @kilocode/web-shared typecheck` enforces that with
  `tsconfig.lib.json` for runtime code (tests and helpers excluded) and
  `tsconfig.json` for everything; neither maps `@/`.
- Tests run under the `apps/web` Jest config. A test that needs `apps/web` code
  belongs in `apps/web/src`, which can import from both.
- Declare every npm import in `package.json` with the same version as
  `apps/web`, including the optional peers that make pnpm resolve the same
  `next` and `@sentry/nextjs` instances as `apps/web`. Two instances of `next`
  break request-scoped APIs such as `headers()`.

## AI gateway request compatibility

Accept unknown request fields by default for forward compatibility: SDKs and
providers can add options before the gateway knows about them. Validate the
fields the gateway relies on. On proxy paths, including embeddings, preserve
other fields even when nested. Exclude gateway-owned or unsupported controls
individually rather than allowlisting fields. For example,
`src/lib/ai-gateway/provider-privacy.ts` validates selected `provider` options
but forwards the original object with policy overrides so parsing does not
silently strip new options.

Keep stricter checks local to the contract that needs them, such as isolated
inference or bounded spending. An upstream provider may still reject a field
the gateway accepts.

When fields conflict, prefer OpenRouter's documented field for the endpoint
over compatibility aliases. For Chat Completions, prefer
[`reasoning.effort`](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#controlling-reasoning-tokens)
over `reasoning_effort`.

## Enkrypt input guardrails

Treat scans as best effort. Share one global call budget across organizations;
do not fail inference just because scan capacity is temporarily exhausted.
Avoid speculative parallel scans that consume other requests' capacity.
Cache verdicts as they arrive rather than waiting for a batch, so concurrent
requests can reuse them. Extract only model-visible content; keep authentication
headers and tool credentials out of scan payloads and logs.

## AI gateway billing

Strip Gemini server tools and `web_search_options` only for free models. BYOK
does not make a model free. On non-free routes, account for non-inference costs
such as search fees even when the caller pays for inference directly.

Providers may report usage only at the end of a response. Stopping the
accounting read at a size limit can leave Kilo paying for unrecorded usage.
Bound diagnostic capture separately and mark truncation explicitly, but keep
reading for billing ([#19439](https://github.com/Kilo-Org/cloud/pull/19439)).

## AI gateway database and Redis access

AI gateway handlers (`src/lib/ai-gateway/**` and everything they call) also run
in `sfo1`, but the read-write `db` from `lib/drizzle` always connects to the
Frankfurt primary. Do not use it before the upstream inference request starts:
each query adds an `sfo1` -> `fra1` round trip (a transaction several) and holds
a primary pool connection that long, contributing to pool exhaustion. Async
work, work after the upstream request starts, and exceptional paths may use it.

- Read through `readDb`, which uses the US replica in `sfo1`. Its lag is
  acceptable for auth. Shared helpers keep their `fromDb = db` default for the
  web app; gateway callers must pass `readDb`, since omitting it selects the
  primary.
- The `balance > 0` checks for paid inference and Enkrypt input scans are
  admission guardrails, not guarantees against overdrafts. Where a check applies,
  reject requests when the observed balance is zero or negative. A single request
  can cost more than the remaining balance, and concurrent requests can see the
  same positive balance before usage is billed asynchronously. We accept that
  risk to avoid adding latency before inference. Do not add synchronous credit
  reservations or `sfo1` -> `fra1` round trips solely to prevent overdrafts.
- Settings that pick a request's route or payer (BYOK keys, Claude billing
  links, ChatGPT connections and the like) are read through `readDb` too. A
  settings change taking effect a moment late because of replica lag is an
  accepted tradeoff. Without explicit approval, do not force the primary or add
  a synchronous `sfo1` -> `fra1` call (web app or primary) before the upstream
  request to avoid that lag.
- Do not put a token mint, or any call that can fail on a cold instance, on the
  path of every request when the usual answer is "nothing configured".
- The gateway authenticates by bearer token only. Its `next.config.mjs` inlines
  `KILO_BROWSER_SESSIONS=disabled` at build time, so `lib/user/server` never
  reads the NextAuth session cookie there; a request without a bearer is
  anonymous. Only `apps/web` resolves browser sessions, and with them the
  primary `web_session_pepper` read (`readWebSessionPepper`).
- `lib/model-stats/model-stats-cache` keeps one snapshot per read client, so the
  gateway's replica load and the web app's primary load never answer for each
  other; `invalidateModelStatsCache` expires both. The gateway callers that load
  it (`providers/openrouter`, `handlers/models`, `handlers/model-validation`,
  `organizations/organization-models`, `organizations/organization-auto-model`
  via `auto-model/resolution`) pass `readDb`. A failed load is reported by the
  cache itself, once per client, because it serves the last known-good snapshot
  when it has one and its callers therefore never see the failure.
- Usage accounting has its own transport selection; do not infer it from the
  general write guidance below. `usageAccountingTransport` selects queue or
  direct transport per request for `logMicrodollarUsage` and
  `logMicrodollarUsageAndReportToBouncer`. This file owns that policy: the usage
  wire contract in `@kilocode/usage-contracts` states only the wire invariants
  and points here.
- Selected usage publishes its finalized record through the selected queue
  transport; in production that is the authenticated Cloudflare ingress, whose
  consumer calls the existing Frankfurt `/api/internal/usage/record` writer.
  HTTP 202 is queue acceptance, not a committed row or debit; the writer
  persists idempotently by usage ID, so redelivery does not create a second
  debit. Selection changes accounting transport only, not inference routing or
  compute location.
- Unselected accounting from `sfo1` goes to that same endpoint through
  `recordUsageInPrimaryRegion`, which falls back to a local write when the
  handoff is unavailable.
- Unselected accounting from Frankfurt is written locally. Direct accounting
  also remains for non-production deployments.
- For selected queue usage, use `isNothingSentOutcome()` in
  `usage-publication-outcome.ts` as the sole test for direct fallback. Never
  switch to a direct write after a publication attempt, even on timeout or
  HTTP 401, 403 or 503. No HTTP status is an exception: a final rejection
  cannot rule out an earlier attempt reaching the queue. We accept that usage
  may go unrecorded if no attempt succeeded. Preserve this distinction in
  `usage-accounting-integration.test.ts`.
- The no-send cases are missing or unparseable publisher configuration
  (including an invalid STS destination), failed
  lifetime registration, and, in confirmed production, `not_sent` (STS
  denied the token or gave none in time: within 1 second for a single attempt or
  2 seconds with retries, always leaving the first request at least 1 second,
  before any request). In STS mode the publisher never sends
  `USAGE_INGEST_PUBLISH_SECRET` and never falls back to it.
- For other writes, defer with `after()` or forward them to `fra1` like
  `recordUsageInPrimaryRegion` does.
- Redis (`lib/redis`) has its primary in `fra1` and a read replica in `sfo1`:
  reads are local, but treat writes like database writes. The shared client uses
  Read Your Writes, so after one of its writes a read waits for replication; reads
  that tolerate staleness use `getReplicaReadRedisClient`. Per-session routing
  memory (Auto Free stickiness, partner upstream errors) goes through
  `ai-gateway/session-cache.ts`.
- Where correctness needs the primary on a rare path (read-after-write, a row
  lock, or an optimistic write such as lazy credit expiry), comment why.
- `readDb` falls back to the primary when `POSTGRES_REPLICA_US_URL` is unset, so
  that variable must stay set on the `kilocode-ai-gateway` Vercel project. To take
  a replica out of service, list its name in `POSTGRES_REPLICAS_DISABLED` rather
  than deleting its URL; `lib/read-replicas.ts` owns the replica list.

The queue transport and rollback are documented in
[`ENVIRONMENT.md`](../../ENVIRONMENT.md), where stopping new production queue
selection means reverting the source and redeploying the gateway. Consumer and
merge-gate details are in
[`services/usage-ingest/README.md`](../../services/usage-ingest/README.md).
Usage-accounting eligibility has no per-region or per-payer switch: any
deployment whose labels satisfy `VERCEL_ENV=production and
VERCEL_TARGET_ENV=production` selects the queue. There is no region term: adding a region to a production
gateway deployment, or adding another production caller of the usage-accounting
path, enrols that traffic automatically, so such a change needs the same review
as this contract. The [root `AGENTS.md`](../../AGENTS.md) remains the source of
truth for which function regions actually run those deployments.

## Advanced gateway policies

`disable_openrouter` and `data_region` (`providers/organization-gateway-settings.ts`)
apply only to Kilo-paid routes for enterprise organizations. A region pins Kilo's
Vercel route, refuses other routes, and implies
OpenRouter off. BYOK, ChatGPT and Claude billing routes are exempt.
OpenRouter off also lifts the Vercel opt-out list.

With OpenRouter off, directly or through a region, the classifier tiers and custom routers
deny candidates no Kilo-paid route can serve (through Vercel, pinned to the region when set),
unless a route the caller pays for serves them, and `kilo-auto/free` skips them
(`gateway-settings-candidates.ts`). Fixed targets (`kilo-auto/small`, concrete Organization
Auto routes, static fallbacks) are not filtered and get the refusal. Organization model lists
(`getAvailableModelsForOrganization`) leave out the same models, except fixed virtual entries,
and list everything while Vercel's model catalog is unavailable.

Deliberate limitations until users ask:

- Embeddings and System One use Vercel only when `mapModelIdToVercel` maps the id to a
  Vercel model of that type; Vercel-only models are unsupported.
- Transcriptions and image-only models are OpenRouter-only.

## BYOK fallback to Kilo credits

`byok/kilo-credits-fallback.ts` resolves the owner's setting from rows the request already
loads. Off, a request that an enabled BYOK route (key, ChatGPT, Claude billing) was configured
for but could not serve is refused; on, it continues on Kilo's route. Auto-model requests always
may fall back. Routes the owner turned off do not count, and failover between the owner's own
routes ignores the setting. Only the owner turns a route off: a terminal ChatGPT failure marks
the connection errored and leaves `is_enabled` alone, so the setting still governs it.

## Providers Kilo does not route to

`ai_gateway_config.byok_only_providers` (edited in `/admin/gateway`) lists
providers Kilo never routes a model to on routes it pays for; only the caller's
own key serves the model there. Rules match the requested chat model id by
substring. Null means no rules. Read it only through
the cached `getByokOnlyProviders` / `getByokOnlyProvidersConfig`.

Consumers: `getProvider` and `applyPreferredProvider` (`provider.ignore`),
`routeRejection`, `gateway-settings-candidates.ts`,
`kiloRoutesExhaustedFor` and `catalog-visibility.ts` (model lists, validation and Auto), and
the Providers & Models page via `organizations.settings.getKiloByokOnlyProviderRules`.

Built-in Auto checks matching candidates against the provider snapshot in `byok-only-candidates.ts`.
Missing or virtual-only provider metadata is not evidence that a route is blocked. A usable key
or billing connection can keep a candidate available; Auto Free never uses caller credentials.

Deliberate limitations:

- Custom routers validate new pool entries on save. A later BYOK-only rule change or lost key
  can leave a saved entry unusable. We do not revalidate the saved pool against the catalog on
  every decision. The owner can remove or replace the entry. Existing policy, unavailable-model
  and inference checks still apply.
- Model lists, validation and built-in Auto count only providers in the catalog or policy. If
  every listed provider is BYOK-only, an unlisted partner alone does not keep a model visible,
  even if a direct request could use that partner. Keep a listed provider eligible for Kilo
  credits when configuring such models.

## Client-facing error statuses

Kilo clients read a 401 or 403 from the gateway as a rejected Kilo credential and offer to sign
in again. The extension does the same for an authentication error code in the body (such as
`authentication_error` or `permission_error`) and for a 400 whose text names a rejected API key.
Use 401 and 403 only for a Kilo credential or account the caller must replace or switch. A policy
refusal (organization model or provider policy, gateway settings, inference region) answers 404 or
400. `makeErrorReadable` never forwards an upstream provider's 401 or 403 as is, nor its error
codes: a rejected credential the caller can fix (BYOK key, ChatGPT or Claude connection) answers
422, one the caller cannot fix (Kilo's, a partner's, a custom LLM's) 502, and a 403 422.

## Data collection versus ZDR

`provider.data_collection: 'deny'` only excludes providers that store prompts
for feedback or training. `zdr: true` (Vercel: `zeroDataRetention`) also
excludes routine retention, but neither gateway's ZDR rules out retention for
abuse prevention or legal obligations. Never call ZDR "no retention at all",
and keep user-facing retention text free of gateway names. The organization
Data Collection Policy maps to `data_collection`, never `zdr`. Provider
`training` and `retainsPrompts` follow the same split. See
[OpenRouter](https://openrouter.ai/docs/guides/features/zdr) and
[Vercel](https://vercel.com/docs/ai-gateway/security-and-compliance/zdr).

## R2 request logs and provider metadata

The AI provider metadata bucket (`R2_AI_PROVIDER_METADATA_BUCKET_NAME`, including
Auto routing candidates) deletes objects **360 days** after upload. The separate
API request log bucket (`R2_API_REQUEST_LOG_BUCKET_NAME`, the bodies of
`api_request_log_2` rows) deletes objects **30 days** after upload. These R2
lifecycle rules are Cloudflare configuration, not repository code.

- Code never deletes these objects. The `cleanup-api-request-log` cron deletes
  only `api_request_log_2` rows, and an object whose row insert failed is left
  to the rule.
- The cron's 30-day row retention matches the API request log bucket; change both together.
- Readers must handle a missing object (`NoSuchKey`), since it may have expired.

## Runtime files

- `src/lib/email.ts` reads `src/emails/*.html` from disk, relative to the app's
  working directory. Both apps' `next.config.mjs` list those templates in
  `outputFileTracingIncludes` so Vercel bundles them into every function. Keep
  any new file read at runtime in that list too.
