# cloudflare-security-auto-analysis

Cloudflare Worker that automatically triages and analyzes security findings via a queue-based pipeline. Dispatches due owners on a per-minute cron, claims queued findings with pessimistic locking, runs LLM triage to filter noise, then launches full analysis sessions via `cloud-agent-next`.

## Endpoints

- `GET /health` — health check
- `GET /.well-known/oauth-protected-resource` — OAuth protected-resource metadata for the web control routes
- `POST /internal/manual-analysis-start` — manual analysis command ingress; when `MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED=false`, this route returns `503`
- `POST /internal/remediation/start` — manual remediation start ingress
- `POST /internal/remediation/cancel` — manual remediation cancellation ingress
- `POST /internal/apply-auto-remediation` — apply auto-remediation command ingress
- `POST /_binding/security-callback` — production-only Cloud Agent Next callback delivery over the service binding
- `POST /internal/security-analysis-callback/:findingId` — development-only legacy analysis callback over HTTP
- `POST /internal/security-remediation-callback/:attemptId` — development-only legacy remediation callback over HTTP
- Cron trigger (`* * * * *`) — discovers owners with queued work and enqueues them

## Queues

All six producer/consumer bindings are defined in `wrangler.jsonc`. Each queue has a matching DLQ, and `env.dev` uses the same names with a `-dev` suffix.

- `OWNER_QUEUE` — `security-auto-analysis-owner-queue`; DLQ `security-auto-analysis-owner-dlq`
- `CALLBACK_QUEUE` — `security-auto-analysis-callback-queue`; DLQ `security-auto-analysis-callback-dlq`
- `MANUAL_ANALYSIS_QUEUE` — `security-manual-analysis-command-queue`; DLQ `security-manual-analysis-command-dlq`
- `REMEDIATION_ATTEMPT_QUEUE` — `security-remediation-attempt-queue`; DLQ `security-remediation-attempt-dlq`
- `REMEDIATION_COMMAND_QUEUE` — `security-remediation-command-queue`; DLQ `security-remediation-command-dlq`
- `REMEDIATION_CALLBACK_QUEUE` — `security-remediation-callback-queue`; DLQ `security-remediation-callback-dlq`

The owner consumer claims rows per-owner with `FOR UPDATE SKIP LOCKED`, resolves an actor, runs triage, and launches analysis via `cloud-agent-next`. The callback consumers finalize analysis and remediation results; the manual-analysis and remediation queues execute their respective commands.

## Service bindings

- `CLOUD_AGENT_NEXT` — launches analysis sessions
- `GIT_TOKEN_SERVICE` — resolves GitHub tokens for repo access (RPC via `GitTokenRPCEntrypoint`)
- `STS` — mints `cloud-agent-next:session.prepare` for both analysis and remediation. The
  customer bearer still identifies the user; the service token grants neither a balance
  bypass nor access to another procedure.

Deploy the broker policy and Cloud Agent receiver first. Verify both are live before deploying
the sender without the shared key. If rolling back both, roll back the sender first.

## Local development

```bash
pnpm dev
```

`pnpm dev` uses the isolated local Worker configuration and local database. It can receive Web
commands, but it does not provision the shared launch credentials needed for Cloud Agent credit
admission and session preparation. The default local stack therefore does not launch analysis
sandboxes. Do not copy hosted credentials into the local stack.

## Operational commands (production)

```bash
# Inspect queues (read-only)
pnpm --filter cloudflare-security-auto-analysis exec wrangler queues list
```

---

## Runbook

### Queue states

`security_analysis_queue.queue_status`:

- `queued` — eligible and waiting for claim
- `pending` — claimed by worker consumer, launch in progress
- `running` — launch succeeded, waiting for callback
- `completed` — terminal success (including eligibility skips)
- `failed` — terminal error

### Key invariants

- Exactly one queue row per finding (`UQ_security_analysis_queue_finding_id`)
- Owner XOR: exactly one of `owned_by_organization_id` / `owned_by_user_id`
- `claim_token` must be non-null when state is `pending` or `running`
- `queue_status` is the single canonical analysis lifecycle state; `security_findings.analysis_status` is a backward-compatible read projection updated atomically by lifecycle transitions, while transient claim/reservation bookkeeping and claim-settlement updates may project separately

### Staleness thresholds

- `pending` is stale after 15 minutes
- `running` is stale after 2 hours

