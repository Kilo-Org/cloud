# Model Eval Ingest Worker

Cloudflare Worker that pulls promoted eval aggregates from the kilo-bench dashboard WorkerEntrypoint, stores append-only cloud audit rows, and recomputes public `model_stats.benchmarks.kiloBench` caches.

## Architecture

- Scheduled Worker syncs promotions from the kilo-bench dashboard Service Binding.
- Admin-triggered syncs call `POST /internal/sync` over HTTP from `apps/web`.
- The HTTP admin path requires an STS service token from the Web workload; the Worker-to-bench hop uses only the Service Binding.
- Promotion rows are idempotent by `bench_eval_name`.

## Local Development

### 1. Start kilo-bench dashboard locally

The Service Binding target must be running from the sibling `../kilo-bench` checkout with its `dev` Wrangler environment name.

```bash
cd ../kilo-bench/dashboard
pnpm build
pnpm db:migrate:local
pnpm dev
```

The dashboard Worker serves `http://localhost:8811` and exposes the `Dashboard` WorkerEntrypoint used by this service.

### 2. Start model-eval-ingest locally

```bash
cd services/model-eval-ingest
pnpm dev
```

Wrangler serves the Worker at `http://localhost:8798` by default.

## Manual Verification

### Health check

```bash
curl http://localhost:8798/health
```

The local Worker does not enable HTTP admin sync without an STS issuer and service
token configuration. In a configured deployment, use **Sync now** or **Repull**
from the Model Eval Ingest admin page.

## Deployment Configuration

- `STS_ENVIRONMENT` and `STS_RESOURCE_ORIGIN` identify the Worker and issuer for HTTP admin sync. Only tokens scoped to `model-eval-ingest:internal.call` from the Web workload are accepted.
- Web's `MODEL_EVAL_INGEST_URL` points to the deployed Worker URL.
- Cloudflare Service Binding `BENCH_DASHBOARD` targets the kilo-bench dashboard WorkerEntrypoint.

The scheduled sync uses the Service Binding without an HTTP credential.
