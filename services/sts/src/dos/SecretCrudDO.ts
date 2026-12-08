import { DurableObject } from 'cloudflare:workers';
import type {
  SecretChangeOperation,
  SecretChangeReasonCode,
  SecretChangeRequestView,
  SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';
import type { Env } from '../env';
import {
  applyApproval,
  applyConsumeSlot,
  applyExecuted,
  applyFailed,
  applyOpenSlot,
  applyReject,
  expireIfStale,
  toView,
  type SecretChangeRow,
} from '../secret-crud/state';

/**
 * The production secret-change approval ledger (Step 14). It lives here, not in App Postgres:
 * the web app holds full DML on App Postgres, so approval rows there could be forged by a
 * compromised web deployment. This object is the only store of request/approval state and of
 * blind-write slot hashes; the Worker verifies staff/super-admin identity cryptographically
 * before every call into it. One object per environment (`secret-crud:<environment>`), EU
 * jurisdiction like every other STS object. No secret value ever reaches this object.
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
  slot_expires_at: number | null;
  slot_consumed_at: number | null;
  blind_fingerprint: string | null;
  infisical_version: number | null;
  failure_code: string | null;
  created_at: number;
  updated_at: number;
};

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
    slotExpiresAt: row.slot_expires_at,
    slotConsumedAt: row.slot_consumed_at,
    blindFingerprint: row.blind_fingerprint,
    infisicalVersion: row.infisical_version,
    failureCode: row.failure_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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
          slot_expires_at INTEGER,
          slot_consumed_at INTEGER,
          blind_fingerprint TEXT,
          infisical_version INTEGER,
          failure_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_secret_change_status_created
          ON secret_change_requests (status, created_at);
      `);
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
         slot_expires_at, slot_consumed_at, blind_fingerprint, infisical_version,
         failure_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status, approver1_sub = excluded.approver1_sub,
         approver1_at = excluded.approver1_at, approver2_sub = excluded.approver2_sub,
         approver2_at = excluded.approver2_at, slot_token_hash = excluded.slot_token_hash,
         slot_expires_at = excluded.slot_expires_at, slot_consumed_at = excluded.slot_consumed_at,
         blind_fingerprint = excluded.blind_fingerprint,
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
      row.slotExpiresAt,
      row.slotConsumedAt,
      row.blindFingerprint,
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
           AND status IN ('pending_approvals', 'approved_awaiting_write')`,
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
      slotExpiresAt: null,
      slotConsumedAt: null,
      blindFingerprint: null,
      infisicalVersion: null,
      failureCode: null,
      createdAt: params.now,
      updatedAt: params.now,
    };
    this.#save(row);
    return { ok: true, request: toView(row) };
  }

  list(params: { now: number; limit: number }): SecretChangeRequestView[] {
    const rows = this.ctx.storage.sql
      .exec<StoredRow>(
        'SELECT * FROM secret_change_requests ORDER BY created_at DESC LIMIT ?',
        params.limit
      )
      .toArray()
      .map(fromStored);
    return rows.map(row => {
      const current = expireIfStale(row, params.now);
      if (current !== row) this.#save(current);
      return toView(current);
    });
  }

  approve(params: { requestId: string; approverSub: string; now: number }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    const result = applyApproval(row, params.approverSub, params.now);
    if (!result.ok) return result;
    this.#save(result.row);
    return { ok: true, request: toView(result.row), fullyApproved: result.fullyApproved };
  }

  reject(params: { requestId: string; approverSub: string; now: number }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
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

  /** The target of an awaiting-write request, for the Worker's execute paths. */
  target(params: { requestId: string; now: number }): SecretChangeRow | null {
    return this.#load(params.requestId, params.now);
  }

  markExecuted(params: {
    requestId: string;
    blindFingerprint: string | null;
    infisicalVersion: number | null;
    now: number;
  }): CrudDoResult {
    const row = this.#load(params.requestId, params.now);
    if (row === null) return { ok: false, reason: 'not_found' };
    if (row.status !== 'approved_awaiting_write') {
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
