import { DurableObject } from 'cloudflare:workers';
import {
  APPROVAL_CHALLENGE_TTL_MS,
  type SecretChangeOperation,
  type SecretChangeReasonCode,
  type SecretChangeRequestView,
  type SecretCrudChallengeLookupResult,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';
import type { Env } from '../env';
import {
  applyApproval,
  applyClaimDelete,
  applyConsumeSlot,
  applyExecuted,
  applyFailed,
  applyOpenSlot,
  applyReject,
  applyReleaseExecution,
  expireIfStale,
  toView,
  type SecretChangeRow,
} from '../secret-crud/state';

/**
 * The production secret-change approval ledger (Step 14). It lives here, not in App Postgres:
 * the web app holds full DML on App Postgres, so approval rows there could be forged by a
 * compromised web deployment. This object is the only store of request/approval state,
 * blind-write slot hashes, single-use approval challenges and spent staff-token `jti`s; the
 * Worker verifies staff/super-admin identity cryptographically before every call into it.
 * One object per environment (`secret-crud:<environment>`), EU jurisdiction like every other
 * STS object. No secret value (and no hash of one) ever reaches this object.
 */

type StoredRow = {
  id: string;
  operation: string;
  folder: string;
  key: string;
  reason_code: string;
  ticket_ref: string;
  requester_sub: string;
  status: string;
  approver1_sub: string | null;
  approver1_at: number | null;
  approver2_sub: string | null;
  approver2_at: number | null;
  slot_token_hash: string | null;
  slot_open_count: number;
  slot_expires_at: number | null;
  slot_consumed_at: number | null;
  infisical_version: number | null;
  failure_code: string | null;
  created_at: number;
  updated_at: number;
};

type ChallengeRow = {
  approver_sub: string;
  decision: string;
  nonce_hash: string;
  expires_at: number;
  consumed_at: number | null;
};

type FenceRow = { request_id: string; expires_at: number };

/** How long one delete execution may fence out reference-creating writes. */
export const DELETE_FENCE_TTL_MS = 60_000;

export type CrudDoResult =
  | { ok: true; request: SecretChangeRequestView; fullyApproved?: boolean }
  | { ok: false; reason: SecretCrudRefusalReason };

function fromStored(row: StoredRow): SecretChangeRow {
  return {
    id: row.id,
    operation: row.operation as SecretChangeOperation,
    folder: row.folder,
    key: row.key,
    reasonCode: row.reason_code as SecretChangeReasonCode,
    ticketRef: row.ticket_ref,
    requesterSub: row.requester_sub,
    status: row.status as SecretChangeRow['status'],
    approver1Sub: row.approver1_sub,
    approver1At: row.approver1_at,
    approver2Sub: row.approver2_sub,
    approver2At: row.approver2_at,
    slotTokenHash: row.slot_token_hash,
    slotOpenCount: row.slot_open_count,
    slotExpiresAt: row.slot_expires_at,
    slotConsumedAt: row.slot_consumed_at,
    infisicalVersion: row.infisical_version,
    failureCode: row.failure_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const ACTIVE_STATUSES = `('pending_approvals', 'approved_awaiting_write', 'executing')`;

function parseCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  if (cursor === undefined) return null;
  const split = cursor.indexOf(':');
  if (split <= 0) return null;
  const createdAt = Number(cursor.slice(0, split));
  const id = cursor.slice(split + 1);
  return Number.isFinite(createdAt) && id.length > 0 ? { createdAt, id } : null;
}

export class SecretCrudDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS secret_change_requests (
          id TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          folder TEXT NOT NULL,
          key TEXT NOT NULL,
          reason_code TEXT NOT NULL,
          ticket_ref TEXT NOT NULL,
          requester_sub TEXT NOT NULL,
          status TEXT NOT NULL,
          approver1_sub TEXT,
          approver1_at INTEGER,
          approver2_sub TEXT,
          approver2_at INTEGER,
          slot_token_hash TEXT,
          slot_open_count INTEGER NOT NULL DEFAULT 0,
          slot_expires_at INTEGER,
          slot_consumed_at INTEGER,
          infisical_version INTEGER,
          failure_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_secret_change_status_created
          ON secret_change_requests (status, created_at);
        CREATE TABLE IF NOT EXISTS approval_challenges (
          request_id TEXT NOT NULL,
          approver_sub TEXT NOT NULL,
          decision TEXT NOT NULL DEFAULT 'approve',
          nonce_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at INTEGER,
          PRIMARY KEY (request_id, approver_sub)
        );
        CREATE TABLE IF NOT EXISTS used_staff_jtis (
          jti TEXT PRIMARY KEY,
          used_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS delete_fence (
          request_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS active_writes (
          write_id TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS unresolved_writes (
          write_id TEXT PRIMARY KEY,
          environment TEXT NOT NULL,
          folder TEXT NOT NULL,
          key TEXT NOT NULL,
          version_before INTEGER,
          created_at INTEGER NOT NULL
        );
      `);
      // Any object created before the decision was recorded with the challenge gains it
      // here; SQLite has no ADD COLUMN IF NOT EXISTS, so a duplicate add is expected once.
      try {
        ctx.storage.sql.exec(
          `ALTER TABLE approval_challenges ADD COLUMN decision TEXT NOT NULL DEFAULT 'approve'`
        );
      } catch {
        // The column already exists.
      }
    });
  }

  #get(id: string): SecretChangeRow | null {
    const rows = this.ctx.storage.sql
      .exec<StoredRow>('SELECT * FROM secret_change_requests WHERE id = ?', id)
      .toArray();
    return rows.length === 0 ? null : fromStored(rows[0]);
  }

  #save(row: SecretChangeRow): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO secret_change_requests (
         id, operation, folder, key, reason_code, ticket_ref, requester_sub, status,
         approver1_sub, approver1_at, approver2_sub, approver2_at, slot_token_hash,
         slot_open_count, slot_expires_at, slot_consumed_at, infisical_version,
         failure_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status, approver1_sub = excluded.approver1_sub,
         approver1_at = excluded.approver1_at, approver2_sub = excluded.approver2_sub,
         approver2_at = excluded.approver2_at, slot_token_hash = excluded.slot_token_hash,
         slot_open_count = excluded.slot_open_count,
         slot_expires_at = excluded.slot_expires_at, slot_consumed_at = excluded.slot_consumed_at,
         infisical_version = excluded.infisical_version, failure_code = excluded.failure_code,
         updated_at = excluded.updated_at`,
      row.id,
      row.operation,
      row.folder,
      row.key,
      row.reasonCode,
      row.ticketRef,
      row.requesterSub,
      row.status,
      row.approver1Sub,
      row.approver1At,
      row.approver2Sub,
      row.approver2At,
      row.slotTokenHash,
      row.slotOpenCount,
      row.slotExpiresAt,
      row.slotConsumedAt,
      row.infisicalVersion,
      row.failureCode,
      row.createdAt,
      row.updatedAt
    );
  }

  /** Loads a row with lazy expiry applied and persisted, so no caller sees a stale slot. */
  #load(id: string, now: number): SecretChangeRow | null {
    const row = this.#get(id);
    if (row === null) return null;
    const current = expireIfStale(row, now);
    if (current !== row) this.#save(current);
    return current;
  }

  submit(params: {
    id: string;
    operation: SecretChangeOperation;
    folder: string;
    key: string;
    reasonCode: SecretChangeReasonCode;
    ticketRef: string;
    requesterSub: string;
    now: number;
  }): CrudDoResult {
    const pending = this.ctx.storage.sql
      .exec<StoredRow>(
        `SELECT * FROM secret_change_requests
         WHERE folder = ? AND key = ? AND operation = ?
           AND status IN ${ACTIVE_STATUSES}`,
        params.folder,
        params.key,
        params.operation
      )
      .toArray()
      .map(fromStored)
      .filter(row => expireIfStale(row, params.now).status !== 'expired');
    if (pending.length > 0) return { ok: false, reason: 'duplicate_pending_request' };
    const row: SecretChangeRow = {
      id: params.id,
      operation: params.operation,
      folder: params.folder,
      key: params.key,
      reasonCode: params.reasonCode,
      ticketRef: params.ticketRef,
      requesterSub: params.requesterSub,
      status: 'pending_approvals',
      approver1Sub: null,
      approver1At: null,
      approver2Sub: null,
      approver2At: null,
      slotTokenHash: null,
      slotOpenCount: 0,
      slotExpiresAt: null,
      slotConsumedAt: null,
      infisicalVersion: null,
      failureCode: null,
      createdAt: params.now,
      updatedAt: params.now,
    };
    this.#save(row);
    return { ok: true, request: toView(row) };
  }

  /**
   * Active rows page separately from history so an old pending request can never fall out
   * of the approval queue. Stale rows are expired in SQL BEFORE paging, so the page never
   * spends slots on dead rows; `activeHasMore`/`activeCursor` say when more active rows
   * remain past this page instead of dropping them silently.
   */
  list(params: { now: number; limit: number; activeCursor?: string }): {
    requests: SecretChangeRequestView[];
    activeHasMore: boolean;
    activeCursor: string | null;
  } {
    this.ctx.storage.sql.exec(
      `UPDATE secret_change_requests SET status = 'expired', slot_token_hash = NULL, updated_at = ?
       WHERE status = 'approved_awaiting_write' AND slot_expires_at IS NOT NULL AND slot_expires_at <= ?`,
      params.now,
      params.now
    );
    this.ctx.storage.sql.exec(
      `UPDATE secret_change_requests SET status = 'failed', slot_token_hash = NULL,
         failure_code = 'execution_interrupted', updated_at = ?
       WHERE status = 'executing' AND slot_expires_at IS NOT NULL AND slot_expires_at + ? <= ?`,
      params.now,
      15 * 60 * 1000,
      params.now
    );
    const read = (sql: string, ...args: (string | number)[]) =>
      this.ctx.storage.sql
        .exec<StoredRow>(sql, ...args)
        .toArray()
        .map(fromStored);
    const cursor = parseCursor(params.activeCursor);
    const activePage = read(
      cursor === null
        ? `SELECT * FROM secret_change_requests WHERE status IN ${ACTIVE_STATUSES}
           ORDER BY created_at DESC, id DESC LIMIT ?`
        : `SELECT * FROM secret_change_requests WHERE status IN ${ACTIVE_STATUSES}
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...(cursor === null
        ? [params.limit + 1]
        : [cursor.createdAt, cursor.createdAt, cursor.id, params.limit + 1])
    );
    const activeHasMore = activePage.length > params.limit;
    const active = activeHasMore ? activePage.slice(0, params.limit) : activePage;
    const lastActive = active[active.length - 1];
    const history =
      params.activeCursor === undefined
        ? read(
            `SELECT * FROM secret_change_requests WHERE status NOT IN ${ACTIVE_STATUSES} ORDER BY created_at DESC LIMIT ?`,
            params.limit
          )
        : [];
    const byId = new Map<string, SecretChangeRow>();
    for (const row of [...active, ...history]) {
      const current = expireIfStale(row, params.now);
      if (current !== row) this.#save(current);
      byId.set(current.id, current);
    }
    return {
      requests: [...byId.values()]
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
        .map(toView),
      activeHasMore,
      activeCursor:
        activeHasMore && lastActive !== undefined
          ? `${lastActive.createdAt}:${lastActive.id}`
          : null,
    };
  }

  /**
   * Issues the single-use approval challenge for one (request, approver): the nonce the BFF
   * must present back on approve/reject, so one approval action can never be replayed onto
   * another request. Only its hash is stored; re-issuing invalidates the previous nonce.
   */
  issueChallenge(params: {
    requestId: string;
    approverSub: string;
    decision: 'approve' | 'reject';
    nonceHash: string;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    if (row.status !== 'pending_approvals') return { ok: false, reason: 'request_not_pending' };
    this.ctx.storage.sql.exec(
      `INSERT INTO approval_challenges (request_id, approver_sub, decision, nonce_hash, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(request_id, approver_sub) DO UPDATE SET
         decision = excluded.decision, nonce_hash = excluded.nonce_hash,
         expires_at = excluded.expires_at, consumed_at = NULL`,
      params.requestId,
      params.approverSub,
      params.decision,
      params.nonceHash,
      params.now + APPROVAL_CHALLENGE_TTL_MS
    );
    return { ok: true, request: toView(row) };
  }

  /**
   * The canonical change behind one live challenge nonce, for the UTS-origin confirmation
   * page (via the broker, caller `uts` only). The nonce hash identifies the challenge and
   * its approver; every other field comes from this ledger, never from the caller.
   */
  challengeView(params: {
    requestId: string;
    nonceHash: string;
    now: number;
  }): SecretCrudChallengeLookupResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null || row.status !== 'pending_approvals') return null;
    const challenges = this.ctx.storage.sql
      .exec<ChallengeRow>(
        'SELECT approver_sub, decision, nonce_hash, expires_at, consumed_at FROM approval_challenges WHERE request_id = ? AND nonce_hash = ?',
        params.requestId,
        params.nonceHash
      )
      .toArray();
    const challenge = challenges[0];
    if (
      challenge === undefined ||
      challenge.consumed_at !== null ||
      params.now > challenge.expires_at ||
      (challenge.decision !== 'approve' && challenge.decision !== 'reject')
    ) {
      return null;
    }
    return {
      decision: challenge.decision,
      operation: row.operation,
      environment: 'production',
      folder: row.folder,
      key: row.key,
      approverSub: challenge.approver_sub,
    };
  }

  /** Consumes the challenge and the staff token `jti`; either reuse refuses the decision. */
  #consumeChallenge(params: {
    requestId: string;
    approverSub: string;
    decision: 'approve' | 'reject';
    nonceHash: string;
    staffJti: string;
    now: number;
  }): SecretCrudRefusalReason | null {
    const rows = this.ctx.storage.sql
      .exec<ChallengeRow>(
        'SELECT approver_sub, decision, nonce_hash, expires_at, consumed_at FROM approval_challenges WHERE request_id = ? AND approver_sub = ?',
        params.requestId,
        params.approverSub
      )
      .toArray();
    const challenge = rows[0];
    if (
      challenge === undefined ||
      challenge.decision !== params.decision ||
      challenge.nonce_hash !== params.nonceHash ||
      challenge.consumed_at !== null ||
      params.now > challenge.expires_at
    ) {
      return 'approval_challenge_invalid';
    }
    const spent = this.ctx.storage.sql
      .exec('SELECT jti FROM used_staff_jtis WHERE jti = ?', params.staffJti)
      .toArray();
    if (spent.length > 0) return 'approval_replayed';
    this.ctx.storage.sql.exec(
      'UPDATE approval_challenges SET consumed_at = ? WHERE request_id = ? AND approver_sub = ?',
      params.now,
      params.requestId,
      params.approverSub
    );
    this.ctx.storage.sql.exec(
      'INSERT INTO used_staff_jtis (jti, used_at) VALUES (?, ?)',
      params.staffJti,
      params.now
    );
    return null;
  }

  approve(params: {
    requestId: string;
    approverSub: string;
    nonceHash: string;
    staffJti: string;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const refusal = this.#consumeChallenge({ ...params, decision: 'approve' });
    if (refusal !== null) return { ok: false, reason: refusal };
    const result = applyApproval(row, params.approverSub, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row), fullyApproved: result.fullyApproved };
  }

  reject(params: {
    requestId: string;
    approverSub: string;
    nonceHash: string;
    staffJti: string;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const refusal = this.#consumeChallenge({ ...params, decision: 'reject' });
    if (refusal !== null) return { ok: false, reason: refusal };
    const result = applyReject(row, params.approverSub, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row) };
  }

  openSlot(params: {
    requestId: string;
    requesterSub: string;
    slotTokenHash: string;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const result = applyOpenSlot(row, params.requesterSub, params.slotTokenHash, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row) };
  }

  consumeSlot(params: {
    requestId: string;
    requesterSub: string;
    slotTokenHash: string;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const result = applyConsumeSlot(row, params.requesterSub, params.slotTokenHash, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row) };
  }

  claimDelete(params: { requestId: string; requesterSub: string; now: number }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const result = applyClaimDelete(row, params.requesterSub, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row) };
  }

  releaseExecution(params: { requestId: string; now: number }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const result = applyReleaseExecution(row, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row) };
  }

  /** The target of an awaiting-write request, for the Worker's execute paths. */
  target(params: { requestId: string; now: number }): SecretChangeRow | null {
    return this.#load(params.requestId, params.now);
  }

  /**
   * The delete fence: while one delete scans and mutates, no reference-creating write may
   * land (a write racing the scan could create the very reference the scan just cleared).
   * One row, bounded TTL; re-acquiring by the same request refreshes it.
   */
  acquireDeleteFence(params: {
    requestId: string;
    now: number;
  }): 'acquired' | 'delete_in_progress' | 'write_in_progress' {
    const current = this.#fenceRow();
    if (
      current !== null &&
      current.expires_at > params.now &&
      current.request_id !== params.requestId
    ) {
      return 'delete_in_progress';
    }
    // The other half of the RW lock: a write already admitted (its Infisical call may
    // land at any moment) blocks the fence until it settles and releases its claim.
    this.ctx.storage.sql.exec('DELETE FROM active_writes WHERE expires_at <= ?', params.now);
    const active = this.ctx.storage.sql
      .exec<{ write_id: string }>('SELECT write_id FROM active_writes LIMIT 1')
      .toArray();
    if (active.length > 0) return 'write_in_progress';
    this.ctx.storage.sql.exec('DELETE FROM delete_fence');
    this.ctx.storage.sql.exec(
      'INSERT INTO delete_fence (request_id, expires_at) VALUES (?, ?)',
      params.requestId,
      params.now + DELETE_FENCE_TTL_MS
    );
    return 'acquired';
  }

  /**
   * Claims one in-flight write slot. Refused while a delete fence is held; held from
   * before the Infisical call until it settles, so a delete can never fence (and scan)
   * around a write that was already admitted. Same TTL bound as the fence.
   */
  acquireWriteClaim(params: { writeId: string; now: number }): boolean {
    if (this.deleteInProgress({ now: params.now })) return false;
    this.ctx.storage.sql.exec(
      'INSERT INTO active_writes (write_id, expires_at) VALUES (?, ?) ON CONFLICT(write_id) DO UPDATE SET expires_at = excluded.expires_at',
      params.writeId,
      params.now + DELETE_FENCE_TTL_MS
    );
    return true;
  }

  releaseWriteClaim(params: { writeId: string }): void {
    this.ctx.storage.sql.exec('DELETE FROM active_writes WHERE write_id = ?', params.writeId);
  }

  /**
   * Writes whose Infisical outcome is uncertain (transport failure after send): they may
   * still commit, so they never auto-expire. A delete reconciles each against live
   * Infisical metadata before it may fence; only a proven version advance clears one.
   */
  recordUnresolvedWrite(params: {
    writeId: string;
    environment: string;
    folder: string;
    key: string;
    versionBefore: number | null;
    now: number;
  }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO unresolved_writes (write_id, environment, folder, key, version_before, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(write_id) DO NOTHING`,
      params.writeId,
      params.environment,
      params.folder,
      params.key,
      params.versionBefore,
      params.now
    );
  }

  listUnresolvedWrites(): {
    writeId: string;
    environment: string;
    folder: string;
    key: string;
    versionBefore: number | null;
    createdAt: number;
  }[] {
    return this.ctx.storage.sql
      .exec<{
        write_id: string;
        environment: string;
        folder: string;
        key: string;
        version_before: number | null;
        created_at: number;
      }>(
        'SELECT write_id, environment, folder, key, version_before, created_at FROM unresolved_writes ORDER BY created_at ASC'
      )
      .toArray()
      .map(row => ({
        writeId: row.write_id,
        environment: row.environment,
        folder: row.folder,
        key: row.key,
        versionBefore: row.version_before,
        createdAt: row.created_at,
      }));
  }

  clearUnresolvedWrite(params: { writeId: string }): void {
    this.ctx.storage.sql.exec('DELETE FROM unresolved_writes WHERE write_id = ?', params.writeId);
  }

  releaseDeleteFence(params: { requestId: string }): void {
    this.ctx.storage.sql.exec('DELETE FROM delete_fence WHERE request_id = ?', params.requestId);
  }

  deleteInProgress(params: { now: number }): boolean {
    const current = this.#fenceRow();
    return current !== null && current.expires_at > params.now;
  }

  #fenceRow(): FenceRow | null {
    const rows = this.ctx.storage.sql
      .exec<FenceRow>('SELECT request_id, expires_at FROM delete_fence LIMIT 1')
      .toArray();
    return rows[0] ?? null;
  }

  markExecuted(params: {
    requestId: string;
    infisicalVersion: number | null;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    if (row.status !== 'executing') {
      return { ok: false, reason: 'request_not_awaiting_write' };
    }
    const next = applyExecuted(row, params, params.now);
    this.#save(next);
    return { ok: true, request: toView(next) };
  }

  markFailed(params: { requestId: string; failureCode: string; now: number }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const next = applyFailed(row, params.failureCode, params.now);
    this.#save(next);
    return { ok: true, request: toView(next) };
  }
}
