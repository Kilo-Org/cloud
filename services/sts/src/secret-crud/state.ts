import {
  BLIND_WRITE_SLOT_TTL_MS,
  type SecretChangeOperation,
  type SecretChangeReasonCode,
  type SecretChangeRequestStatus,
  type SecretChangeRequestView,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';

/**
 * The production secret-change lifecycle as one state machine (Step 14):
 * `pending_approvals` -> `approved_awaiting_write` -> `executed`, with `expired`, `rejected`
 * and `failed` terminals. Pure transitions over one stored row; `SecretCrudDO` persists them.
 * Two DISTINCT super-admin approvals, neither from the requester, gate every production
 * mutation. The second approval opens a single-use 15-minute blind-write slot bound to the
 * requester; only its SHA-256 hash is ever stored.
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
  slotTokenHash: string | null;
  slotExpiresAt: number | null;
  slotConsumedAt: number | null;
  blindFingerprint: string | null;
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

/** An awaiting-write row past its slot expiry is expired; the transition is lazy but total. */
export function expireIfStale(row: SecretChangeRow, now: number): SecretChangeRow {
  if (
    row.status === 'approved_awaiting_write' &&
    row.slotExpiresAt !== null &&
    now > row.slotExpiresAt
  ) {
    return { ...row, status: 'expired', slotTokenHash: null, updatedAt: now };
  }
  return row;
}

export function applyApproval(
  input: SecretChangeRow,
  approverSub: string,
  now: number
): Transition & { fullyApproved?: boolean } {
  const row = expireIfStale(input, now);
  if (row.status !== 'pending_approvals') return refused('request_not_pending');
  if (approverSub === row.requesterSub) return refused('self_approval');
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
  return { ok: true, row: { ...row, status: 'rejected', slotTokenHash: null, updatedAt: now } };
}

/**
 * Issues (or re-issues, invalidating the previous token) the blind-write slot token hash. Only
 * the requester, only while awaiting write and inside the 15-minute window.
 */
export function applyOpenSlot(
  input: SecretChangeRow,
  sub: string,
  slotTokenHash: string,
  now: number
): Transition {
  const row = expireIfStale(input, now);
  if (row.status === 'expired') return refused('slot_expired');
  if (row.status !== 'approved_awaiting_write') return refused('request_not_awaiting_write');
  if (sub !== row.requesterSub) return refused('not_requester');
  return {
    ok: true,
    row: { ...row, slotTokenHash, slotConsumedAt: null, updatedAt: now },
  };
}

/** Atomically consumes the slot: exact hash, requester-bound, unexpired, never reused. */
export function applyConsumeSlot(
  input: SecretChangeRow,
  sub: string,
  slotTokenHash: string,
  now: number
): Transition {
  const row = expireIfStale(input, now);
  if (row.status === 'expired') return refused('slot_expired');
  if (row.status !== 'approved_awaiting_write') return refused('request_not_awaiting_write');
  if (sub !== row.requesterSub) return refused('not_requester');
  if (row.slotTokenHash === null || row.slotTokenHash !== slotTokenHash) {
    return refused('slot_invalid');
  }
  if (row.slotConsumedAt !== null) return refused('slot_consumed');
  return { ok: true, row: { ...row, slotConsumedAt: now, updatedAt: now } };
}

export function applyExecuted(
  row: SecretChangeRow,
  outcome: { blindFingerprint: string | null; infisicalVersion: number | null },
  now: number
): SecretChangeRow {
  return {
    ...row,
    status: 'executed',
    slotTokenHash: null,
    blindFingerprint: outcome.blindFingerprint,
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
    blindFingerprint: row.blindFingerprint,
    infisicalVersion: row.infisicalVersion,
    failureCode: row.failureCode,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}
