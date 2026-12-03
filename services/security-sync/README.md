# cloudflare-security-sync

Cloudflare Worker that syncs security alerts on a cron schedule, enqueuing one queue message per enabled owner config.

## Endpoints

- `GET /health` - health check
- `POST /internal/manual-sync` - manual sync command ingress; `MANUAL_SYNC_COMMAND_ROUTING_ENABLED=false` pauses new Worker sync commands
- `POST /internal/dismiss-finding` - dismissal command ingress; `DISMISS_FINDING_COMMAND_ROUTING_ENABLED=false` pauses new Worker dismissal commands
- Cron trigger (`0 */6 * * *`) — queries enabled owners from DB and enqueues sync messages
- Cron trigger (`15 * * * *`) — notification sweep

Only production runs these schedules; `env.dev` has none. `wrangler dev` never runs crons by itself, so trigger a handler by hand against the local server, for example `curl "http://127.0.0.1:8812/cdn-cgi/local/scheduled?cron=15+*+*+*+*"` (sweep) or `?cron=0+*%2F6+*+*+*` (dispatch).

## Queues

- Sync producer: `SYNC_QUEUE` → `security-sync-jobs` (`security-sync-jobs-dev` in dev)
- Sync DLQ: `security-sync-jobs-dlq`
- Dismiss producer: `DISMISS_QUEUE` → `security-dismiss-jobs` (`security-dismiss-jobs-dev` in dev)
- Dismiss DLQ: `security-dismiss-jobs-dlq`

Create the dismiss queues before the first production deploy:

```bash
pnpm --filter cloudflare-security-sync exec wrangler queues create security-dismiss-jobs
pnpm --filter cloudflare-security-sync exec wrangler queues create security-dismiss-jobs-dlq
pnpm --filter cloudflare-security-sync exec wrangler queues create security-dismiss-jobs-dev
pnpm --filter cloudflare-security-sync exec wrangler queues create security-dismiss-jobs-dlq-dev
```

The sync consumer calls `syncOwner`. A scheduled owner run stops at an 8-minute budget, persists progress on `agent_configs.runtime_state.sync_run`, and enqueues a continuation. Owner freshness and config pruning run only after every selected repository has a terminal outcome for that run.

The dismiss consumer is isolated from scheduled sync occupancy. The sync consumer still accepts leftover dismiss messages during deploy drain.

## Secrets source

The two internal command routes require scoped STS tokens from Web. The hourly notification sweep
is independent: it sends `INTERNAL_API_SECRET` as `X-Internal-Secret` when dispatch is enabled and
`WEB_INTERNAL_AUTH` is unset or `legacy`. With `WEB_INTERNAL_AUTH=sts` the sweep sends a scoped
`web:security-notifications.dispatch` token instead and reads no shared secret.

Production reads `INTERNAL_API_SECRET` only from STS and never falls back to Secrets Store. Raw
`env.dev` keeps its existing Secrets Store binding; the isolated local stack keeps its local STS
binding. The retained production Secrets Store binding is only available after a code rollback.
If a production read fails, the sweep skips dispatch for that tick.
