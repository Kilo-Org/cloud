import {
  BLIND_WRITE_SLOT_TTL_MS,
  PENDING_REQUEST_TTL_MS,
  type SecretChangeOperation,
  type SecretChangeReasonCode,
  type SecretChangeRequestStatus,
  type SecretChangeRequestView,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';

/**
 * The production secret-change lifecycle as one state machine (Step 14):
 * `pending_approvals` -> `approved_awaiting_write` -> `executing` -> `executed`, with
 * `expired`, `rejected` and `failed` terminals. Pure transitions over one stored row;
 * `SecretCrudDO` persists them. One super-admin approval (never from the requester) gates
 * every production mutation and opens a single-use 8-hour blind-write slot bound to
 * the requester; only its SHA-256 hash is stored, and
 * claiming it (or claiming a delete) moves the row to `executing` atomically BEFORE any
 * Infisical call, so no second execution can start while one is in flight. A release back
 * to `approved_awaiting_write` is allowed only on a confirmed no-write outcome. No hash of
 * a secret value is ever stored or returned: the executed record keeps the Infisical
 * version alone.
 */
export type SecretChangeRow = {
  id: string;
  operation: SecretChangeOperation;
  folder: string;
  key: string;
  reasonCode: SecretChangeReasonCode;
  ticketRef: string;
  requesterSub: string;
  status: SecretChangeRequestStatus;
  approver1Sub: string | null;
  approver1At: number | null;
  approver2Sub: string | null;
  approver2At: number | null;
  /** The super-admin who rejected the request; approvers alone cannot name a rejection. */
  rejectedBySub: string | null;
  /** The delete-claim attempt that owns `executing`; only it may release a timed-out claim. */
  claimAttemptId: string | null;
  slotTokenHash: string | null;
  slotOpenCount: number;
  slotExpiresAt: number | null;
  slotConsumedAt: number | null;
  infisicalVersion: number | null;
  failureCode: string | null;
  createdAt: number;
  updatedAt: number;
};

export type Transition =
  | { ok: true; row: SecretChangeRow }
  | { ok: false; reason: SecretCrudRefusalReason };

function refused(reason: SecretCrudRefusalReason): Transition {
  return { ok: false, reason };
}

/**
 * Every stored approval must still sit on the live super-admin allowlist: a vote cast by
 * someone since removed must never gate an execution. Four call sites share this one rule.
 * Rows approved under the former two-approval quorum keep the second approver recorded, so
 * an in-flight legacy row still needs both votes live; a new row has only the first.
 */
export function approversStillAllowed(
  row: SecretChangeRow,
  superAdmins: readonly string[]
): boolean {
  return (
    row.approver1Sub !== null &&
    superAdmins.includes(row.approver1Sub) &&
    (row.approver2Sub === null || superAdmins.includes(row.approver2Sub))
  );
}

/** An execution left in flight past this grace from claim time is interrupted, not live. */
export const EXECUTING_GRACE_MS = 15 * 60 * 1000;

/**
 * Lazy but total expiry: a request still awaiting approval 72 hours after creation
 * expires, so a stale pending row can never hold its per-key lock or complete quorum on a
 * forgotten vote; awaiting rows at or past the slot window expire; an execution still in
 * flight `EXECUTING_GRACE_MS` after its claim fails. The claim is the row's last update:
 * both claim transitions stamp `updatedAt`, and nothing rewrites an `executing` row. Each
 * boundary is inclusive, the one predicate every expiry path (this transition and the
 * ledger's bulk list expiry) shares.
 */
export function expireIfStale(row: SecretChangeRow, now: number): SecretChangeRow {
  if (row.status === 'pending_approvals' && now >= row.createdAt + PENDING_REQUEST_TTL_MS) {
    return { ...row, status: 'expired', claimAttemptId: null, slotTokenHash: null, updatedAt: now };
  }
  if (row.status === 'executing' && now >= row.updatedAt + EXECUTING_GRACE_MS) {
    return {
      ...row,
      status: 'failed',
      slotTokenHash: null,
      failureCode: 'execution_interrupted',
      updatedAt: now,
    };
  }
  if (row.status !== 'approved_awaiting_write') return row;
  // The approval window ends at the stored slot expiry or 8 hours after the first approval,
  // whichever comes first. Legacy delete rows approved before a slot expiry was stored carry
  // none, so the approval time alone must still bound them.
  const approvalDeadline =
    row.approver1At === null ? null : row.approver1At + BLIND_WRITE_SLOT_TTL_MS;
  const deadline =
    row.slotExpiresAt === null
      ? approvalDeadline
      : approvalDeadline === null
        ? row.slotExpiresAt
        : Math.min(row.slotExpiresAt, approvalDeadline);
  if (deadline !== null && now >= deadline) {
    return { ...row, status: 'expired', claimAttemptId: null, slotTokenHash: null, updatedAt: now };
  }
  return row;
}

export type SecretCrudDecision = 'approve' | 'reject';

/**
 * The single source of truth for who may decide a secret-change request: approve requires a
 * pending request, reject also revokes an approved request before write claim; the requester
 * can never decide on their own request, and when a live allowlist is supplied the approver
 * must still be on it. Callers run `expireIfStale` first.
 */
export function decisionRefusal(
  row: SecretChangeRow,
  approverSub: string,
  decision: SecretCrudDecision,
  superAdmins?: readonly string[]
): SecretCrudRefusalReason | null {
  if (decision === 'approve') {
    if (row.status !== 'pending_approvals') return 'request_not_pending';
  } else if (row.status !== 'pending_approvals' && row.status !== 'approved_awaiting_write') {
    return 'request_not_pending';
  }
  if (approverSub === row.requesterSub) return 'self_approval';
  if (superAdmins !== undefined && !superAdmins.includes(approverSub)) return 'not_super_admin';
  return null;
}

export function applyApproval(
  input: SecretChangeRow,
  approverSub: string,
  now: number,
  superAdmins: readonly string[]
): Transition & { fullyApproved?: boolean } {
  const row = expireIfStale(input, now);
  const refusal = decisionRefusal(row, approverSub, 'approve', superAdmins);
  if (refusal !== null) return refused(refusal);
  // One approval completes the quorum. A legacy pending row whose first vote came from a
  // since-removed super-admin is likewise completed here: the live approver replaces the
  // void vote, and no second vote is recorded.
  return {
    ok: true,
    fullyApproved: true,
    row: {
      ...row,
      approver1Sub: approverSub,
      approver1At: now,
      approver2Sub: null,
      approver2At: null,
      status: 'approved_awaiting_write',
      slotExpiresAt: now + BLIND_WRITE_SLOT_TTL_MS,
      updatedAt: now,
    },
  };
}

/**
 * A live super-admin other than the requester rejects a pending request, or revokes an
 * approved one before its write is claimed: the slot is cancelled and the per-key lock
 * released at once, instead of holding the key for the rest of the slot window.
 */
export function applyReject(input: SecretChangeRow, approverSub: string, now: number): Transition {
  const row = expireIfStale(input, now);
  const refusal = decisionRefusal(row, approverSub, 'reject');
  if (refusal !== null) return refused(refusal);
  return {
    ok: true,
    row: {
      ...row,
      status: 'rejected',
      rejectedBySub: approverSub,
      slotTokenHash: null,
      slotExpiresAt: null,
      updatedAt: now,
    },
  };
}

/**
 * Issues (or re-issues, invalidating the previous token) the blind-write slot token hash.
 * Only the requester, only for a `create`/`update` request awaiting write inside its window;
 * a `delete` approval can never open a write slot.
 */
export function applyOpenSlot(
  input: SecretChangeRow,
  sub: string,
  slotTokenHash: string,
  now: number,
  superAdmins: readonly string[]
): Transition {
  const row = expireIfStale(input, now);
  if (row.operation === 'delete') return refused('operation_mismatch');
  if (row.status === 'executing') return refused('already_executing');
  // Still one consumption per approval: a slot whose token was already claimed can never
  // reopen. An unconsumed slot may be reopened, because a lost open-slot reply would
  // otherwise strand the approval; the newest hash replaces the old one atomically, so
  // only the newest token ever works and the original 8-hour window is unchanged.
  if (row.slotConsumedAt !== null) return refused('slot_consumed');
  if (row.status === 'expired') return refused('slot_expired');
  if (row.status !== 'approved_awaiting_write') return refused('request_not_awaiting_write');
  if (!approversStillAllowed(row, superAdmins)) return refused('approver_revoked');
  if (sub !== row.requesterSub) return refused('not_requester');
  return {
    ok: true,
    row: {
      ...row,
      slotTokenHash,
      slotOpenCount: row.slotOpenCount + 1,
      slotConsumedAt: null,
      updatedAt: now,
    },
  };
}

/**
 * Atomically claims the blind-write slot for execution: requester-bound, unexpired,
 * never reused. When `slotTokenHash` is given (legacy slot clients) the exact hash is
 * verified; when it is `undefined` (direct claim) the same requester/state/expiry and
 * single-use checks apply without a token, exactly like `applyClaimDelete`. The row
 * moves to `executing` in the same transition, before any Infisical call, so no second
 * write can start while this one is in flight.
 */
export function applyConsumeSlot(
  input: SecretChangeRow,
  sub: string,
  slotTokenHash: string | undefined,
  now: number,
  superAdmins: readonly string[]
): Transition {
  const row = expireIfStale(input, now);
  if (row.operation === 'delete') return refused('operation_mismatch');
  if (row.status === 'executing') return refused('already_executing');
  if (row.status === 'expired') return refused('slot_expired');
  if (row.status !== 'approved_awaiting_write') return refused('request_not_awaiting_write');
  if (!approversStillAllowed(row, superAdmins)) return refused('approver_revoked');
  if (sub !== row.requesterSub) return refused('not_requester');
  if (
    slotTokenHash !== undefined &&
    (row.slotTokenHash === null || row.slotTokenHash !== slotTokenHash)
  ) {
    return refused('slot_invalid');
  }
  if (row.slotConsumedAt !== null) return refused('slot_consumed');
  return { ok: true, row: { ...row, status: 'executing', slotConsumedAt: now, updatedAt: now } };
}

/**
 * Atomically claims an approved delete for execution: requester-bound, non-expired,
 * `delete` rows only. A write approval can never claim the delete path.
 */
export function applyClaimDelete(
  input: SecretChangeRow,
  sub: string,
  now: number,
  attemptId: string,
  superAdmins: readonly string[]
): Transition {
  const row = expireIfStale(input, now);
  if (row.operation !== 'delete') return refused('operation_mismatch');
  if (row.status === 'executing') return refused('already_executing');
  if (row.status === 'expired') return refused('slot_expired');
  if (row.status !== 'approved_awaiting_write') return refused('request_not_awaiting_write');
  if (!approversStillAllowed(row, superAdmins)) return refused('approver_revoked');
  if (sub !== row.requesterSub) return refused('not_requester');
  return {
    ok: true,
    row: { ...row, status: 'executing', claimAttemptId: attemptId, updatedAt: now },
  };
}

/**
 * Releases a delete claim whose execution never started (its claim call timed out after
 * the ledger committed `executing`): only the attempt that owns the claim may release
 * it, and only back to `approved_awaiting_write`.
 */
export function applyReleaseDeleteClaim(
  input: SecretChangeRow,
  attemptId: string,
  now: number
): Transition {
  const row = expireIfStale(input, now);
  if (row.status !== 'executing' || row.claimAttemptId !== attemptId) {
    return refused('request_not_awaiting_write');
  }
  return {
    ok: true,
    row: { ...row, status: 'approved_awaiting_write', claimAttemptId: null, updatedAt: now },
  };
}

/**
 * Releases an execution claim after a confirmed no-write outcome (a gate refused, or
 * Infisical answered conflict/not-found before mutating). The slot token is burned; the
 * requester re-opens a fresh slot inside the original window.
 */
export function applyReleaseExecution(input: SecretChangeRow, now: number): Transition {
  const row = expireIfStale(input, now);
  if (row.status !== 'executing') return refused('request_not_awaiting_write');
  return {
    ok: true,
    row: {
      ...row,
      status: 'approved_awaiting_write',
      claimAttemptId: null,
      slotTokenHash: null,
      slotConsumedAt: null,
      updatedAt: now,
    },
  };
}

export function applyExecuted(
  row: SecretChangeRow,
  outcome: { infisicalVersion: number | null },
  now: number
): SecretChangeRow {
  return {
    ...row,
    status: 'executed',
    slotTokenHash: null,
    infisicalVersion: outcome.infisicalVersion,
    updatedAt: now,
  };
}

export function applyFailed(
  row: SecretChangeRow,
  failureCode: string,
  now: number
): SecretChangeRow {
  return { ...row, status: 'failed', slotTokenHash: null, failureCode, updatedAt: now };
}

export function toView(
  row: SecretChangeRow,
  options?: { includeRejectedBy?: boolean }
): SecretChangeRequestView {
  return {
    id: row.id,
    operation: row.operation,
    folder: row.folder,
    key: row.key,
    reasonCode: row.reasonCode,
    ticketRef: row.ticketRef,
    requesterSub: row.requesterSub,
    status: row.status,
    approver1Sub: row.approver1Sub,
    approver2Sub: row.approver2Sub,
    ...(options?.includeRejectedBy === true ? { rejectedBySub: row.rejectedBySub } : {}),
    approvals: (row.approver1Sub === null ? 0 : 1) + (row.approver2Sub === null ? 0 : 1),
    slotExpiresAt: row.slotExpiresAt === null ? null : new Date(row.slotExpiresAt).toISOString(),
    infisicalVersion: row.infisicalVersion,
    failureCode: row.failureCode,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}
