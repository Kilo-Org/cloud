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

### Local Secrets Setup

```bash
cp .dev.vars.example .dev.vars
```

Set `INTERNAL_API_SECRET` in `.dev.vars` to your local KiloClaw shared secret.

Production sends KiloClaw platform calls with per-route STS bearer tokens (`src/platform-auth.ts`) and never reads `INTERNAL_API_SECRET`. `.dev.vars` sets `WORKER_ENV=development`, which makes local `wrangler dev` read the plain `INTERNAL_API_SECRET` from `.dev.vars` and send it as the legacy `x-internal-api-key` header by default, since no local STS mint runs. Set `KILOCLAW_PLATFORM_AUTH=sts` locally to mint a bearer token over the `STS` binding instead.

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

**Terminal 1** - Run kiloclaw worker locally:

```bash
cd services/kiloclaw && wrangler dev
```

**Terminal 2** - Run this worker locally (service binding auto-discovers local kiloclaw). It reads the `.dev.vars` from Local Secrets Setup, so it never reads an STS bundle. Pass no `--env`: the config declares no environments, so Wrangler refuses one.

```bash
cd services/gmail-push && wrangler dev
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
| `INTERNAL_API_SECRET` | Legacy shared secret sent as the `x-internal-api-key` header to KiloClaw platform routes in local dev only; production mints per-route STS bearer tokens over the `STS` binding and never reads it |

## Environment Variables

| Variable | Description |
|---|---|
| `OIDC_AUDIENCE_BASE` | Base URL for per-user OIDC audience claim validation |
| `WORKER_ENV` | `production` (the deployed Worker) pins STS bearer senders and serves every secret read from the STS bundle, never the Secrets Store, and logs `gmail_push_secret_source_read` once per isolate on the first non-empty value; `development` (local `.dev.vars`) reads the plain `INTERNAL_API_SECRET` value from `.dev.vars`; any other value refuses every read |

## Service Bindings

| Binding | Target Worker | Environment |
|---|---|---|
| `KILOCLAW` | `kiloclaw` | Production |
