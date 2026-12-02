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

`/admin/*` and `POST /decide` are internal routes. Today they take
`Authorization: Bearer <INTERNAL_API_SECRET>`, and they can also take an STS service token with the
`auto-routing` audience. `/health` keeps the secret in every mode.

`INTERNAL_CREDENTIAL_ACCEPT` (`src/auth.ts`) chooses the credential of the internal routes:

| Value | Internal routes accept |
|---|---|
| unset, empty or `legacy-only` | only the secret, exactly as before; no key set is fetched |
| `legacy-and-sts` | the secret, or an STS token of the route's scope |
| `sts-only` | only an STS token; the secret is never read |
| `disabled` | nothing (401) |

Any other value answers 500. An STS mode also needs `STS_ENVIRONMENT` (`production` in the
production deployment), or an STS token answers 500. `wrangler.jsonc` sets neither, so production
runs `legacy-only`. Rollback is a redeploy with the switch unset or `legacy-only`.

While the switch admits STS, `GET /.well-known/oauth-protected-resource` serves the RFC 9728
metadata that every STS challenge names. If UTS is also configured for the same origin, this
document lists both servers and both sets of scopes. With neither configured the path stays
behind the shared secret.

Each route takes one scope, and the route also checks the token's workload:

| Scope | Routes | Sender |
|---|---|---|
| `auto-routing:admin.read` | `GET /admin/classifier-model`, `/admin/routing-mode`, `/admin/classifier-analytics` | `web` |
| `auto-routing:admin.write` | `PUT /admin/classifier-model`, `/admin/routing-mode` | `web` |
| `auto-routing:decide` | `POST /decide` | `ai-gateway` |

`GOVERNED_ROUTES` in `src/auth.ts` maps each route; a new internal route needs its entry there.
Both credentials travel in `Authorization`, so a repeated or comma-joined header is refused with
400, and a refused STS token is never retried as the secret. Every admission writes the
`kilo_internal_auth` line with `auth` `legacy_shared_secret` or `sts` and, for STS, the verified
workload as `caller`.

Before `legacy-and-sts`, confirm the secret contains no dots or commas: a bearer shaped like a
compact JWS goes to STS, and a comma reads as two credentials. Before `sts-only`, every caller needs
an STS sender first: the web admin clients and routing-mode API, the gateway's decide calls, and
operator steps such as `scripts/decide-replay.ts`, which today hold only the secret.

The decision ID HMAC (`AUTO_ROUTING_DECISION_SECRET`) is separate and unchanged.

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

`USER_BEARER_ACCEPT` is independent of `INTERNAL_CREDENTIAL_ACCEPT`. Unset or `legacy-only`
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
