# Token Issuance Policy (Phase 1)

## Scope and status

Phase 1 defines an **opt-in** token-policy module, `packages/worker-utils/src/kilo-token-policy.ts`, and documents the issuer-to-consumer boundaries. It is not an enforcement rollout or a security fix. No existing signer or verifier behavior changes in this phase; callers opt in deliberately after their existing verification/authentication flow.

Existing operation-specific audiences remain mandatory and unchanged:

| Existing audience | Current issuer/consumer evidence |
|---|---|
| `git-token-service:bitbucket-repositories` | `apps/web/src/lib/integrations/platforms/bitbucket/token-service-client.ts`; `services/git-token-service/src/index.ts` |
| `git-token-service:bitbucket-code-review:pull-request` | `packages/worker-utils/src/internal-service-token-audiences.ts`; `services/git-token-service/src/index.ts` |
| `git-token-service:bitbucket-code-review:webhook-ensure` | `packages/worker-utils/src/internal-service-token-audiences.ts`; `services/git-token-service/src/index.ts` |
| `git-token-service:bitbucket-code-review:webhook-delete` | `packages/worker-utils/src/internal-service-token-audiences.ts`; `services/git-token-service/src/index.ts` |
| `git-token-service:gitlab-credentials` | `apps/web/src/lib/integrations/platforms/gitlab/credential-broker-client.ts`; `services/git-token-service/src/index.ts` |
| `git-token-service:github-user-access-token` | `apps/web/src/lib/integrations/platforms/github/user-token-client.ts`; `services/git-token-service/src/index.ts` |
| `user-data-export` | `apps/web/src/lib/user-data-export-worker-client.ts`; `services/user-data-export/src/index.ts` |
| `session-ingest:user-deletion` | `apps/web/src/lib/user/deletion-queue/handlers/cli-v2.ts`; `services/session-ingest/src/middleware/kilo-jwt-auth.ts` |

The current shared verifier rejects a token with an audience when no audience is expected (`packages/worker-utils/src/kilo-token.ts`); that existing behavior is not altered.

## Historical compatibility

`generateApiToken` originally used `expiresIn: '5y'` in commit `bc8179c70` (2026-02-04). Commit `c6bf3468f` (2026-02-10) changed the default to `5 * 365 * 24 * 60 * 60` seconds.

Five-year tokens are no longer minted. `generateApiToken` has no default lifetime, and it, `signKiloToken`, and `signModernKiloToken` refuse a lifetime above 30 days (`KILO_TOKEN_MAX_LIFETIME_SECONDS`). User-held credentials (device authorization, the profile-page API key, editor sign-in, and the native sign-in without a refresh pair) are minted for exactly 30 days. This is an issuance cap only: verification does not reject tokens issued earlier with a five-year lifetime.

| Legacy issuer expression | Exact `exp - iat` | Evidence |
|---|---:|---|
| Numeric five-year default (until the 30-day cap) | `157680000` | `packages/web-shared/src/lib/tokens.ts` history |
| 30-day user credential | `2592000` | `TOKEN_EXPIRY.thirtyDays` in `apps/web/src/lib/auth/kilo-token-signing.ts` |
| Historical `'5y'` default | `157788000` | `bc8179c70:src/lib/tokens.ts`; installed `ms` parser defines a year as 365.25 days |

The two five-year values are required for the narrow legacy five-year class; the 30-day value is the same class as minted now. Confidence is limited to repository history plus the presently installed parser: historical production cutovers, issued-token population, and dependency-lockfile history have not been independently confirmed. The class is compatibility evidence, not proof of a human credential: unmarked automation also called the generic five-year issuer, and unmarked 30-day tokens share the shape (see below).

## Opt-in contract

`kilo-token-policy.ts` exports `KILO_TOKEN_PURPOSES` for the `tokenPurpose` claim:

```text
human-api | device-access | delegated-workload | internal-service
```

It defines boolean `credentialExchange` and two resource audience modes: `required` and `allow-legacy`. None of these helpers is wired into production authentication in Phase 1.

- If either modern claim is present, both `tokenPurpose` and `credentialExchange` are required, and `aud` is required.
- A modern read token accepts `aud` as either a nonempty string or a nonempty, unique string array; access is membership-based.
- The modern payload builder accepts a single audience only; it does not sign or issue tokens. Multi-audience support is read compatibility, not builder output.
- `required` requires a matching explicit audience. Existing operation-audience tokens do not need new purpose claims just to pass this audience policy.
- `allow-legacy` additionally accepts an absent audience for ordinary resource access. An explicit wrong, empty, malformed, or unknown nonmatching audience is never treated as missing. All array entries must be valid and unique; matching uses exact membership, not substring or wildcard rules.
- If modern claims are present, the new verifier validates their completeness and consistency in either mode. Only `human-api` may set `credentialExchange: true`. Resource-specific purpose permissions remain the consumer's responsibility.
- The opt-in verifier requires safe, nonnegative integer `iat`/`exp`, `exp > iat`, an unexpired token, and no future `iat`; it also checks the HS256 signature and any `nbf`. These requirements do not change the existing verifier or its optional-date compatibility.

