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
  also remains for deployments matching neither label branch (staging or
  production).
- Selected queue usage falls back to a direct write only in the pre-publication
  cases where nothing was sent: missing or unparseable publisher configuration
  (including an invalid `USAGE_PUBLISHER_AUTH` or STS destination), failed
  lifetime registration, and, under `USAGE_PUBLISHER_AUTH=sts`, `not_sent` (STS
  denied the token or gave none in time: within 1 second for a single attempt or
  2 seconds with retries, always leaving the first request at least 1 second,
  before any request). It does not fall back after any publication attempt,
  including a timeout or an ambiguous failure, because the event may already be
  queued. In STS mode the publisher never sends `USAGE_INGEST_PUBLISH_SECRET`
  and never falls back to it; see `USAGE_PUBLISHER_AUTH` in `ENVIRONMENT.md`.
- For other writes, defer with `after()` or forward them to `fra1` like
  `recordUsageInPrimaryRegion` does.
- Redis (`lib/redis`) has its primary in `fra1` and a read replica in `sfo1`:
  reads are local, but treat writes like database writes.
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
deployment whose labels satisfy `(VERCEL_TARGET_ENV=staging and
VERCEL_ENV!=production) or (VERCEL_ENV=production and
VERCEL_TARGET_ENV=production)` selects the queue. There is no region term: adding a region to a production
gateway deployment, or adding another production caller of the usage-accounting
path, enrols that traffic automatically, so such a change needs the same review
as this contract. The [root `AGENTS.md`](../../AGENTS.md) remains the source of
truth for which function regions actually run those deployments.

## Advanced gateway policies

`disable_openrouter` and `data_region` (`providers/organization-gateway-settings.ts`)
apply only to enterprise organizations in the `gateway_settings` feature, and only to
Kilo-paid routes. A region pins Kilo's Vercel route, refuses other routes, and implies
OpenRouter off. BYOK, ChatGPT and Claude billing routes and FIM are exempt.
OpenRouter off also lifts the Vercel opt-out list.

With OpenRouter off, directly or through a region, the classifier tiers and custom routers
deny candidates no Kilo-paid route can serve (through Vercel, pinned to the region when set),
unless a route the caller pays for serves them, and `kilo-auto/free` skips them
(`gateway-settings-candidates.ts`). Fixed targets (`kilo-auto/small`, concrete Organization
Auto routes, static fallbacks) are not filtered and get the refusal.

Deliberate limitations until users ask:

- Model endpoint lists are not filtered by these policies.
- Embeddings and System One use Vercel only when `mapModelIdToVercel` maps the id to a
  Vercel model of that type; Vercel-only models are unsupported.
- Transcriptions and image-only models are OpenRouter-only.

## Providers Kilo does not route to

On routes Kilo pays for (OpenRouter and the Vercel AI Gateway), Kilo never sends
some models to some providers, although the provider serves the model. Admins
configure these BYOK-only providers in `/admin/gateway` (Providers, BYOK-only
providers), stored in `ai_gateway_config.byok_only_providers`
(`ByokOnlyProvidersConfigSchema`). A rule matches a requested chat model id
(not the target a `~` alias serves, and not embeddings) that contains one of
`includes` and none of `excludes`, and names `providers`; every matching rule
applies. A rule applies to every caller, and to non-trial enterprise
organizations only when `includePaidEnterprise` is true. A null column means
`DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG`:

| Model | Provider | Applies to |
|---|---|---|
| OpenAI models (not gpt-oss) | Amazon Bedrock | Every caller |
| Claude | Anthropic | Every caller except non-trial enterprise organizations |

A user's or organization's own key for that provider still serves the model.
The gateway reads the config through the cached `getByokOnlyProvidersConfig`
(`readDb`, 60 seconds in process), never per request.

| Where | What |
|---|---|
| `getByokOnlyProviders` in `providers/byok-only-providers-config.ts` | The caller's providers, added to `provider.ignore` by `getProvider` and `applyPreferredProvider` |
| `kiloRoutesExhaustedFor` in `kilo-routes-exhausted.ts` | Whether a policy's allowed providers for a model are all BYOK-only for the caller |
| `deniedAutoRoutingCandidates` in `auto-routing-denied-models.ts` | Auto routing skips such a candidate, unless an organization key serves it |
| `getAvailableModelsForOrganization` in `lib/organizations/organization-models.ts` | Organization model lists, including `/api/v1/models`, leave out such a model, unless a key or connection makes it BYOK-available |
| `routeRejection` in `handlers/llm-proxy-provider-policy.ts` | Refuses such a request and names the providers that can serve the model |
| `gateway-settings-candidates.ts`, `vercel/vercel-only-models.ts` | Applies the rules under OpenRouter off and inference regions, and to Vercel-only models |
| `organizations.settings.getKiloByokOnlyProviderRules` and `kilo-byok-only-offerings.ts` in `apps/web/src/components/organizations/providers-and-models/` | The rules that apply to the organization, shown as "BYOK only" on the Providers & Models page |

## Autocomplete routes

The FIM (autocomplete) handler intentionally skips the account rate
limit and Enkrypt guardrails: its small models are not attack targets in
practice, and the added latency makes no sense for autocomplete.

## Data collection versus ZDR

`provider.data_collection: 'deny'` only excludes providers that store prompts
for feedback or training; they may still store prompts for compliance. Only
`zdr: true` excludes all prompt retention. The organization Data Collection
Policy maps to `data_collection`, never `zdr`. Provider `training` and
`retainsPrompts` follow the same split. See
[OpenRouter's ZDR guide](https://openrouter.ai/docs/guides/features/zdr).

## R2 request logs and provider metadata

The API request log bucket (`R2_API_REQUEST_LOG_BUCKET_NAME`, the bodies of
`api_request_log_2` rows) and the AI provider metadata bucket
(`R2_AI_PROVIDER_METADATA_BUCKET_NAME`) each have an R2 object lifecycle rule
that deletes objects 30 days after upload. The rules are bucket configuration in
Cloudflare, not repository code, so a deploy does not change them.

- Code never deletes these objects. The `cleanup-api-request-log` cron deletes
  only `api_request_log_2` rows, and an object whose row insert failed is left
  to the rule.
- The cron's 30-day row retention matches the rule; change both together.
- Readers must handle a missing object (`NoSuchKey`), since it may have expired.

## Runtime files

- `src/lib/email.ts` reads `src/emails/*.html` from disk, relative to the app's
  working directory. Both apps' `next.config.mjs` list those templates in
  `outputFileTracingIncludes` so Vercel bundles them into every function. Keep
  any new file read at runtime in that list too.
