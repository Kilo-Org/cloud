# @kilocode/worker-uts-auth

Authentication gates, feed-auth helpers and ticket helpers for Workers that accept UTS
credentials. `createUtsUserGate` is a dual-accept gate for a Worker's user routes: per request it
decides whether the route's existing legacy check runs unchanged or a UTS access token is verified
with `@kilocode/verify`. `createUtsAuthGate` adds tenant context, live organization authorization
and opt-in PAT support.

## `createUtsUserGate` use

```ts
import { createUtsUserGate } from '@kilocode/worker-uts-auth';

// Module scope: the gate holds one verifier per UTS environment for the whole isolate.
export const gate = createUtsUserGate({
  audience: 'notifications',
  routes: {
    badgesRead: { scope: 'notifications:badges.read', requiresSession: true, org: 'forbidden' },
  },
  // Optional: absent means every environment accepts legacy bearers.
  legacyAccept: environment => environment === 'production',
});

const decision = await gate.decide(
  extractBearerToken(request.headers.get('authorization')),
  { environment: env.WORKER_ENV, feed: env.UTS_FEED },
  'badgesRead',
  promise => ctx.waitUntil(promise)
);
// { kind: 'legacy' }: run the legacy check unchanged.
// { kind: 'uts', caller, claims }: a verified UTS user; keep the route's own account,
//   membership and ownership checks.
// { kind: 'refused', response }: send `response` as is.
```

Serve `gate.metadata(env)` at `/.well-known/oauth-protected-resource` (RFC 9728); every UTS 401
challenge names it. When the same Worker also serves an STS metadata document at that path,
`mergeProtectedResourceMetadata(sts, uts)` merges both.

## Configuration

| Worker setting | Meaning |
|---|---|
| `WORKER_ENV` / `ENVIRONMENT` | `production` or `development`: picks the UTS issuer and the resource origin from `@kilocode/uts-contracts`. Any other value accepts no UTS token. |
| `UTS_FEED` | Service binding to the UTS feed Worker (`uts-feed` or `uts-feed-local`), entrypoint `FeedReader`, `props.caller` = the Worker's own deployed name. |

### `legacyAccept`

- Absent: every environment accepts legacy bearers (existing dual-accept behavior).
- Returning `false`, or no recognized UTS deployment environment: a present legacy bearer receives
  the same challenged 401 with reason `legacy_not_accepted` as a refused UTS bearer.
- A missing bearer never consults `legacyAccept`: `decide` returns `{ kind: 'legacy' }`, the
  route's own unauthenticated answer stands, and no secret read is forced.

## Rules

- Bearer classification (`userBearerFamily`) is shape-based and each credential reaches exactly
  one verifier, never retrying in the other family: a `kilo_pat_` PAT, a `kilo_bot_` org bot key,
  or a compact JWS whose protected header has `alg: EdDSA` or `alg: ML-DSA-87` and a `typ` of
  `at+jwt` or `application/at+jwt` (matched case-insensitively) is UTS-family; every other bearer
  is legacy (legacy verifies HS256 only).
- `createUtsUserGate` has UTS issuer only, no PAT port: an STS token and a PAT get 401. The
  verifier runs with the deployment's environment, so a token whose `env` claim names another one,
  or none, gets 401. Each route requires a session explicitly; `org: 'forbidden'` refuses an
  organization-bound token and `org: 'required'` refuses a token without one (and, given
  `requestOrg`, any other organization), each with 403 `org_mismatch`.
- A delegated token (`act` present) is admitted only through the route's delegated-caller
  contract: `runtimeActor`, `actorWorkloads`, or `authorizeCaller`. Without a matching contract it
  gets 403 `insufficient_scope`. Nested `act`, a failed workgrant check, or a delegated token that
  fails a single-hop check is refused.
  - `runtimeActor` requires the scope's registry issuance to be `runtime_lease`, and the token's
    `act.sub`, `req`, and `client_id` all equal `runtimeActor`, with no nested `act`.
  - `actorWorkloads` requires a direct workgrant (`workflow_grant`), `req` equal to `act.sub`, a
    single hop (`act.act` and `act.client_id` absent), `act.sub` listed in `actorWorkloads`, and
    only direct-workflow claims (no `target`, `workflow_root`, or runtime claims).
  - `authorizeCaller` lets the route's callback decide every delegated caller itself.