> **Note:** The dispatcher reconciles stale rows before enqueueing due owners. Reconciliation is driven by canonical `queue_status` and projects `analysis_status` atomically: ambiguous stale `pending` claims settle to terminal `failed`, other stale `pending` rows return to `queued`, and stale `running` rows become terminal `failed` rows with `RUN_LOST`. Diagnostic queries below remain useful for verification and incident review.

### Failure codes

`security_analysis_queue.failure_code`:

- `NETWORK_TIMEOUT` — retryable launch/callback timeout
- `UPSTREAM_5XX` — retryable upstream 5xx
- `TEMP_TOKEN_FAILURE` — token lookup threw (temporary; requeue)
- `START_CALL_AMBIGUOUS` — ambiguous launch result; retry or fail on max attempts
- `REQUEUE_TEMPORARY_PRECONDITION` — generic retryable precondition gate
- `ACTOR_RESOLUTION_FAILED` — no eligible actor; owner blocked
- `GITHUB_TOKEN_UNAVAILABLE` — actor resolved but no GitHub token; permanent owner/integration failures requeue at the 6h owner cooldown, while per-finding orphans settle terminally as failed
- `INVALID_CONFIG` — non-retryable config validation issue
- `MISSING_OWNERSHIP` — invalid owner linkage
- `PERMISSION_DENIED_PERMANENT` — non-retryable 403/forbidden
- `UNSUPPORTED_SEVERITY` — unsupported finding severity
- `INSUFFICIENT_CREDITS` — owner credit block; claimed rows settle terminally as failed (no requeue)
- `STATE_GUARD_REJECTED` — state guard failure (missing finding/session/user/context)
- `SKIPPED_ALREADY_IN_PROGRESS` — analysis already running elsewhere
- `SKIPPED_NO_LONGER_ELIGIBLE` — finding/config no longer eligible at launch time
- `REOPEN_LOOP_GUARD` — reopen requeue cap reached
- `RUN_LOST` — stale `running` with no terminal progress

`security_analysis_owner_state.block_reason`:

- `INSUFFICIENT_CREDITS`
- `ACTOR_RESOLUTION_FAILED`
- `GITHUB_TOKEN_UNAVAILABLE` (6h pause)
- `OPERATOR_PAUSE`

### Log fields for correlation

- `job_id`, `queue_id`, `finding_id`
- `owned_by_organization_id` or `owned_by_user_id`
- `from_state`, `to_state`, `attempt_count`, `failure_code`
- `actor_user_id`, `actor_resolution_mode`

### Diagnostic: queue lag

```sql
SELECT
  queue_status,
  COUNT(*) AS rows,
  ROUND(EXTRACT(EPOCH FROM (now() - MIN(queued_at))) / 60.0, 1) AS oldest_queued_age_min,
  ROUND(EXTRACT(EPOCH FROM (now() - MAX(queued_at))) / 60.0, 1) AS newest_queued_age_min
FROM security_analysis_queue
GROUP BY queue_status
ORDER BY queue_status;
```

### Diagnostic: stuck pending/running

```sql
SELECT
  q.id, q.finding_id, q.queue_status, q.claim_token,
  q.claimed_by_job_id, q.claimed_at, q.updated_at,
  q.attempt_count, q.failure_code,
  f.analysis_status, f.analysis_started_at, f.analysis_completed_at
FROM security_analysis_queue q
JOIN security_findings f ON f.id = q.finding_id
WHERE (q.queue_status = 'pending' AND q.claimed_at <= now() - interval '15 minutes')
   OR (q.queue_status = 'running' AND q.updated_at <= now() - interval '2 hours')
ORDER BY q.queue_status, q.claimed_at NULLS LAST;
```

For stuck rows, manually transition them. Each statement atomically updates both
`security_analysis_queue` and the `security_findings` read projection to match the
reconciler:

```sql
-- Fail a stuck pending row whose session registration could not be confirmed
WITH failed_rows AS (
  UPDATE security_analysis_queue
  SET queue_status = 'failed',
      attempt_count = attempt_count + 1,
      next_retry_at = NULL,
      updated_at = now()
  WHERE id = '<queue_id>'
    AND queue_status = 'pending'
    AND claimed_at <= now() - interval '15 minutes'
    AND failure_code = 'START_CALL_AMBIGUOUS'
    AND last_error_redacted = 'Session registration could not be confirmed.'
  RETURNING finding_id
)
UPDATE security_findings
SET analysis_status = 'failed',
    analysis_error = 'Session registration could not be confirmed.',
    analysis_completed_at = now(),
    updated_at = now()
WHERE id IN (SELECT finding_id FROM failed_rows)
  AND (ignored_reason IS NULL OR ignored_reason NOT LIKE 'superseded:%');

-- Requeue any other stuck pending row
WITH requeued_rows AS (
  UPDATE security_analysis_queue
  SET queue_status = 'queued',
      claim_token = NULL,
      claimed_at = NULL,
      claimed_by_job_id = NULL,
      failure_code = NULL,
      last_error_redacted = NULL,
      next_retry_at = NULL,
      updated_at = now()
  WHERE id = '<queue_id>'
    AND queue_status = 'pending'
    AND claimed_at <= now() - interval '15 minutes'
    AND (failure_code IS DISTINCT FROM 'START_CALL_AMBIGUOUS'
         OR last_error_redacted IS DISTINCT FROM 'Session registration could not be confirmed.')
  RETURNING finding_id
)
UPDATE security_findings
SET analysis_status = NULL,
    updated_at = now()
WHERE id IN (SELECT finding_id FROM requeued_rows);

-- Fail a stuck running row
WITH failed_rows AS (
  UPDATE security_analysis_queue
  SET queue_status = 'failed',
      failure_code = 'RUN_LOST',
      last_error_redacted = 'Manual reconciliation',
      updated_at = now()
  WHERE id = '<queue_id>'
    AND queue_status = 'running'
    AND updated_at <= now() - interval '2 hours'
  RETURNING finding_id
)
UPDATE security_findings
SET analysis_status = 'failed',
    analysis_error = CASE
      WHEN analysis_status = 'failed' AND analysis_error IS NOT NULL THEN analysis_error
      ELSE 'Manual reconciliation'
    END,
    analysis_completed_at = coalesce(analysis_completed_at, now()),
    updated_at = now()
WHERE id IN (SELECT finding_id FROM failed_rows)
  AND (ignored_reason IS NULL OR ignored_reason NOT LIKE 'superseded:%');
```

Then the next cron run picks the requeued work up.

### Diagnostic: duplicate launch suspicion

```sql
SELECT finding_id, COUNT(*) AS queue_rows
FROM security_analysis_queue
GROUP BY finding_id
HAVING COUNT(*) > 1;
```

If this returns rows, treat as an invariant violation and escalate.

### Diagnostic: actor resolution failures

```sql
SELECT
  owned_by_organization_id, owned_by_user_id,
  blocked_until, block_reason,
  consecutive_actor_resolution_failures,
  last_actor_resolution_failure_at
FROM security_analysis_owner_state
WHERE block_reason = 'ACTOR_RESOLUTION_FAILED'
   OR consecutive_actor_resolution_failures > 0
ORDER BY updated_at DESC;
```

Fix: ensure the owner has at least one eligible member with a GitHub token, then clear the block; the next cron run retries.

### Diagnostic: credit blocking

```sql
SELECT
  s.owned_by_organization_id, s.owned_by_user_id,
  s.block_reason, s.blocked_until,
  COUNT(q.id) FILTER (WHERE q.queue_status = 'queued') AS queued_rows
FROM security_analysis_owner_state s
LEFT JOIN security_analysis_queue q
  ON (s.owned_by_organization_id = q.owned_by_organization_id
      OR s.owned_by_user_id = q.owned_by_user_id)
WHERE s.block_reason = 'INSUFFICIENT_CREDITS'
  AND s.blocked_until > now()
GROUP BY s.owned_by_organization_id, s.owned_by_user_id, s.block_reason, s.blocked_until;
```

Do not clear the block until credits are restored. Credit-gated claimed rows settle terminally as `failed`
with `INSUFFICIENT_CREDITS` and are not requeued; the block only pauses new findings during the cooldown.
After top-up, clear the block so new work can launch.

Permanent owner/integration GitHub token failures pause discovery for 6 hours with
`block_reason = 'GITHUB_TOKEN_UNAVAILABLE'`; a successful token resolution clears the pause. Per-finding
orphans (missing `platform_integration_id`) fail terminally without pausing the owner.

### Rollback and kill-switch

**Runtime secrets:** Production reads its runtime secrets from the STS bundle over the `STS`
binding (caller `security-auto-analysis`); `NEXTAUTH_SECRET` resolves from production `/shared`.
Production authenticates callbacks over the service binding, so `CALLBACK_TOKEN_SECRET` is not
granted to the bundle and only the development `_DEV` binding serves the legacy callback HMAC.
`ENVIRONMENT` fixes the source: `production` reads the bundle only and
never falls back to the Secrets Store, `development` reads its own `_DEV` bindings, and any other
value refuses every read. `INTERNAL_API_SECRET` is not in the bundle: production pins the
lifecycle push to STS, and only the development binding serves the legacy push.

