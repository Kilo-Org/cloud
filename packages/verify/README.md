# @kilocode/verify

The one bearer-credential verifier for Kilo services (design section 7). It checks STS service
tokens, UTS access tokens and personal access tokens (PATs), and it answers every failure with the
status, error and headers section 7 prescribes. It depends only on `zod`, `jose` and
`@kilocode/sts-contracts`, uses Web platform APIs only (no `node:` imports, no Workers-only
globals), and runs unchanged on Workers, Vercel functions and Fly services.

The cost of the request path, the background fetches and the memory bounds is in
[COST.md](./COST.md).

## Use

Create one verifier per isolate or process, at module scope, so its caches serve every request.
Verifiers built in one isolate from the same UTS sources (`jwks`, `revocation` and `bootstrap`
objects) share one key-set, feed and bootstrap cache; `feedReaderSources` answers the same three
objects for one binding, so a Worker with several verifiers reads UTS once. Audience, scope
registry, PAT and bot-key ports stay per verifier.

```ts
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource } from '@kilocode/verify';

const verifier = createVerifier({
  audience: 'session-ingest',
  environment: 'production',
  resourceMetadataUrl: 'https://session-ingest.kiloapps.io/.well-known/oauth-protected-resource',
  sts: {
    issuer: STS_ISSUERS.production,
    // On Workers, pass the STS service binding: httpJwksSource(issuer, (url, init) => env.STS.fetch(url, init)).
    jwks: httpJwksSource(STS_ISSUERS.production),
  },
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
    // Start the cold fetches beside the secrets bundle call; a no-op once the caches hold data.
    verifier.warm({ waitUntil });
    const result = await verifier.verify(
      request,
      { issuer: 'sts', scope: 'session-ingest:events.write' },
      { waitUntil }
    );
    if (!result.ok) return failureResponse(result);
    // result.caller is { kind: 'service', workload: 'cloud-agent-next' }
  },
};
```

On Vercel pass `waitUntil` from `@vercel/functions`; on Fly pass a function that keeps the promise
referenced (`promise => void promise`), since the process outlives the request.

### Client address (PAT and bot-key verifiers)

A verifier whose config has `uts.pat` or `uts.botKeys` requires `clientAddress` in every `verify`
call; the type of `verify` enforces it. Pass the address the platform's edge sets, never one the
client can choose; pass `null` when the header is absent, and the library refuses any PAT or org
bot key with 400 `invalid_request` (there is no shared fallback bucket for the per-address lookup
limit).

| Runtime | Header |
|---|---|
| Workers | `CF-Connecting-IP` |
| Vercel | `x-real-ip` (Vercel sets it and overwrites client-supplied forwarding headers; `ipAddress()` from `@vercel/functions` reads it) |
| Fly | `Fly-Client-IP` |

## API

`createVerifier(config) -> { verify(input, route, ctx), warm({ waitUntil, issuers? }), checkBrowserSession(record, ctx), checkUtsTokenRecord(record, ctx), checkUtsPatRecord(record, ctx) }`