`credentialExchange` has one initially defined exchange route:

- Verified session: a context obtained by calling the trusted session verifier, not generic bearer-capable user authentication. A bare database user or fabricated session/bearer object is not a policy context.
- Modern bearer: `tokenPurpose === 'human-api'`, `credentialExchange === true`, and the **sole** audience is `kilo-api` (string or singleton array).
- Legacy bearer: explicitly select `legacy: 'five-year-api'`, described below; `legacy: 'deny'` disables that fallback.
- Both bearer classes require a present pepper claim and an explicit allowlist of signed claim names: `version`, `kiloUserId`, `apiTokenPepper`, `env`, `iat`, `exp`, `aud`, `tokenPurpose`, `credentialExchange`, and `deviceAuthRequestCode`. Every other name blocks exchange, even when its value is false, null, or empty. Adding a field to the shared schema does not add it to this allowlist.
- The verifier retains a frozen `claimNames` list from the original signed payload before schema projection. Unknown claim values remain outside the supported claims contract, but their names cannot disappear from exchange classification. Ordinary resource verification is not made strict merely to enforce the narrower exchange policy; unknown claims still block exchange.
- Bearer expiration is checked again at the issuance decision. Original lifetime uses verified `exp - iat`, never remaining validity.

`isKiloCredentialExchangeEligible` assesses credential shape and purpose only; it does not authorize issuance. A token can be shape-eligible yet revoked, have a stale pepper, or belong to a blocked account. Policy inputs must be verified token contexts from either a separate signature-verification result or a trusted existing session-verifier callback. Do not accept raw database `User` records, decoded JWTs, or claims that an existing legacy projection has dropped. Signature verification alone is not account authentication: callers must independently perform user/account, environment, current-pepper equality, and session-revocation checks before issuance.

Use `verifyKiloTokenForPolicy` on the original signed token, not `verifyKiloToken`'s projected payload. Use `verifyKiloSessionForPolicy` only with a trusted session-only verifier, never a generic function that also authenticates bearer tokens. Pass the returned context object itself to `isKiloCredentialExchangeEligible`; cloning or serializing it loses its module-local verified provenance. The context is not a replacement for account authentication and must remain bound to the same authenticated user.

`buildModernKiloTokenPayload` validates a future signer's payload without signing anything. Its strict extras schema rejects reserved identity, pepper, environment, audience, temporal, purpose, exchange, and registered JWT claim overrides, even when their values would otherwise be valid. Exchangeable output additionally requires a pepper claim, the `kilo-api` audience, and only exchange-safe claims; conflicting extras are rejected rather than producing a token the eligibility policy refuses. Known optional extras set to `undefined` are ignored by the builder's exchange-safety check because JWT JSON serialization omits them; false, null, empty, and other defined values do not receive that exemption. Unknown or reserved extras remain rejected even if undefined. The original signed claim-name check remains authoritative at verification. Non-exchangeable output can retain supported workload/scope metadata. The output type preserves the discriminated purpose/exchange relationship. Authoritative fields must come from the builder parameters. Existing signers are intentionally not routed through it in Phase 1.

Verified bearer contexts expose recursively readonly, deeply frozen supported claim values, including the organization-membership array and its entries. This protects the verification snapshot; it does not imply that account state remains current.

No main signer or verifier changes in Phase 1. In particular, this module does not add claims to `packages/web-shared/src/lib/tokens.ts` or `packages/worker-utils/src/kilo-token.ts`.

## Legacy exchange class

`five-year-api` is deliberately narrow. The name is historical: it permits both exact five-year durations (`157680000`, `157788000`) and the exact 30-day duration minted now (`2592000`), and requires all of the following:

- no `aud`;
- no modern policy fields;
- `apiTokenPepper` is present, whether a string or `null`;
- only the exchange-safe claim names listed above; this excludes `tokenSource`, `botId`, `internalApiUse`, `createdOnPlatform`, `deviceSessionId`, `isAdmin`, `orgMemberships`, `organizationId`, `organizationRole`, and any future or unknown claim;
- `deviceAuthRequestCode` is allowed, preserving legacy device authorization output.

Known marked automation and system-style issuers fail this shape. Device-bound legacy credentials (`deviceSessionId`) are checked separately by the web resource delegation and by `session-sync`, which accept one hour, 30 days, and the five-year `157680000`, each with a live device session. KiloClaw's 30-day runtime keys carry no marker, so since the 30-day duration joined this class they match it. Residual risk remains from historical or current unmarked automation that happens to match it; the class must never be labeled or relied on as definitive human identity.

Future issuance routes should use `legacy: 'deny'` by default. A route requiring proof of human issuance must use trustworthy server-side issuance provenance or fresh session authentication, not enable the shape fallback as a substitute. Any compatibility exception requires an explicit policy decision accepting the documented residual risk. This concerns permission to exchange credentials, not supported ordinary legacy resource access; Phase 1 does not invalidate tokens.

