# T23f production activation runbook — offline draft

Prepared 2026-12-29 from origin/main 4be74be972413ae47ece7929f19defb9175207f7 and Linear JOH-303, JOH-268, JOH-269 and JOH-301. Production reads, configuration and activation require separate authorization.

## Evidence and prerequisites

- PRs #14689, #14690 and #14691 are merged. JOH-268 and JOH-269 are Done. Confirm the actual production release and deployed savings measures before proceeding.
- The verification command exists on main. JOH-301 is In Progress. Confirm release and QA evidence. Synthetic scale results in the reporting README come from an isolated primary database.
- Confirm production load monitoring, baseline, operator and rollback owner, storage and retention capacity, and explicit activation approval. Before requesting approval, agree and record stop thresholds for load, failures, mismatches and stalled coverage. Record release identifiers and monitoring links.

## After separate production authorization

1. Record baseline database CPU, memory, I/O, connections, query latency and rollup duration. Confirm no deployment or rollback is underway.
2. Set AUTO_ROUTING_USAGE_SCHEDULED_BUILDS_ENABLED=true through the approved production configuration process. Verify the deployed value and scheduled calls at minutes 12, 27, 42 and 57 UTC.
3. Monitor routing_usage_rollup_run for missing, stale, built, failed and timed-out hours, gaps, run time and differences in request counts and billed spend. Monitor routing_usage_rollup_retry_unavailable and Redis health. Each run builds at most four settled hours. Confirm recent freshness and older gap progress during failures.
4. With separate authorization for production reads, run `pnpm --filter web script:run usage verify-auto-routing-usage-hours START END --json`, replacing START and END with the window boundaries. Use whole UTC boundaries, a maximum 30-day half-open range beginning no earlier than 2026-12-03, and hours settled for three hours. Exit 0 means all checked hours match or are verified empty. Exit 1 signals a mismatch, missing or stale hour, or error. Exit 3 is an incomplete run with passing checked hours. Resume using the same start and printed resumeEnd. Late arrivals may cause mismatches. Savings checks start 2026-12-04 UTC. Task coverage is informational.
5. Compare counts and billed spend with general Usage for comparable hours. Verify task and subtask results through the authorized dashboard API. Record the earliest verified coverage, gaps and metadata-boundary mismatches.

## Stop and rollback

If database load is unsafe, totals diverge, failures repeat or coverage stops advancing, set the flag to false through the approved configuration process. Verify subsequent scheduled calls skip work. Record the trigger, time, impact, recovery and owner. Investigate before resuming. Never use an older writer during deployment or rollback, since it can leave misleading savings-version markers. Repairs and manual backfills require separate authorization.

## Gaps

Production deployment and configuration, monitoring thresholds, retention decision, representative replica and busy-hour performance, production coverage and reconciliation, T23e release and QA, and activation approval remain unverified. No production command has been run.
