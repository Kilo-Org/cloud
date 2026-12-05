# Web account import into UTS

**Deployment is not authorization to send.** Leave the Web sender and live backfill off and leave the UTS bulk receiver off until the lifecycle gate below is met. The existing manually pinned admin canary is independent.

## Controls

`GET /api/cron/uts-account-import` runs every minute. With scan and drain off, a direct invocation returns without reading secrets, accessing the database, or emitting a job event. Active runs require `CRON_SECRET`; they never take a user selector or mode from a request. The deployed route does no work outside the Vercel production deployment targeting production. It uses only the production UTS and STS endpoints.

| Control | Off by default | Enabled behavior |
|---|---|---|
| `UTS_ACCOUNT_IMPORT_BACKFILL` | Unset or `off` | `dry-run` reads and classifies without queueing or sending; `canary` considers the single pinned account; `all` scans bounded pages in indexed Web numeric account order. |
| `UTS_ACCOUNT_IMPORT_DRAIN` | Unset or `off` | `canary` dispatches only the pinned account. `all` dispatches when the Web mirror copy is on and the legacy authority sender is off, or after UTS answers a positive readiness check for that cycle. Dry-run suppresses dispatch; a canary backfill never opens an `all` sender. |
| `UTS_ACCOUNT_IMPORT_RECORD_PROOF` | Unset or `off` | `on` records sanitized observations after the response for legacy OAuth sign-ins and links. It does not enqueue. |
| `UTS_ACCOUNT_IMPORT_LAZY` | Unset or `off` | `on` adds accepted legacy Web sign-ins and links to the durable queue, only with `UTS_ACCOUNT_IMPORT_SCRUB=on`. Leave the scrub gate on after first admission, including when lazy admission is paused. |
| `UTS_ACCOUNT_IMPORT_CANARY_ID` | No cohort | Set the one approved account in secure runtime configuration; a missing or invalid pin disables the cron's canary configuration. Never log or commit the pin. |
| `UTS_ACCOUNT_IMPORT_SCAN` | `initial` | Name a new scan explicitly to start from the beginning, including arrivals behind the old cursor. Use a non-sensitive label, at most 64 lowercase letters, digits, underscores or hyphens, starting with a letter or digit. Reusing a name resumes that mode's checkpoint, or leaves its finished scan stopped. Use a fresh name when the canary pin changes. |
| `UTS_ACCOUNT_IMPORT_BULK_RECEIVER` | Unset or `off` | A UTS control. It opens the readiness heartbeat and check routes and admits non-canary imports to the readiness-gated bulk writer. Every other UTS prerequisite must already be on: with the receiver on, one that is missing answers `bulk_import_not_ready` for every import, the mirror copy included. Neither a Web flag nor this receiver flag attests that lifecycle propagation is ready. |
| `UTS_WEB_AUTHORITY_HEARTBEAT` | Unset or `off` | `on` makes each `GET /api/cron/uts-web-authority` run publish bulk readiness after its authority drains settle. Without it the cron still drains authority but renews no readiness. |
| `UTS_ACCOUNT_IMPORT_SCRUB` | Unset | Set to `on` before enabling the first producer. Keep it on through pauses and rollbacks while import rows can still hold account IDs. Without it, live admission and dispatch stay off; dry-run can still classify without writing queue rows. |

Pause dispatch first, then pause the scan or other producers. An in-flight send may still settle. Existing rows and cursors survive; do not clear either to restart a run. Clear neither the completed nor the deletion fences for replay. An eligibility refusal leaves the entire account on Web and allows a new authenticated source signal. A conflict must be investigated; never retry it by changing an account's identity or dropping a method.

Bulk readiness is a lease, not a flag. UTS accepts a heartbeat cutoff at most 150 seconds ahead plus one clock-skew margin and refuses one behind its own clock or past that bound; Web asks for the window minus its clock margins and renews it each minute. Enable the UTS receiver first, then Web's `UTS_WEB_AUTHORITY_HEARTBEAT=on`, and confirm `ready: true` in the `uts-web-authority` response before enabling `UTS_ACCOUNT_IMPORT_DRAIN=all`. A `ready: true` also needs Web's `UTS_WEB_AUTHORITY_HOLD=on` and a drain with no dead, retry or expired row; otherwise the cron answers 503 and renews nothing. The mirror drain dispatches on the copy gate, so its readiness signal is informational; the legacy authority sender and the readiness-gated bulk writer still fail closed without it.

An unresolved provider receipt defers export from the primary. If its observation deadline passes without a usable assertion, import cannot reuse that method’s older mailbox proof. When receipts overlap within the bounded provider window, a withdrawal wins over an affirmative assertion; a later unambiguous observation can restore eligibility. Neither action removes the sign-in method. Enable proof recording or lazy import only after paired mailbox correction is qualified for a previous proof that already reached UTS.

An untagged or non-production callback does not prove the mailbox for a production import, even when provider continuity approvals are off. If no independent method verifies the same primary address, `mailbox_proof_refresh_required` keeps the account on Web until a fresh authenticated observation can admit it. A temporary registration readback outage does not advance the scan page or settle a queued import.

An unresolved mailbox correction keeps that account from being sent again, even if another method proves its primary address or proof recording is paused. The correction or authoritative method removal must commit; age alone does not clear the hold.