## Issuer and consumer map

This is a concrete, selective map from the shared Kilo token entry points. It does not claim every consumer path is known.

| Flow | Issuer | Known consumers | Existing audience | Proposed canonical boundary | Unresolved split |
|---|---|---|---|---|---|
| Chat fanout | `apps/web/src/lib/kilo-chat/token.ts`; mobile requests through `apps/mobile/src/components/kilo-chat/hooks/use-kilo-chat-token.ts` | Kilo Chat and Event Service via `apps/web/src/contexts/EventServiceContext.tsx`; Notifications badges via `apps/mobile/src/lib/hooks/use-unread-counts.ts` | None | `kilo-chat`, `event-service`, `notifications` | One chat token fans out to three services; decide whether it becomes a single multi-audience read token or separate audience-specific tokens. |
| Cloud Agent control and downstream Kilo access | `apps/web/src/lib/auth/kilo-token-signing.ts` (`generateCloudAgentWorkflowToken`) and Cloud Agent routers | `services/cloud-agent-next/src/validate-kilo-token.ts`; backend balance call; raw runtime bearer or contained capability in `services/cloud-agent-next/src/session-service.ts` | `cloud-agent-next` (workflow control token); None for request-delegated router credentials | `cloud-agent-next`, `kilo-api`, `kilo-gateway`, `session-ingest` | The raw user token can reach multiple downstream routes; contained Kilo capability has separate routing controls. |
| Code Review | `apps/web/src/lib/code-reviews/triggers/prepare-review-payload.ts` | `services/code-review-infra/src/code-review-orchestrator.ts` forwards to Cloud Agent Next | None (legacy) or `cloud-agent-next`; one-hour token with `botId: 'reviewer'` | Cloud Agent control and downstream API/gateway boundaries | Preserve delegated workload purpose through forwarding and renewal. |
| Security Auto Analysis | `services/security-auto-analysis/src/token.ts` | `services/security-auto-analysis/src/launch.ts`, `remediation.ts`, and `manual-analysis.ts` forward user credentials to Cloud Agent Next | None; one-hour marked user tokens and separate minimal internal assertions | Cloud Agent control and downstream API/gateway boundaries for user tokens; identify each internal assertion consumer separately | Keep internal assertions distinct from runtime user credentials. |
| Webhook Agent Ingest | `services/webhook-agent-ingest/src/services/token-minting-service.ts` | `services/webhook-agent-ingest/src/queue-consumer.ts` forwards to Cloud Agent Next | None; one-hour personal/bot-user token branches | Cloud Agent control and downstream API/gateway boundaries | Preserve non-exchangeable classification for both personal and bot-user branches. |
| KiloClaw control and cookie | `apps/web/src/routers/kiloclaw-router.ts`; cookie minted in `services/kiloclaw/src/routes/access-gateway.ts` | `services/kiloclaw/src/auth/middleware.ts` | None | `kiloclaw` | Bearer control and 24-hour cookie share the verifier but may need different later purposes. |
| KiloClaw runtime | `apps/web/src/routers/kiloclaw-router.ts`; reminted in `services/kiloclaw/src/durable-objects/kiloclaw-instance/config.ts` | OpenClaw KiloCode provider configuration in `services/kiloclaw/controller/src/config-writer.ts` | None | `kilo-gateway` | Separate runtime credential from KiloClaw control. |
| Session ingest | `apps/web/src/lib/auth/kilo-token-signing.ts` (`generateInternalServiceToken`) | `services/session-ingest/src/middleware/kilo-jwt-auth.ts` | Generic tokens plus unchanged deletion audience | `session-ingest` | Generic service JWT, deletion JWT, opaque web ticket, and Cloud Agent contained access are different families. |
| Git operations | `apps/web/src/lib/integrations/platforms/{bitbucket,github,gitlab}/`; generic GitHub disconnect in `apps/web/src/lib/integrations/platforms/github/user-authorization-client.ts` | `services/git-token-service/src/index.ts` | Operation-specific values listed above; disconnect has none | Preserve existing values; potential later `git-token-service:github-user-authorizations:disconnect` | Do not replace mandatory operation-specific audiences with broad `git-token-service`. |
| User-data export | `apps/web/src/lib/user-data-export-worker-client.ts` | `services/user-data-export/src/index.ts` | `user-data-export` | Preserve `user-data-export` | Requires its additional internal API key and five-minute assertion limit. |
| Organization and attribution | `apps/web/src/app/api/organizations/[id]/user-tokens/route.ts` | `services/ai-attribution/src/util/auth.ts` | None | `ai-attribution` | Organization-bearing tokens have other valid uses; attribution consumer transport was not fully traced. |
| MCP catalog dump and kilo-app changelog | `apps/web/src/app/api/internal/mcp-catalog/token/route.ts` | `.github/workflows/kilo-mcp-catalog.yml` `kilo run`; `.github/workflows/kilo-app-release.yml` and `.github/workflows/kilo-app-changelog-history.yml` release-notes rewrite (benchmarking service account) | None | `kilo-api` / `kilo-gateway` based on actual downstream call | `tokenSource: 'mcp-catalog'` identifies issuance; the `MCP_CATALOG_TOKEN_SECRET` shared secret only authenticates the mint and is never a Kilo credential. Minting requires an unblocked `bot-internal-*` bot user with a non-empty API-token pepper and an owner or member role in the benchmarking organization, the same rules as the internal-bot mint (`apps/web/src/lib/bot-users/eligibility.ts`); the response names the resolved account id. |
| Internal bot users | `apps/web/src/app/api/internal/bot-token/route.ts` | `services/auto-routing-benchmark/src/benchmark-token.ts` (`kilo-api` for the executable model catalog; `kilo-gateway` for the CLI container behind the case proxy; no audience for the proxy-less `/admin/debug-cli` CLI); other internal workloads running as `bot-internal-*` users | None (legacy); modern: the one requested `audience`, or `kilo-api` + `kilo-gateway` when the request names none | `kilo-api` / `kilo-gateway`, one hour | `tokenSource: 'internal-bot'`; minting requires a `bot-internal-*` bot user with a pepper and no block, plus an owner or member role in the requested organization; `BOT_TOKEN_MINT_SECRET` only authenticates the mint and is never a Kilo credential. Modern shape gated by `INTERNAL_BOT_RESOURCE_TOKENS_ENABLED`. A CLI that holds one key for every route cannot request a single audience until it exchanges per audience. |

