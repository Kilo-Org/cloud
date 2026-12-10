# cloudflare-security-auto-analysis

Cloudflare Worker that automatically triages and analyzes security findings via a queue-based pipeline. Dispatches due owners on a per-minute cron, claims queued findings with pessimistic locking, runs LLM triage to filter noise, then launches full analysis sessions via `cloud-agent-next`.

## Endpoints

- `GET /health` — health check
- `POST /internal/manual-analysis-start` — manual command ingress; `MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED=false` pauses new Worker commands
- `POST /internal/security-analysis-callback/:findingId` — callback ingress; `SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED=false` pauses Worker callback acceptance
- Cron trigger (`* * * * *`) — discovers owners with queued work and enqueues them

## Queue

- Producer binding: `OWNER_QUEUE`
- Consumer queue: `security-auto-analysis-owner-queue` (`-dev` in dev)
- DLQ: `security-auto-analysis-owner-dlq`

The consumer claims rows per-owner with `FOR UPDATE SKIP LOCKED`, resolves an actor, runs triage, and launches analysis via `cloud-agent-next`.

The actor is the user that automatic analysis and remediation run as and that the usage is charged to. A personal owner is its own actor. An organization's actor is its Security Scan Bot (`bot-security-scan-<organization id>`, `is_bot`, role `member`), which the worker creates on first use, so automatic work is never attributed to a human member.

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

### Staleness thresholds

- `pending` is stale after 15 minutes
- `running` is stale after 2 hours

> **Note:** The dispatcher reconciles stale rows before enqueueing due owners: queue rows first heal to already-advanced finding states, remaining stale `pending` rows return to `queued`, and stale `running` rows become terminal `failed` rows with `RUN_LOST` only while the finding still reports `running`. Diagnostic queries below remain useful for verification and incident review.

### Failure codes

`security_analysis_queue.failure_code`:

- `NETWORK_TIMEOUT` — retryable launch/callback timeout
- `UPSTREAM_5XX` — retryable upstream 5xx
- `TEMP_TOKEN_FAILURE` — token lookup threw (temporary; requeue)
- `START_CALL_AMBIGUOUS` — ambiguous launch result; retry or fail on max attempts
- `REQUEUE_TEMPORARY_PRECONDITION` — generic retryable precondition gate
- `ACTOR_RESOLUTION_FAILED` — no eligible actor: the personal owner is blocked, or the organization's Security Scan Bot is blocked or its id is held by a non-bot user
- `GITHUB_TOKEN_UNAVAILABLE` — actor resolved but no GitHub token
- `INVALID_CONFIG` — non-retryable config validation issue
- `MISSING_OWNERSHIP` — invalid owner linkage
- `PERMISSION_DENIED_PERMANENT` — non-retryable 403/forbidden
- `UNSUPPORTED_SEVERITY` — unsupported finding severity
- `INSUFFICIENT_CREDITS` — owner credit block, requeue with cooldown
- `STATE_GUARD_REJECTED` — state guard failure (missing finding/session/user/context)
- `SKIPPED_ALREADY_IN_PROGRESS` — analysis already running elsewhere
- `SKIPPED_NO_LONGER_ELIGIBLE` — finding/config no longer eligible at launch time
- `REOPEN_LOOP_GUARD` — reopen requeue cap reached
- `RUN_LOST` — stale `running` with no terminal progress

`security_analysis_owner_state.block_reason`:

- `INSUFFICIENT_CREDITS`
- `ACTOR_RESOLUTION_FAILED`
- `OPERATOR_PAUSE`

### Log fields for correlation

- `job_id`, `queue_id`, `finding_id`, `claim_token`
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

For stuck rows, manually transition them:

