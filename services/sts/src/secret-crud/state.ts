import {
  BLIND_WRITE_SLOT_TTL_MS,
  FIRST_APPROVAL_TTL_MS,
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
 * `SecretCrudDO` persists them. Two DISTINCT super-admin approvals, neither from the
 * requester, gate every production mutation. The second approval opens a single-use
 * 15-minute blind-write slot bound to the requester; only its SHA-256 hash is stored, and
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
 * Both stored approvals must still sit on the live super-admin allowlist: a vote cast by
 * someone since removed must never gate an execution. Three call sites share this one rule.
 */
function approversStillAllowed(row: SecretChangeRow, superAdmins: readonly string[]): boolean {
  return (
    row.approver1Sub !== null &&
    superAdmins.includes(row.approver1Sub) &&
    row.approver2Sub !== null &&
    superAdmins.includes(row.approver2Sub)
  );
}

/** An execution left in flight past its slot window plus this grace is interrupted, not live. */
export const EXECUTING_GRACE_MS = 15 * 60 * 1000;

/**
 * Lazy but total expiry: a request still awaiting approvals 72 hours after creation (or
 * 24 hours after a lone first approval) expires, so a stale pending row can never hold its
 * per-key lock or complete quorum on a forgotten vote; awaiting rows at or past the slot
 * window expire; stuck executions fail. Each boundary is inclusive, the one predicate every
 * expiry path (this transition and the ledger's bulk list expiry) shares.
 */
export function expireIfStale(row: SecretChangeRow, now: number): SecretChangeRow {
  if (
    row.status === 'pending_approvals' &&
    (now >= row.createdAt + PENDING_REQUEST_TTL_MS ||
      (row.approver1At !== null &&
        row.approver2Sub === null &&
        now >= row.approver1At + FIRST_APPROVAL_TTL_MS))
  ) {
    return { ...row, status: 'expired', claimAttemptId: null, slotTokenHash: null, updatedAt: now };
  }
  if (row.slotExpiresAt === null) return row;
  if (row.status === 'approved_awaiting_write' && now >= row.slotExpiresAt) {
    return { ...row, status: 'expired', claimAttemptId: null, slotTokenHash: null, updatedAt: now };
  }
  if (row.status === 'executing' && now >= row.slotExpiresAt + EXECUTING_GRACE_MS) {
    return {
      ...row,
      status: 'failed',
      slotTokenHash: null,
      failureCode: 'execution_interrupted',
      updatedAt: now,
    };
  }
  return row;
}

export function applyApproval(
  input: SecretChangeRow,
  approverSub: string,
  now: number,
  superAdmins: readonly string[]
): Transition & { fullyApproved?: boolean } {
  const row = expireIfStale(input, now);
  if (row.status !== 'pending_approvals') return refused('request_not_pending');
  if (approverSub === row.requesterSub) return refused('self_approval');
  if (!superAdmins.includes(approverSub)) return refused('not_super_admin');
  if (row.approver1Sub !== null && !superAdmins.includes(row.approver1Sub)) {
    // The first approval came from someone since removed from the allowlist: their vote is
    // void. Record this valid approval in its place instead of granting quorum.
    return {
      ok: true,
      fullyApproved: false,
      row: {
        ...row,
        approver1Sub: approverSub,
        approver1At: now,
        approver2Sub: null,
        approver2At: null,
        updatedAt: now,
      },
    };
  }
  if (row.approver1Sub === null) {
    return {
      ok: true,
      fullyApproved: false,
      row: { ...row, approver1Sub: approverSub, approver1At: now, updatedAt: now },
    };
  }
  if (approverSub === row.approver1Sub) return refused('duplicate_approver');
  return {
    ok: true,
    fullyApproved: true,
    row: {
      ...row,
      approver2Sub: approverSub,
      approver2At: now,
      status: 'approved_awaiting_write',
      slotExpiresAt: now + BLIND_WRITE_SLOT_TTL_MS,
      updatedAt: now,
    },
  };
}

export function applyReject(input: SecretChangeRow, approverSub: string, now: number): Transition {
  const row = expireIfStale(input, now);
  if (row.status !== 'pending_approvals') return refused('request_not_pending');
  if (approverSub === row.requesterSub) return refused('self_approval');
  return {
    ok: true,
    row: {
      ...row,
      status: 'rejected',
      rejectedBySub: approverSub,
      slotTokenHash: null,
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
  // otherwise strand both approvals; the newest hash replaces the old one atomically, so
  // only the newest token ever works and the original 15-minute window is unchanged.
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
 * Atomically claims the blind-write slot for execution: exact hash, requester-bound,
 * unexpired, never reused. The row moves to `executing` in the same transition, before any
 * Infisical call, so no second slot can open while the write is in flight.
 */
export function applyConsumeSlot(
  input: SecretChangeRow,
  sub: string,
  slotTokenHash: string,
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
  if (row.slotTokenHash === null || row.slotTokenHash !== slotTokenHash) {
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

export function toView(row: SecretChangeRow): SecretChangeRequestView {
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
    approvals: (row.approver1Sub === null ? 0 : 1) + (row.approver2Sub === null ? 0 : 1),
    slotExpiresAt: row.slotExpiresAt === null ? null : new Date(row.slotExpiresAt).toISOString(),
    infisicalVersion: row.infisicalVersion,
    failureCode: row.failureCode,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}
