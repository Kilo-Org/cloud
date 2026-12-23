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

## Classifier policy

Every classifier call goes to System One on Kilo's OpenRouter connection, or on Kilo's Vercel AI
Gateway for an organization with an inference region, and obeys the policies of the organization the
request runs in. `/decide`, `/classify` and `/preview` payloads carry these fields:

- `classifierProvider`: the `data_collection` and `zdr` preferences to send. For `/decide` this is the
  stricter of the request's and the organization's settings; `/preview` has only the organization's.
- `allowedClassifiers`: the permitted classifier models, each with the concrete model to send, so an
  alias cannot move to a denied one, and the only providers that may serve it. Absent means
  unrestricted. It reflects the organization's model and provider lists and group policies, and
  leaves out free models under `data_collection: deny` or `zdr`. It is empty when
  `disable_openrouter` or `data_region` is set.
- `regionalClassifiers`: set only for an organization with a `data_region` that serves a permitted
  classifier. See [Inference region](#inference-region).

The gateway lists every permitted System One model because only this worker knows which one it is
configured to use. For custom router requests that reach this worker directly, these fields come from
the gateway's denied-models endpoint; an unreadable policy permits no classifier. That answer is
cached for 60 seconds per member and pool, like the model policy it arrives with, so a changed
setting can take that long to reach this route. Gateway requests evaluate the policy every time.

A classifier that is not permitted never receives the prompt. The decision is recorded as `policy_denied` and continues like a
failed classification: a cached classification or the conversation's current pick still serves,
otherwise the usual fallback does. That is intended: organizations that block the classifier give up
routing by task.

### Inference region

OpenRouter cannot pin a region, so region-bound prompts go only to Kilo's Vercel AI Gateway with
`inferenceRegion: { scope: 'zone', geoRegion }`. Vercel rejects the request rather than leave the
region. `regionalClassifiers` names the region and the classifiers that Vercel's endpoint metadata
says run there under every policy, with Vercel's model and provider IDs. A payload that carries it
never reaches OpenRouter, on any error or retry.

The worker uses the configured classifier when it is listed, and otherwise the regional classifier.
That one has no default in code: an admin sets it on the Auto Routing admin page, which stores
`regional_classifier_model` in the `AUTO_ROUTING_CONFIG` KV namespace. While none is set, only
regions that serve the configured classifier are classified. When neither is listed, the decision is
`policy_denied`.

The Vercel key is the STS secret `AI_GATEWAY_PROVIDER_API_KEY`, which the web app and the AI gateway
also use. It is optional for this worker: while it is missing, region-bound requests are
`policy_denied` as well and nothing else changes. `GET /admin/classifier-model` reports the regional
classifier and whether the key is configured (null when the secret read failed); the admin page shows
both.

`allowedClassifiers` stays empty beside `regionalClassifiers`, so the gateway and this worker can
deploy in either order: an older one classifies nothing for these organizations. Only the draft
preview, whose request contract is strict, answers 503 while a newer gateway calls an older worker.

`auto_routing_decision` logs carry `classifierRegion`, and usage records the `vercel` provider and
the inference region.

## Draft routing preview

`POST /preview` is a private worker route. It evaluates a normalized draft with the selected
Efficient or Frontier table, the caller's configured routing mode, and any supplied eligibility
constraints. It starts without a session incumbent. It calls the classifier on a table hit and
returns the model selected by the router. When classification succeeds but no model qualifies, it
returns the classification with a null model. The classifier uses the existing usage writer
and retry queue under a preview-only key. Preview leaves the conversation cache and sticky pick
untouched and sends no answer inference.

The private `comparisonContext` carries the routing table version, `minAccuracy` and build time
(`tableGeneratedAt`), and the eligible model and variant pairs with the `accuracy`, `avgCostUsd`
and graded run count (`benchmarkRuns`, from the table's per-pair `cases`) the router decided from
on the draft route. The list keeps the engine's report cap. If the chosen pair falls outside the
prefix, it replaces the last entry. An empty list means the router found no eligible candidates.
A pair the route measures more than once carries null numbers, and a table without per-pair
counts carries a null count. When the gateway sends a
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
Organization settings that only turn OpenRouter off return a refusal before the draft reaches the
worker. With an inference region, the worker decides, and the gateway returns the region refusal when
it cannot classify there.
The [classifier policy](#classifier-policy) applies. When it blocks the classifier, the worker answers
403 `classifier_not_allowed` and the gateway a 404 that names the organization's settings, so clients
can tell it from an outage (503).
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
    "tableGeneratedAt": "2026-06-12T00:00:00.000Z",
    "candidates": [
      {
        "model": "google/gemini-2.5-flash-lite",
        "variant": null,
        "avgCostUsdPerBenchmarkCase": 0.002,
        "taskFit": "meets_threshold",
        "benchmarkRuns": 36,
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
`STS_ENVIRONMENT=production` always sends STS to the web app, so that edge needs a sender
deployment that reads the key again plus a receiver that admits it:
the web usage route and the benchmark Worker are STS-only in production.
The production Gateway accepts only STS for the denied-models lookup.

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