## Existing markers and excluded families

Core optional markers accepted by the shared schema are documented in `packages/worker-utils/src/kilo-token.ts`: `tokenSource`, `botId`, `internalApiUse`, `createdOnPlatform`, `deviceAuthRequestCode`, `deviceSessionId`, admin flags, and organization claims.

- Confirmed `tokenSource` values: `cloud-agent`, `kilo-chat`, `mcp-catalog`, `internal-bot`.
- `webhook-trigger` marks the webhook triggers router's sandbox capability mint in `apps/web/src/routers/webhook-triggers-router.ts`.
- Confirmed `botId` values: `reviewer`, `discord-bot`, `webhook-bot`.
- `internalApiUse` and `createdOnPlatform` are additional automation markers; `services/security-auto-analysis/src/token.ts` emits `internalApiUse: true` and `createdOnPlatform: 'security-agent'`.
- No universal signed system marker or reliable system-user-ID convention was confirmed.

Excluded from the credential-exchange compatibility class or treated as separate token families:

- internal-service tokens with no pepper claim;
- existing operation-audience JWTs;
- KiloClaw cookie and runtime credentials unless a resource opts in with their own modern policy;
- Cloud Agent stream tickets in `services/cloud-agent-next/src/auth.ts`;
- encrypted Git/Kilo session capabilities, which have their own `purpose` field (for example `kilo_api_session`) in `services/git-token-service/src/kilo-session-capability.ts`;
- container, share, repository, and MCP credentials, which require separate family-specific analysis rather than automatic migration as core Kilo API tokens.

KiloClaw's five-minute control tokens (one-hour setup token), 24-hour access cookies, and 30-day runtime keys are distinct. Organization tokens last 15 minutes and internal bot tokens, including the decider benchmark's, one hour. None of those qualifies for the legacy exchange compatibility class, except the unmarked 30-day KiloClaw runtime key, which has the same shape and lifetime as a 30-day user API token.

## Phase 4: web readers

The earlier sections describe the Phase 1 contracts. The web reader integration adds audience-only checks without changing token issuance or adopting the stricter credential-exchange schema for ordinary requests:

- General web/API bearer authentication expects `kilo-api` by default. `validateAuthorizationHeader` checks the audience after signature verification; `getUserFromAuth` passes an optional, server-owned `expectedAudience` override. Cookie-session authentication and existing account/pepper checks are unchanged. A rejected bearer does not fall back to a browser session.
- Model gateway operations explicitly expect `kilo-gateway`: chat/completions, Responses, Messages, embeddings, transcription, FIM, model catalogs/validation, and the billed Exa proxy. Re-exported gateway/v1 handlers inherit the implementation's expectation; request headers and URL paths do not select the audience policy.
- Anonymous access survives only the absence of a credential. A request that sends no bearer, or the `anonymous` sentinel a Kilo client sends when nobody is signed in (`ANONYMOUS_API_KEY` in `packages/kilo-gateway/src/api/constants.ts` of the kilocode repository), keeps the public catalogs and the free-model tier, and carries no user, organization, BYOK, bot, source, or billing identity. apps/ai-gateway serves these operations and does not read the NextAuth session cookie, so a request that carries only a browser session is anonymous there too.
- A rejected bearer fails with `401 INVALID_TOKEN` instead of continuing anonymously. The caller presented a credential and believes it is authenticated, so answering it as anonymous would drop its account, organization, BYOK, bot, source, and billing identity, and would hide the refused credential from the client. This covers an unverifiable, expired, outdated, or revoked token, and an operation-scoped `kilo-api` token sent to a `kilo-gateway` operation; mint that token with `resource: 'gateway'` from `/api/auth/resource-token` or `/api/organizations/[id]/user-tokens`.