```sql
-- Requeue a stuck pending row
UPDATE security_analysis_queue
SET queue_status = 'queued', claim_token = NULL, claimed_at = NULL,
    claimed_by_job_id = NULL, failure_code = NULL, updated_at = now()
WHERE id = '<queue_id>' AND queue_status = 'pending';

-- Fail a stuck running row
UPDATE security_analysis_queue
SET queue_status = 'failed', failure_code = 'RUN_LOST',
    last_error_redacted = 'Manual reconciliation', updated_at = now()
WHERE id = '<queue_id>' AND queue_status = 'running';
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

Fix: for a personal owner, unblock the user; for an organization, unblock its `bot-security-scan-<organization id>` user. Then clear the block; the next cron run retries.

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

Do not clear the block until credits are restored. After top-up, clear the block; the next cron run retries.

### Rollback and kill-switch

**Runtime secrets:** Production reads its runtime secrets from the STS bundle over the `STS`
binding (caller `security-auto-analysis`); `CALLBACK_TOKEN_SECRET` and `NEXTAUTH_SECRET` resolve
from production `/shared`. `ENVIRONMENT` fixes the source: `production` reads the bundle only and
never falls back to the Secrets Store, `development` reads its own `_DEV` bindings, and any other
value refuses every read. `INTERNAL_API_SECRET` is not in the bundle: production pins the
lifecycle push to STS, and only the development binding serves the legacy push. The `_PROD`
Secrets Store bindings stay configured with their values but production no longer reads them. Two
rollback modes:

- **Revert this cleanup** to restore the previous committed state. That brings back the
  `SECRETS_SOURCE=sts` selector and the legacy read path, with production still serving STS.
- **Serve the legacy store during an STS outage:** start from that reverted config, set
  `SECRETS_SOURCE=secrets-store`, keep `SECRETS_COMPARE_ENABLED=false`, and deploy only
  `security-auto-analysis`. The retained `_PROD` bindings serve the reads; no other Worker,
  policy, grant or secret changes.

Neither path changes auth modes, callback routing, queue controls, Logpush, or bindings.

The switch rested on same-object provenance: the two bundle entries resolve from production
`/shared` (a same-named entry under `/workloads/security-auto-analysis` takes precedence), which
`services/sts/policy/security-auto-analysis.yaml` grants and `services/sts/test/repo` reads. The
optional STS comparison went with the production legacy read path; nothing samples or changes the
serving source anymore.

**Global stop** (fastest):

1. Disable the Cloudflare scheduled trigger for `security-auto-analysis`
2. Pause the `security-auto-analysis-owner-queue` consumer
3. Set `MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED=false` to reject new manual Worker launches
4. Set `SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED=false` only when routing callbacks back through compatibility ingress
5. Verify queued backlog is no longer draining

**Callback routing:**

- `SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE=worker` is the default and targets `${SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL}/internal/security-analysis-callback/:findingId`; base URL must be reachable from `cloud-agent-next`. Worker ingress validates, enqueues callback finalization, then returns `202`.
- `SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE=web` targets `${SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL}/api/internal/security-analysis-callback/:findingId`; this is compatibility-only rollback routing while legacy callback traffic drains, not the durable default.

**Callback service binding:**

`SECURITY_CALLBACK_CREDENTIAL_ACCEPT` is unset by default (`legacy-only`). Production
(`ENVIRONMENT=production`) always pins `binding-only` in code, whatever the switch says; the
switch governs the development environment only. Use `legacy-and-binding` to accept legacy HTTP
HMACs alongside the binding in development, or `binding-only` to refuse HTTP callback
authentication on the legacy routes. The dedicated binding route requires
exactly `props: { caller: 'cloud-agent-next' }`, the current random attempt proof in the typed
request body, and a running attempt. Its URL is routing only and carries no authorization.
The consumer rechecks attempt state. Remediation settlement also conditions the final write on the
running attempt, its proof hash and its session. A callback refused by the binding is never retried
via the public URL or with an HMAC.

`legacy-binding-and-sts` also accepts STS bearer tokens from `cloud-agent-next` on the two HTTP
callback routes. Analysis and remediation require different scopes. STS callbacks must prove the
current random attempt, just like binding callbacks. They cannot carry an HMAC as a second
credential. Legacy HTTP requests without a bearer and the dedicated binding route keep their
existing checks. Restore the preceding selector value (or unset it if previously unset) to roll
back receiver admission. Enable receiver admission before switching any sender; deterministic
restart targets must still deliver over legacy HMAC.

Production pins `binding-only` here and sets `SECURITY_CALLBACK_TARGET_AUTH=binding`, and Cloud
Agent Next sets `CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS=binding`. Both deploy orders are
safe: the receiver admits binding callers before any typed target exists, Cloud Agent Next already
delivers typed targets, and targets prepared before the switch keep their HMAC, which this value
still accepts. On a deployment that has not started the rollout, keep the switches unset until
the compatible restart reader is serving as the rollback floor, the random restart writer is
serving, and older deterministic or potentially logged proofs have settled over HTTP. Then enable
`legacy-and-binding`, set `CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS=binding` on Cloud Agent
Next, and finally set `SECURITY_CALLBACK_TARGET_AUTH=binding` here. Only the last switch creates
typed targets; the proof is never in their URL, and previously prepared targets still carry their
original HMAC.
A restart claim is upgraded to a random attempt proof before launch (`src/db/queries.ts`), so the
deterministic `manual-restart:<commandId>` value never travels as a callback credential and the
binding path serves every restart. Exclude public compatibility ingress before `binding-only`,
and prove a full legacy drain.

Rollback floor: stop the writer first. Restore `legacy-and-binding` if the receiver had moved to
`binding-only`, then unset `SECURITY_CALLBACK_TARGET_AUTH` so new targets use the existing Worker
HTTP/HMAC path. Keep the typed binding reader (`legacy-and-binding`) and
`CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS=binding` serving until every previously prepared
binding target has settled and its pending sender retries and queued callbacks have drained. Only
then roll either Worker back below this change or clear those switches; a receiver that no longer
accepts the binding refuses those callbacks permanently. Do not switch to web routing as rollback:
the web callback sender can omit the legacy token that the compatibility relay needs.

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
