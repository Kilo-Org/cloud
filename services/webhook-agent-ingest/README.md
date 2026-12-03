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
| `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` | Credentials the execution callback accepts; see [Execution callback](#execution-callback). The production config sets `legacy-and-sts`; the legacy request-bound callback token stays admitted |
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

`POST /api/callbacks/execution` (sent by Cloud Agent Next) needs the `x-webhook-namespace`, `x-webhook-trigger-id` and `x-webhook-request-id` headers. `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` (`src/util/callback-sts.ts`) selects how calls authenticate:

- `legacy-only` (default, also when unset or empty): only the receiver-issued `X-Callback-Token`, an HMAC of `CALLBACK_TOKEN_SECRET` bound to that one webhook request. No new header is read.
- `legacy-and-sts`: also an STS service token in `Authorization: Bearer` with audience `webhook-agent-ingest`, scope `webhook-agent-ingest:execution.callback`, environment `STS_ENVIRONMENT` and workload `cloud-agent-next`, plus the live per-request `X-Webhook-Callback-Capability`. A request without `Authorization` takes the legacy check.
- `sts-only`: only the STS token plus the live capability; the callback token secret is never read to authenticate the request.
- `legacy-and-binding`: also the Cloud Agent Next service binding with exactly
  `props: { caller: 'cloud-agent-next' }` and the live per-request capability.
- `binding-only`: only that service binding with the live capability. The callback token secret is
  not read to authenticate the request.
- `disabled`: every callback is refused.

Any other value answers `500` to every callback. Under an STS mode, a request that carries both an STS token and `X-Callback-Token` is refused with `400`, and an STS refusal (`401` or `403` with a `Bearer` challenge) is final: it never falls back to the callback token. The scope is registered in `STS_SCOPE_REGISTRY` (`STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK`), so the receiver admits a valid token for it; STS mints one only once its policy grants the scope to `cloud-agent-next`.

Every authenticated callback can update only the named request while it is `inprogress` and its claimed session ID matches the callback. STS and binding delivery also require the live per-request capability; only its hash and expiry are stored on the request row. New dispatches persist the capability, its expiry, and the scoped legacy HMAC in the callback target.

Enable `CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST=sts` only with the capability-checking dual receiver deployed. When saving a callback job, the sender selects STS for targets with an unexpired capability and omits the HMAC on delivery. Targets without a live capability (including older targets that lack expiry metadata) use only their stored legacy HMAC. The job keeps that choice through retries, even if its capability expires. Verify both delivery paths in isolation before enabling the sender.

After the sender switch, record the following for the exact serving versions of both Workers, compared with a baseline window taken just before the sender switch while the same receiver version was serving:

1. A production STS callback from `cloud-agent-next` was answered `200` by the serving receiver, and the request it names moved from `inprogress` to the expected `success` or `failed` (its row read back after the callback). The evidence is organic traffic, or a synthetic webhook request on a trigger we own whose use for this check was approved beforehand. Acceptance counters alone do not show that a request completed.
2. For this route and sender, over a stated UTC window with traffic: count receiver acceptances with `auth=sts` and verified caller `cloud-agent-next`, compatibility send attempts (`webhook_execution_callback_legacy_send`, one event per attempt without identifiers), and sender credential misses (`Callback delivery has no credential` on the serving Cloud Agent Next version). Credential misses are zero. A window without traffic, with unknown attribution or with missing telemetry is unmeasured, not a pass.

If an STS callback is refused, has no credential, or does not settle its request, set the sender selector to `legacy` (or unset it) to stop creating new STS jobs. Already-pinned jobs still use STS on retry; they never fall back to HMAC. Keep the receiver in `legacy-and-sts` while those jobs are pending.

During an STS outage, restore STS before the queue retry budget is exhausted. Pending jobs retry with STS and can settle if their capability is still live. In the Cloud Agent Worker logs, `Callback delivery has no credential` indicates a credential failure, `Callback queue message scheduled for retry` indicates another attempt is queued, and `Callback delivery failed permanently` indicates delivery has stopped. There is no automatic redrive after exhaustion. Only remove STS receiver acceptance if needed, after all STS jobs and redeliveries have drained. This change does not stop issuing the legacy HMAC or authorize retiring legacy acceptance.

Keep dual acceptance during compatibility. Consider removing compatibility only after seven days of observed traffic with no legacy sends. Switch the receiver to `sts-only` only after all sender versions that can deliver with the legacy credential have stopped serving, their pending callbacks and retries have drained, and an observed window with successful STS settlements has no legacy acceptances. If reverting a strict receiver and sender, restore `legacy-and-sts` on the receiver before reverting the sender.

An unread claim can resume through native queue redelivery; if the native retry budget is exhausted, there is no automatic redrive.

For the service-binding rollout, use `legacy-and-binding` then
`CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST=binding`; this is an alternative to the STS rollout, not
a way to switch directly from an active STS sender. Drain any target lacking a live capability,
prove isolated settlement through the binding, and verify a request really settles on the exact
deployed versions. Dispatch still includes the legacy token. Before turning off legacy acceptance, verify the full
legacy drain. To roll back, first restore `legacy-and-binding` if needed, then set the sender to
`legacy` and verify settlement, with no binding delivery or retry still pending, before removing
binding acceptance or rolling either Worker back below this change.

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