Both resource boundaries retain supported audience-less legacy tokens. Explicit audiences require exact matching, or membership in a valid audience array; null, empty, malformed, duplicate, and mismatched audiences are rejected. These changes do not add an environment check to ordinary web authentication, alter its historical timestamp handling, or migrate any signers.

Do not treat every legacy-only verifier as a resource-migration target. Existing deletion/export/Git operation audiences stay mandatory. Git user-authorization disconnect currently has a legacy-only contract and needs a dedicated operation-contract decision before its producer adopts an audience; do not widen it with the general API or gateway audience. Stored-token renewal and runtime reuse checks are separate issuer-migration work.

### C4 completed issuance evidence

Count completed credentials, not authorization attempts, signing attempts, or successful database statements that precede signing. For example, UTS can commit an `ai.kilo.uts.token.issued` audit row and then return 503 if the signer is unavailable. That audit row proves a store operation, not delivery of a signed credential. Existing audit rows remain useful to reconcile attempts and to locate gaps; do not use them alone to certify C4.

The proposed completion receipt is `ai.kilo.user_credential.issued`, from `kilo:credential-issuance:<environment>`. Each producer emits one receipt per returned credential kind and scope, once both the credential is ready to return and any required store commit has succeeded. For an opaque credential, this means the committed key or handle has been assembled into a successful response; for a JWT it means a signed token was placed in the successful response. A success response prepared at the boundary does not claim the client received it. Keep failure/attempt reporting separate.

- Use the existing CloudEvents 1.0 envelope (`specversion`, UUID `id`, `source`, `type`, UTC completion `time`, `datacontenttype: application/json`) and OCSF API Activity payload (`data.classUid: 6003`, `data.activityId: 1` for creation or `3` for validity extension, `data.outcome: success`). Use a non-user `data.actor` with `kind: system` and a fixed producer identifier. The receipt ID is independent of the credential and stays the same on delivery retries.
- Limit `data.attributes` to server-owned labels: producer, fixed route, serving version, issuer family (`uts` or `legacy`), credential kind, issuance flow, and `change` (`created` or `validity_extended`). Where applicable add a registered scope and a fixed retry label (`initial` or `code_retry`). Never use a client ID, header, URL parameter or signed claim as a free-form label.
- No credential, header, cookie, code, user or organization identifier, session or grant identifier, email, raw URL, IP address, or stable digest of any of those. Link the coverage ledger to serving versions and bounded route labels, not users.

This source is not admitted by the current audit relay. Before measurement, establish trusted, environment-specific ingress with an approved producer/queue/stream/source mapping and sender grants limited to the approved producers. Verify that the relay admits those batches, refuses mismatched producers and environments, and preserves the continuous sequence through the hot copy and archive. A syntactically valid event or an application log is not proof of trusted delivery; do not reuse an existing STS or UTS stream under the proposed source.

| Producer | Completion point and classification |
|---|---|
| OAuth authorization-code exchange | After signing and constructing the 200 token response. Count one access credential per scope and the refresh credential on its first completed response. A committed code/refresh grant followed by signing failure emits no completion; if `code_retry` first returns that refresh credential, count it once then. Label newly signed access credentials from `code_retry` separately. A replay returning only already completed credentials with no new validity emits nothing. |
| OAuth refresh and delegated exchanges | After the required commit, signing and successful response. An access mint that extends validity is issuance; count the rotated refresh credential only if a new one is returned. Reuse of an existing first-party refresh grant does not itself issue a refresh credential. Keep workload/CI and bot receipts separate from human grants. |
| Browser session | After committing a new browser handle and producing the successful BFF response/cookie, or after a renewal that extends validity. The signed per-session access token has its own receipt after signing. No session read, callback replay of the same handle, or provider/authorization-code response qualifies as browser-session issuance. The legacy NextAuth path follows the same rule after cookie encoding. |
| PAT and organization bot key | After the successful create/rotate transaction and assembly of the one-time credential response; count PAT and bot key separately. Listing, failed create, duplicate delivery, and revocation are not issuance. Record organization member access tokens separately after signing; creating one is not creating a bot key. |
| Device authorization, redemption, native exchange and refresh | Pairing starts, approvals, pending polls and replay of an already minted result are not issuance. Count returned access and refresh credentials independently after one-time redemption or rotation and successful response preparation. D54 applies only to the server-side released CLI, extension and mobile device paths and their validity-extending renewals. |
| Other legacy user assertions | Inventory all profile/editor hand-off, resource and org tokens, internal bot and on-behalf-of-user mints, runtime renewals, and operation hand-offs separately. The M101 exception covers only the retained legacy profile key; editor hand-off and gateway/resource token mints are not that exception. |