| Input | Meaning |
|---|---|
| `config.audience` | This service; the one `aud` it accepts |
| `config.environment` | The one `env` claim it accepts, from either issuer: `production`, or `development` in a local run |
| `config.resourceMetadataUrl` | RFC 9728 metadata URL sent in every 401 challenge; optional, and a verifier without one names no document |
| `config.sts` | `{ issuer, jwks, scopeRegistry?, maxKeySetWaiters? }`; the registry defaults to `STS_SCOPE_REGISTRY`; `maxKeySetWaiters` (default 128, a positive integer or `Infinity`) is how many requests may wait on another request's load of the key set |
| `config.uts` | `{ issuer, jwks, scopeRegistry, revocation, bootstrap?, pat?, botKeys? }` (ports below) |
| `config.dpopReplay` | Optional single-use DPoP replay guard `(jti, iat, jkt?) => boolean \| Promise<boolean>`, returning true when fresh. Defaults to a per-verifier, per-isolate cache holding 50,000 entries (1,000 per key) that refuses new proofs when full |
| `config.dpopReplayCache` | Optional `{ maxEntries?, maxEntriesPerKey? }` limits for the default DPoP replay cache; ignored when `dpopReplay` is set. Defaults to 50,000 total and 1,000 per key |
| `input` | A `Request`, its `Authorization` value (`Bearer` or `DPoP` scheme), or `null`. A value over `MAX_AUTHORIZATION_LENGTH` (16,384) characters is refused with 401 `invalid_token` before it is parsed |
| `route` | `{ issuer: 'sts' \| 'uts', scope, org?, requiresSession?, feed?, requireDpop? }`: exactly one issuer and one scope. With `org`, the credential must name exactly that org; a credential without one is refused (UTS only) |
| `route.feed` | `'refresh'` (UTS only): refetch the feed before deciding and answer 503 when no fresh head counts instead of serving the held list. A cold verifier's first load is not fetched twice. The refetch can still return the head that was current when a revocation committed (a feed object dates a changed list from its next backfill), so a revoked token passes until the newer dated head is served — normally about a second, and never past the 30 s a fetched head may be old (`FEED_MAX_FETCHED_HEAD_AGE_MS`), after which this mode answers unavailable |
| `route.requireDpop` | Refuse unbound Bearer access tokens, PATs and bot keys: only a DPoP-bound access token (`cnf.jkt`) with a valid `DPoP` proof passes |
| `ctx` | `{ waitUntil, clientAddress, patLookup?, dpop? }`: the request's own `waitUntil`; `patLookup` overrides the PAT lookup for one request; the client address, required when the config has `uts.pat` or `uts.botKeys` |
| `ctx.dpop` | `{ proof, method, url }` for `verify` called with an `Authorization` header string instead of a `Request`; needed then, and takes precedence over the `Request`'s values when provided |

Issuers must be `https:` URLs; `http:` is accepted only on `localhost`, `127.0.0.1` and `[::1]`.

`verify` resolves to a `VerifyResult`:

- `{ ok: true, credential: 'access_token', issuerKind, claims, caller }`
- `{ ok: true, credential: 'pat', issuerKind: 'uts', pat, caller }`
- `{ ok: true, credential: 'bot_key', issuerKind: 'uts', botKey, caller }`
- `{ ok: false, status, error, reason, headers, body }`; `failureResponse(failure)` turns it into a
  `Response`. `reason` names the rule that refused the request, for logs and tests only; it is never
  sent.

`caller` is `{ kind: 'service', workload }`, `{ kind: 'user', subject, clientId, org, sessionId,
actor }`, `{ kind: 'pat', subject, patId, org, scopes, ssoOrg }` or `{ kind: 'bot_key', botKeyId,
org, botUserId? }`. `verify` never throws for a bad credential or a
failed dependency; it rejects only for a route the verifier cannot serve (a programming error: a
scope of another audience, an issuer the config lacks, an STS route that requires a session or
names an org).
Results and errors never carry the credential.

`warm({ waitUntil, issuers? })` starts, without waiting, the fetches a cold instance needs: the UTS
bootstrap (or the UTS key set when no bootstrap is configured) and the STS key set, in parallel,
under `ctx.waitUntil`. `issuers?: 'both' | 'sts' | 'uts'` selects both (the default), STS only or UTS
only. A later `verify` joins the fetches in flight. It does nothing once the caches hold data.

### DPoP

DPoP proof algorithms are EdDSA (Ed25519), ES256 (P-256) and ES384 (P-384), embedded as a public
`jwk` in the proof; access-token algorithms are separate (section 7 rows below). A token carrying
`cnf.jkt` needs the `DPoP` authorization scheme (else 401 `dpop_required`) and a proof (else 401
`dpop_missing`). Presenting an unbound access token, a PAT or a bot key under the `DPoP` scheme is
401 `dpop_unbound_token`.

