# Latency Ingest Worker

Cloudflare Worker that ingests client-observed request latency from the mobile app. The app
measures `ttfbMs` (time to response headers) and `totalMs` (body read) per tRPC call, batches the
samples, and POSTs them here. The Worker emits one structured log line per sample plus one
per-request duration line, and Cloudflare logpush ships those lines to Axiom, where the samples
join the server's `trpc_timing` rows by `requestId`.

## Endpoints

- `POST /v1/latency` — accepts a batch of latency samples.
- `GET /health` — liveness probe.

Every other method/path combination is `404`.

### `POST /v1/latency`

Headers:

| Header | Required | Purpose |
|---|---|---|
| `authorization: Bearer <token>` | yes | Verified before any telemetry is read: a UTS session access token (audience `latency-ingest`, scope `latency-ingest:telemetry.write`) against the revocation feed, or a legacy Kilo JWT against the account signing secret. Never logged or stored, and never the rate-limit key. |
| `x-kilo-app-version` | yes | Must match `/^\d+(\.\d+)*$/`, be at most 32 characters, and be at least `MIN_APP_VERSION`. |
| `x-kilo-app-platform` | no | `ios` or `android`; any other or absent value is logged as `unknown`. |
| `cf-connecting-ip` | set by the edge | The trusted rate-limit identity. Cloudflare overwrites any caller value. |

Body (strict schema):

```json
{
  "samples": [
    {
      "requestId": "http-call-id",
      "procedures": ["user.getMe"],
      "ttfbMs": 12,
      "totalMs": 34,
      "status": 200,
      "ok": true
    }
  ]
}
```

Responses:

| Status | Meaning |
|---|---|
| `204` | Accepted. An empty batch (`{"samples":[]}`) is also accepted with no log lines. |
| `400` | Unparseable JSON or a schema mismatch (unknown keys included). |
| `401` | Missing or non-bearer `authorization`, or credentials that failed verification (invalid token, wrong UTS scope, or incomplete UTS configuration). |
| `403` | Missing, malformed, longer than 32 characters, or below-minimum `x-kilo-app-version`. |
| `413` | Body over 64 KiB (enforced while reading, so an oversized chunked body is never buffered), or more than 50 samples in the batch. |
| `429` | The rate limiter rejected the client (120 requests / 60 s per Cloudflare edge client IP). |
| `503` | Verification could not run: the UTS revocation feed is unavailable, or the account signing secret is unavailable or empty. The client may retry. |

Each accepted sample logs one line:

```json
{
  "type": "client_latency",
  "client": "mobile",
  "requestId": "http-call-id",
  "procedures": ["user.getMe"],
  "batchSize": 1,
  "ttfbMs": 12,
  "totalMs": 34,
  "status": 200,
  "ok": true
}
```

The line carries no `userId` and no bearer/session value. The client dimensions
are logged once per request, on the line below.

Every request also logs exactly one duration line, so a Worker 504 on this route
is attributable:

```json
{
  "route": "/v1/latency",
  "method": "POST",
  "status": 204,
  "durationMs": 3,
  "outcome": "ok",
  "platform": "ios",
  "version": "1.0.12"
}
```

`route` is the served route or the fixed value `unmatched`, never the requested
pathname or query string. `platform` is a fixed value (`ios`, `android`, or
`unknown`) and `version` has passed the version check; both are `null` on a
request that failed it.

## Local Development

From the repository root:

```bash
pnpm install
pnpm --filter cloudflare-latency-ingest dev
```

Wrangler serves the Worker at `http://localhost:8816`. The rate-limit binding works locally, so
the limits above apply in dev too. A local request carries no `cf-connecting-ip`, so every caller
there shares the one `client:unknown` bucket.

Smoke test with a valid locally signed legacy Kilo JWT (audience `kilo-api`, signed with the same
`NEXTAUTH_SECRET`; for example mint one with `signKiloToken` from
`@kilocode/worker-utils/kilo-token`) or a local UTS token:

```bash
TOKEN='<valid local token>'
curl -i -X POST http://localhost:8816/v1/latency \
  -H "authorization: Bearer $TOKEN" \
  -H 'x-kilo-app-version: 1.0.12' \
  -H 'x-kilo-app-platform: ios' \
  -H 'content-type: application/json' \
  -d '{"samples":[{"requestId":"r1","procedures":["user.getMe"],"ttfbMs":12,"totalMs":34,"status":200,"ok":true}]}'
```

```bash
curl http://localhost:8816/health
```

Local development reads `NEXTAUTH_SECRET` from `.dev.vars` as a plain string (see
`.dev.vars.example`), and binds `UTS_FEED` to the `uts-feed-local` `FeedReader` service
(`props.caller` `latency-ingest-local`). The deployed Worker reads the secret from the STS bundle
and binds `UTS_FEED` to `uts-feed`.

## Deployment Configuration

- Custom domain route `latency.kiloapps.io` (zone `kiloapps.io`).
- Rate-limit binding `LATENCY_RATE_LIMITER` (namespace `1004`, 120 requests / 60 s per key).
  The key is the Cloudflare edge client IP (`cf-connecting-ip`). The limiter runs before any
  credential, revocation-feed, or secret read, so an unauthenticated flood costs one limiter call
  and no verifier work.
- `MIN_APP_VERSION` var — bump it when a release must be retired.
- `UTS_FEED` service binding to the `uts-feed` `FeedReader` entrypoint (`props.caller`
  `latency-ingest`) for UTS access-token revocation checks.
- `NEXTAUTH_SECRET` is read over the `STS` `SecretsBroker` service binding from Infisical
  `/shared`; `services/sts/policy/latency-ingest.yaml` grants it.
- `observability.enabled` and `logpush: true` so the structured lines reach Axiom.

Tests and typecheck:

```bash
pnpm --filter cloudflare-latency-ingest test
pnpm --filter cloudflare-latency-ingest typecheck
```