**Classification fixtures.** A completed legacy access/refresh pair on the released-mobile server branch yields two D54 receipts; an identical client header on a different branch yields none in that exemption. A successful profile key mint on the retained route yields one M101 receipt; a legacy editor hand-off yields one nonexempt receipt. A failed signer after a committed OAuth grant, an already redeemed poll and a session read yield zero. A successful `code_retry` after the signer failure yields one receipt for each newly signed access token and one for the first returned refresh credential. A subsequent retry that signs a new access token but returns the same refresh credential yields only an access receipt. A delivered copy of a receipt with the same receipt ID does not increment the count. A receipt containing a raw credential or subject, or an unrecognized producer/flow combination, cannot support a measured zero.

Close C4 path by path once each expected issuance path has an exact signed completion receipt from its own producer and the D91 15-minute error check after that producer's switch. Do not hold an activation for a settle window or a healthy-hour soak. Record each branch and exact serving version with a positive control plus negative/retry proof, positive completed UTS issuance **on every expected path**, zero nonexempt legacy issuance and zero unclassified receipts. Producer-to-archive reconciliation is asynchronous. Record the outbox high-water mark and the exact relay, queue, hot-copy and archive counts after delivery settles, and mark a path whose delivery evidence is still missing as unexercised rather than blocking the switch. A missing producer, an expected path without a completed UTS receipt or a missing control invalidates the coverage claim for that path. It never turns a telemetry failure into an authentication refusal. The receipt contract is not an activation or proof of deployed coverage.

## Migration preconditions

Before moving any resource from `allow-legacy` to `required`:

1. Identify that resource's actual issuer and all consumer paths, including browser, mobile, runtime, and delegated paths.
2. Establish a canonical audience and whether the resource needs one builder-minted audience or read-side membership across multiple audiences.
3. Deploy compatible readers first, then migrate issuers and renewal paths, preserving the mandatory operation-specific audiences above. Renewal must retain non-exchangeable workload purpose; migrating issuers first breaks today's unexpected-audience rejection.
4. Ensure the caller has a verified, non-lossy token context and retains existing account/authentication checks.
5. Measure or otherwise retire the relevant legacy population before enforcing `required` mode.

Before wiring a real credential-issuance route, use an application-owned authentication adapter that validates current account state and records session-versus-bearer provenance. A narrower session-only callback or account-authenticated capability belongs at that integration boundary; a generic database-user callback is not proof of a session. Add route regressions for revoked/blocked accounts, rotated peppers, wrong environments, and bearer-capable authentication incorrectly classified as a session. None of those account checks or route integrations is introduced in this infrastructure-only PR.

## Phase 5.1: bounded internal assertion issuance

`signModernKiloToken` signs the validated modern payload with explicit audience, purpose, exchange permission, and positive lifetime. It does not change `signKiloToken` or the web's existing human/organization/shared signers. Web's synchronous `generateBoundedInternalServiceToken` uses the same payload builder, fixes `internal-service` / `credentialExchange: false`, and permits only the enumerated bounded service audiences. It requires a positive explicit lifetime, capped at 3600 seconds for generic Session Ingest and 300 seconds for the other bounded operations, in both rollout modes.

Activation is **default-off**. `BOUNDED_INTERNAL_SERVICE_TOKENS_ENABLED=true` enables modern payloads at 17 selected web mint sites. Unset, `false`, or any other value retains their existing legacy shape, TTL, and audience behavior. The flag is server configuration, not a request option. No tracked dotenv values or external deployments are changed by this implementation.

| Producer group | Raw mint sites | Lifetime | Audience behavior |
|---|---:|---|---|
| Bitbucket repositories and code-review broker helper | 2 | 300 seconds | Existing exact operation audience in both modes |
| GitLab credential broker and GitHub user access-token broker | 2 | 300 seconds | Existing exact operation audience in both modes |
| GitHub user-authorization disconnect | 1 | 300 seconds | Legacy absent audience; enabled mode uses `git-token-service:github-user-authorizations:disconnect` |
| User export client and deletion-queue leaf-session cleanup | 2 | 300 seconds | Existing `user-data-export` and `session-ingest:user-deletion` audiences in both modes |
| Session Ingest client, active-session/ticket router, active-session list, rename notification | 10 | 3600 seconds | Legacy absent audience; enabled mode uses `session-ingest` |

These assertions continue to omit pepper and environment, preserving the exact receiver contracts. Organization identity is preserved where already supplied. This is trusted backend assertion issuance for existing authorized operations, not a user-returned token-exchange endpoint or a new general delegation grant. Generic Session Ingest assertions are resource-scoped, not single-session or single-route capabilities; incoming-request authorization and receiver ownership checks still matter. Returned Git provider credentials, opaque web/share tickets, and export responses remain separate credential families.

The disconnect reader accepts its dedicated operation audience or legacy audience-less assertions only on its existing POST route. Other Git broker endpoints retain mandatory operation audiences. Token identity, not a user ID supplied in the body, controls disconnect. Deploy this compatible reader before enabling the new producer; do not use a broad API/gateway/Git-service audience as a substitute.

