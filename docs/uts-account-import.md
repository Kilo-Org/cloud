# Web account import into UTS

**Deployment is not authorization to send.** Leave the Web sender and live backfill off and leave the UTS bulk receiver off until the lifecycle gate below is met. The existing manually pinned admin canary is independent.

## Controls

Vercel registers a static once-per-minute `GET /api/cron/uts-account-import` schedule. The schedule itself does not follow runtime flags. When both controls are off, the invocation returns without reading secrets, accessing the database, or emitting a job event. Active runs require `CRON_SECRET`; they never take a user selector or mode from a request. The deployed route does no work outside the Vercel production deployment targeting production. It uses only the production UTS and STS endpoints.

| Control | Off by default | Enabled behavior |
|---|---|---|
| `UTS_ACCOUNT_IMPORT_BACKFILL` | Unset or `off` | `dry-run` reads and classifies without queueing or sending; `canary` considers the single pinned account; `all` scans bounded pages in indexed Web numeric account order. |
| `UTS_ACCOUNT_IMPORT_DRAIN` | Unset or `off` | `canary` dispatches only the pinned account. `all` can dispatch only after UTS gives a positive authority readiness response for that cycle. Dry-run suppresses dispatch; a canary backfill never opens an `all` sender. |
| `UTS_ACCOUNT_IMPORT_RECORD_PROOF` | Unset or `off` | `on` records sanitized observations after the response for legacy OAuth sign-ins and links. It does not enqueue. |
| `UTS_ACCOUNT_IMPORT_LAZY` | Unset or `off` | `on` adds accepted legacy Web sign-ins and links to the durable queue, only with `UTS_ACCOUNT_IMPORT_SCRUB=on`. Leave the scrub gate on after first admission, including when lazy admission is paused. |
| `UTS_ACCOUNT_IMPORT_CANARY_ID` | No cohort | Set the one approved account in secure runtime configuration; a missing or invalid pin disables the cron's canary configuration. Never log or commit the pin. |
| `UTS_ACCOUNT_IMPORT_SCAN` | `initial` | Name a new scan explicitly to start from the beginning, including arrivals behind the old cursor. Use a non-sensitive label, at most 64 lowercase letters, digits, underscores or hyphens, starting with a letter or digit. Reusing a name resumes that mode's checkpoint, or leaves its finished scan stopped. Use a fresh name when the canary pin changes. |
| `UTS_ACCOUNT_IMPORT_BULK_RECEIVER` | Unset or `off` | Reserved for the UTS readiness rollout. This revision does not lift the production pin. Neither a Web flag nor this receiver flag attests that lifecycle propagation is ready. |

Pause dispatch first, then pause the scan or other producers. An in-flight send may still settle. Existing rows and cursors survive; do not clear either to restart a run. Clear neither the completed nor the deletion fences for replay. An eligibility refusal leaves the entire account on Web and allows a new authenticated source signal. A conflict must be investigated; never retry it by changing an account's identity or dropping a method.

Each scan processes a bounded number of bounded pages within its work budget. Numeric cursors contain no raw Web account IDs; a user whose transaction commits after a cursor has passed it needs a new scan or a fresh signal. The queue and cursor are readable only on the Web primary, not with a replica lease. A live deletion challenge is counted as a temporary refusal, but a real scan queues it for a fresh eligibility check after the hold. No credentials are sent during the hold.

Confirmed deletion erases the raw queue ID only if a row exists and leaves a keyed fence, even after import is paused. Keep the Web deletion digest key stable during rollout. A cleanup failure rolls back only the scrub, not account deletion, and emits `web.uts_account_import.scrub_failed` with no account data. Investigate that event before rollout or resumption. Reconcile raw queue IDs belonging to confirmed-deleted Web accounts on the primary and clear those IDs while keeping their keyed fences. Never re-admit them.

## Release gates

1. Verify Web lifecycle writes reach the UTS authority receiver, including deletion, block/unblock, email, membership and SSO changes and method removals. Verify stale and deletion races in isolation. A one-time import alone does not keep these methods or authority changes in sync.
2. Verify rollback, and verify the monitor rules on synthetic enabled backlog, failure and disabled or missing-signal examples. Publish monitor changes only with explicit operator authorization.
3. Run an authorized dry run. Reconcile considered and eligible accounts with refusal categories; check the refusal and compatibility policy for active and returning users. Dry-run eligibility is a point-in-time estimate, not permission to issue: the sender checks the primary again before every attempt.
4. Approve and observe the bounded canary and negative controls before widening. Reconcile unique queue admissions and durable completions, expected refusals, and Web-to-UTS authority deltas. No sign-in cutover or method removal follows from an import result alone.

## Monitoring and response

Use the Web `scheduled_job.completed` JSON event (`event_name`, `job_name: web.uts_account_import`) in the production Web logs. Confirm the deployed collector extracts the JSON from `message` and scope the query to the Web project, production environment and cron path. Emit and query only fixed outcomes, controls and aggregate values. Do not add dimensions for account IDs, mailboxes, credentials, cursor positions or canary selectors.

- **Immediate investigation:** any nonzero `invariant_failure_count` or `conflict_count`. A refused stale snapshot is an expected delayed retry, not an invariant failure. Pause dispatch if the receiver rejects a previously supported response or a cross-account conflict appears; verify scope, deployment lane, authority, and identity mappings without reassigning an identity.
- **Stalled backlog:** alert when `drain_enabled` is true, `oldest_pending_seconds` exceeds 15 minutes and no `completed_count` is observed in a 15-minute window. Check recent deployment annotations, retry/throttle outcomes, lease expiry, and the scheduled route's status before changing capacity. Never override `Retry-After` by forcing another lease.
- **Sender failures:** investigate when `sender_failure_count` plus `throttled_count` reaches three in a 15-minute window of enabled runs. The two counters separate rate protection from other failures. Check UTS, STS, and DB health before resuming. A sender outage pauses the whole drain, not just the selected row.
- **Disabled versus missing:** off-by-default emits no job event. Use deployment annotations to distinguish intentionally disabled from missing signals during active rollout. `drain_authority_ready: false` is an explicit broad-send hold, not a healthy sender or permission to retry with a different credential.
- **Reconcile backfill:** read `candidate_count`, `eligible_count`, `queued_count`, and `refusal_counts` from `web_uts_import.uts_account_import_checkpoint` for the configured `mode` and `scan` on the private Web primary. Counters and cursor commit together; a lost cron log does not erase a page. Log fields are aggregated run deltas, not the reconciliation ledger. Use `completed_count`, `retry_count`, `drain_refusal_*`, and backlog age to follow settlement. Annotate pauses, lane changes, scan resets and canary expansions in the deployment record without subject data.