At HEAD, the production `wrangler.jsonc` config defines no `secrets_store_secrets` bindings; only
`env.dev` configures the three `_DEV` bindings (`INTERNAL_API_SECRET_DEV`,
`CALLBACK_TOKEN_SECRET_DEV`, and `NEXTAUTH_SECRET_DEV`). Current `secretsSource` logic therefore
always selects STS for `ENVIRONMENT=production`, so the legacy store path is unreachable until the
pre-cleanup configuration and read path are restored. Two rollback modes:

- **Revert this cleanup** to restore the previous committed state. That brings back the `_PROD`
  `secrets_store_secrets` bindings, the `SECRETS_SOURCE=sts` selector, and the legacy read path,
  with production still serving STS.
- **Serve the legacy store during an STS outage:** first restore the pre-cleanup configuration
  (the `_PROD` `secrets_store_secrets` bindings) and read path, then set
  `SECRETS_SOURCE=secrets-store`, keep `SECRETS_COMPARE_ENABLED=false`, and deploy only
  `security-auto-analysis`. The restored `_PROD` bindings serve the reads; no other Worker,
  policy, grant or secret changes.

Neither path changes auth modes, callback routing, queue controls, Logpush, or bindings.

The switch rested on same-object provenance: the two bundle entries resolve from production
`/shared` (a same-named entry under `/workloads/security-auto-analysis` takes precedence), which
`services/sts/policy/security-auto-analysis.yaml` grants and `services/sts/test/repo` reads. The
optional STS comparison went with the production legacy read path; nothing samples or changes the
serving source anymore.

**Global stop** (fastest):

1. Disable the Cloudflare scheduled trigger for `security-auto-analysis`
2. Pause every queue consumer (`security-auto-analysis-owner-queue`,
   `security-auto-analysis-callback-queue`, `security-manual-analysis-command-queue`,
   `security-remediation-attempt-queue`, `security-remediation-command-queue`, and
   `security-remediation-callback-queue`)
3. Set `MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED=false` to return `503` on
   `POST /internal/manual-analysis-start` only. This flag does not block the remediation routes
   (`/internal/remediation/start`, `/internal/remediation/cancel`,
   `/internal/apply-auto-remediation`), already-queued commands, or other queue consumers.
4. For a full stop, block the remediation routes separately. They have no equivalent environment
   flag and authenticate through the STS internal-call credential presented by the `web` workload;
   revoke that credential/grant (or block the routes at ingress) when the routes themselves must
   refuse requests.
5. Verify queued backlog is no longer draining

**Callback routing:**

Production callbacks are delivered through the Cloud Agent Next service binding to
`POST /_binding/security-callback`; outside production that route returns `404`. The legacy HTTP
callback routes
`${SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL}/internal/security-analysis-callback/:findingId`
and `/internal/security-remediation-callback/:attemptId` are development-only: production returns
`401`. In development they authenticate with the `x-callback-token` HMAC and an `attempt` query
proof. Worker ingress validates, enqueues callback finalization, then returns `202`.

**Callback service binding:**

Production sends and receives callbacks through the Cloud Agent Next service binding. The binding
requires exactly `props: { caller: 'cloud-agent-next' }` and the current random attempt proof in
the typed request body. The URL carries no proof. A restart gets a random proof before launch.
The consumer rechecks attempt state, and remediation settlement conditions its final write on the
running attempt, proof hash, and session. A refusal never retries through the public HTTP route.

Development can use the request-bound HTTP HMAC. Web control routes use separate authentication.

**Owner-scoped stop** (surgical):

```sql
UPDATE security_analysis_owner_state
SET blocked_until = now() + interval '7 days',
    block_reason = 'OPERATOR_PAUSE', updated_at = now()
WHERE owned_by_organization_id = '<org_id>'
   OR owned_by_user_id = '<user_id>';
```

**Config-level disable:**

- Set `auto_analysis_enabled = false` in the owner's `agent_configs.config`
- Or disable the security agent entirely (`agent_configs.is_enabled = false`)

**Unpause owner:**

```sql
UPDATE security_analysis_owner_state
SET blocked_until = NULL, block_reason = NULL, updated_at = now()
WHERE owned_by_organization_id = '<org_id>'
   OR owned_by_user_id = '<user_id>';
```
