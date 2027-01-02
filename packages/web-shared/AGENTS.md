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

## Gateway policy changes

The following tradeoffs are deliberate. **Do not reverse one without an explicit
request to change that policy.** This applies to shared helpers, tests and review
fixes too. Before changing a regression expectation, trace the affected routes,
payer and failure path. If a proposed fix conflicts with the policy, explain the
conflict and ask first. For an approved change, update the policy and its tests
together.

For input scanning, follow the [Enkrypt policy](src/lib/ai-gateway/enkrypt-guardrail/AGENTS.md),
including its exceptions to the general retry guidance.

**Deliberate decision: defer legacy API bearer SSO enforcement in shared tRPC
context.** Do not attach `browserSso` for legacy human API bearer tokens in
`createTRPCContext` (`src/lib/trpc/init.ts`), and do not fail closed for legacy
bearers inside shared `assertOrganizationSso` or `assertOrganizationsSso` until
legacy clients have drained. Pre-UTS CLI versions, stable Kilo Desktop
(`v1.0.3`), and active Enterprise SSO integrations still authenticate with
legacy Kilo API bearer tokens against `/api/v1/organizations/[id]/models` (gated
on `kilocode-ai-gateway` by `LEGACY_GATEWAY_ORG_HEADER_POLICY`) and `apps/web`
tRPC organization procedures (`usageAnalytics.getTable`, which do not consult
that gateway flag). Failing closed in shared tRPC helpers breaks both surfaces
with HTTP 403 while `LEGACY_GATEWAY_ORG_HEADER_POLICY` is `allow` (reverted in
PR #22585 and after PR #25477). Cut over `kilocode-ai-gateway` via
`LEGACY_GATEWAY_ORG_HEADER_POLICY` and cut over `apps/web` tRPC procedures in a
separate explicit change once legacy clients have drained.

## AI gateway request compatibility

On proxy paths, including embeddings, forward unknown body fields even when
nested. SDKs can add options before Kilo knows them. Validate the fields we rely
on and exclude gateway-owned or unsupported controls individually. Do not
rebuild the body from an allowlist. `provider-privacy.ts`, for example, validates
selected preferences but applies policy overrides to the original object.
Keep stricter contracts local to their use (e.g. isolated inference or bounded
spending). Body compatibility does not imply forwarding client headers or query
strings.

Resolve conflicting client fields in favor of OpenRouter's documented field for
the endpoint. For Chat Completions, prefer [`reasoning.effort`](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)
over `reasoning_effort`, including `none`. Routing, usage and forwarding must
agree on the client's choice. Resolve aliases **before** custom LLM or private
model configuration. Do not reapply client precedence after `reasoning_effort_map`,
`remove_from_body`, `extra_body` or an explicit upstream transform.

## AI gateway database and Redis access

Keep the ordinary pre-inference path free of synchronous `sfo1` -> `fra1`
dependencies, including indirect calls through shared helpers. From the
[US gateway](../../AGENTS.md#vercel-function-regions), each query through `db`,
Redis write or call to the web app costs a transatlantic round trip. Transactions
can hold primary connections and locks across several trips. Check both cache
hits and misses; starting work concurrently does not remove a wait before dispatch.

- Pass `readDb` explicitly to helpers that default to `db`. We accept replica lag
  for authentication, balances, model eligibility, routing and payer settings
  (including BYOK keys, Claude billing and ChatGPT connections). A recent change
  can take effect a little later. Do not add a primary recheck to eliminate lag.
- Keep `lib/model-stats/model-stats-cache` snapshots separate per read client.
  `invalidateModelStatsCache` expires both. The cache reports load failures and
  serves the last good snapshot when possible; callers may not see an error.
- Redis reads on the shared client can wait for replication after a write. For
  stale-tolerant reads use `getReplicaReadRedisClient`; for session routing use
  `ai-gateway/session-cache.ts`. Defer writes with `after()` or hand them to
  Frankfurt. `getDeferredRedisClient` changes the timeout, not when a command runs.
- Isolate primary access needed for correctness (e.g. token refresh under lock,
  lazy credit expiry or a benchmark checking a prior debit). Comment why that
  path needs the primary and what triggers it. Custom router decisions, for
  example, read the saved pool and alias pins from one primary snapshot so a
  promotion cannot change the target after its policy check.
- Do not put a token mint, or any call that can fail on a cold instance, on the
  path of every request when the usual answer is "nothing configured".
  Keep [gateway authentication](../../apps/ai-gateway/AGENTS.md) bearer-only:
  resolving browser sessions would add a primary `web_session_pepper` read.
- Use [`POSTGRES_REPLICAS_DISABLED`](../../ENVIRONMENT.md#database) to take a
  replica out of service. Removing a required STS secret breaks the production
  bundle; it does not select the primary.

## Admission and billing

Where `balance > 0` applies, reject a non-positive **observed** balance. This is
an admission check, not overdraft protection. A request can cost more than the
balance, and concurrent requests can see the same balance before asynchronous
billing catches up. Accept that risk instead of reserving credits synchronously.
Enkrypt checks the organization's own balance separately, even for free inference
or BYOK. Do not weaken explicit spending caps or benchmark limits.

Distinguish model price from who pays for server features:

- `applyProviderSpecificLogic` strips client-supplied paid plugins, server tools
  (including Gemini built-ins) and `web_search_options` for free models and
  non-gateway BYOK keys. An inference key does not necessarily pay gateway fees.
  A caller's own gateway key keeps these features on non-free models. Non-free
  custom LLMs also keep them by default; apply the definition's overrides last.
- Upstream `is_byok` does not establish who owns the key. Preserve reported
  non-inference costs; custom pricing replaces inference only. Free, user BYOK
  and delegated routes zero the Kilo debit for that request, not market cost
  or separately billed scans. A response quote does not confirm a ledger write.

Bound diagnostic capture separately from response delivery and accounting.
Mark shortened logs with `response_truncated`. Do not stop reading a response
or SSE event at a logging limit: final usage can arrive at the end, leaving
Kilo liable for an upstream charge the ledger never sees. The one bound on
response reads, `MAX_BUFFERED_UPSTREAM_BYTES`, protects function memory: it caps
a non-streamed body or a single SSE event, never the length of a stream.

## Usage transport

`processUsage.ts` selects the queue for LLM usage only when `VERCEL_ENV` and
`VERCEL_TARGET_ENV` are both `production`. This covers every region and payer;
review new callers and regions accordingly. Other deployments write directly.
Enkrypt has its own publisher path. See [deployment and rollback](../../ENVIRONMENT.md#security--auth)
and [consumer operations](../../services/usage-ingest/README.md).

- HTTP 202 means acceptance, not a debit. The consumer calls the Frankfurt
  writer, which deduplicates by usage ID. Follow the [database dual-write rules](../db/AGENTS.md#microdollar-usage-dual-writes)
  when changing the writer or schema.
- **Only `isNothingSentOutcome()` permits switching from queue to direct.**
  This covers missing or invalid publisher configuration, failed request-lifetime
  registration and `not_sent` before the first send. Never infer this from the
  final HTTP status, even 401, 403 or 503: an earlier attempt may have succeeded.
  We accept a possible missing record rather than send ambiguous publications
  down a second write path during an outage. Never substitute a shared secret
  for STS in production.
- Once on the direct path, `recordUsageInPrimaryRegion` hands US writes to
  `/api/internal/usage/record` to keep locks near the primary. If this handoff
  is unavailable, the US function writes to the primary itself. Frankfurt writes
  locally. This handoff fallback is **not** a queue publication fallback.

## Advanced gateway policies

Keep requested IDs, resolved targets and served models distinct. Only the
requested ID grants free access; `resolveAdmissionModel` rejects a free alias
with a known paid target or with no known target. Unresolved paid aliases pass.

For direct requests, organization model access applies to the requested ID, so a latest alias has
its own setting: denying its target does not deny the alias, and allowing the target does not
allow the alias. The Auto classifier follows the same rule for its configured ID. Custom router
pools are stricter: they also check an alias's target and pin. Data collection rules apply to the
resolved target.

**Deliberate decision: unavailable model entries match exact IDs.** A bare ID does
not block its variants (`:free`, `:online`, etc.), and a suffixed entry blocks only
that exact ID. This lets admins block a paid model while keeping its free variant,
or the reverse. To block every variant, list each one. Do not strip suffixes or
treat a bare entry as a wildcard.

`disable_openrouter` and `data_region` govern Kilo-paid answer routes for
enterprise organizations. BYOK, ChatGPT and Claude billing are exempt. Disabling
OpenRouter also lifts the Vercel opt-out list, but permits partners and other custom
endpoints whose `base_url` is not on OpenRouter's registrable domain. A region implies OpenRouter off and admits only
Kilo's Vercel route pinned to that region.

The Auto classifier is a separate Kilo-paid request that sees the start of the prompt, and
it obeys the same policies plus organization model access. `auto-routing-classifier-policy.ts`
names the permitted classifiers and the auto-routing Worker sends the prompt to no other.
Under `data_region` that is only Kilo's Vercel route pinned to the region, for classifiers that
Vercel's endpoint metadata places there; never add an OpenRouter or unpinned fallback.
When none is permitted, nothing is classified: Auto keeps a cached or conversation pick, or
serves its fallback. That is deliberate; do not exempt the classifier to keep routing by task.

Apply [organization model access](../../apps/web/AGENTS.md#organization-model-access)
independently. `gateway-settings-candidates.ts` filters Auto and custom router candidates,
accounting for caller-funded alternatives except in Auto Free. `kilo-auto/small` probes
`AUTO_SMALL_TARGET_MODELS.paid` in order. It and static fallbacks select the first target that
model policy and gateway settings admit, including under `data_region`; concrete Organization
Auto routes get the route refusal instead. Organization model lists keep fixed virtual entries and
skip the gateway-settings filter when Vercel's catalog is unavailable. That
exception is for listing only; it does not authorize a route.

Deliberate limitations until users ask:

- Embeddings and System One use Vercel only when `mapModelIdToVercel` maps the id to a
  Vercel model of that type; Vercel-only models are unsupported.
- Transcriptions and image-only models are OpenRouter-only.

## BYOK fallback to Kilo credits

`byok/kilo-credits-fallback.ts` reads the owner's choice from already-loaded
rows. When an enabled route configured for the request cannot serve it, **off**
refuses a switch to Kilo credits; **on** permits it under the usual balance and
policy checks. Auto-model requests always allow that fallback.
Disabled routes do not count; a terminal ChatGPT failure marks the connection
errored without changing the owner's `is_enabled` choice.

- Chat can try another eligible key regardless of the setting. After a selected
  ChatGPT or Claude billing route fails upstream, **off** stops there; **on**
  allows eligible keys before Kilo credits. During selection, an unreadable
  ChatGPT credential or unavailable Claude link stops routing when off, but
  other unservable ChatGPT states can still yield to keys. See `selectProvider`.
- Embeddings and System One can skip unusable keys during selection but do not
  retry another route after dispatch. See `providers/non-chat-routes.ts`.

## Providers Kilo does not route to

`ai_gateway_config.byok_only_providers` restricts Kilo-paid chat routes. Use cached
`getByokOnlyProviders` / `getByokOnlyProvidersConfig` and the shared matcher in
`providers/byok-only-providers.ts`. Null means no rules. Match substrings of
the routing model ID; an exclusion wins within its rule. Non-trial enterprise
organizations get only rules with `includePaidEnterprise`. Keep routing, catalog
visibility, validation, Auto and Providers & Models consistent.

Built-in Auto checks matching candidates against the provider snapshot in `byok-only-candidates.ts`.
Missing or virtual-only provider metadata is not evidence that a route is blocked. A usable key
or billing connection can keep a candidate available, except in Auto Free's
candidate filter.

Deliberate limitations:

- Custom routers validate new pool entries on save. A later BYOK-only rule change or lost key
  can leave a saved entry unusable. We do not revalidate the saved pool against the catalog on
  every decision. The owner can remove or replace the entry. Existing policy, unavailable-model
  and inference checks still apply.
- Model lists, validation and built-in Auto count only providers in the catalog or policy. The
  provider sync lists a partner under its `inference_provider`, so a new partner keeps a model
  visible only after the next sync. A listed partner counts as a provider even for requests it
  skips, such as those with an unsupported API kind.

## Client-facing error statuses

Kilo clients read a 401 or 403 from the gateway as a rejected Kilo credential and offer to sign
in again. The extension does the same for an authentication error code in the body (such as
`authentication_error` or `permission_error`) and for a 400 whose text names a rejected API key.
Use 401 and 403 only for a Kilo credential or account the caller must replace or switch. A policy
refusal (organization model or provider policy, gateway settings, inference region) answers 404 or
400. `makeErrorReadable` never forwards an upstream provider's 401 or 403 as is, nor its error
codes: a rejected credential the caller can fix (BYOK key, ChatGPT or Claude connection) answers
422, one the caller cannot fix (Kilo's, a partner's, a custom LLM's) 502, and a 403 422.
Provider-managed (`payer === 'provider'`) 401 and 403 responses never append upstream message text;
platform-funded 402s and per-API-key limit 403s answer 503 via `applyUpstreamErrorPolicy` (and
System One's `classifyPlatformAccountLimit`) instead.

## Data collection versus ZDR

`provider.data_collection: 'deny'` only excludes providers that store prompts
for feedback or training. `zdr: true` (Vercel: `zeroDataRetention`) also
excludes routine retention, but neither gateway's ZDR rules out retention for
abuse prevention or legal obligations. Never call ZDR "no retention at all",
and keep user-facing retention text free of gateway names. The organization
Data Collection Policy maps to `data_collection`, never `zdr`. Provider and model
data policies follow the same split: `noTraining` and `zdr` are what the provider
guarantees, not the `provider.zdr` request preference, and an absent flag is not a
guarantee. `safetyRetention` qualifies `zdr: true`. OpenRouter, the stored
`models_by_provider` snapshot and the public catalog endpoints use the opposite flags,
`training` and `retainsPrompts`; convert with `providers/openrouter/stored-catalog.ts`. See
[OpenRouter](https://openrouter.ai/docs/guides/features/zdr) and
[Vercel](https://vercel.com/docs/ai-gateway/security-and-compliance/zdr).

The provider sync resolves these flags per offering, one model at one provider
(`withSnapshotDataPolicy`). What the offering reports outranks the provider's default, which only
fills in missing flags. An offering that both gateways serve has a guarantee only when both report
it. Vercel never reports that an offering trains or retains: a `false` or missing `has_no_training`
or `has_zdr` means no guarantee. ZDR implies no training, so an offering that trains loses `zdr`.
The flags do not choose between the gateways; `canRouteToVercel` checks Vercel's own flags.

OpenRouter has not reviewed its provisional providers, so models it serves through them guarantee
neither `noTraining` nor `zdr`, whatever policy either gateway reports. Models only Vercel serves
through them keep Vercel's policy. OpenRouter's `deny` still routes to provisional providers.
`withOpenRouterTrainingPolicy` therefore adds them to `provider.ignore` when a request denies
data collection or requires ZDR. A `deny` that Kilo adds for a mixed-training model does not count.

**Deliberate decision: no organization-wide ZDR setting.** It would block too many
models. Do not add one, or a ZDR option to the Data Collection Policy, without an
explicit request to change this. Requests can still set `provider.zdr`. Enterprise
organizations that need tighter control select specific models and providers.

Under a stored `deny`, organization model lists on every plan hide models that may
train on prompts, unless the organization's own provider key serves the model. An
OpenRouter or Vercel AI Gateway key does not count, because those gateways enforce
the denial. No key exempts free models, which Kilo refuses before routing. Auto
candidate selection excludes these models even with a provider key, so new custom
router pool entries reject them.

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
