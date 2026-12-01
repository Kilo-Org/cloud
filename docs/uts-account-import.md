# Web account import into UTS

**Deployment is not authorization to send.** Leave the Web sender and live backfill off and leave the UTS bulk receiver off until the lifecycle gate below is met. The existing manually pinned admin canary is independent.

## Controls

The scheduled Web route is `GET /api/cron/uts-account-import`; it requires the existing `CRON_SECRET` and never takes a user selector or a mode from a request. The deployed route does no work unless it runs as a production process on a Vercel production deployment targeting production. It uses only the production UTS and STS endpoints. Verify the same code in isolation by supplying a development transport to the handler outside the deployed route.

| Control | Off by default | Enabled behavior |
| --- | --- | --- |
| `UTS_ACCOUNT_IMPORT_BACKFILL` | Unset or `off` | `dry-run` reads and classifies a page, with no dispatch or queue writes; `canary` considers the single pinned account; `all` scans in indexed Web account ID order. |
| `UTS_ACCOUNT_IMPORT_DRAIN` | Unset or `off` | `canary` dispatches only the pinned account, even if other rows are due; `all` dispatches the shared queue. A dry run suppresses dispatch; a canary backfill never opens an `all` sender. |
| `UTS_ACCOUNT_IMPORT_RECORD_PROOF` | Unset or `off` | `on` records sanitized observations of OAuth methods that complete a legacy Web sign-in or link. It does not enqueue. |
| `UTS_ACCOUNT_IMPORT_LAZY` | Unset or `off` | `on` adds accepted legacy Web sign-ins and links to the durable queue. It does not send requests to UTS. |
| `UTS_ACCOUNT_IMPORT_CANARY_ID` | No cohort | Set the one approved account in secure runtime configuration; a missing or invalid pin disables the cron's canary configuration. Never log or commit the pin. |
| `UTS_ACCOUNT_IMPORT_SCAN` | `initial` | Name a new scan explicitly to start from the beginning, including arrivals behind the old cursor. Use a non-sensitive label, at most 64 lowercase letters, digits, underscores or hyphens, starting with a letter or digit. Reusing a name resumes that mode's checkpoint, or leaves its finished scan stopped. Use a fresh name when the canary pin changes. |
| `UTS_ACCOUNT_IMPORT_BULK_RECEIVER` | Unset or `off` | Separate UTS Worker control. Only set to `on` after the authority gates and approval. Check that the receiver and Web deployment point to the same lane. |

Pause dispatch first, then pause the scan or other producers. An in-flight send may still settle. Existing rows and cursors survive; do not clear either to restart a run. Clear neither the completed nor the deletion fences for replay. An eligibility refusal leaves the entire account on Web and allows a new authenticated source signal. A conflict must be investigated; never retry it by changing an account's identity or dropping a method.

## Release gates

1. Verify Web lifecycle writes reach the UTS authority receiver, including deletion, block/unblock, email, membership and SSO changes and method removals. Verify stale and deletion races in isolation. A one-time import alone does not keep these methods or authority changes in sync.
2. Verify rollback, and verify the monitor rules on synthetic enabled backlog, failure and disabled or missing-signal examples. Publish monitor changes only with explicit operator authorization.
3. Run an authorized dry run. Reconcile considered and eligible accounts with refusal categories; check the refusal and compatibility policy for active and returning users. Dry-run eligibility is a point-in-time estimate, not permission to issue: the sender checks the primary again before every attempt.
4. Approve and observe the bounded canary and negative controls before widening. Reconcile unique queue admissions and durable completions, expected refusals, and Web-to-UTS authority deltas. No sign-in cutover or method removal follows from an import result alone.
5. Before enabling guided migration, apply the legacy method write fence on the primary and confirm every Web callback still serving traffic uses the reviewed provider registrations. Drain callbacks from older registrations before changing an approved mapping. Verify the UTS import receiver returns an exact replay attestation for a completed guided move; a generic existing-account response cannot complete that move. A default-off flag does not replace these rollout gates.
6. Keep confirmed or uncertain reservations in force after the browser flow expires. Reconcile a held or quarantined attempt against both authoritative stores and resolve the verified owner before removing its hold. Only local request validation can release its exact unreplayed, unconfirmed reservation; a remote refusal does not establish who owns that subject.

## Monitoring and response

Use the Web `scheduled_job.completed` JSON event (`event_name`, `job_name: web.uts_account_import`) in the production Web logs. Confirm the deployed collector extracts the JSON from `message` and scope the query to the Web project, production environment and cron path. Emit and query only fixed outcomes, controls and aggregate values. Do not add dimensions for account IDs, mailboxes, credentials, cursor positions or canary selectors.

- **Immediate investigation:** any nonzero `invariant_failure_count` or `conflict_count`. A refused stale snapshot is an expected delayed retry, not an invariant failure. Pause dispatch if the receiver rejects a previously supported response or a cross-account conflict appears; verify scope, deployment lane, authority, and identity mappings without reassigning an identity.
- **Stalled backlog:** alert when `drain_enabled` is true, `oldest_pending_seconds` exceeds 15 minutes and no `completed_count` is observed in a 15-minute window. Check recent deployment annotations, retry/throttle outcomes, lease expiry, and the scheduled route's status before changing capacity. Never override `Retry-After` by forcing another lease.
- **Sender failures:** investigate when `sender_failure_count` plus `throttled_count` reaches three in a 15-minute window of enabled runs. The two counters separate rate protection from other failures. Check UTS, STS, and DB health before resuming. A sender outage pauses the whole drain, not just the selected row.
- **Disabled versus missing:** `drain_enabled: false` is expected when off; do not treat it as stalled. Separately check for absent cron events when deployment annotations and the rollout record say scanning or dispatch should be on. No event is not a healthy value of zero.
- **Reconcile backfill:** read `candidate_count`, `eligible_count`, `queued_count`, and `refusal_counts` from `uts_account_import_checkpoint` for the configured `mode` and `scan` on the private Web primary. Counters and cursor commit together; a lost cron log does not erase a page. The `candidate_count`, `eligible_count`, `queued_count`, and `scan_refusal_*` log fields are page deltas, not the reconciliation ledger. Use `completed_count`, `retry_count`, `drain_refusal_*`, and backlog age to follow queue settlement. Retries and re-admissions can span windows. Annotate pauses, lane changes, scan resets and canary expansions in the deployment record rather than adding sensitive data to telemetry.