### Activation and rollback

1. Confirm Phase 4 readers (including the web wrap-up) and the dedicated Git-disconnect reader are merged and deployed to every receiving environment. Building the shared workspace package does not deploy a Worker.
2. Run issuer/reader and rollback tests with the flag off and on. Verify unchanged TTLs and omissions, exact audiences, internal/non-exchangeable claims, receiver acceptance, and cross-operation/exchange rejection.
3. An operator can set the non-secret flag `BOUNDED_INTERNAL_SERVICE_TOKENS_ENABLED` to `true` on the `kilocode-app` production Vercel environment only after deployment readiness is confirmed. Agents must not change deployment environment variables.
4. Observe request success and sanitized audience-rejection metrics. Roll back the flag to `false` if required, retaining the defensive readers. Already-issued modern assertions expire after their existing 5-minute/1-hour lifetime and remain accepted by those readers; rollback does not revoke them.

### Explicit PR 5.2 allocation

Modern-builder organization roles also require a deliberate compatibility decision for web `admin` memberships; do not cast or promote them to owner. The generic organization-token issuer is not proven attribution-only and is likewise deferred. User/native credentials, Chat fan-out, Cloud Agent/automation runtime forwarding, and other shared credentials remain PR 5.2 work. The separate Worker-local `services/security-auto-analysis/src/token.ts` snapshot assertion is not one of these 17 web callsites; it is always the modern `session-ingest` assertion (see Current-pepper rule). That Worker's control and triage tokens remain PR 5.2 work. KiloClaw stays minimal for its October EOL. These reallocations keep Phase 5 at exactly two PRs, rather than claiming unsafe control-plane migrations are bounded.

This PR does not retire legacy native exchange, shorten user credentials, change global pepper/session semantics, or remove ordinary legacy resource access.

Workflow issuance reads the existing primary user pepper, including explicit `null`, without initializing or rotating it. Modern workflow tokens retain their audience, purpose, exchange restrictions, and bounded lifetime. This requires no migration and must not reset already initialized peppers; genuine pepper rotation continues to revoke previously issued credentials.

The gateway credential issued for a queued workflow is limited to one hour, and it carries the caller's organization, in both issuance modes. A requested lifetime that is not positive is rejected in both modes. Its compatibility shape omits the audience for receivers that require that shape.

The Cloud Agent workflow credential applies the same one-hour lifetime bound and the same non-positive-lifetime refusal in both issuance modes. Its compatibility shape also omits the audience for receivers that require that shape.

Discord session operations use `generateCloudAgentWorkflowToken` for the installation's
acting user, with the installation's organization scope and a one-hour lifetime.
The shared Cloud Agent rollout flags select the credential format. Model calls retain
their separate API credential; session preparation and initiation use the workflow
credential and the shared model-eligibility policy.

## Current-pepper rule

A pepper rotation revokes every user credential in the web and in every Worker. `packages/worker-utils/src/kilo-token-pepper.ts` owns the decision:

- A present `apiTokenPepper` claim, a string or `null`, must equal the account's current pepper. A claim that is `null` stops working when the pepper changes from `null` to a value.
- `isKiloUserCredentialPepperCurrent` also refuses an absent claim. The web gateway, `auto-routing`, `ai-attribution`, KiloClaw and `verifyKiloBearerAgainstCurrentPepper` (cloud-agent-next, event-service, kilo-chat, notifications) use it. No claimless token is addressed to these receivers.
- `isKiloTokenPepperCurrent` also accepts an absent claim on a short-lived internal assertion (`isKiloClaimlessInternalAssertion`, one hour). Only Session Ingest uses it, through `verifyKiloBearerOrInternalAssertionAgainstCurrentPepper`. The assertion needs `exp - iat` of at most 3600 seconds, `iat` at most 60 seconds ahead, at most 3600 seconds of remaining validity, and either `tokenPurpose: 'internal-service'` with an audience or no `tokenPurpose` (the legacy shape, with or without an audience).
- The legacy shape is temporary. `BOUNDED_INTERNAL_SERVICE_TOKENS_ENABLED` is off in production, so the 17 `generateBoundedInternalServiceToken` sites emit it. Remove the branch one hour after the flag is on in production. The one direct `generateInternalServiceToken` caller (Bitbucket workspace access-token release, 300 seconds) does not depend on it: git-token-service verifies that token with its exact operation audience, and the token reaches neither Session Ingest nor the disconnect route.
- `internal-service` does not mean claimless. Workflow control tokens and the security-auto-analysis control and triage assertions carry the pepper claim. The triage assertion goes to the gateway.

The git-token-service GitHub disconnect route accepts only the web's claimless assertion, through the same `isKiloClaimlessInternalAssertion` with a 300-second lifetime and the disconnect audience. A token with a pepper claim is refused. The assertion's `iat` must be at most 60 seconds ahead, and it must be `tokenPurpose: 'internal-service'` with the disconnect audience or, temporarily, have no `tokenPurpose` and either no audience or the disconnect audience. The other git-token-service routes require an exact operation audience, which no user credential carries.