- Undelegated tokens require `client_id` in the scope's registry `allowedClients`. Delegated
  workflow tokens require `client_id` equal to `KILO_WEB_CLIENT_ID` on a workflow-eligible scope.
  `authorizeCaller` replaces the default registry `allowedClients` check with its callback (the
  registry entry must still exist); `runtimeActor` skips the client check because its workload was
  checked above. Failures get 403 `insufficient_scope`.
- `exp - iat` must not exceed the scope's `maxLifetimeSeconds` (else 401); delegated tokens use
  the smaller of `maxLifetimeSeconds` and `UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS`.
  Runtime-lease tokens must be strictly unexpired with no clock-skew grace (else 401).
- A missing environment mapping, resource origin or feed binding answers 500 (fail closed).
  Library failures keep their status and headers: 401/403 with the challenge, 503 with
  `Retry-After`. The gate's own 401 and `insufficient_scope` refusals carry the same `no-store`
  challenge, naming the route scope on a 403; `resource_metadata` appears only when the
  deployment serves its metadata.
- Every route accepts both bearer families by default: a legacy bearer runs the legacy path (subject
  to `legacyAccept`), and only a UTS-shaped bearer reaches the verifier.
- The key-set refresh reads `FeedReader.jwks()`; only a cold isolate reads `FeedReader.bootstrap()`.

## `createUtsAuthGate`

`createUtsAuthGate` verifies interactive and opt-in workflow UTS JWTs and PATs, resolves tenant
context and enforces live organization authorization before returning an admitted principal.

- PAT support is opt-in per route (`allowPat: true`) plus a `pat.lookup` config whose callback
  resolves a PAT's lowercase-hex SHA-256 hash to its record. Without both, a `kilo_pat_` credential
  gets a challenged `pat_not_accepted` refusal.
- `kilo_bot_` keys are always refused as `bot_key_not_supported`.
- Legacy bearers are refused as `legacy_token_refused`; this gate never falls back to a legacy path.
- When any route declares `tenant: 'org'` or `'personal_or_org'`, `authorizeOrg` is required at
  compile time so live membership and SSO enforcement cannot be forgotten.

## Package exports

- `@kilocode/worker-uts-auth` (`.`): `createUtsUserGate`, `mergeProtectedResourceMetadata`,
  `readWidgetGrantRevocations`, `createUtsAuthGate`, `userBearerFamily`, `utsEnvironmentOf`,
  `RESOURCE_METADATA_PATH`, `WIDGET_GRANT_REVOCATIONS_TIMEOUT_MS`, and the feed-auth helpers
  `createStsFeedAuth`, `stsFeedAuthFromEnv`, `runWithFeedAuthWaitUntil` with their types.
- `@kilocode/worker-uts-auth/testing`: `createUtsFixture`, `fixtureScopeRegistry` and the fixture
  subject/session/client constants.
- `@kilocode/worker-uts-auth/ticket`: `isUtsTicket`, `redeemUtsTicket`,
  `UTS_TICKET_REDEEM_TIMEOUT_MS`, the ticket binding/result types, and the re-exported
  `TicketRedeemResultSchema` and `cloudAgentEntryTicketResource`.

## Tests

`@kilocode/worker-uts-auth/testing` serves real signed tokens, a real signed revocation head and
list, and the `FeedReader` answer shapes; `@kilocode/verify` checks every one.

```sh
pnpm --filter @kilocode/worker-uts-auth typecheck
pnpm --filter @kilocode/worker-uts-auth lint
pnpm --filter @kilocode/worker-uts-auth test
```
