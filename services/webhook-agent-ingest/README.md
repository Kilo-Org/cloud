# Webhook Agent - Cloudflare Worker

A webhook trigger service for Kilo Code that allows users to create named endpoints to capture incoming HTTP requests, store them temporarily, and deliver them to a destination worker via Cloudflare Queue.

## Features

- Create named webhook endpoints per user/org
- Capture and store last 50 requests per ingest endpoint
- Queue-based delivery to cloud-agent-next
- Internal API key authentication for CRUD routes (backend-to-backend)

## Architecture

- **Durable Objects**: TriggerDO for per-trigger request storage with SQLite
- **Queue**: WEBHOOK_DELIVERY_QUEUE for reliable delivery to cloud-agent-next
- **Service Binding**: Direct connection to cloud-agent-next worker

> **Note**: KV registry for abuse prevention is planned for future implementation.
> See [plans/webhook-catcher-design.md](plans/webhook-catcher-design.md#future-work-kv-registry-for-abuse-prevention).

## Development

### Local Secrets Setup

Before running the dev server, you need to set up your local secret store. The `INTERNAL_API_SECRET_DEV` create it with:

```bash
npx wrangler secrets-store secret create 342a86d9e3a94da698e82d0c6e2a36f0 --name INTERNAL_API_SECRET_DEV --scopes workers --value 'YOUR_SECRET_HERE'
```

> **Note**: Get the actual secret value from .env.development with dotenvx.

### Running locally

```bash
pnpm dev
```

The development server will start on `http://localhost:8793`.

### Testing

```bash
# Unit tests
pnpm test

# Integration tests (Cloudflare Workers runtime)
pnpm test:integration
```

### Linting & Type Checking

```bash
pnpm lint
pnpm typecheck
```

## Deployment

### Development Environment

```bash
pnpm dev
```

The `dev` environment is local-only: `wrangler dev` runs it against the local database, with no
route, `workers.dev` URL or schedule. Do not run `pnpm deploy:dev`; it cannot safely publish the
local-only database binding or a hosted dev Worker.

### Production Environment

```bash
pnpm deploy:prod
```

Deploys to: `cloudflare-webhook-agent-ingest`

## API Endpoints

### Quick Reference

| Endpoint | Method | Auth | Description |
|---|---|---|---|
| `/health` | GET | None | Health check |
| `/inbound/user/:userId/:triggerId` | ANY | None | Personal webhook ingest |
| `/inbound/org/:orgId/:triggerId` | ANY | None | Org webhook ingest |
| `/api/triggers/user/:userId/:triggerId` | POST | Internal API | Create personal trigger |
| `/api/triggers/user/:userId/:triggerId` | DELETE | Internal API | Delete personal trigger |
| `/api/triggers/user/:userId/:triggerId/requests` | GET | Internal API | List personal requests |
| `/api/triggers/user/:userId/:triggerId/requests/:id` | GET | Internal API | Get personal request |
| `/api/triggers/org/:orgId/:triggerId` | POST | Internal API | Create org trigger |
| `/api/triggers/org/:orgId/:triggerId` | DELETE | Internal API | Delete org trigger |
| `/api/triggers/org/:orgId/:triggerId/requests` | GET | Internal API | List org requests |
| `/api/triggers/org/:orgId/:triggerId/requests/:id` | GET | Internal API | Get org request |

### Webhook URL Format

Webhooks are sent to explicit URLs:

```
/inbound/user/{userId}/{triggerId}
/inbound/org/{orgId}/{triggerId}
```

The `inboundUrl` is returned when creating a trigger.

## Usage Examples

### 1. Create a Trigger (Provisioning)

```bash
# Create a personal webhook trigger
curl -X POST "https://localhost:8793/api/triggers/user/user_abc123/my-github-webhook" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"

# Create an organization webhook trigger
curl -X POST "https://localhost:8793/api/triggers/org/org_xyz789/my-github-webhook" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"
```

**Response:**

```json
{
  "success": true,
  "data": {
    "triggerId": "my-github-webhook",
    "namespace": "user/user_abc123",
    "message": "Trigger created successfully",
    "inboundUrl": "/inbound/user/user_abc123/my-github-webhook"
  }
}
```

### 2. Send a Webhook (External Service)

```bash
curl -X POST "https://localhost:8793/inbound/user/user_abc123/my-github-webhook" \
  -H "Content-Type: application/json" \
  -H "X-GitHub-Event: push" \
  -d '{"ref": "refs/heads/main"}'
```

**Response:**

```json
{
  "success": true,
  "data": {
    "requestId": "req_550e8400-e29b-41d4-a716-446655440000",
    "message": "Webhook captured successfully"
  }
}
```

### 3. List Captured Requests

```bash
# List personal trigger requests
curl "https://localhost:8793/api/triggers/user/user_abc123/my-github-webhook/requests" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"

# List org trigger requests with custom limit
curl "https://localhost:8793/api/triggers/org/org_xyz789/my-github-webhook/requests?limit=10" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"
```

**Response:**

```json
{
  "success": true,
  "data": [
    {
      "id": "req_550e8400-e29b-41d4-a716-446655440000",
      "timestamp": "2024-01-15T10:30:00.000Z",
      "method": "POST",
      "path": "/inbound/user/user_abc123/my-github-webhook",
      "headers": {
        "content-type": "application/json",
        "x-github-event": "push"
      },
      "body": "{\"ref\":\"refs/heads/main\"}",
      "contentType": "application/json",
      "sourceIp": "192.30.252.1",
      "processStatus": "captured",
      "startedAt": null,
      "completedAt": null,
      "cloudAgentSessionId": null
    }
  ]
}
```

### 4. Get a Single Request

```bash
# Personal trigger
curl "https://localhost:8793/api/triggers/user/user_abc123/my-github-webhook/requests/req_550e8400-e29b-41d4-a716-446655440000" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"

# Organization trigger
curl "https://localhost:8793/api/triggers/org/org_xyz789/my-github-webhook/requests/req_550e8400-e29b-41d4-a716-446655440000" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"
```

### 5. Delete a Trigger

```bash
# Delete personal trigger
curl -X DELETE "https://localhost:8793/api/triggers/user/user_abc123/my-github-webhook" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"

# Delete organization trigger
curl -X DELETE "https://localhost:8793/api/triggers/org/org_xyz789/my-github-webhook" \
  -H "X-Internal-API-Key: $INTERNAL_API_SECRET"
```

## Request Processing Status

Captured requests go through the following status lifecycle:

| Status | Description |
|---|---|
| `captured` | Request received and stored |
| `inprogress` | Being processed by cloud-agent-next |
| `success` | Successfully processed |
| `failed` | Processing failed |

## Environment Variables

| Variable | Description |
|---|---|
| `ENVIRONMENT` | `production` or `development`; also fixes where the three secrets below are read, see [Secrets source](#secrets-source) |
| `KILOCODE_BACKEND_BASE_URL` | Backend API URL |
| `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` | Credentials the execution callback accepts; see [Execution callback](#execution-callback). No config sets it |
| `STS_ENVIRONMENT` | `production` or `development`: the STS environment of accepted callback tokens; needed only by an STS accept mode |

## Secrets

| Secret | Description |
|---|---|
| `INTERNAL_API_SECRET` | Internal API key for backend-to-backend authentication, and the key this Worker sends to Cloud Agent Next |
| `CALLBACK_TOKEN_SECRET` | Derives and verifies the scoped `X-Callback-Token` of execution callbacks |
| `NEXTAUTH_SECRET` | Signs the API tokens minted for webhook runs |

### Secrets source

`ENVIRONMENT` fixes where every read of the three secrets goes (`src/secrets.ts`); there is no source setting:

- `production`: the production STS bundle over the `STS` binding (`props.caller` `cloudflare-webhook-agent-ingest`). It never falls back to the Secrets Store; the production Secrets Store bindings stay configured but are never read. A request without a credential reads no bundle and gets the usual `401`. A failed read answers `/api/*` and `/api/callbacks/execution` with a generic `503` (`Retry-After: 30`, error `Internal key unavailable`) before the body is read. In the queue consumer it fails the delivery with the fixed text `Webhook credentials are temporarily unavailable`, which the consumer retries like any other failure. Each failure logs a fixed event with a fixed reason only.
- `development` (`env.dev`, local only): its own Secrets Store bindings, or the plain strings from `.dev.vars` under `wrangler dev`.

Any other value, an absent one included, refuses every read in the same way with the reason `unsupported_environment`. The Worker declares no other environment. Only the production block binds STS; `services/sts/policy/cloudflare-webhook-agent-ingest.yaml` grants the three names, each resolved from `/shared` (a name not yet copied there reads as missing).

Every `401` from `/api/*` or `/api/callbacks/execution` logs its warning with fixed fields only: `route` (`internal-api` or `execution-callback`), `secret`, the serving `source` (`sts` or `secrets-store`) and `reason` (`missing` or `invalid`).

## Authentication

### Webhook Ingestion (No Auth)

The `/inbound/*` routes accept webhooks from external services without authentication. These endpoints are designed to be publicly accessible so that services like GitHub, Stripe, etc. can send webhooks.

### CRUD API (Internal API Key)

The `/api/*` routes use internal API key authentication for backend-to-backend calls:

- Requests must include `X-Internal-API-Key: <secret>` header
- The secret is validated against `INTERNAL_API_SECRET` from the source that `ENVIRONMENT` fixes
- This is designed for calls from the Kilo backend, not direct user access
- The backend is trusted to call the correct endpoints for the appropriate users/orgs

### Execution callback

`POST /api/callbacks/execution` (sent by Cloud Agent Next) needs the `x-webhook-namespace`, `x-webhook-trigger-id` and `x-webhook-request-id` headers and one credential. `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` (`src/util/callback-sts.ts`) selects which, from a closed set:

- `legacy-only` (default, also when unset or empty): only the receiver-issued `X-Callback-Token`, an HMAC of `CALLBACK_TOKEN_SECRET` bound to that one webhook request. No new header is read.
- `legacy-and-sts`: also an STS service token in `Authorization: Bearer` with audience `webhook-agent-ingest`, scope `webhook-agent-ingest:execution.callback`, environment `STS_ENVIRONMENT` and workload `cloud-agent-next`, together with the request's callback capability in `x-webhook-callback-capability`. A request without `Authorization` takes the legacy check.
- `sts-only`: only the STS token with the callback capability; the callback token secret is never read.
- `legacy-and-binding`: also the Cloud Agent Next service binding with exactly
  `props: { caller: 'cloud-agent-next' }` and the live per-request capability.
- `binding-only`: only that service binding with the live capability. The callback token secret is
  not read to authenticate the request.
- `disabled`: every callback is refused.

Any other value answers `500` to every callback. Under an STS mode, a request that carries both an STS token and `X-Callback-Token` is refused with `400`, and an STS refusal (`401` or `403` with a `Bearer` challenge) is final: it never falls back to the callback token. The scope is registered in `STS_SCOPE_REGISTRY` (`STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK`), so the receiver admits a valid token for it; STS mints one only once its policy grants the scope to `cloud-agent-next`.

An STS token names only the calling workload and the scope, so a valid one is bound to one webhook request by its callback capability (`src/util/callback-capability.ts`). For each new Cloud Agent dispatch the queue consumer generates 256 random bits and puts them in the callback target's `x-webhook-callback-capability` header beside `X-Callback-Token`, then calls `prepareSession`. A prepared session keeps the callback target it was prepared with: each `prepareSession` call creates a new session, and this Worker never updates a session's target. After `prepareSession` returns, one Durable Object statement (`TriggerDO.claimDispatch`) moves the request from `captured` to `inprogress` and stores that session id with only the capability's SHA-256 hash and an expiry (7 days). A duplicate delivery of the same request that loses this claim initiates nothing, so the stored session id and hash always belong to the one dispatch that is initiated. The losing session stays registered in Cloud Agent Next with no turn; this Worker does not delete it. From the moment a captured request enters the Cloud Agent path until its claim confirms, every failure write of that delivery, including those before `prepareSession`, fails the request only while it is still `captured` or holds that delivery's own claim (`TriggerDO.failUnclaimedRequest`). After the STS token passes, the callback must present the live value for the exact namespace, trigger and request it names, else `403` without a challenge. The capability alone never admits a callback, and it never appears in a URL or a log line. Only expiry ends a capability; a terminal request status does not, and a late callback for a finished request is answered as already completed without changing it, as a late legacy callback is. The callback must still name the Cloud Agent session the request recorded (`403` otherwise). STS and capability refusals log the rule and, for a capability refusal, the request identity; never a header, token, capability or hash.

Rollout has two stages, each its own change. This revision is Stage A: it adds STS acceptance beside the callback token and keeps every legacy read. No config sets either switch yet.

Stage A order, one step at a time:

1. Deploy this receiver revision. `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` stays unset (`legacy-only`).
2. Set the receiver to `legacy-and-sts` and confirm the serving version reports it.
3. Only then may Cloud Agent Next set `CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST` to `sts`, and only after every gate below holds; it is not a timed window:
   1. Every request dispatched before this receiver issued capabilities has settled. Such a request has no stored capability, so its callback can complete only with `X-Callback-Token`. Count it settled only when its row is `success` or `failed`, no `webhook-delivery` message or retry for it is still queued, and Cloud Agent Next has no callback delivery or redelivery for it still pending. Neither the 7-day expiry nor any assumed execution length proves this; check the rows and queues themselves. A request still in progress after its capability expired is in the same position and must also settle first.
   2. Before the switch, an isolated proof, not production traffic: the sender's `sts` path from the Cloud Agent Next revision to be switched sends a callback to an isolated instance of this receiver's revision. The callback target uses the exact origin the sender's route table names for this edge (`https://hooks.kilosessions.ai`), resolved to the isolated instance, because the sender sends an STS token to no other origin. The token comes from an STS instance that the isolated receiver trusts, for workload `cloud-agent-next`, audience `webhook-agent-ingest` and the exact scope. The callback is accepted with `200`, completes the request, and arrives with the stored `x-webhook-callback-capability` header unchanged and without `X-Callback-Token`.
   3. The receiver revision that is serving includes the registered scope (`STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK`), and the policy STS serves grants `webhook-agent-ingest:execution.callback` to `cloud-agent-next` only. The grant is not in place yet.

After the sender switch, Stage A holds only when all of these are recorded for the exact serving versions of both Workers (the receiver's and Cloud Agent Next's version ids), compared with a baseline window taken just before the sender switch while the same receiver version was serving:

1. A production STS callback from `cloud-agent-next` was answered `200` by the serving receiver, and the request it names moved from `inprogress` to the expected `success` or `failed` (its row read back after the callback). The evidence is organic traffic, or a synthetic webhook request on a trigger we own whose use for this check was approved beforehand. Acceptance counters with `auth=sts`, or the absence of capability refusals, do not count on their own: they do not show that a request completed.
2. For this route and sender, over a stated UTC window with traffic: receiver acceptances with `auth=sts` and verified caller `cloud-agent-next`, legacy acceptances, and sender credential misses (`Callback delivery has no credential` on the serving Cloud Agent Next version) are counted with the query used. Credential misses are zero. A window without traffic, with unknown attribution or with missing telemetry is unmeasured, not a pass.

Any STS refusal, capability refusal, credential miss, or STS callback that does not settle its request means rolling back Stage A: set the sender back to `legacy` (or unset it) first, while the receiver still accepts both; then, only if needed and only after no STS callback delivery or redelivery is still pending, redeploy the receiver with `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` unset.

Stage B is a separate change and is not part of this revision. It moves the receiver to `sts-only` and stops dispatch from reading `CALLBACK_TOKEN_SECRET` and adding `X-Callback-Token`, so new targets carry only the capability. Before it starts, Stage A must hold, no legacy callback may have been accepted for a full measured window with traffic, and a lifetime and drain proof must show how long a capability-only target can stay in flight and how its draining is observed. Rollback from Stage B keeps one working credential on every target, in this order: first the receiver back to `legacy-and-sts`; next dispatch back to adding `X-Callback-Token` for new targets; the sender stays on `sts` until every capability-only target has drained, checked as in gate 1; only then may the sender go back to `legacy`. If STS itself is down during that rollback, capability-only targets in flight have no working credential and their requests stay `inprogress`; Stage B accepts that risk explicitly.

For the service-binding rollout, use `legacy-and-binding` then
`CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST=binding`; this is an alternative to the STS rollout, not
a way to switch directly from an active STS sender. The capability and settlement gates above still
apply: drain any target lacking a live capability, prove isolated settlement through the binding,
and verify a request really settles on the exact deployed versions. This change does not stop
dispatch from including the legacy token. Before turning off legacy acceptance, verify the full
legacy drain. To roll back, first restore `legacy-and-binding` if needed, then set the sender to
`legacy` and verify settlement, with no binding delivery or retry still pending, before removing
binding acceptance or rolling either Worker back below this change. If dispatch ever stops including
the legacy token, restore it and drain capability-only targets before switching the sender back.

## Cloudflare Resources

The following resources are already configured:

### Queues

| Queue | Environment |
|---|---|
| `webhook-delivery` | Production |
| `webhook-delivery-dev` | Development |

### Service Bindings

| Binding | Target Worker | Environment |
|---|---|---|
| `CLOUD_AGENT` | `cloud-agent-next` | Production |
| `CLOUD_AGENT` | `cloud-agent-next-dev` | Development |

### KV Namespaces

KV namespaces are used to cache API tokens for webhook delivery. Each namespace needs to be created before deployment.

#### Creating KV Namespaces

**Production:**

```bash
cd cloudflare-webhook-agent-ingest
npx wrangler kv:namespace create "WEBHOOK_TOKEN_CACHE"
```

Copy the generated `id` and update `wrangler.jsonc` in the `kv_namespaces` section:

```json
"kv_namespaces": [
  {
    "binding": "WEBHOOK_TOKEN_CACHE",
    "id": "<your-production-kv-id>"
  }
]
```

**Development:**

```bash
cd cloudflare-webhook-agent-ingest
npx wrangler kv:namespace create "WEBHOOK_TOKEN_CACHE" --env dev
```

Copy the generated `id` and update `wrangler.jsonc` in the dev environment's `kv_namespaces` section:

```json
"kv_namespaces": [
  {
    "binding": "WEBHOOK_TOKEN_CACHE",
    "id": "<your-dev-kv-id>"
  }
]
```

| KV Namespace | Purpose | Environment |
|---|---|---|
| `WEBHOOK_TOKEN_CACHE` | Cache API tokens (30m TTL, 1h validity) | Production |
| `WEBHOOK_TOKEN_CACHE` | Cache API tokens (30m TTL, 1h validity) | Development |

## Queue Consumer

The worker includes a queue consumer that processes webhook delivery messages from `WEBHOOK_DELIVERY_QUEUE`. When a webhook is captured by TriggerDO, a message is enqueued containing the request ID and trigger location. The queue consumer:

1. Fetches the request data and trigger config from TriggerDO
2. Checks idempotency (only processes requests in `captured` status)
3. Gets or mints an API token (cached in KV for 30 minutes)
4. Renders the prompt from the trigger's template
5. Calls cloud-agent-next's `prepareSession` to create a session
6. Calls cloud-agent-next's `initiateFromKilocodeSessionV2` to start processing
7. Updates request status through the lifecycle

### Queue Configuration

| Setting | Value | Description |
|---|---|---|
| `max_batch_size` | 10 | Maximum messages per batch |
| `max_batch_timeout` | 30 | Seconds to wait before processing |
| `max_retries` | 3 | Maximum retry attempts before failing |
