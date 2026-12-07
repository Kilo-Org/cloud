# Model Eval Ingest Worker

Cloudflare Worker that pulls promoted eval aggregates from the kilo-bench dashboard WorkerEntrypoint, stores append-only cloud audit rows, and recomputes public `model_stats.benchmarks.kiloBench` caches.

## Architecture

- Scheduled Worker syncs promotions from the kilo-bench dashboard Service Binding.
- Admin-triggered syncs call `POST /internal/sync` over HTTP from `apps/web`.
- The HTTP admin path requires the Web app's scoped STS service token; the Worker-to-bench hop uses only the Service Binding.
- Promotion rows are idempotent by `bench_eval_name`.

## Local Development

### 1. Start the dashboard in the same Worker registry

From the cloud worktree root, start the sibling kilo-bench dashboard in its Wrangler `dev` environment. Give it this worktree's registry path so Model Eval can discover its `Dashboard` entrypoint:

```bash
export WRANGLER_REGISTRY_PATH="$PWD/.wrangler/dev-registry"
cd ../kilo-bench/dashboard
pnpm build
pnpm db:migrate:local
pnpm dev
```

The dashboard Worker serves `http://localhost:8811` and exposes the `Dashboard` WorkerEntrypoint used by this service.

### 2. Start the cloud dev stack

In another terminal, from the same cloud worktree root:

```bash
pnpm dev:start nextjs cloudflare-model-eval-ingest
```

The dev stack starts the local STS issuer and configures Web to mint a scoped token for Model Eval. The default Worker port is 8798; other worktrees may use offset ports.

## Manual Verification

### Health check

```bash
curl http://localhost:8798/health
```

Use the admin UI to exercise the scoped Web mint and the dashboard Service Binding together.

### Admin UI

Open:

```text
http://localhost:3000/admin/model-eval-ingest
```

Use `Sync now` for a full pull or `Repull` for a single named promotion already visible in the ingest history.

## Deployment Configuration

Deployments need:

- The Web app's provisioned STS workload and the Model Eval receiver's issuer/resource origin, configured for the same environment.
- Web's `MODEL_EVAL_INGEST_URL` pointing at the deployed Worker URL.
- Cloudflare Service Binding `BENCH_DASHBOARD` targeting the kilo-bench dashboard WorkerEntrypoint.
