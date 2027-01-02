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
- `CALLBACK_TOKEN_SECRET`: HMAC secret used to derive review-attempt proofs.
- `CLOUD_AGENT_NEXT_URL`: Cloud Agent Next service URL.

Provision production secrets in Infisical and deliver them through STS using the
`kilo-code-review-worker` policy in `services/sts/policy/kilo-code-review-worker.yaml`, not
`wrangler secret put`. Public URLs are configured in `wrangler.jsonc`.
Production always reads its runtime secrets from the bundle over the `STS` SecretsBroker binding and
never falls back to the legacy bindings. Outside production, `SECRETS_SOURCE` selects the source:
`secrets-store` (the bindings above) or `sts` (the bundle); an absent value means `secrets-store`,
and any other value refuses every read.

### Cloud Agent Next caller credential

Production sends route-scoped STS tokens to Cloud Agent Next over HTTP. Calls keep their customer bearer and balance skips carry a separate scoped bypass token. A failed mint sends nothing. Local development keeps the shared-key header.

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

### Status writes

Status writes carry a scoped STS bearer and the private review-attempt proof in every environment. Production sends them only to the canonical Web origins; local development also sends them to the loopback Web origin, with a token from the local STS. The Web receiver requires STS and the persisted attempt proof for either sender and never reads the legacy callback token. Writes do not follow redirects or fall back after an STS failure.

### Review route credentials

Web calls the review routes with an STS service token in `Authorization: Bearer`
(`src/backend-auth.ts`). The shared
`BACKEND_AUTH_TOKEN` bearer is retired: the Worker no longer holds it, `/health` is public and
unmatched paths answer 404.

The STS token must carry audience `code-review`, the scope of its route and the `web` workload,
from the issuer of `STS_ENVIRONMENT` (`production`, or `development` for `wrangler dev`):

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
`internal_receiver_sts_refused` with the receiver, route name, status and rule. Neither carries a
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
