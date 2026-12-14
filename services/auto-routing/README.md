# auto-routing

## Decision candidate reporting

Auto Efficient, Frontier and custom pools attach decision-time context in private `routing`. `candidates` reports the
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

## Draft routing preview

`POST /preview` is a private worker route. It evaluates a normalized draft with the selected
Efficient or Frontier table, the caller's configured routing mode, and any supplied eligibility
constraints. It starts without a session incumbent. It calls the classifier on a table hit and
returns the model selected by the router. When classification succeeds but no model qualifies, it
returns the classification with a null model. The classifier uses the existing usage writer
and retry queue under a preview-only key. Preview leaves the conversation cache and sticky pick
untouched and sends no answer inference.

The private `comparisonContext` carries the routing table version and `minAccuracy`, and the
eligible model and variant pairs with the `accuracy` and `avgCostUsd` the router decided from on
the draft route. The list keeps the engine's report cap. If the chosen pair falls outside the
prefix, it replaces the last entry. An empty list means the router found no eligible candidates.
A pair the route measures more than once carries null numbers. When the gateway sends a
`currentModel` it has already checked against the caller's policy, `currentModel` in the context
carries that pair's numbers if the route measures it once, and is null otherwise. A missing context
means benchmark comparison is unavailable. The gateway uses the context internally and returns
only the public preview fields.

The gateway turns the context into the public `comparisons` field described by
`AutoRoutingPreviewComparisonsSchema` in `@kilocode/auto-routing-contracts`. Deploy this worker
before the gateway: a gateway that receives a context without numbers reports the comparison
unavailable, and an older worker refuses a request that carries `currentModel`.

### Gateway draft preview

`POST /api/v1/auto-routing/preview` takes an authenticated gateway bearer. The gateway applies
the account and organization routing policy, then admits up to five previews per account per
minute across profiles and organizations. The quota fails closed if Redis is unavailable.
Each classifier call is billed to the resolved payer even if the draft is never submitted.
The classifier uses Kilo's OpenRouter connection. Organization settings that disallow this
transport return a refusal before the draft reaches the worker.
The organization data-collection setting is sent to System One for the classifier request.
The gateway applies its existing account flood limit and Bouncer admission before dispatch.
The classifier's usage record carries the durable Bouncer event when spend watch is active.

Example request:

```json
{
  "prompt": "Add a draft routing preview.",
  "profile": "efficient"
}
```

The successful gateway response fixture is:

```json
{
  "model": "google/gemini-2.5-flash-lite",
  "predictedVariant": null,
  "taskType": "implementation",
  "subtaskType": "feature_development",
  "classifierAttributes": {
    "contextComplexity": "medium",
    "reasoningComplexity": "medium",
    "riskLevel": "low",
    "executionMode": "code_change",
    "requiresTools": true
  },
  "comparisons": {
    "status": "available",
    "tableVersion": "bench-run-1",
    "candidates": [
      {
        "model": "google/gemini-2.5-flash-lite",
        "variant": null,
        "avgCostUsdPerBenchmarkCase": 0.002,
        "taskFit": "meets_threshold",
        "predicted": true,
        "current": false
      }
    ]
  }
}
```

The request may add `"currentModel": { "model": "<Kilo model ID>", "variant": null }`; the variant
is required and `null` names the unvarianted model. An unavailable comparison is
`{ "status": "unavailable", "reason": "no_comparison_context" }`, with the reasons listed in the
schema.

The client can use taxonomy and catalog labels for display, map `model` to `selection.modelID`,
keep `predictedVariant` as the selected variant (`null` names the unvarianted model), wrap
`riskLevel` as `attributes.risk.level`, and map `requiresTools` to `attributes.toolsRequired`.
A null model needs an unavailable state in the client, whose draft RPC currently requires a
selection.
[VS Code preview draft](https://github.com/Kilo-Org/kilocode/pull/16553)

If the private route is missing on an older worker, the gateway returns 503. A missing
comparison leaves the prediction available. A successful classification without an eligible
pick returns `model: null` and `predictedVariant: null`, which the client displays as
unavailable.

## Custom pool usage (Phase 2)

The internal `/decide` and CLI-facing `/v1/decide` routes share the pool's classifier cache. Both
paths project the selected decision onto the same usage fields. The direct path returns the
private decision to the gateway. A CLI gateway pick carries the projected fields, without the
candidate list, in the signed `v1` token as an optional AES-GCM record. Its plaintext is capped at
`MAX_AUTO_DECISION_RECORD_BYTES` (2 KiB); a larger record is omitted and the token still signs. The encryption key is derived from the decision secret
with its own HKDF context. The gateway opens the record after it verifies the caller, model and
saved pool. Older tokens still authorize a dispatch with unknown reporting fields. Older gateways
accept the signed dispatch and ignore the optional encrypted record.

New CLI gateway decisions also sign the immutable saved pool UUID. The gateway checks it at
redemption and carries it into observed usage. A token predating that field can still dispatch
under its existing checks, with unknown pool identity in usage.

CLI-only picks emit `auto_routing_client_selection` after the final selection, including pool
fallbacks. This event records the selection and its pool. The worker bills classification
separately when charged. The gateway observes no client inference, so selection events carry
no answer spend, tokens or serving result.

## Internal route authentication

`/admin/*`, `POST /decide`, and `POST /preview` are internal routes. They take an STS service
token with the `auto-routing` audience in `Authorization: Bearer` (`src/auth.ts`). `/health`
stays public.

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
| `auto-routing:decide` | `POST /decide`, `POST /preview` | `ai-gateway` |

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
Re-admitting the shared key needs a rollback on both sides, and the `INTERNAL_API_SECRET` grant
restored in `services/sts/policy/auto-routing.yaml` and deployed first: the reader reads every
secret over STS, and the retained Secrets Store binding does not serve those arms.
`STS_ENVIRONMENT=production` ignores `WEB_INTERNAL_AUTH`, which governs local development only,
so that edge needs a sender deployment that reads the key again plus a receiver that admits it:
the web usage route and the benchmark Worker are STS-only in production.
`AUTO_ROUTING_DENIED_MODELS_SENDER_AUTH` stays configurable on this Worker, but the gateway's
production receiver is STS-only too, so it needs the same receiver-first rollback.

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

The receiver accepts both bearer families in code, with no selector to narrow, widen or
disable acceptance: a legacy token keeps its Kilo bearer path and a UTS bearer is verified
against the feed. Release the UTS mint with these scope entries, grant `auto-routing` access to
the production feed reader, and bind `UTS_FEED` to `uts-feed` at `FeedReader` with
`props.caller: auto-routing`. Set `WORKER_ENV=production` on the deployed Worker (`development`
for a loopback fixture). If STS is also enabled, use matching resource origins for both families.
Release a CLI that specifically requests and sends the token for each operation before retiring
legacy user credentials.
