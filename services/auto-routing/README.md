# auto-routing

## Decision candidate reporting

Auto Efficient and Frontier attach decision-time context in `routing`. `candidates` reports the
first 10 candidates in engine order after eligibility filters, variant mapping and any request
repricing. `candidateCount` is that full set's size after those steps, before the reporting cap.
The cap is owned by `MAX_ROUTING_RECORD_CANDIDATES` in `@kilocode/auto-routing-contracts` and used
by both the producer and contract.

The report preserves engine order; it does not sort by the effective mode (`mode.effective`) or
insert the chosen model. Effective modes `best_accuracy` and `cheapest` pick across the full set,
so `freshPick` can be outside the reported prefix. A kept incumbent can also be outside it. Read
the decision's model and variant for the chosen pair; the report never changes selection or
gateway dispatch.

The producer contract rejects malformed entries and lists over the cap. Consumer parsing retains
valid siblings in a bounded mixed array in their original order, without changing `candidateCount`.
Missing, null, non-array and over-limit lists read as unknown (`null`); a nonempty array with no
valid entries also reads as unknown. An explicit empty list stays `[]`. Legacy decisions without
`routing` remain readable, and a malformed record cannot reject the decision around it. Storage
consumers may apply stricter reporting bounds of their own.

## Internal route authentication

`/admin/*` and `POST /decide` are internal routes. They take an STS service token with the
`auto-routing` audience in `Authorization: Bearer` (`src/auth.ts`). `/health` keeps the shared
secret.

`STS_ENVIRONMENT` (`production` in the production deployment) selects the issuer; unset or
invalid, an STS token answers 500. `wrangler.jsonc` sets it, so production verifies STS tokens
only. `GET /.well-known/oauth-protected-resource` serves the RFC 9728 metadata that every STS
challenge names (if UTS is also configured for the same origin, the document lists both servers and
both sets of scopes).

Each route takes one scope, and the route also checks the token's workload:

| Scope | Routes | Sender |
|---|---|---|
| `auto-routing:admin.read` | `GET /admin/classifier-model`, `/admin/routing-mode`, `/admin/classifier-analytics` | `web` |
| `auto-routing:admin.write` | `PUT /admin/classifier-model`, `/admin/routing-mode` | `web` |
| `auto-routing:decide` | `POST /decide` | `ai-gateway` |

`GOVERNED_ROUTES` in `src/auth.ts` maps each route; a new internal route needs its entry there.
Every admission writes the `kilo_internal_auth` line with `auth` `sts` and the verified workload
as `caller`.

For `pnpm --filter auto-routing replay`, provide `AUTO_ROUTING_DECIDE_STS_TOKEN`: an STS service
token issued to the `ai-gateway` workload for `auto-routing:decide`. Replay accepts only
`https://auto-routing.kiloapps.io` or a numeric loopback origin (`127.0.0.1` or `[::1]`).
For loopback, unset `NODE_USE_ENV_PROXY` and the HTTP, HTTPS, and all-proxy environment variables
(including lowercase forms). A 401 or 403 stops the run and no report is written.

The decision ID HMAC (`AUTO_ROUTING_DECISION_SECRET`) is separate and unchanged.

## Secret reader rollback

The Worker reads its secrets from STS. If the reader needs to roll back, restore the Secrets
Store reader from before this cutover and redeploy against the bindings listed in `src/secrets.ts`.
The old reader selector no longer takes effect. Keep the scoped STS route authentication in
`src/auth.ts`; rolling back the secret source does not roll back who can call these routes.

## Custom-router user authentication

The CLI calls these Worker routes directly. Web router management and the internal gateway
decision route are separate; none of their credentials substitute for a custom-router scope.

| Route | UTS scope |
|---|---|
| `POST /v1/decide` | `auto-routing:custom-router.decide` |
| `POST /v1/eval/plan` | `auto-routing:custom-router.eval-plan` |
| `POST /v1/eval/case` | `auto-routing:custom-router.eval-case` |
| `POST /v1/eval/result` | `auto-routing:custom-router.eval-result` |

UTS accepts only a session-bound access token from `kilo-cli`. The caller still needs an active
account and an allowed email domain. The `X-KiloCode-OrganizationId` header selects the
organization context, and the token must then be bound to exactly that organization; without the
header the token must name none. Both contexts keep the effective-membership check, so a member's
live role decides what they may do. Decisions use the request's payer; evals require a router
editor and charge the router's owner. Legacy tokens keep their pepper and signed-organization
checks, including the signed claim's precedence over the header.

`USER_BEARER_ACCEPT` is independent of the internal STS receiver. Unset or `legacy-only`
preserves the existing Kilo bearer path with no UTS feed reads. `legacy-and-uts` admits either
family without fallback. `uts-only` refuses legacy; `disabled` refuses both.

Before enabling dual acceptance, release the UTS mint with these scope entries, grant
`auto-routing` access to the production feed reader, and bind `UTS_FEED` to `uts-feed` at
`FeedReader` with `props.caller: auto-routing`. Set `WORKER_ENV=production` on the deployed Worker
(`development` for a loopback fixture). If STS is also enabled, use matching resource origins for
both families. Release a CLI that specifically requests and sends the token for each operation
before retiring legacy user credentials. Rolling the Worker back to `legacy-only` needs no
change to STS. This receiver change does not grant feed access, add a binding or flip either
switch.
