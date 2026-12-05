# Cloudflare Code Review Worker

HTTP API worker that uses Durable Objects to dispatch and track Code Review sessions on Cloud Agent Next. Next.js owns queueing and per-owner concurrency.

## Flow

1. Next.js stores a pending review and reserves an available owner slot.
2. Next.js sends `POST /review` with the prepared session input.
3. The review Durable Object prepares a Cloud Agent Next session and initiates execution.
4. Follow-up reviews continue a healthy previous session; unhealthy or unavailable sessions fall back to a fresh session.
5. Cloud Agent Next delivers terminal status through the configured callback target.
6. The worker supports cancellation and one fresh-session retry for classified infrastructure failures.

## Configuration

Copy `.dev.vars.example` to `.dev.vars` for local development. Required values are:

- `API_URL`: Next.js backend URL used for status callbacks.
- `INTERNAL_API_SECRET`: Shared secret for internal Cloud Agent Next procedures; non-production
  only, because production pins the caller to `sts`.
- `CALLBACK_TOKEN_SECRET`: HMAC secret used to derive callback tokens.
- `BACKEND_AUTH_TOKEN`: Token authenticating Next.js requests to this worker.
- `CLOUD_AGENT_NEXT_URL`: Cloud Agent Next service URL.

Production secrets are set with `wrangler secret put`; public URLs are configured in `wrangler.jsonc`.
Production always reads its runtime secrets from the bundle over the `STS` SecretsBroker binding and
never falls back to the legacy bindings. Outside production, `SECRETS_SOURCE` selects the source:
`secrets-store` (the bindings above) or `sts` (the bundle); an absent value means `secrets-store`,
and any other value refuses every read.

### Cloud Agent Next caller credential

The confirmed production deployment (`ENVIRONMENT=production`) is pinned to `sts` whatever the
switch says, so it never sends the shared key or a native binding. Only a non-production
deployment reads `CLOUD_AGENT_NEXT_CALLER_AUTH`:

Unset, empty or `legacy` for `CLOUD_AGENT_NEXT_CALLER_AUTH` preserves the URL transport and
shared-key header. `binding` uses `CLOUD_AGENT_NEXT` with this Worker's logical caller name
and omits only the shared key; the customer bearer and balance-bypass flag stay unchanged.
Cloud Agent Next checks native props before customer JWT lookup on `prepareSession`,
`updateSession`, and skip requests on `initiateFromKilocodeSessionV2` and `sendMessageV2`.
The binding does not authorize other internal procedures or `/internal/*` routes.