The proof has `typ: dpop+jwt`, is at most 4,096 characters, matches `htm` to the request method and
`htu` to the request URL with query and fragment stripped (the proof's own `htu` carries neither),
has `iat` within 60 s, carries a required `ath` matching the access token, matches its `jwk`
thumbprint to `cnf.jkt`, and has a single-use `jti` per `jkt` (decided by `config.dpopReplay`). All
these are 401 `invalid_token` with
`WWW-Authenticate: DPoP error="invalid_token", algs="EdDSA ES256 ES384"`, plus
`resource_metadata="…"` when configured. When the per-isolate replay cache is full, a fresh proof is
refused with 503 `temporarily_unavailable` and `Retry-After` instead of 401 `dpop_replayed`.

### Record checks

Three narrow checks of a record the caller already authenticated against the verifier's held
revocation feed. They read the same copy as `verify`, with its refresh and the 55 s head-age limit
of a long-lived credential (as for a PAT), so they apply to the environment the verifier's UTS
issuer and feed serve. None grants anything: `{ ok: true }` only says the feed revokes nothing
about the record. All take `ctx.waitUntil`, under which a background feed refresh runs.

`checkBrowserSession` and `checkUtsTokenRecord` take
`ctx: BrowserSessionCheckContext = { waitUntil, feed?: 'refresh' | 'held-only',
allowHeldDenialOnRefreshFailure? }`: `feed: 'refresh'` refetches the feed before deciding, and
`feed: 'held-only'` inspects the held list without touching the network. Setting
`allowHeldDenialOnRefreshFailure: false` distinguishes a failed refresh from a denial by the
freshly read feed. `checkUtsPatRecord` takes `ctx = { waitUntil, feed?: 'refresh' }`.

| Method | Record | Refusals |
|---|---|---|
| `checkBrowserSession(record, ctx)` | `{ sub, sid, issuedAt, org? }` from the UTS `kilo-web` reply (`read` or the code exchange): `sid` = `session_id`, `issuedAt` = `issued_at`; `org` is the reply's organization id (`string \| null`, optional). No `kid`, so `revoked_kids` does not apply | 401 `invalid_session_record`, `revoked_session`, `account_blocked` |
| `checkUtsTokenRecord(record, ctx)` | `{ sub, sid, issuedAt, kid, org? }` of a UTS access token the caller verified and kept in a capability it authenticates itself: `issuedAt` = the token's `iat`, `kid` = its header `kid`; `org` (`string \| null`, optional) is the token's organization id. Never a value read from a URL | 401 `invalid_record`, `revoked_key`, `revoked_session`, `account_blocked` |
| `checkUtsPatRecord(record, ctx)` | `{ sub, patId }` of a PAT the caller authenticated earlier; never the bearer secret | 401 `invalid_record`, `revoked_pat`, `account_blocked` |

All answer `RecordCheckResult`: `{ ok: true, feedHeadAt? }`, `{ ok: false, status: 401, reason }`,
or `{ ok: false, status: 503, reason: 'revocation_unavailable', retryAfterSeconds? }`, where
`retryAfterSeconds` is the retry time the key set, bootstrap or feed reported (the caller's
`Retry-After`). `feedHeadAt` is the signed head time in ms: `checkBrowserSession` and
`checkUtsTokenRecord` report it when `feed: 'refresh'` requires a refresh, a held-only
`checkBrowserSession` reports it, and `checkUtsPatRecord` never reports it. The checks run in this
order:

1. Validation, before any fetch: `sub` 1 to 255 characters; `sid` a lowercase UUID; `issuedAt`
   integer Unix seconds, positive and at most `RECORD_FUTURE_SKEW_SECONDS` (60) in the future;
   `org`, when present and not `null`, 1 to 255 characters; for a token record, `kid` under
   `uts-token-` and at most 255 characters; for a PAT record, `patId` 1 to 255 characters. Anything
   else is 401 `invalid_session_record` (session) or `invalid_record` (token or PAT).
2. The feed: unavailable (cold and unreachable, or the held head past its 55 s ceiling) is 503
   `revocation_unavailable`.
3. Token record only: `kid` in `revoked_kids` is 401 `revoked_key`.
4. `sid` in `revoked_sids`, or `revoked_before[sub] >= issuedAt`, is 401 `revoked_session`, even
   for a blocked account. For a browser session or token record carrying a non-null `org`,
   `revoked_before[orgMembershipRevocationKey(sub, org)] >= issuedAt` is also 401
   `revoked_session` (`orgMembershipRevocationKey` is exported by `@kilocode/sts-contracts`).
5. PAT record only: `patId` in `revoked_pat_ids` is 401 `revoked_pat`.
6. `sub` in `blocked_accounts` is 401 `account_blocked`.

They reject only when the config has no `uts` (a programming error). Step-up strength
(`auth_time`) and a capability's own expiry, audience and scope are the caller's checks.

## Ports

| Port | Who implements it | Contract |
|---|---|---|
| `JwksSource` `(signal) => Promise<{ body, age, oldestAge, oldestReadAtSeconds?, incompleteSigners? }>` | `httpJwksSource(issuer, fetcher?)` here; a service binding on Workers | `body` is the key-set JSON; the cache validates it (`keys[]`, EdDSA Ed25519 OKP entries and ML-DSA-87 AKP entries with `use: 'sig'` and a `kid`; other entries are skipped; a duplicate `kid` refuses the set; each key's algorithm must match the token or feed-head header `alg`). An AKP key this runtime cannot import is skipped, so a token naming its `kid` gets 503 `temporarily_unavailable`, not 401. `age` and `oldestAge` are the response's `Age` and `Kilo-Key-Set-Oldest-Age` (`KEY_SET_OLDEST_AGE_HEADER`) in whole seconds, `null` when absent. `oldestReadAtSeconds` (optional, `number \| null` when the source cannot name it) is the absolute epoch-second read time of the set's oldest keys (`Kilo-Key-Set-Oldest-Read-At`, `KEY_SET_OLDEST_READ_AT_HEADER`); it bounds the UTS 24-hour last-good limit by the true read time, so HTTP cache residence or a slow call cannot make the oldest keys look younger, while a value ahead of the clock is capped by the age-derived read time. `incompleteSigners` (optional, `readonly number[] \| null` when the source cannot name them) lists the signer indices whose keys this answer carries no fresh keys for (`Kilo-Key-Set-Incomplete-Signers`, `KEY_SET_INCOMPLETE_SIGNERS_HEADER`, comma-separated indices); a token naming a `kid` of one is 503 `temporarily_unavailable` until the next fresh set, never 401. A UTS set needs both `age` and `oldestAge`, or the refresh fails; without `oldestReadAtSeconds`, `age <= oldestAge` is required too. When `oldestReadAtSeconds` is present, the cache orders the ages first with `Math.max(oldestAge, age)` before validating them, and the 24-hour bound uses `Math.min(oldestReadAtSeconds, age-derived read time)`, so a cache-grown `age` above `oldestAge` is accepted. An STS set counts a missing `age` as 0 and ignores `oldestAge`. Do not put a generic HTTP cache in front of the UTS key set. `httpJwksSource` reads `Age`, `Kilo-Key-Set-Oldest-Age`, `Kilo-Key-Set-Oldest-Read-At` and `Kilo-Key-Set-Incomplete-Signers`; a fetch fails on an age or read-at header that is not whole non-negative seconds or an incomplete-signers header that is not comma-separated valid signer indices. `httpJwksSource` never follows a redirect: it asks with `redirect: 'manual'` (a custom `fetcher` must honour it), and a 3xx, an opaque redirect or a response that followed one anyway is a failed fetch whose error names only the status, so the key set comes only from the issuer's origin and the held set keeps serving within its limits. It is the package's only built-in HTTP fetch; a source you write must also refuse redirects |
| UTS key classes | Phase 3 (UTS publishes) | Token keys under `UTS_TOKEN_KID_PREFIX` (`uts-token-`), revocation-feed keys under `UTS_FEED_KID_PREFIX` (`uts-feed-`), both exported from this package. A feed-prefixed key never verifies a token from any issuer; a UTS token under any other `kid` is refused before any fetch; the feed accepts only feed-prefixed keys of the UTS set |
| `UtsScopeRegistry` `(audience, scope) => { requiresSession, patEligible } \| null` | Phase 3 | `null` for an unregistered scope |
| `RevocationFeedSource` `{ head(signal, heldListHash?), list(listHash, signal), lists(listHashes, signal) }` | Phase 3 (service binding on Workers, HTTPS on Vercel and Fly) | `head` returns the signed head as a compact JWS string, or `{ head, list? }` with the head and optionally its list bytes inline. The optional `heldListHash` argument is the whole-list hash the caller already holds, a hint the source may use to avoid re-sending an unchanged list. An inline `list` is a bounded fallback: the library accepts it only up to `FEED_INLINE_LIST_MAX_BYTES` (512 KiB) and only when its SHA-256 matches the head's `list_hash`; absent, oversized or mismatched inline bytes fall through to the `list` fetch. `list` returns the list bytes for that hash; `lists` returns the list bytes for every hash in `listHashes`, in the same order, from one batched read (a sharded refresh fetches all changed shard lists in one call). The transport verifies nothing: the library verifies the head under a feed key and every list against its hash (format below). Any rejection is a failed fetch |
| `UtsBootstrapSource` `(signal) => Promise<{ jwks, keyAges, head, list }>` | Phase 3 (the bootstrap endpoint) | One call: the UTS key-set body, its ages `keyAges: KeySetAges` = `{ newest, oldest }` (whole seconds at the feed Worker, `0 <= newest <= oldest`; the HTTPS JSON `key_ages`), a head and its list bytes, in the same formats. Used only while neither the UTS key set nor the feed holds data; it applies whole or not at all, and an answer without valid `keyAges` is a failed call. The keys count their age from `keyAges` and the start of the call, and never replace a held set that has newer keys |
| `PatLookup` `(hash, signal)` | Phase 3 | `hash` is the lowercase-hex SHA-256 of the PAT. Answers `found` (a `PatRecordSchema` record), `not_found` (unknown, revoked or expired), `rate_limited` or `unavailable` with `retryAfterSeconds` |
| `BotKeyLookup` `(hash, signal)` | Phase 3 | `hash` is the lowercase-hex SHA-256 of the org bot key. Answers `found` (a `BotKeyRecord`), `not_found` (unknown), `rate_limited` or `unavailable` with `retryAfterSeconds`. `config.uts.botKeys` is `{ lookup: BotKeyLookup }`; without it an org bot key is refused with 401 and uses the same bounds as a PAT (below) |
| `SharedPatCache` `{ get, put }` | The service: Workers Cache API or Vercel Runtime Cache | Opaque strings; errors count as a miss, and so does a read (with its key provider) that has not answered within `PAT_SHARED_CACHE_TIMEOUT_MS` (1 s) |
| `PatConfig.cacheKeys` `(ctx) => Promise<{ current, previous? }>` | The service that has a shared cache: two `Secrets.get` calls on its own bundle | Required with `sharedCache` and read on each shared-cache read and write, so a rotation reaches a running instance; `current` signs, `current` and `previous` verify; a rejection is a miss or a skipped write. A workload with no shared cache and no cache key keeps only its per-instance entry |
| `BrowserSessionRecord` `{ sub, sid, issuedAt, org? }` | The web app (BFF), from the UTS `kilo-web` reply that phase 3 authenticates (slice 3.12) | Passed to `checkBrowserSession` only after the `kilo-web` transport authenticated the reply; `org?: string \| null` is validated (1 to 255 characters when present and non-null) and checked against `revoked_before[orgMembershipRevocationKey(sub, org)]`; `issued_at` moves only at sign-in, a legacy-bridge exchange or a step-up rotation |
| `UtsTokenRecord` `{ sub, sid, issuedAt, kid, org? }` | The Pages capability verifier, from the UTS token it verified at issue time | Passed to `checkUtsTokenRecord` only from a capability the caller authenticated; `org?: string \| null` is validated (1 to 255 characters when present and non-null) and checked against `revoked_before[orgMembershipRevocationKey(sub, org)]`; the raw token is never kept |
| `BotKeyRecord` `{ botKeyId, org, botUserId?, audience, scope, validUntil }` | Phase 3 (UTS supplies it through `BotKeyLookup`) | `validUntil` is Unix seconds: the earlier of the key's expiry and a flagged key's cutoff. A bot key carries no subject; the verifier applies the same audience, scope and organization rules as a PAT |

### Revocation feed format

- **Head:** a compact JWS with protected header
  `{ alg: 'EdDSA' | 'ML-DSA-87', typ: 'kilo-feed-head+jwt', kid }` (`FEED_HEAD_TYPE`; `kid` under
  `uts-feed-`; no `crit` or `b64`; the feed key's algorithm must match `alg`) and payload
  `{ iat, list_hash, rev?, shards? }` (`FeedHeadPayloadSchema`): `iat` is when the feed object
  signed it, a JWT NumericDate in seconds; `list_hash` is the base64url SHA-256 of the list bytes;
  `rev` is an optional signed non-negative integer monotonic feed revision (at most
  `Number.MAX_SAFE_INTEGER`). A sharded head also names `shards`, `FEED_SHARD_COUNT` shard list
  hashes in shard order; the feed fetches only the changed shards in one batched read and unions
  them, falling back to the whole list on any failure.
- **List:** UTF-8 JSON (`RevocationListWireSchema`): `{ revoked_before: { <sub>: <seconds> },
  revoked_sids: [], revoked_kids: [], revoked_pat_ids: [], blocked_accounts: [] }`. Unknown fields
  are ignored.
- Head ordering uses `rev` ahead of `iat` when the held head carries a `rev`: a candidate with a
  lower `rev`, or a rev-less candidate while the held head has a `rev`, is rejected. At an equal
  `rev` over the same `list_hash`, a head with an older `iat` is rejected (and a divergent `shards`
  array is not the same head when both carry `shards`); at an equal `rev` over another list, the
  candidate needs a strictly later `iat`. When the held head has no `rev`, a candidate older by
  `iat` is rejected, and so is one signed in the same second over another list (`iat` has
  one-second resolution and two feed objects sign heads). In all cases the library rejects a head
  over 30 s old and a head more than 5 s in the future (the design 5.6 clock skew); a head up to
  5 s ahead ages from its fetch time. It fetches the list only when `list_hash` changes. An
  update to a rev-less held head signed in its second therefore waits for the next head; when
  the held head carries a `rev`, a candidate with a higher `rev` is accepted regardless of
  `iat` and a rev-less candidate is rejected altogether. A revocation in that update can
  arrive up to one re-sign later, still within the 30 s wait and 55 s head-age limits.

## PAT format

This package owns the format; UTS mints with `createPatString()` and stores `hashPat(pat)`.

```
kilo_pat_<body: 43 chars><checksum: 6 chars>     58 characters
```

- body: 32 bytes from `crypto.getRandomValues`, base64url without padding, canonical (it decodes
  to 32 bytes and re-encodes to itself);
- checksum: CRC-32 (IEEE) of the ASCII text `kilo_pat_<body>`, as 4 big-endian bytes in base64url
  without padding.

`parsePat` checks prefix, length, alphabet, canonical body and checksum offline. Two encodings of
the same SHA-256 digest name a PAT:

- `hashPat(pat)`: lowercase hex, 64 characters. What UTS stores, the key of both cache layers and
  of the UTS lookup.
- `patReference(pat)`: the first 8 characters of the base64url digest. The token reference in logs
  and audit rows (design 8.2); never a lookup key.

An org bot key uses the same body and checksum under `kilo_bot_`: `createBotKeyString()`,
`parseBotKey`, `hashSecret` (lowercase-hex SHA-256) and `secretReference` (the 8-character token
reference). `BOT_KEY_LENGTH` matches `PAT_LENGTH` (58 characters).

## Section 7 rows

Code is in `src/verifier.ts` unless named; tests are table-driven, one `describe` per row.

| Row | Rule | Code | Tests |
|---|---|---|---|
| 1 Algorithm | `EdDSA` or `ML-DSA-87`, header names a `kid`; no `crit` or `b64` | `inspectSignedToken`, `jws.ts` | `rows.test.ts` row 1 |
| 2 Signature | The JWKS key for that `kid`, EdDSA (Ed25519 OKP) or ML-DSA-87 (AKP, `use: 'sig'`), matching the header `alg`, over the bytes received (decoded once) | `verifyTokenSignature`, `jws.ts`, `jwks.ts` `importKeySet` | row 2; `jwks.test.ts` key-set validation |
| 3 Issuer | Exact `iss`, checked again on the verified claims; key only from that issuer's set; no feed key; `env` equals `config.environment` | `inspectSignedToken`, `verifyTokenSignature`, the shared `KeySetCache` per issuer, kid prefixes | row 3; environment |
| 4 Audience | One string equal to this service; an array is refused | `AccessTokenClaimsSchema` (`sts-contracts`), `verifyStsToken`, `verifyUtsToken`, `verifyPat` | row 4; PAT record checks |
| 5 Type | `typ` is `at+jwt` | `inspectSignedToken` | row 5 |
| 6 Time | `exp` after `iat` and after any `nbf`; then `exp`, `iat`, `nbf` with 60 s skew | `timeFailure` | row 6 |
| 7 Identity | `sub`, `jti`, `client_id`; STS profile | claim schemas, `claimsReason` | row 7 |
| 8 Scope | Registered scope of this audience, equal to the route scope; PATs only for PAT-eligible scopes | `verifyStsToken`, `verifyUtsToken`, `verifyPat` | row 8; PAT record checks |
| 9 Organization | On an org-scoped route, the credential's org equals the route org; none is refused. Checked after the feed, so a revoked credential gets 401 whatever its org. STS routes cannot be org-scoped | `orgMatches`, `assertRoute` | row 9; PAT record checks |
| 10 Revocation | UTS: `revoked_before`, revoked `sid` and `kid`; STS: none (decision Q4) | `verifyUtsToken`, `revocation.ts` | row 10; `revocation.test.ts` |
| 11 Session | A session-bound route or scope needs a live `sid`; a PAT never qualifies | `verifyUtsToken`, `verifyPat` | row 11; PAT record checks |
| 12 PAT | Offline check, client address, two cache layers, feed override, fail-closed lookups | `pat-format.ts`, `pat.ts`, `verifyPat` | row 12; `pat.test.ts` |
| 13 Account | Blocked accounts from the feed; STS skips | `verifyUtsToken`, `verifyPat` | row 13; PAT record checks |
| 14 Issuer per route | One issuer per route; a PAT is a UTS credential | `dispatch`, `inspectSignedToken` | row 14 |

Fail-closed and caching rules:

| Rule | Code | Tests |
|---|---|---|
| JWKS: 5-min set, background refresh after 4 min (±20 %), synchronous after expiry or cold. Both count from the newest keys' read: the fetch (or the bootstrap call) start minus `Age`; an STS set without `Age` counts from its fetch | `jwks.ts` | `jwks.test.ts` key-set lifetime; `key-ages.test.ts` a UTS set counts its lifetime and refresh from Age; an STS set |
| JWKS: the last good UTS set serves only while UTS is unreachable, up to 24 h after its oldest keys' read (`Kilo-Key-Set-Oldest-Age`), then 503. That limit is a refresh point: the first request past it refreshes at once, even inside a retry wait, and refuses only if that refresh fails. Unreachable means the refresh failed, or has not answered in 1 s (`JWKS_STALE_WAIT_MS`) and the last good set holds the `kid`; a `kid` it lacks waits for the whole 7.5 s fetch. An STS set never serves past its 5-minute lifetime | `jwks.ts` | the last good set while the issuer is unreachable; `key-ages.test.ts` the 24-hour limit |
| JWKS: a fetched set already past its refresh point, or with missing or malformed ages (UTS) or a malformed `Age` (STS), is a failed refresh; a stale set that still serves becomes the last good set. A set never replaces one with newer keys, so a late answer or a bootstrap never restarts an age | `jwks.ts` `answered`, `hold` | `key-ages.test.ts` |
| JWKS: retry wait 5 s, doubling per failure up to 60 s while the held set still serves, and for UTS also once a held set passed its 24-hour limit (the count restarts only after a success), so after an outage longer than 24 h the first fetch comes at most about 60 s (72 s with jitter) after UTS recovers; 5 s on a cold cache and once an STS set expired; ±20 % jitter on each. The 24-hour refresh itself is not jittered: every warm isolate fetches within about 1 s of it, and the feed Worker answers that burst from its per-data-centre cache (`COST.md` section 3) | `jwks.ts` `fail` | the last good set while the issuer is unreachable; missing key set; `key-ages.test.ts` jitter, the 24-hour limit is a refresh point |
| JWKS: missing set is 503 with `Retry-After` | `jwks.ts` | missing key set |
| JWKS: unknown `kid` refreshes at most once per 5 min per set, also when the requests are cancelled | `jwks.ts` | unknown kid |
| Feed: background refresh 10 s after the last fetch, wait once the head is at least 30 s old; 2.5 s per-stage fetch timeout (`FEED_FETCH_TIMEOUT_MS`) | `revocation.ts` | `revocation.test.ts` request-driven revalidation |
| Feed: the library verifies each head under a feed key and each new list against its hash | `revocation.ts` `verifyFeedHead`, `parseRevocationList` | heads and lists that do not count |
| Feed: a head over 30 s old, more than 5 s in the future, lower `rev` than the held head, rev-less while the held head has a `rev`, older by `iat` at equal `rev` over the same list (or a divergent shard array), not strictly later by `iat` at equal `rev` over another list, or (when the held head is rev-less) older by `iat` or of the held head's second over another list counts as failed | `revocation.ts` | heads and lists that do not count; heads from the future |
| Feed: retry wait 5 s, doubling per failure up to 30 s while the copy still serves short tokens | `revocation.ts` | head-age limits while the feed is down |
| Feed: every credential refuses a head older than 55 s, even cached (I1: revocation within 60 s wall clock, less the 5 s head skew) | `FEED_MAX_HEAD_AGE_MS` | head-age limits while the feed is down |
| Cold start: one bootstrap call fills the UTS key set and the feed; `warm` starts it beside the STS key set | `bootstrap.ts`, `warm` | `bootstrap.test.ts` |
| Cold start: a UTS bearer that cannot be a token of the route (not a compact JWS, another issuer, a non-token `kid`) is 401 before a bootstrap call; a plausible one still starts it and is 503 while verification data is unavailable | `inspectSignedToken`, `verifyUtsToken` | `cold-bootstrap.test.ts` |
| PAT: malformed is 401 with no cache write | `verifyPat` | `pat.test.ts` offline check |
| PAT: no client address is 400 `invalid_request`, before any cache or feed read | `verifyPat` | the client address |
| PAT: 60 s positive / 30 s negative in the instance and in the shared cache, by full hash; HMAC keys read per access (current and previous); workload in the key; a shared read over 1 s is a miss | `pat.ts` | two cache layers; shared-cache keys from the bundle; a slow shared cache |
| PAT: the hash and the shared-cache read run alongside the feed read | `verifyPat`, `pat.ts` `prefetch` | the shared-cache read on a cold instance |
| PAT: feed entry overrides both layers; the decision reads the feed again after the lookup, so a revocation installed meanwhile counts and the head is still at most 55 s old | `verifyPat` | the feed entry for a PAT id overrides both layers |
| PAT: lookup failure is 503; an expired entry serves stale up to 10 min, refreshed by at most one background lookup at a time, only with a head under 55 s | `pat.ts`, `verifyPat` | fail-closed lookups |
| PAT: one lookup per hash; 429 above 20 uncached lookups/s per address (an IPv6 address by its /64), before the lookup; 503 above 1,000 pending lookups per instance, before the lookup; a 429 or 503 never evicts | `pat.ts` | merging and the per-address limit; fail-closed lookups; bounded bookkeeping |
| PAT: bounded bookkeeping (10,000 found and 10,000 "no such PAT" instance entries held apart, so misses never evict a found entry, and 10,000 failure records, oldest first; 1,000 pending lookups; 10,000 tracked addresses, oldest first) | `pat.ts` | bounded bookkeeping |
| Bot key: the PAT resolver's bounds (one lookup per hash, the per-address limit, 1,000 pending lookups, the retry wait, a 60 s per-instance positive cache overridden and evicted by the revocation feed, a 30 s "no such bot key" entry) | `verifyBotKey`, `createCredentialResolver` | `bot-key.test.ts` |
| Record checks: validation before any fetch; the held feed with its refresh and the 55 s head-age limit (503 when unavailable); token record `kid` first, then `revoked_sids`, `revoked_before >= issuedAt`, the org-membership entry `revoked_before[orgMembershipRevocationKey(sub, org)] >= issuedAt` when `org` is present and non-null, PAT `patId`, then `blocked_accounts`; no grant | `checkBrowserSession`, `checkUtsTokenRecord`, `checkUtsPatRecord`, `checkRecord` | `records.test.ts` |
| No promise shared across requests: owner + pollers, `waitUntil` hand-off | `flight.ts` | `runtime.test.ts` (real workerd: concurrent cold requests, one call each; `warm`) |
| A request cancelled mid-call does not stall others: after 1 s without its heartbeat, a key-set, feed or bootstrap call counts as failed (with its retry wait); a PAT lookup lets the next request make its own | `flight.ts` `abandoned` | `runtime.test.ts` races; the cancellation tests in each test file |

Error responses: no credential is 401 with `WWW-Authenticate: Bearer resource_metadata="…"` (or a
bare `Bearer` when the config names no document);
malformed, over-long, expired, revoked, wrong-environment or wrong-issuer credentials, a missing
`sid` on a session-bound route, and a PAT on a session-bound route are 401 `invalid_token`; wrong
audience or unknown scope is 403 `insufficient_scope` with the required scope in the body and the
challenge; an org mismatch, or no org on an org-scoped route, is 403 `org_mismatch`; a PAT without
a client address is 400 `invalid_request`; a failed dependency (key set, feed, bootstrap, PAT
lookup, including a UTS 429 or 503, or 1,000 PAT lookups already pending in the instance) is 503
`temporarily_unavailable` with `Retry-After`; the per-address PAT lookup limit is 429
`too_many_requests` with `Retry-After`. DPoP failures use the DPoP challenge above instead of the
Bearer challenge.
Every failure carries `Cache-Control: no-store`.

## Checks

```sh
pnpm --filter @kilocode/verify typecheck
pnpm --filter @kilocode/verify lint
pnpm --filter @kilocode/verify test   # includes the workerd runtime test (wrangler)
```
