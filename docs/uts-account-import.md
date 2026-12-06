# Web account mirror into UTS

The Web app pushes a mirror snapshot of each account to UTS on the runtime paths below. The bulk
backfill scanner is gone: every account that existed when the backfill ran has been imported, so
the mirror now follows live user activity only. The `uts-account-import` cron stays as the
scheduled drain for the live account-copy outbox rows that activity queues: with
`UTS_ACCOUNT_IMPORT_DRAIN=all` (or `canary` for the one pinned account) it dispatches queued
snapshots, and with the drain off it returns without reading secrets or doing work. It never
scans accounts and never takes a user selector or mode from a request. A legacy
`UTS_ACCOUNT_IMPORT_BACKFILL` flag still set in deployment keeps its send fences: `dry-run`
dispatches nothing, and `canary` never widens an `all` drain past the pinned account.

## When a snapshot is sent

`webAccountCopyEnabled()` decides the snapshot shape on its own: `UTS_WEB_ACCOUNT_COPY=on`, or
`UTS_BROWSER_SESSIONS=on` in a deployment UTS serves `kilo-web` for. The on-demand sign-in copy
(`POST /api/internal/uts/sign-in/resolve`) and the drain (`account-import-drain.ts`) both branch on
it, so mirror snapshots go out whether or not the legacy sender is on. `legacyWebAuthorityEnabled()`
needs `UTS_WEB_AUTHORITY_SCRUB=on` and `UTS_WEB_AUTHORITY_OUTBOX=on`; with both it and the mirror on,
imports are still mirror snapshots. The on-demand copy never checks readiness. The snapshot's
`source_version` is `web_uts_authority.uts_web_authority_versions.source_version` when that row
exists.

Live account creation, sign-in, membership reconciliation and account deletion mark the account for
a mirror snapshot (`UTS_ACCOUNT_IMPORT_LAZY`, `UTS_ACCOUNT_IMPORT_RECORD_PROOF`). A confirmed
deletion erases the raw queue ID if a row exists and leaves a keyed fence.

## Receiver behavior

With `UTS_ACCOUNT_IMPORT_BULK_RECEIVER` unset, UTS writes those snapshots through `importSubjects`
(`services/uts/src/subjects/routes.ts`): no additional-provider list and no readiness-row read.
Only the readiness check is missing: provider continuity admission and the mirror's own checks
still run, including stale versions, prepared holds, mailbox conflicts, the SSO authority match and
deletion revocation. Setting the receiver to `on` selects the bulk writer for every mirror import;
that writer needs a parseable provider list and a fresh `web_authority_readiness` row before the
statement, and after it only when the statement returns `imported` (an `already_imported` replay is
not rechecked).

An unresolved provider receipt defers export from the primary. If its observation deadline passes
without a usable assertion, import cannot reuse that method's older mailbox proof. When receipts
overlap within the bounded provider window, a withdrawal wins over an affirmative assertion; a
later unambiguous observation can restore eligibility. Neither action removes the sign-in method.

An untagged or non-production callback does not prove the mailbox for a production import, even
when provider continuity approvals are off. If no independent method verifies the same primary
address, `mailbox_proof_refresh_required` keeps the account on Web until a fresh authenticated
observation can admit it.

An unresolved mailbox correction keeps that account from being sent again, even if another method
proves its primary address or proof recording is paused. The correction or authoritative method
removal must commit; age alone does not clear the hold.

Numeric cursors contain no raw Web account IDs; a user whose transaction commits after a cursor has
passed it needs a fresh signal. The queue is readable only on the Web primary, not with a replica
lease.

## Authority readiness responses

`GET /api/cron/uts-web-authority` answers `200` with `{ "enabled": false }` when neither the mirror
nor the legacy sender is configured, or no production or staging UTS environment resolves, before
it reads `CRON_SECRET`. A configured run answers `401` without the cron secret. A run that does not
publish (`UTS_WEB_AUTHORITY_HEARTBEAT` not `on`) answers `200` with `ready: false` whatever the
drain counts, and an accepted renewal answers `200` with `ready: true`. With publishing on and
readiness not established, the run answers `503` with `ready: false`: without both
`UTS_WEB_AUTHORITY_HOLD=on` and `UTS_WEB_ORGANIZATION_AUTHORITY_HOLD=on` it returns before
attempting a renewal, and with both on it also fails on a disabled drain, a dead, retry or expired
row.

With scrub enabled (`UTS_ACCOUNT_IMPORT_SCRUB=on`), confirmed deletion erases the raw queue ID if a
row exists and leaves a keyed fence, even after producers are paused. Only a genuinely absent
import table permits deletion to continue without cleanup. A failure to erase an existing row rolls
back account deletion so it can be retried without retaining the queue ID of an account marked
deleted. Keep the Web deletion digest key and scrub flag stable.
