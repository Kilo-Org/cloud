# Web account mirror into UTS

The Web app pushes a mirror snapshot of each account to UTS on the runtime paths below. The bulk
backfill scanner is gone: every account that existed when the backfill ran has been imported, so
the mirror now follows live user activity only. The `uts-account-import` cron stays as the
scheduled drain for the live account-copy outbox rows that activity queues: with
`UTS_ACCOUNT_IMPORT_DRAIN=all` it dispatches queued snapshots, and with the drain off it returns
without reading secrets or doing work. It never
scans accounts and never takes a user selector or mode from a request.

## When a snapshot is sent

In production, Web sends mirror snapshots even when browser sign-in rolls back to NextAuth.
Outside production, mirroring requires UTS browser sessions. The on-demand sign-in copy
(`POST /api/internal/uts/sign-in/resolve`) and the drain (`account-import-drain.ts`) both branch
on `webAccountCopyEnabled()`, so mirror snapshots go out whenever account copy is enabled. The
on-demand copy never checks readiness. Its capability and mailbox-recovery headers, and the
provider observation needed to prove a mailbox recovery, are described in
`services/uts/README.md` under "Lazy import resolve". The snapshot's
`source_version` is `web_uts_authority.uts_web_authority_versions.source_version` when that row
exists.

Live account creation, sign-in and membership reconciliation mark the account for a mirror
snapshot when account import is enabled. Account deletion does not queue a snapshot: it fences
the import row as deleted, scrubs the raw account ID, and the drain only claims pending rows, so
it skips that row. A deleted-status snapshot can still be sent through the snapshot builder if a
row is pending while the account is being deleted. A confirmed deletion erases the raw queue ID
if a row exists and leaves a keyed fence.

## Receiver behavior

With `UTS_ACCOUNT_IMPORT_BULK_RECEIVER` unset, UTS writes those snapshots through `importSubjects`
(`services/uts/src/subjects/routes.ts`): no additional-provider list and no readiness-row read.
Only the readiness check is missing: provider continuity admission and the mirror's own checks
still run, including stale versions, prepared holds, mailbox conflicts, the SSO authority match and
deletion revocation. Setting the receiver to `on` selects the bulk writer for every mirror import;
that writer needs a parseable provider list and a fresh `web_authority_readiness` row both before
and after reconciliation regardless of outcome, including `already_imported` replays. If readiness
expires after reconciliation, it rolls back and returns `not_ready`.

An unresolved provider receipt defers export from the primary. If its observation deadline passes
without a usable assertion, import cannot reuse that method's older mailbox proof. When receipts
overlap within the bounded provider window, a withdrawal wins over an affirmative assertion; a
later unambiguous observation can restore eligibility. Neither action removes the sign-in method.

An untagged or non-production callback does not prove the mailbox for a production import, even
when provider continuity approvals are off. If no independent method verifies the same primary
address, `mailbox_proof_refresh_required` keeps the account on Web until a fresh authenticated
observation can admit it.

An unresolved mailbox correction keeps that account from being sent again, even if another method
proves its primary address. The correction or authoritative method removal must commit; age alone
does not clear the hold.

Numeric cursors contain no raw Web account IDs; a user whose transaction commits after a cursor has
passed it needs a fresh signal. The queue is readable only on the Web primary, not with a replica
lease.

## Authority readiness responses

`GET /api/cron/uts-web-authority` answers `200` with `{ "enabled": false }` when account copy is
disabled, or no production UTS environment resolves, before it reads `CRON_SECRET`. A configured
run answers `401` without the cron secret. A run that does not publish
(`UTS_WEB_AUTHORITY_HEARTBEAT` not `on`) answers `200` with `ready: false` whatever the drain
counts, and an accepted renewal answers `200` with `ready: true`. With publishing on and readiness
not established, the run answers `503` with `ready: false`: it fails on a disabled drain, a dead,
retry or expired row, an unsettled hold, or a refused renewal. Hold draining, non-blocking readiness
renewal, and writer transaction validation still require `UTS_WEB_AUTHORITY_HOLD=on`; without it
they stay disabled even when account copy is enabled.

Confirmed deletion erases the raw queue ID if a row exists and leaves a keyed fence, even after
producers are paused. Only a genuinely absent import table permits deletion to continue without
cleanup. A failure to erase an existing row rolls back account deletion so it can be retried
without retaining the queue ID of an account marked deleted. Keep the Web deletion digest key
stable.