`sts` keeps the URL transport and sends the scoped service token for each call over the `STS`
binding instead: `cloud-agent-next:session.prepare` for `prepareSession`,
`cloud-agent-next:session.update` for `updateSession`, and
`cloud-agent-next:balance.bypass` in `x-kilo-balance-bypass-authorization` wherever the skip
flag is set (a skipped `prepareSession` needs both tokens; the authority preflight requires the
bypass workload to match the action's). The customer bearer and skip flag stay unchanged, and a
failed mint sends nothing. `services/sts/policy/kilo-code-review-worker.yaml` grants the three
scopes to this workload.

Prefer `sts` over `binding`: the binding's props travel in this Worker's own deployment, so a
callee rollout can leave a window where they are not delivered, and the callee then refuses
every call with `Invalid or missing internal API key`. The STS token travels in the request, so
neither Worker's rollout affects it. `binding` and `legacy` remain only as non-production
rollback arms; `binding` needs the receiver's `INTERNAL_API_CALLER_ACCEPT` set to
`legacy-and-binding`, and `sts` needs `INTERNAL_CREDENTIAL_ACCEPT` to admit STS (production is
`legacy-and-sts`). Keep the shared-key path while web, webhook ingestion, or security analysis
still uses it.

### Production secret rollback

Use the [pinned Worker deployment workflow](../../.github/workflows/worker-version-deploy.yml)
with `kilo-code-review-worker` version `f391521e-7097-4762-8c7b-7a1eaaf81c17`. This version uses
the canonical STS names for its runtime reads. Do not redeploy the
pre-cutover version `1cefbaac-65db-48f8-b5c1-bf4b816644e9` or any version that still reads the
old STS names. This replaces the rollback allowance in the [pregrant](https://github.com/Kilo-Org/cloud/pull/13281)
and [cutover](https://github.com/Kilo-Org/cloud/pull/13285).
Outside production, the `secrets-store` selector still reads the original Worker bindings;
those bindings are not the retired STS grants. The shipped policy no longer grants
`INTERNAL_API_SECRET`: a rollback to a version that reads the shared key in production must
restore that grant in `services/sts/policy/kilo-code-review-worker.yaml` and deploy it first,
because production reads every secret over STS and the plain binding does not serve it there.

### Status writes (`CODE_REVIEW_STATUS_CALLBACK_AUTH`)

The review Durable Object writes `running` and failure status to the web app's
`POST /api/internal/code-review-status/{reviewId}` itself. Its credential is
`CODE_REVIEW_STATUS_CALLBACK_AUTH` (`src/status-callback-auth.ts`):

- absent, empty or `legacy`: the `X-Callback-Token` derived from `CALLBACK_TOKEN_SECRET`, as before;
- `sts`: a `web:code-review.status-callback` STS bearer minted over the `STS` binding
  (`props.caller` `kilo-code-review-worker`) and the private review-attempt proof.
  The request never follows redirects or falls back to the legacy credential.

Deploy the Web dual receiver and this Worker before enabling either sender. Cloud Agent Next has
its own `CALLBACK_SENDER_AUTH_CODE_REVIEW` switch; do not enable it until callbacks registered
before the attempt proof was introduced have drained. The status sender uses
`CODE_REVIEW_STATUS_CALLBACK_AUTH`. Both selectors stay unset by default. Restore dual on the
receiver before returning a sender to legacy.

### Review route credentials

Web calls the review routes with an STS service token in `Authorization: Bearer`
(`CODE_REVIEW_WORKER_SENDER_AUTH=sts`, `src/backend-auth.ts`). The shared `BACKEND_AUTH_TOKEN`
bearer is no longer accepted on the review routes; `/health` and unmatched paths keep it.

The STS token must carry audience `code-review`, the scope of its route and the `web` workload,
from the issuer of `STS_ENVIRONMENT` (`production`, or `development` for `wrangler dev`; there is
no staging deployment):

| Route | Scope |
|---|---|
| `POST /review` | `code-review:review.dispatch` |
| `GET /reviews/:reviewId/status` | `code-review:review.status-read` |
| `POST /reviews/:reviewId/cancel` | `code-review:review.cancel` |
| `POST /reviews/:reviewId/retry-fresh` | `code-review:review.retry-fresh` |

`GET /.well-known/oauth-protected-resource` serves the RFC 9728 document that every STS challenge
names. Admissions are counted in `kilo_internal_auth` lines (`@kilocode/worker-utils`, aggregated
per minute; the first admission of a bucket is written at once) under route `review`, as before,
with `auth` `sts` and `caller`, which for `sts` is the verified workload; a refusal logs
`code_review_backend_sts_refused` with the route name, status and rule. Neither carries a
credential.

## Development

```bash
pnpm --filter kilo-code-review-worker dev
pnpm --filter kilo-code-review-worker test
pnpm --filter kilo-code-review-worker typecheck
pnpm --filter kilo-code-review-worker lint
```

## Request

`POST /review` accepts:

```typescript
{
  reviewId: string;
  attemptId?: string;
  authToken: string;
  owner: {
    type: 'user' | 'org';
    id: string;
    userId: string;
  };
  sessionInput: {
    githubRepo?: string;
    gitUrl?: string;
    prompt: string;
    mode: 'code';
    model: string;
    upstreamBranch: string;
  };
  previousCloudAgentSessionId?: string;
}
```

The worker returns `202 Accepted` after durable state is created. Execution continues through the Durable Object and Cloud Agent Next callbacks.
