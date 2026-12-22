# Gmail Push - Cloudflare Worker

Receives Gmail push notifications from Google Cloud Pub/Sub and forwards them to the user's kiloclaw bot controller, waking the bot's main session when new emails arrive.

## Architecture

```
Gmail API → Pub/Sub topic → Push subscription → this worker (OIDC validation)
  → Cloudflare Queue (gmail-push-notifications)
  → consumer: service binding → kiloclaw DO (status + gateway token lookup)
  → fly-force-instance-id → controller /_kilo/gmail-pubsub
  → gog gmail watch serve (localhost:3002)
```

## Authentication

Push requests are authenticated via **Google OIDC JWT** (mandatory). The Pub/Sub subscription is configured with `--push-auth-service-account` and `--push-auth-token-audience`, so Google signs every push request with a JWT. The worker validates the token against Google's JWKS, checking issuer, audience, email claim, and email_verified.

## API Endpoints

| Endpoint | Method | Auth | Description |
|---|---|---|---|
| `/health` | GET | None | Health check |
| `/push/user/:userId` | POST | OIDC JWT | Receive Pub/Sub push |

## Development

### Local Auth Setup

Every KiloClaw platform call mints a per-route STS bearer token over the `STS` binding (`src/platform-auth.ts`) and never reads `INTERNAL_API_SECRET` or sends `x-internal-api-key`. `pnpm dev` runs `dev/local/auth/worker.ts`, which wires the `sts-local` binding and injects `STS_BROKER_CALLER_HMAC_KEY`, `STS_ENVIRONMENT`, `STS_ISSUER`, and `STS_RESOURCE_ORIGIN` automatically.

### Running Tests

```bash
pnpm test
```

### Linting & Type Checking

```bash
pnpm lint
pnpm typecheck
```

### Local E2E Testing

Requires: kiloclaw worker running locally, a provisioned bot on Fly with the gmail-push controller image, and a Cloudflare Tunnel for public ingress.

**Terminal 1** - Run the local STS broker (`local-auth`) and kiloclaw worker locally:

```bash
pnpm dev:start local-auth kiloclaw
```

**Terminal 2** - Run this worker locally via `dev/local/auth/worker.ts` (auto-wires `sts-local`, local broker caller proof, and service bindings to local kiloclaw):

```bash
cd services/gmail-push && pnpm dev
```

**Terminal 3** - Expose via CF tunnel:

```bash
cloudflared tunnel --url http://localhost:8806
```

**Push the controller image** (needed for the Fly machine to have the gmail-push route):

```bash
cd services/kiloclaw && ./scripts/push-dev.sh kiloclaw-machines-dev
```

**Connect Google account** with Pub/Sub setup, passing the tunnel URL to the setup container:

```bash
--gmail-push-worker-url=https://<tunnel-hostname>.trycloudflare.com
```

Then enable notifications in the Settings UI and send an email to the connected Gmail account.

### Smoke Testing

The push route requires a valid Google OIDC JWT, so you can't curl it directly without Pub/Sub. To test the worker logic in isolation, run the unit tests:

```bash
pnpm test
```

For a full E2E smoke test, use the Local E2E Testing flow above — send an email to the connected Gmail account and watch the worker logs for `[gmail-push]` entries.

### Tunnel URL changes

If you restart `cloudflared`, rerun the setup container with the new tunnel URL.

## Deployment

Production only: `deploy-workers.yml` runs `wrangler deploy` and deploys `cloudflare-gmail-push`. `wrangler.jsonc` declares an empty `env`, so there is no other Worker and any `--env` fails.

## Secrets

| Secret | Description |
|---|---|
| `STS_BROKER_CALLER_HMAC_KEY` | Broker caller proof key used when minting per-route STS bearer tokens over the `STS` binding |

## Environment Variables

| Variable | Description |
|---|---|
| `OIDC_AUDIENCE_BASE` | Base URL for per-user OIDC audience claim validation |
| `WORKER_ENV` | `production` (the deployed Worker) or `development` (local dev); sets the STS broker proof environment and fails closed on any other value |

## Service Bindings

| Binding | Target Worker | Environment |
|---|---|---|
| `KILOCLAW` | `kiloclaw` | Production |