`generateInternalServiceToken` refuses a lifetime above 3600 seconds.

Before this rule, the web accepted any token for an account without a pepper, including one with a stale string claim. Workers and `ai-attribution` skipped the comparison for an absent claim on every account. KiloClaw treated an absent claim as `null`, so it accepted a claimless token for an account without a pepper.

## Dedicated Home widget credential

`activeSessions.widgetCredential({ organizationId })` issues a 30-day,
HS256-signed `kilo-home-widget` audience credential and returns
`{ token, expiresAt }`, where `expiresAt` is epoch milliseconds. Issuance uses
`getResourceDelegationAuthority` and requires a verified native device session.
Browser sessions and human API credentials cannot mint it. Every read rechecks
that device session, its live refresh credential, the account pepper, and exact
organization membership.

This credential is not a general mobile access or refresh token. It cannot
authenticate ordinary tRPC or mutate agent/session state. Only
`GET /api/mobile/widgets` reads Home widget data, and
`POST /api/mobile/widgets/push-token` accepts `{ token, enabled }` to register or
remove an `ios_widget` APNs reload-hint token. A device token moves to the account
that currently holds that device's widget credential; Live Activity rows are never
changed by this route. Both dedicated routes authenticate
the widget audience and derive the exact user/organization scope from signed
claims, rather than client body/query values. Responses use `Cache-Control:
no-store, private`; auth, reads, and registration have a ten-second request bound.

Home widget data may carry `approvalKey`: SHA-256 (lowercase hex) of
`JSON.stringify([kiloSessionId, permissionId])` for the one oldest approvable
cloud permission. The web backend obtains it from the Cloud Agent Worker's
`POST /internal/widgets/approval-key`, gated by `x-internal-api-key` and never
reachable with the widget credential. The Worker re-checks user, exact
organization scope with live membership, and the Kilo/cloud session pairing,
then reads only the control-plane Session DO's stored pending set (no sandbox
wake) and returns the binding, never the raw permission. The key grants no
authority: the app approves only after re-reading the live pending permission
through its ordinary authenticated routes and matching the same key.

Every dedicated request verifies signature, algorithm, audience, environment,
purpose, issuance/expiry/lifetime, the current user and pepper, account blocking,
and actual organization membership (including organization deletion). A
device-bound credential additionally requires its owned unrevoked device session
and a live unconsumed refresh credential. Device sessions have no independent
expiry column, so the refresh credential's expiry defines their usable lifetime.
Widget code never reads, consumes, or rotates the app refresh token itself.
Pepper rotation, account blocking/deletion, organization access loss, session
revocation, or refresh expiry immediately invalidates subsequent reads.

Native storage must protect the credential and clear it with account/scope
changes. Unregister the widget push token before clearing a still-valid
credential where possible. Reload pushes contain no private Home data and are
not authority to restore a cleared account. The native renderer retains its
last-confirmed Home data on transient failures, ages using shared/server-derived
presentation timeline boundaries, and clears private data on explicit auth or
privacy failure.

## MCP account approval

MCP sign-in uses apps/web for account approval and the worker for organization
selection and OAuth issuance. The approval page presents app-provided connection
details for the user to confirm. The worker retains the display code for approval
links and the polling value for the server-side status read, including when the
user returns to an unfinished request.

Deploy the shared database migration, apps/web, then the MCP worker. The worker's
SQLite migration runs on first access to its authorization store.

## GitHub GraphQL session identity

GraphQL redemption preserves the credential source selected when the session capability is issued.
Webhook runs with selected user authorization perform approvals as that user, not the installation bot.
This is intentional: substituting an installation token changes the reviewer and can prevent approvals of bot-authored pull requests.

GraphQL has no repository URL scope.
User-source GraphQL requests retain the user's GitHub permissions; they are not restricted to the capability's repository.
Repository-only and installation-source capabilities continue to use their scoped installation credentials.
Redemption still checks the container binding, current authorization, integration, and recorded identity.
If the selected user authorization disappears, redemption fails without falling back to the bot.

## Native passkey management

A device-session bearer identifies the caller but cannot authorize a passkey change alone.
Adding, renaming, or removing a passkey also requires fresh primary verification.
Email codes and passkey assertions use the existing sign-in proof checks.
Accounts that require SSO approve the change through a fresh browser SSO session for the required organization.
The browser verifies the same account and current SSO policy; management then finishes in the native app.

Each opaque authorization is bound to the account, device session, and operation.
Enrollment also binds its registration challenge.
Only the authorization digest is stored, and successful mutation consumes it atomically.
An authorization expires after five minutes; an SSO approval request expires after ten minutes.
Revocation and account recovery invalidate outstanding authorizations.
Approval URLs carry no authorization secret, and this flow issues no access or refresh token.

`device_auth_request_id` is not an app-versus-CLI security boundary: mobile browser sign-in also sets it.
Authorization depends on the live owned session and independent primary proof, never a user-agent label.
