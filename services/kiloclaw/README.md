# KiloClaw

Multi-tenant OpenClaw runtimes, orchestrated by a Cloudflare Worker.

## Architecture

```
Browser → CF Worker (claw.kilo.ai)
            │ JWT auth, derive userId → look up flyMachineId from DO
            │ add fly-force-instance-id header
            ↓
         Fly Proxy ({FLY_APP_NAME}.fly.dev, TLS)
            │ routes to pinned machine
            ↓
         Fly Machine (openclaw gateway on port 18789)
            │ Fly Volume mounted at /root (persistent storage)
```

Each authenticated user gets a dedicated provider-backed runtime running an OpenClaw gateway. In production today that runtime is a Fly Machine. In local development, `docker-local` can provision Docker containers on the developer machine. The CF Worker handles auth, config management, and proxies HTTP/WebSocket traffic to each user's runtime.

## The Durable Object as Coordination Atom

The **KiloClawInstance Durable Object** is the coordination primitive for each user's instance. Every mutation (provision, start, stop, destroy) and every state read (status, config, machine ID) is serialized through a single DO, keyed by `userId`.

This gives us:

- **Single-writer semantics** — No two concurrent requests can race to create a machine or double-destroy a volume. The DO's single-threaded execution model prevents it.
- **Authoritative state** — The DO is the source of truth for `flyMachineId`, `flyVolumeId`, status, pending-destroy IDs, and health check counters. Fly is the source of truth for whether the machine is actually running, but the DO decides what the system should do about it.
- **Self-healing via alarm** — The reconciliation loop is co-located with the state it repairs. There is no external cron or central reconciler — each DO independently detects and fixes drift for its own instance.
- **Proxy routing** — The catch-all in `index.ts` resolves `flyMachineId` from the DO before forwarding to Fly Proxy. The DO is the routing index.

State that lives outside the DO:

| Location | Role | Authority |
|---|---|---|
| **Postgres** | Registry + config backup | Next.js is sole writer; worker reads only for restore |
| **Fly metadata** | Recovery index | Written at machine creation; queried only when DO state is lost |
| **Fly itself** | Actual compute + volume resources | Ground truth for machine/volume existence and state |

All three are fallback/recovery paths. The DO is the atom.

## Reconciliation

The alarm loop runs for all live instances (provisioned, running, stopped, destroying) and fixes drift between DO state and Fly reality:

- **Destroying**: Only retries pending resource deletions. Never recreates anything.
- **Missing volume**: Auto-creates a replacement (with data-loss warning log).
- **Missing machine (404)**: Clears stale ID, marks instance stopped.
- **Status mismatch**: Syncs DO status to match Fly machine state.
- **Wrong mount**: Repairs via stop → update config → start.
- **Lost DO state**: Recovers machine/volume IDs from Fly metadata tags.

Alarm cadence varies by status: 5 min (running), 1 min (destroying), 30 min (idle).

## Two-Phase Destroy

Destroy is failure-safe:

1. Persist `pendingDestroyMachineId` + `pendingDestroyVolumeId` + `status='destroying'`
2. Attempt Fly deletions (treat 404 as success)
3. Only `deleteAll()` when **both** IDs are confirmed cleared
4. If either fails, alarm retries cleanup

This prevents orphaning resources on transient Fly API errors.

## Contributing Integrations

Before adding an external service, OAuth flow, remote MCP server, credential, or agent skill, read [INTEGRATIONS.md](./INTEGRATIONS.md). It documents the supported credential architectures, lifecycle and security requirements, testing expectations, and partner contribution checklist.

## Commands

```bash
pnpm typecheck        # type checking via tsgo
pnpm lint             # oxlint
pnpm test             # vitest
pnpm format           # oxfmt
pnpm start            # wrangler dev
```

## Docker-Local Provider (Default)

`docker-local` is the default provider for local development. It lets `wrangler dev` provision KiloClaw instances as Docker containers on your machine — no Fly.io access required. It uses the same controller image and injects the same runtime env vars as Fly, but routes through a host port instead of the Fly proxy.

1. Expose the local Docker socket over loopback for Wrangler:

   ```bash
   socat TCP-LISTEN:23750,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/var/run/docker.sock
   ```