Each scan processes a bounded number of bounded pages within its work budget. Numeric cursors contain no raw Web account IDs; a user whose transaction commits after a cursor has passed it needs a new scan or a fresh signal. The queue and cursor are readable only on the Web primary, not with a replica lease. A live deletion challenge is counted as a temporary refusal, but a real scan queues it for a fresh eligibility check after the hold. No credentials are sent during the hold.

With scrub enabled, confirmed deletion erases the raw queue ID if a row exists and leaves a keyed fence, even after producers or the sender are paused. Only a genuinely absent import table permits deletion to continue without cleanup. A failure to erase an existing row rolls back account deletion so it can be retried without retaining the queue ID of an account marked deleted. Keep the Web deletion digest key and scrub flag stable during rollout.

## SSO organization backfill

UTS learns an organization's SSO only from an `sso-organization` authority event, and Web sends one only when that organization's SSO changes. An organization that required SSO before Web authority sync started is therefore missing from UTS, and its SSO sign-in answers `no_sso_connection`.

`UTS_SSO_AUTHORITY_BACKFILL=on` makes each run of `GET /api/cron/uts-web-authority` look at live root organizations that have an `sso_domain` and no organization authority version, in random order. It enqueues that event only for an organization whose WorkOS organization lists its `sso_domain` (lowercased) as a verified domain; the authority drain would retry any other organization forever. The others are counted as `skipped` and looked up again on later runs. Backfill rows still in the outbox and the run's lookups together stay within one drain batch (16), so a run makes at most 16 WorkOS lookups and never queues more backfill rows than one drain claim takes. The drain sends a row in the same run or a later one. The first event creates the version row, so the backfill skips that organization afterwards. Unset or `off` does nothing.

The run reports `ssoBackfill: { pending, enqueued, skipped }`. Turn the backfill off once runs report `pending: 0` and `enqueued: 0`. A remaining `skipped` count means some organizations need their domain verified in WorkOS, or their `sso_domain` cleared, before UTS can serve their SSO. A domain verified while the backfill is on is picked up by a later run; otherwise the organization's next SSO change in Web syncs it.

Organizations without an `sso_domain` (optional SSO) are not backfilled. UTS starts SSO only from a verified domain, and Web sends no domain for them, so a sync would not let their members sign in. Their next SSO change syncs them as before.

## Release gates

1. Verify Web lifecycle writes reach the UTS authority receiver, including deletion, block/unblock, email, membership and SSO changes and method removals. Verify stale and deletion races in isolation. A one-time import alone does not keep these methods or authority changes in sync.
2. Verify rollback, and verify the monitor rules on synthetic enabled backlog, failure and disabled or missing-signal examples. Publish monitor changes only with explicit operator authorization.
3. Run an authorized dry run. Reconcile considered and eligible accounts with refusal categories; check the refusal and compatibility policy for active and returning users. Dry-run eligibility is a point-in-time estimate, not permission to issue: the sender checks the primary again before every attempt.
4. Approve and observe the bounded canary and negative controls before widening. Reconcile unique queue admissions and durable completions, expected refusals, and Web-to-UTS authority deltas. No sign-in cutover or method removal follows from an import result alone.
5. Before enabling `UTS_LAZY_SIGN_IN_IMPORT`, verify that an exact provider subject keeps the
   same account and that a reused email cannot link a different subject. Verify that an independent
   email sign-in can recover an existing mailbox and that a new address reaches Web signup.

## Monitoring and response

Use the Web `scheduled_job.completed` JSON event (`event_name`, `job_name: web.uts_account_import`) in the production Web logs. Confirm the deployed collector extracts the JSON from `message` and scope the query to the Web project, production environment and cron path. Emit and query only fixed outcomes, controls and aggregate values. Do not add dimensions for account IDs, mailboxes, credentials, cursor positions or canary selectors.

- **Immediate investigation:** any nonzero `invariant_failure_count` or `conflict_count`. A refused stale snapshot is an expected delayed retry, not an invariant failure. Pause dispatch if the receiver rejects a previously supported response or a cross-account conflict appears; verify scope, deployment lane, authority, and identity mappings without reassigning an identity.
- **Stalled backlog:** alert when `drain_enabled` is true, `oldest_pending_seconds` exceeds 15 minutes and no `completed_count` is observed in a 15-minute window. Check recent deployment annotations, retry/throttle outcomes, lease expiry, and the scheduled route's status before changing capacity. Never override `Retry-After` by forcing another lease.
- **Sender failures:** investigate when `sender_failure_count` plus `throttled_count` reaches three in a 15-minute window of enabled runs. The two counters separate rate protection from other failures. Check UTS, STS, and DB health before resuming. A sender outage pauses the whole drain, not just the selected row.
- **Disabled versus missing:** off-by-default emits no job event. Use deployment annotations to distinguish intentionally disabled from missing signals during active rollout. `drain_authority_ready: false` is an explicit broad-send hold, not a healthy sender or permission to retry with a different credential.
- **Reconcile backfill:** read `candidate_count`, `eligible_count`, `queued_count`, and `refusal_counts` from `web_uts_import.uts_account_import_checkpoint` for the configured `mode` and `scan` on the private Web primary. Counters and cursor commit together; a lost cron log does not erase a page. Log fields are aggregated run deltas, not the reconciliation ledger. Use `completed_count`, `retry_count`, `drain_refusal_*`, and backlog age to follow settlement. Annotate pauses, lane changes, scan resets and canary expansions in the deployment record without subject data.