2. Build the local KiloClaw runtime image from this directory:

   ```bash
   cd services/kiloclaw
   ./scripts/build-local-image.sh
   ```

   The script reads `DOCKER_LOCAL_IMAGE` from `.dev.vars` when present and defaults to `kiloclaw:local`. To build against a local OpenClaw package tarball, place `openclaw-*.tgz` under `services/kiloclaw/openclaw-build/` and run:

   ```bash
   ./scripts/build-local-image.sh --local
   ```

3. Copy `.dev.vars.example` to `.dev.vars` and fill in the values by hand. The default configuration already sets `KILOCLAW_DEFAULT_PROVIDER=docker-local` with the correct Docker settings:

   ```bash
   WORKER_ENV=development
   KILOCLAW_DEFAULT_PROVIDER=docker-local
   DOCKER_LOCAL_API_BASE=http://127.0.0.1:23750
   DOCKER_LOCAL_IMAGE=kiloclaw:local
   DOCKER_LOCAL_PORT_RANGE=45000-45999
   ```

   `DOCKER_LOCAL_API_BASE` should be an origin only, without a Docker API version path such as `/v1.44`.

4. Start KiloClaw locally:

   ```bash
   pnpm start
   ```

   New provisions without an explicit provider use `KILOCLAW_DEFAULT_PROVIDER`. You can also pass `provider: "fly"` to the platform provision endpoint if you need Fly for a specific test.

To run the full local stack over stable Cloudflare Tunnel hostnames, set
`TUNNEL_CONFIG`, `TUNNEL_APP_HOSTNAME`, `TUNNEL_KILOCLAW_HOSTNAME`, and
optionally `TUNNEL_KILOCHAT_HOSTNAME` in `services/kiloclaw/scripts/.dev-start.conf`
or `~/.config/kiloclaw/dev-start.conf`, then run `pnpm dev:start kiloclaw`. See
`DEVELOPMENT.md` for the ingress example and generated env vars.

Rebuild the image after controller or Dockerfile changes, then restart or redeploy the instance so the container is recreated with the new image/env/config. A plain `start` leaves an already-running docker-local container intact.

## Fly Provider

To use Fly.io instead of docker-local (requires access to the `kilo-dev` org on Fly.io):

1. Set `KILOCLAW_DEFAULT_PROVIDER=fly` in `services/kiloclaw/.dev.vars`
2. Create `FLY_API_TOKEN` with `fly tokens create org kilo-dev` and set it in `services/kiloclaw/.dev.vars`
3. Push a dev image with `./scripts/push-dev.sh` (or ask a team member for `FLY_IMAGE_TAG` / `FLY_IMAGE_DIGEST` values)

## Environment

See `.dev.vars.example` for required environment variables. Key ones:

- `KILOCLAW_DEFAULT_PROVIDER` — Local default provider (`docker-local` or `fly`; default: `docker-local`)
- `FLY_API_TOKEN` — Bearer token for Fly Machines API (only needed when using the `fly` provider)
- `FLY_APP_NAME` — Fly App hosting all user machines (only needed when using the `fly` provider)
- `FLY_REGION` — Default region (comma-separated priority list, e.g., `us,eu`)
- `DOCKER_LOCAL_API_BASE` — Loopback Docker HTTP bridge for `docker-local`
- `DOCKER_LOCAL_IMAGE` — Local image tag used by `docker-local`
- `NEXTAUTH_SECRET` — JWT verification (shared with Next.js)
- `GATEWAY_TOKEN_SECRET` — Per-user gateway token HMAC secret

See [AGENTS.md](./AGENTS.md) for the full architecture map, file structure, and development guidelines.

## Worker secrets

KiloClaw reads its provider credentials (`FLY_API_TOKEN`, `NF_API_TOKEN`, `NF_EDGE_HEADER_VALUE`,
and the Google Workspace OAuth pair) from its own deployed Worker secrets, and Cloudflare Workers
Secret Sync keeps the values current. Production user-secret decryption uses the `KMS_GCP`
federated GCP credential binding (`kiloclaw-env` Cloud KMS key); `AGENT_ENV_VARS_PRIVATE_KEY` is
local-dev only. It also binds the STS
`SecretsBroker` (`services/sts/policy/kiloclaw.yaml`), but only to mint its web internal scopes
(`web:kiloclaw.instance-ready.write`, `web:kiloclaw.scheduled-actions.write`): that policy grants
no secrets (`secrets: []`), so provider credentials and plain secret copies are unchanged. Tenant
credentials and developer bindings are never part of that set.
