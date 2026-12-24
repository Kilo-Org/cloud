import { DurableObject } from 'cloudflare:workers';
import {
  APPROVAL_CHALLENGE_TTL_MS,
  MAX_ACTIVE_REQUESTS_PER_REQUESTER,
  SECRET_CHANGE_REQUEST_ACTIVE_STATUSES,
  SecretChangeRequestStatusSchema,
  type SecretChangeOperation,
  type SecretChangeReasonCode,
  type SecretChangeRequestView,
  type SecretCrudChallengeLookupResult,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';
import {
  secretCrudEvent,
  type SecretCrudAuditAction,
  type SecretCrudAuditRecord,
} from '../audit/events';
import { AuditLog, scheduleAlarmAt } from '../audit/log';
import { RELAY_DELAY_MS } from '../constants';
import { AUDIT_TABLE_SPECS } from '../db/audit-tables';
import { readConfig, type Env, type StsConfig } from '../env';
import { policyIndex } from '../policy';
import type { PolicyIndex } from '../policy/load';
import {
  checkLiteralWriteTarget,
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
} from '../secret-crud/gates';
import { doCapabilityRefused } from './capability-auth';
import { AlarmRuns, errorName } from './common';
import {
  applyApproval,
  applyClaimDelete,
  applyConsumeSlot,
  applyExecuted,
  applyFailed,
  applyOpenSlot,
  applyReject,
  applyReleaseDeleteClaim,
  applyReleaseExecution,
  approversStillAllowed,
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

type SecretCrudColumnSpec = readonly [column: string, definition: string, mutable?: boolean];

type SecretCrudTableSpec = {
  readonly name: string;
  readonly columns: readonly SecretCrudColumnSpec[];
  readonly primaryKey?: readonly string[];
  readonly indexes?: readonly { name: string; columns: readonly string[]; unique?: boolean }[];
};

/** Every persisted `SecretChangeRow` field named once: column, definition, upsert mutability. */
const SECRET_CHANGE_FIELD_COLUMNS = {
  id: ['id', 'TEXT PRIMARY KEY'],
  operation: ['operation', 'TEXT NOT NULL'],
  folder: ['folder', 'TEXT NOT NULL'],
  key: ['key', 'TEXT NOT NULL'],
  reasonCode: ['reason_code', 'TEXT NOT NULL'],
  ticketRef: ['ticket_ref', 'TEXT NOT NULL'],
  requesterSub: ['requester_sub', 'TEXT NOT NULL'],
  status: ['status', 'TEXT NOT NULL', true],
  approver1Sub: ['approver1_sub', 'TEXT', true],
  approver1At: ['approver1_at', 'INTEGER', true],
  approver2Sub: ['approver2_sub', 'TEXT', true],
  approver2At: ['approver2_at', 'INTEGER', true],
  rejectedBySub: ['rejected_by_sub', 'TEXT', true],
  claimAttemptId: ['claim_attempt_id', 'TEXT', true],
  slotTokenHash: ['slot_token_hash', 'TEXT', true],
  slotOpenCount: ['slot_open_count', 'INTEGER NOT NULL DEFAULT 0', true],
  slotExpiresAt: ['slot_expires_at', 'INTEGER', true],
  slotConsumedAt: ['slot_consumed_at', 'INTEGER', true],
  infisicalVersion: ['infisical_version', 'INTEGER', true],
  failureCode: ['failure_code', 'TEXT', true],
  createdAt: ['created_at', 'INTEGER NOT NULL'],
  updatedAt: ['updated_at', 'INTEGER NOT NULL', true],
} as const satisfies Record<keyof SecretChangeRow, SecretCrudColumnSpec>;

const SECRET_CHANGE_FIELD_NAMES = Object.keys(
  SECRET_CHANGE_FIELD_COLUMNS
) as (keyof SecretChangeRow)[];
/**
 * Settlement authorization marker: the attempt id recorded by a protocol-version 2 claim
 * (`consumeSlot` / `claimDelete`) and preserved across ordinary transitions until a claim
 * release clears it. Legacy rows may leave it NULL, but settlement RPCs still require the
 * owning requester via `#settlementRow`, so a NULL marker never authorizes settlement.
 */
const SETTLEMENT_AUTH_ATTEMPT_COLUMN = ['settlement_auth_attempt_id', 'TEXT', true] as const;
const SECRET_CHANGE_COLUMNS = [
  ...SECRET_CHANGE_FIELD_NAMES.map(field => SECRET_CHANGE_FIELD_COLUMNS[field]),
  SETTLEMENT_AUTH_ATTEMPT_COLUMN,
];

type StoredRow = {
  [
    K in keyof typeof SECRET_CHANGE_FIELD_COLUMNS as (typeof SECRET_CHANGE_FIELD_COLUMNS)[K][0]
  ]: SecretChangeRow[K];
} & { settlement_auth_attempt_id: string | null };

type ChallengeRow = {
  approver_sub: string;
  decision: string;
  nonce_hash: string;
  expires_at: number;
  consumed_at: number | null;
};

export type CrudDoResult =
  | { ok: true; request: SecretChangeRequestView; fullyApproved?: boolean }
  | { ok: false; reason: SecretCrudRefusalReason };

function fromStored(row: StoredRow): SecretChangeRow {
  return Object.fromEntries(
    SECRET_CHANGE_FIELD_NAMES.map(field => [
      field,
      field === 'status'
        ? SecretChangeRequestStatusSchema.parse(
            row[SECRET_CHANGE_FIELD_COLUMNS[field][0] as keyof StoredRow]
          )
        : row[SECRET_CHANGE_FIELD_COLUMNS[field][0] as keyof StoredRow],
    ])
  ) as unknown as SecretChangeRow;
}

const ACTIVE_STATUSES = `(${SECRET_CHANGE_REQUEST_ACTIVE_STATUSES.map(status => `'${status}'`).join(
  ', '
)})`;

const AUDIT_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const AUDIT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

const WORKER_AUDIT_ACTIONS: Partial<Record<SecretCrudAuditAction, true>> = {
  dev_read: true,
  dev_export: true,
  dev_write: true,
  dev_delete: true,
  dev_write_attempted: true,
  dev_write_failed: true,
  dev_delete_attempted: true,
  dev_delete_failed: true,
  dev_list: true,
  metadata_listed: true,
  requests_listed: true,
  denied: true,
};

const DEV_READ_AUDIT_ACTIONS: Partial<Record<SecretCrudAuditAction, true>> = {
  dev_list: true,
  dev_read: true,
  dev_export: true,
};

function parseCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  if (cursor === undefined) return null;
  const split = cursor.indexOf(':');
  if (split <= 0) return null;
  const createdAt = Number(cursor.slice(0, split));
  const id = cursor.slice(split + 1);
  return Number.isFinite(createdAt) && id.length > 0 ? { createdAt, id } : null;
}

/** Every table this object owns, generated into cold-start DDL and additive column migrations. */
const SECRET_CHANGE_REQUEST_TABLE: SecretCrudTableSpec = {
  name: 'secret_change_requests',
  columns: SECRET_CHANGE_COLUMNS,
  indexes: [
    { name: 'idx_secret_change_status_created', columns: ['status', 'created_at'] },
    { name: 'idx_secret_change_created_id', columns: ['created_at', 'id'] },
    { name: 'idx_secret_change_folder_key_status', columns: ['folder', 'key', 'status'] },
    { name: 'idx_secret_change_requester_status', columns: ['requester_sub', 'status'] },
  ],
};

const SECRET_CRUD_TABLES: readonly SecretCrudTableSpec[] = [
  SECRET_CHANGE_REQUEST_TABLE,
  {
    name: 'approval_challenges',
    columns: [
      ['request_id', 'TEXT NOT NULL'],
      ['approver_sub', 'TEXT NOT NULL'],
      ['decision', `TEXT NOT NULL DEFAULT 'approve'`],
      ['nonce_hash', 'TEXT NOT NULL'],
      ['expires_at', 'INTEGER NOT NULL'],
      ['consumed_at', 'INTEGER'],
    ],
    primaryKey: ['request_id', 'approver_sub'],
  },
  {
    name: 'used_staff_jtis',
    columns: [
      ['jti', 'TEXT PRIMARY KEY'],
      ['used_at', 'INTEGER NOT NULL'],
    ],
  },
  {
    name: 'secret_crud_audit_keys',
    columns: [
      ['idempotency_key', 'TEXT PRIMARY KEY'],
      ['created_at', 'INTEGER NOT NULL'],
    ],
    indexes: [{ name: 'idx_secret_crud_audit_keys_created', columns: ['created_at'] }],
  },
  ...AUDIT_TABLE_SPECS,
];

function createTableDdl(table: SecretCrudTableSpec): string {
  const columns = table.columns.map(([column, definition]) => `${column} ${definition}`);
  if (table.primaryKey !== undefined) columns.push(`PRIMARY KEY (${table.primaryKey.join(', ')})`);
  return [
    `CREATE TABLE IF NOT EXISTS ${table.name} (${columns.join(', ')});`,
    ...(table.indexes ?? []).map(
      index =>
        `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${index.name} ON ${table.name} (${index.columns.join(', ')});`
    ),
  ].join('\n');
}

/** Tables and indexes created on cold start, before any additive column migration below. */
const SECRET_CRUD_SCHEMA_DDL = SECRET_CRUD_TABLES.map(createTableDdl).join('\n');

const SECRET_CHANGE_UPSERT_SQL = (() => {
  const columns = SECRET_CHANGE_COLUMNS.map(([column]) => column);
  const assignments = SECRET_CHANGE_COLUMNS.filter(([, , mutable]) => mutable).map(([column]) =>
    column === SETTLEMENT_AUTH_ATTEMPT_COLUMN[0]
      ? `${column} = CASE WHEN ? THEN excluded.${column} ELSE secret_change_requests.${column} END`
      : `${column} = excluded.${column}`
  );
  return `INSERT INTO secret_change_requests (${columns.join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET ${assignments.join(', ')}`;
})();

export class SecretCrudDO extends DurableObject<Env> {
  /** Test-only policy index for synthetic workloads; production reads the compiled index. */
  static policyIndexOverride: PolicyIndex | null = null;
  readonly #config: StsConfig;
  readonly #audit: AuditLog;
  #ledgerQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(SECRET_CRUD_SCHEMA_DDL);
      // SQLite has no `ADD COLUMN IF NOT EXISTS`: add only what `PRAGMA table_info` lacks,
      // and let any real DDL/migration error propagate unchanged.
      for (const table of SECRET_CRUD_TABLES) {
        const existing = new Set(
          [...ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table.name})`)].map(
            ({ name }) => name
          )
        );
        for (const [column, definition] of table.columns) {
          if (!existing.has(column)) {
            ctx.storage.sql.exec(`ALTER TABLE ${table.name} ADD COLUMN ${column} ${definition}`);
          }
        }
      }
    });
  }

  /**
   * Runs a ledger critical section serially after every earlier one: Durable Object RPCs
   * may interleave across non-storage awaits (notably audit preparation), so reads and
   * mutations of secret_change_requests/approval_challenges/used_staff_jtis must not.
   */
  async #serialized<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.#ledgerQueue;
    let release!: () => void;
    this.#ledgerQueue = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }

  /** True when this RPC call's capability token must refuse it before any state is touched. */
  async #capabilityRefused(method: string, capability: unknown): Promise<boolean> {
    return await doCapabilityRefused(
      this.env,
      'SecretCrudDO',
      method,
      `secret-crud:${this.#config.environment}`,
      capability
    );
  }

  #get(id: string): SecretChangeRow | null {
    const rows = this.ctx.storage.sql
      .exec<StoredRow>('SELECT * FROM secret_change_requests WHERE id = ?', id)
      .toArray();
    return rows.length === 0 ? null : fromStored(rows[0]);
  }

  /**
   * Persists `row`, with a tri-state `settlementAuthAttemptId` matching the upsert's derived
   * presence flag: omitted (`undefined`) preserves the stored settlement-auth attempt so
   * ordinary transitions keep it; an explicit string writes it; explicit `null` clears it.
   */
  #save(row: SecretChangeRow, settlementAuthAttemptId?: string | null): void {
    this.ctx.storage.sql.exec(
      SECRET_CHANGE_UPSERT_SQL,
      ...SECRET_CHANGE_FIELD_NAMES.map(field => row[field]),
      settlementAuthAttemptId ?? null,
      settlementAuthAttemptId === undefined ? 0 : 1
    );
  }

  /** This deployment's one secret-CRUD audit stream, relayed to WORM R2 + kilo-audit. */
  get #stream(): string {
    return `sts:${this.#config.environment}:secret-crud`;
  }

  /** The audit record one ledger row's transition emits: names and subjects, never a value. */
  #rowRecord(
    action: SecretCrudAuditAction,
    actorSub: string,
    row: SecretChangeRow,
    outcome: SecretCrudAuditRecord['outcome'],
    extra: Partial<SecretCrudAuditRecord> = {}
  ): SecretCrudAuditRecord {
    return {
      action,
      actorSub,
      outcome,
      requestId: row.id,
      operation: row.operation,
      targetEnvironment: 'production',
      folder: row.folder,
      key: row.key,
      reasonCode: row.reasonCode,
      ticketRef: row.ticketRef,
      status: row.status,
      ...(row.rejectedBySub === null ? {} : { rejectedBySub: row.rejectedBySub }),
      ...extra,
    };
  }

  /**
   * Commits audit rows with the state change they describe: the events are validated
   * first (a non-relayable event fails the call before anything mutates), then the
   * mutation and the audit inserts run inside ONE storage transaction, so an audit
   * insert failure rolls the ledger (and any challenge/JTI spend in `mutate`) back
   * with it. The relay alarm is armed after the transaction commits.
   */
  async #commitAudit(
    records: readonly SecretCrudAuditRecord[],
    mutate?: () => void,
    idempotencyKey?: string
  ): Promise<boolean> {
    const commit = await this.#audit.prepareAppend(
      this.#stream,
      records.map(record => secretCrudEvent(this.#config.environment, record))
    );
    let committed = false;
    this.ctx.storage.transactionSync(() => {
      if (idempotencyKey !== undefined) {
        const existing = this.ctx.storage.sql
          .exec<{ idempotency_key: string }>(
            'SELECT idempotency_key FROM secret_crud_audit_keys WHERE idempotency_key = ?',
            idempotencyKey
          )
          .toArray();
        if (existing.length > 0) return;
        const now = Date.now();
        this.ctx.storage.sql.exec(
          'INSERT INTO secret_crud_audit_keys (idempotency_key, created_at) VALUES (?, ?)',
          idempotencyKey,
          now
        );
        this.ctx.storage.sql.exec(
          'DELETE FROM secret_crud_audit_keys WHERE created_at < ?',
          now - AUDIT_IDEMPOTENCY_TTL_MS
        );
      }
      mutate?.();
      commit();
      committed = true;
    });
    if (!committed) return false;
    try {
      await scheduleAlarmAt(this.ctx.storage, Date.now() + RELAY_DELAY_MS);
    } catch (error) {
      // The rows are committed; the next append or alarm relays them.
      console.warn('sts: secret-crud relay alarm could not be set', { reason: errorName(error) });
    }
    return true;
  }

  /**
   * Refusal rows one subject may append per minute and action before further refusals are
   * counted in memory only: a staff principal must not grow this object's audit storage
   * without bound while the relay is down. State transitions never pass through here.
   */
  static maxRefusalRowsPerMinute = 20;
  readonly #refusalCounts = new Map<string, { minute: number; count: number }>();

  async recordAudit(
    record: SecretCrudAuditRecord,
    reportRefusal?: true,
    capability?: string
  ): Promise<void | { reason: 'not_configured' | 'not_staff' }> {
    if (await this.#capabilityRefused('recordAudit', capability)) {
      if (reportRefusal) return { reason: 'not_configured' };
      throw new Error('sts do capability refused');
    }
    if (
      !Object.hasOwn(WORKER_AUDIT_ACTIONS, record.action) ||
      record.actorKind === 'system' ||
      (record.action === 'denied' && record.outcome === 'success')
    ) {
      throw new Error('invalid Worker secret-crud audit record');
    }
    const idempotencyKey = record.idempotencyKey;
    if (
      idempotencyKey !== undefined &&
      (typeof idempotencyKey !== 'string' ||
        idempotencyKey.length === 0 ||
        idempotencyKey.length > AUDIT_IDEMPOTENCY_KEY_MAX_LENGTH)
    ) {
      throw new Error('invalid Worker secret-crud audit record');
    }
    if (
      idempotencyKey !== undefined &&
      this.ctx.storage.sql
        .exec<{ present: number }>(
          'SELECT 1 AS present FROM secret_crud_audit_keys WHERE idempotency_key = ?',
          idempotencyKey
        )
        .toArray().length > 0
    ) {
      return;
    }
    if (record.outcome === 'success') {
      const reason = Object.hasOwn(DEV_READ_AUDIT_ACTIONS, record.action)
        ? this.#devCrudDisabled()
          ? 'not_configured'
          : null
        : record.action.startsWith('dev_') && this.#devCrudDisabled()
          ? 'not_configured'
          : this.#staffRefusal(record.actorSub);
      if (reason !== null) {
        // Old Workers ignore the return value; they must not release data on an audit refusal.
        if (reportRefusal) return { reason };
        throw new Error(`secret-crud audit refused: ${reason}`);
      }
    }
    if (record.outcome !== 'success') {
      const minute = Math.floor(Date.now() / 60_000);
      const key = `${record.actorSub}:${record.action}`;
      const held = this.#refusalCounts.get(key);
      if (held === undefined || held.minute !== minute) {
        if (this.#refusalCounts.size >= 512) this.#refusalCounts.clear();
        this.#refusalCounts.set(key, { minute, count: 1 });
      } else {
        held.count += 1;
        if (held.count > SecretCrudDO.maxRefusalRowsPerMinute) return;
      }
    }
    await this.#commitAudit([record], undefined, idempotencyKey);
  }

  readonly #alarmRuns = new AlarmRuns();

  /** Relays the audit stream to AUDIT_QUEUE and prunes rows past retention. */
  alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    let relayFailed = false;
    try {
      await this.#audit.relay(this.#stream);
    } catch (error) {
      relayFailed = true;
      console.warn('sts: secret-crud audit relay failed; rows stay for the next alarm', {
        reason: errorName(error),
      });
    }
    const now = Date.now();
    this.#audit.pruneIfDue(now);
    await scheduleAlarmAt(this.ctx.storage, this.#audit.nextAlarmAt(now, relayFailed));
  }

  /**
   * The allowlists this object itself enforces: its own configured lists are strictly
   * authoritative, even when emptied for an emergency freeze, so an older HTTP isolate (or a
   * direct stub caller) can never widen them by sending its own copy. A deployment with no
   * CRUD identity configured refuses every mutation as `not_configured` (#crudDisabled).
   */
  #superAdmins(): readonly string[] {
    return this.#config.secretCrudSuperAdmins;
  }

  #staffRefusal(staffSub: string): 'not_configured' | 'not_staff' | null {
    if (this.#crudDisabled()) return 'not_configured';
    return this.#config.secretCrudStaff.includes(staffSub) || this.#superAdmins().includes(staffSub)
      ? null
      : 'not_staff';
  }

  /** The emergency CRUD disable: no CRUD identity, so no ledger mutation may land. */
  #crudDisabled(): boolean {
    return this.#config.crud === null;
  }

  /** Disables dev secret CRUD when either the global or dev-only CRUD identity is absent. */
  #devCrudDisabled(): boolean {
    return this.#config.crud === null || this.#config.devCrud === null;
  }

  /** This object's own compiled production policies, for the claim-time target gate. */
  #policies() {
    const index = (this.constructor as typeof SecretCrudDO).policyIndexOverride ?? policyIndex;
    return index.forEnvironment('production');
  }

  /**
   * Authorizes dev, metadata, and validation calls that read outside the ledger.
   * `dev_read` (list/read/export) requires both `crud` and `devCrud` identities configured
   * (`#devCrudDisabled()`), admitting any BFF-minted `sts:secret-crud` session (admin eligibility
   * is enforced by the web BFF's `adminProcedure`). `dev_write` additionally enforces STS's own
   * staff/super-admin allowlist.
   */
  async authorizeDev(
    params: {
      staffSub: string;
      access?: 'dev_read' | 'dev_write';
    },
    capability?: string
  ): Promise<{ ok: true } | { ok: false; reason: SecretCrudRefusalReason }> {
    if (await this.#capabilityRefused('authorizeDev', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    if (params.access === 'dev_read') {
      return this.#devCrudDisabled() ? { ok: false, reason: 'not_configured' } : { ok: true };
    }
    if (params.access === 'dev_write' && this.#devCrudDisabled()) {
      return { ok: false, reason: 'not_configured' };
    }
    const reason = this.#staffRefusal(params.staffSub);
    return reason === null ? { ok: true } : { ok: false, reason };
  }

  /**
   * Loads a row with lazy expiry applied, persisted, and audited, so no caller sees a
   * stale slot and no expiry or interrupted execution leaves the stream silently.
   */
  async #load(id: string, now: number): Promise<SecretChangeRow | null> {
    const row = this.#get(id);
    return row === null ? null : this.#refresh(row, now);
  }

  async #refresh(row: SecretChangeRow, now: number): Promise<SecretChangeRow> {
    const current = expireIfStale(row, now);
    if (current !== row) {
      const action = current.status === 'expired' ? 'expired' : 'failed';
      await this.#commitAudit(
        [
          this.#rowRecord(action, `sts:${this.#config.environment}`, current, 'failure', {
            actorKind: 'system',
            ...(current.failureCode === null ? {} : { refusalReason: current.failureCode }),
          }),
        ],
        () => this.#save(current)
      );
    }
    return current;
  }

  async submit(
    params: {
      id: string;
      operation: SecretChangeOperation;
      folder: string;
      key: string;
      reasonCode: SecretChangeReasonCode;
      ticketRef: string;
      requesterSub: string;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('submit', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    const reason = this.#staffRefusal(params.requesterSub);
    if (reason !== null) return { ok: false, reason };
    return await this.#serialized(async () => {
      const pending = this.ctx.storage.sql
        .exec<StoredRow>(
          `SELECT * FROM secret_change_requests
           WHERE folder = ? AND key = ?
             AND status IN ${ACTIVE_STATUSES}`,
          params.folder,
          params.key
        )
        .toArray()
        .map(fromStored)
        .filter(row => {
          const current = expireIfStale(row, params.now);
          return current.status !== 'expired' && current.status !== 'failed';
        });
      if (pending.length > 0) return { ok: false, reason: 'duplicate_pending_request' };
      const activeMine = this.ctx.storage.sql
        .exec<StoredRow>(
          `SELECT * FROM secret_change_requests
           WHERE requester_sub = ?
             AND status IN ${ACTIVE_STATUSES}`,
          params.requesterSub
        )
        .toArray()
        .map(fromStored)
        .filter(row => {
          const current = expireIfStale(row, params.now);
          return current.status !== 'expired' && current.status !== 'failed';
        });
      if (activeMine.length >= MAX_ACTIVE_REQUESTS_PER_REQUESTER) {
        return { ok: false, reason: 'requester_limit_reached' };
      }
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
        rejectedBySub: null,
        claimAttemptId: null,
        slotTokenHash: null,
        slotOpenCount: 0,
        slotExpiresAt: null,
        slotConsumedAt: null,
        infisicalVersion: null,
        failureCode: null,
        createdAt: params.now,
        updatedAt: params.now,
      };
      await this.#commitAudit(
        [this.#rowRecord('request_created', params.requesterSub, row, 'success')],
        () => this.#save(row)
      );
      return { ok: true, request: toView(row) };
    });
  }

  /**
   * Active rows page separately from history so an old pending request can never fall out
   * of the approval queue. Stale rows are expired via `expireIfStale` BEFORE paging, so the
   * page never spends slots on dead rows; `activeHasMore`/`activeCursor` say when more active rows
   * remain past this page instead of dropping them silently.
   */
  async list(
    params: {
      staffSub: string;
      now: number;
      limit: number;
      activeCursor?: string;
      includeRejectedBy?: boolean;
    },
    capability?: string
  ): Promise<
    | {
        requests: SecretChangeRequestView[];
        activeHasMore: boolean;
        activeCursor: string | null;
      }
    | { reason: 'not_configured' | 'not_staff' }
  > {
    if (await this.#capabilityRefused('list', capability)) {
      return { reason: 'not_configured' };
    }
    // The old Worker treats every fulfilled list RPC as success. Fail closed rather
    // than return a refusal it would report as an empty 200 during a rolling update.
    if (params.staffSub === undefined) throw new Error('secret-crud list requires a staff subject');
    const reason = this.#staffRefusal(params.staffSub);
    if (reason !== null) return { reason };
    return await this.#serialized(async () => {
      // Load every active row and let `expireIfStale` decide what is stale, so the ledger's
      // bulk expiry can never drift from the canonical state machine. The persisted
      // transition AND its audit record both come from that one transition result.
      const expiring = this.ctx.storage.sql
        .exec<StoredRow>(`SELECT * FROM secret_change_requests WHERE status IN ${ACTIVE_STATUSES}`)
        .toArray()
        .map(fromStored)
        .map(row => expireIfStale(row, params.now))
        .filter(row => row.status === 'expired' || row.status === 'failed');
      if (expiring.length > 0) {
        await this.#commitAudit(
          expiring.map(row =>
            this.#rowRecord(
              row.status === 'expired' ? 'expired' : 'failed',
              `sts:${this.#config.environment}`,
              row,
              'failure',
              {
                actorKind: 'system',
                ...(row.failureCode === null ? {} : { refusalReason: row.failureCode }),
              }
            )
          ),
          () => {
            for (const row of expiring) this.#save(row);
          }
        );
      }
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
              `SELECT * FROM secret_change_requests WHERE status NOT IN ${ACTIVE_STATUSES} ORDER BY created_at DESC, id DESC LIMIT ?`,
              params.limit
            )
          : [];
      // The bulk expiry above already settled (and audited) every stale row in storage;
      // expireIfStale here is only a view-level re-check of the rows just read.
      const byId = new Map<string, SecretChangeRow>();
      for (const row of [...active, ...history]) {
        byId.set(row.id, expireIfStale(row, params.now));
      }
      return {
        requests: [...byId.values()]
          .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
          .map(row => toView(row, { includeRejectedBy: params.includeRejectedBy === true })),
        activeHasMore,
        activeCursor:
          activeHasMore && lastActive !== undefined
            ? `${lastActive.createdAt}:${lastActive.id}`
            : null,
      };
    });
  }

  /**
   * Issues the single-use approval challenge for one (request, approver): the nonce the BFF
   * must present back on approve/reject, so one approval action can never be replayed onto
   * another request. Only its hash is stored; re-issuing invalidates the previous nonce.
   */
  async issueChallenge(
    params: {
      requestId: string;
      approverSub: string;
      decision: 'approve' | 'reject';
      nonceHash: string;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('issueChallenge', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    if (this.#crudDisabled()) return { ok: false, reason: 'not_configured' };
    if (!this.#superAdmins().includes(params.approverSub)) {
      return { ok: false, reason: 'not_super_admin' };
    }
    return await this.#serialized(async () => {
      const row = await this.#load(params.requestId, params.now);
      if (row === null) return { ok: false, reason: 'not_found' };
      // A requester can never approve or reject their own request (matching `applyApproval`
      // and `applyReject`), so refuse before issuing a passkey challenge that is doomed
      // to fail at decision time.
      if (row.requesterSub === params.approverSub) return { ok: false, reason: 'self_approval' };
      // A pending request takes either decision. An approved request awaiting its write can
      // still be rejected, which revokes the approval and releases the per-key lock.
      if (
        row.status !== 'pending_approvals' &&
        !(params.decision === 'reject' && row.status === 'approved_awaiting_write')
      ) {
        return { ok: false, reason: 'request_not_pending' };
      }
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
    });
  }

  /**
   * The canonical change behind one live challenge nonce, for the UTS-origin confirmation
   * page (via the broker, caller `uts` only). The nonce hash identifies the challenge and
   * its approver; every other field comes from this ledger, never from the caller.
   */
  async challengeView(
    params: {
      requestId: string;
      nonceHash: string;
      now: number;
      /** Opt-in: include requester/reason/ticket. Absent keeps the legacy six-field view. */
      includeContext?: boolean;
    },
    capability?: string
  ): Promise<SecretCrudChallengeLookupResult> {
    if (await this.#capabilityRefused('challengeView', capability)) return null;
    if (this.#crudDisabled()) return null;
    return await this.#serialized(async () => {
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
        !this.#superAdmins().includes(challenge.approver_sub) ||
        params.now > challenge.expires_at ||
        (challenge.decision !== 'approve' && challenge.decision !== 'reject')
      ) {
        return null;
      }
      const row = await this.#load(params.requestId, params.now);
      if (
        row === null ||
        (row.status !== 'pending_approvals' &&
          !(challenge.decision === 'reject' && row.status === 'approved_awaiting_write'))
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
        // Opt-in only, mirroring `rejectedBySub`: without it the view stays byte-identical to
        // the legacy shape an older UTS strict-object schema accepts.
        ...(params.includeContext === true
          ? {
              requesterSub: row.requesterSub,
              reasonCode: row.reasonCode,
              ticketRef: row.ticketRef,
            }
          : {}),
      };
    });
  }

  /** Refusal for a decision whose challenge or staff `jti` is unusable; spends nothing. */
  #checkChallenge(params: {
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
    return spent.length > 0 ? 'approval_replayed' : null;
  }

  /** Spends the (already checked) challenge and staff token `jti`; callers run it in a transaction. */
  #spendChallenge(params: {
    requestId: string;
    approverSub: string;
    staffJti: string;
    now: number;
  }): void {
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
  }

  async approve(
    params: {
      requestId: string;
      approverSub: string;
      nonceHash: string;
      staffJti: string;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('approve', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    if (this.#crudDisabled()) return { ok: false, reason: 'not_configured' };
    const superAdmins = this.#superAdmins();
    if (!superAdmins.includes(params.approverSub)) return { ok: false, reason: 'not_super_admin' };
    return await this.#serialized(async () => {
      const row = await this.#load(params.requestId, params.now);
      if (row === null) return { ok: false, reason: 'not_found' };
      const refusal = this.#checkChallenge({ ...params, decision: 'approve' });
      if (refusal !== null) return { ok: false, reason: refusal };
      const result = applyApproval(row, params.approverSub, params.now, superAdmins);
      if (!result.ok) {
        // A presented decision still burns its challenge and jti, as before.
        this.ctx.storage.transactionSync(() => this.#spendChallenge(params));
        return result;
      }
      await this.#commitAudit(
        [this.#rowRecord('approved', params.approverSub, result.row, 'success')],
        () => {
          this.#spendChallenge(params);
          this.#save(result.row);
        }
      );
      return { ok: true, request: toView(result.row), fullyApproved: result.fullyApproved };
    });
  }

  async reject(
    params: {
      requestId: string;
      approverSub: string;
      nonceHash: string;
      staffJti: string;
      now: number;
      includeRejectedBy?: boolean;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('reject', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    if (this.#crudDisabled()) return { ok: false, reason: 'not_configured' };
    // A removed super-admin cannot reject through a stale HTTP isolate's cached allowlist.
    if (!this.#superAdmins().includes(params.approverSub)) {
      return { ok: false, reason: 'not_super_admin' };
    }
    return await this.#serialized(async () => {
      const row = await this.#load(params.requestId, params.now);
      if (row === null) return { ok: false, reason: 'not_found' };
      const refusal = this.#checkChallenge({ ...params, decision: 'reject' });
      if (refusal !== null) return { ok: false, reason: refusal };
      const result = applyReject(row, params.approverSub, params.now);
      if (!result.ok) {
        this.ctx.storage.transactionSync(() => this.#spendChallenge(params));
        return result;
      }
      await this.#commitAudit(
        [this.#rowRecord('rejected', params.approverSub, result.row, 'success')],
        () => {
          this.#spendChallenge(params);
          this.#save(result.row);
        }
      );
      return {
        ok: true,
        request: toView(result.row, { includeRejectedBy: params.includeRejectedBy === true }),
      };
    });
  }

  async openSlot(
    params: {
      requestId: string;
      requesterSub: string;
      slotTokenHash: string;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('openSlot', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    const reason = this.#staffRefusal(params.requesterSub);
    if (reason !== null) return { ok: false, reason };
    const superAdmins = this.#superAdmins();
    return await this.#serialized(async () => {
      // Read the clock only once this critical section is running: an earlier ledger call
      // may hold the queue past the approval's expiry. The later of the caller's clock and
      // this object's own means a stale caller clock can never claim an expired slot, while
      // a future test clock stays deterministic.
      const now = Math.max(params.now, Date.now());
      const row = await this.#load(params.requestId, now);
      if (row === null) return { ok: false, reason: 'not_found' };
      const result = applyOpenSlot(
        row,
        params.requesterSub,
        params.slotTokenHash,
        now,
        superAdmins
      );
      if (!result.ok) return result;
      // The slot token (and its hash) never enters the record: the opening alone is named.
      await this.#commitAudit(
        [this.#rowRecord('slot_opened', params.requesterSub, result.row, 'success')],
        () => this.#save(result.row)
      );
      return { ok: true, request: toView(result.row) };
    });
  }

  async consumeSlot(
    params: {
      requestId: string;
      requesterSub: string;
      slotTokenHash?: string;
      protocolVersion?: 2;
      attemptId?: string;
      deadlineMs?: number;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult | { ok: false; deadlineExceeded: true }> {
    if (await this.#capabilityRefused('consumeSlot', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    const reason = this.#staffRefusal(params.requesterSub);
    if (reason !== null) return { ok: false, reason };
    const superAdmins = this.#superAdmins();
    return await this.#serialized(async () => {
      // Same authoritative clock as `openSlot`, sampled inside the critical section so a
      // call queued before expiry cannot act on a stale pre-wait timestamp.
      const now = Math.max(params.now, Date.now());
      if (params.deadlineMs !== undefined && now >= params.deadlineMs) {
        return { ok: false, deadlineExceeded: true };
      }
      const row = await this.#load(params.requestId, now);
      if (row === null) return { ok: false, reason: 'not_found' };
      const result = applyConsumeSlot(
        row,
        params.requesterSub,
        params.slotTokenHash,
        now,
        superAdmins
      );
      if (!result.ok) return result;
      // Re-run the production write gate against this object's compiled policies at claim
      // time: a stale HTTP isolate serving an older policy view cannot claim a write to a
      // target the current policy no longer declares.
      const writeGate = checkProductionWriteTarget(this.#policies(), row.folder, row.key);
      if (!writeGate.ok) return { ok: false, reason: writeGate.reason };
      const literalGate = checkLiteralWriteTarget(this.#policies(), row.folder, row.key);
      if (!literalGate.ok) return { ok: false, reason: literalGate.reason };
      // The claim and its audit row commit atomically BEFORE the Worker may call
      // Infisical, so a mid-flight crash still leaves an attributable attempt. Neither
      // the slot token nor its hash ever enters the record. Protocol-v2 claims record the
      // attempt id as the row's settlement authorization marker (explicit null for a
      // legacy claim without one), which `#save` preserves across later transitions.
      const attemptId =
        params.attemptId ?? (params.protocolVersion === 2 ? crypto.randomUUID() : null);
      await this.#commitAudit(
        [this.#rowRecord('production_write_claimed', params.requesterSub, result.row, 'success')],
        () => this.#save({ ...result.row, claimAttemptId: attemptId }, attemptId)
      );
      return { ok: true, request: toView(result.row) };
    });
  }

  async claimDelete(
    params: {
      requestId: string;
      requesterSub: string;
      attemptId: string;
      protocolVersion?: 2;
      deadlineMs: number;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult | { ok: false; deadlineExceeded: true }> {
    if (await this.#capabilityRefused('claimDelete', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    const reason = this.#staffRefusal(params.requesterSub);
    if (reason !== null) return { ok: false, reason };
    // ONE authoritative ledger timestamp for the deadline, the approval/slot expiry
    // check and the transition: a stale caller-supplied `now` can never claim an
    // approval this object's own clock already sees as expired.
    return await this.#serialized(async () => {
      const now = Date.now();
      if (now >= params.deadlineMs) return { ok: false, deadlineExceeded: true };
      const row = await this.#load(params.requestId, now);
      if (row === null) return { ok: false, reason: 'not_found' };
      const result = applyClaimDelete(
        row,
        params.requesterSub,
        now,
        params.attemptId,
        this.#superAdmins()
      );
      if (!result.ok) return result;
      // Same claim-time policy re-check for deletes: a key the current compiled policy again
      // references cannot be claimed for deletion by a stale isolate.
      const deleteGate = checkZeroPolicyRefs(this.#policies(), row.folder, row.key);
      if (!deleteGate.ok) return { ok: false, reason: deleteGate.reason };
      await this.#commitAudit(
        [this.#rowRecord('production_delete_claimed', params.requesterSub, result.row, 'success')],
        // Protocol-v2 delete claims record their attempt id as the settlement authorization
        // marker; legacy claims explicitly clear it to NULL.
        () =>
          this.#save(result.row, params.protocolVersion === 2 ? result.row.claimAttemptId : null)
      );
      return { ok: true, request: toView(result.row) };
    });
  }

  /**
   * Re-checks a claimed execution immediately before the Worker dispatches its irreversible
   * Infisical write or delete, closing the window the Infisical and Axiom reads left open since
   * the claim: the claim must still be live (inside `EXECUTING_GRACE_MS`), the requester still
   * staff, every approver still a super-admin, and this object's own compiled policies must still
   * allow the target. A refusal of a live claim fails the row in the same call, so the key is not
   * locked until the executing grace runs out. The CRUD freeze refuses without a write: no
   * ledger mutation lands while it holds.
   */
  async stillEntitled(
    params: {
      requestId: string;
      requesterSub: string;
      now: number;
    },
    capability?: string
  ): Promise<{ ok: true } | { ok: false; reason: SecretCrudRefusalReason }> {
    if (await this.#capabilityRefused('stillEntitled', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    if (this.#crudDisabled()) return { ok: false, reason: 'not_configured' };
    // The later of the caller's clock and this object's own, as at the claim.
    return await this.#serialized(async () => {
      const now = Math.max(params.now, Date.now());
      const row = await this.#load(params.requestId, now);
      if (row === null) return { ok: false, reason: 'not_found' };
      if (row.requesterSub !== params.requesterSub) return { ok: false, reason: 'not_requester' };
      if (row.status !== 'executing') return { ok: false, reason: 'request_not_awaiting_write' };
      const reason = this.#entitlementRefusal(row);
      if (reason === null) return { ok: true };
      const next = applyFailed(row, reason, now);
      await this.#commitAudit(
        [this.#rowRecord('failed', row.requesterSub, next, 'failure', { refusalReason: reason })],
        () => this.#save(next)
      );
      return { ok: false, reason };
    });
  }

  /** Why a live claim may no longer run: access or policy changed since it was claimed. */
  #entitlementRefusal(row: SecretChangeRow): SecretCrudRefusalReason | null {
    const staff = this.#staffRefusal(row.requesterSub);
    if (staff !== null) return staff;
    if (!approversStillAllowed(row, this.#superAdmins())) return 'approver_revoked';
    const policies = this.#policies();
    if (row.operation === 'delete') {
      const refs = checkZeroPolicyRefs(policies, row.folder, row.key);
      return refs.ok ? null : refs.reason;
    }
    const write = checkProductionWriteTarget(policies, row.folder, row.key);
    if (!write.ok) return write.reason;
    const literal = checkLiteralWriteTarget(policies, row.folder, row.key);
    return literal.ok ? null : literal.reason;
  }

  /**
   * Releases a delete claim whose execution never started (its claim call timed out
   * after this object committed `executing`): only the owning attempt may release it.
   */
  async releaseDeleteClaim(
    params: {
      requestId: string;
      requesterSub: string;
      attemptId: string;
      now: number;
    },
    capability?: string
  ): Promise<void | { ok: false; reason: SecretCrudRefusalReason }> {
    if (await this.#capabilityRefused('releaseDeleteClaim', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    return await this.#serialized(async () => {
      const row = await this.#settlementRow(params);
      if ('reason' in row) return { ok: false, reason: row.reason };
      if (row.operation !== 'delete') return undefined;
      const result = applyReleaseDeleteClaim(row, params.attemptId, params.now);
      if (!result.ok) return undefined;
      await this.#commitAudit(
        [
          this.#rowRecord(
            'production_delete_claim_released',
            result.row.requesterSub,
            result.row,
            'success'
          ),
        ],
        () => this.#save(result.row, null)
      );
      return undefined;
    });
  }

  async releaseExecution(
    params: {
      requestId: string;
      requesterSub: string;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('releaseExecution', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    return await this.#serialized(async () => {
      const row = await this.#settlementRow(params);
      if ('reason' in row) return { ok: false, reason: row.reason };
      const result = applyReleaseExecution(row, params.now);
      if (!result.ok) return result;
      await this.#commitAudit(
        [
          this.#rowRecord(
            'production_delete_claim_released',
            result.row.requesterSub,
            result.row,
            'success'
          ),
        ],
        () => this.#save(result.row, null)
      );
      return { ok: true, request: toView(result.row) };
    });
  }

  /**
   * Returns the target row of a request for preview and settlement readback, or refuses.
   *
   * `staffSub` must be a current CRUD staff member/super-admin; when CRUD is disabled/frozen or
   * the caller is not staff, this refuses with `not_configured` or `not_staff` respectively. A
   * staff caller other than the requester receives the row with `slotTokenHash` and
   * `claimAttemptId` redacted to `null`.
   */
  async target(
    params: {
      requestId: string;
      staffSub: string;
      now: number;
    },
    capability?: string
  ): Promise<SecretChangeRow | null | { reason: SecretCrudRefusalReason }> {
    if (await this.#capabilityRefused('target', capability)) {
      return { reason: 'not_configured' };
    }
    const reason = this.#staffRefusal(params.staffSub);
    if (reason !== null) return { reason };
    return await this.#serialized(async () => {
      const row = this.#get(params.requestId);
      if (row === null) return null;
      const current = await this.#refresh(row, params.now);
      return params.staffSub !== row.requesterSub
        ? { ...current, slotTokenHash: null, claimAttemptId: null }
        : current;
    });
  }

  async markExecuted(
    params: {
      requestId: string;
      requesterSub: string;
      infisicalVersion: number | null;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('markExecuted', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    // The manager already applied the mutation; access changes must not erase its audit.
    return await this.#serialized(async () => {
      const row = this.#get(params.requestId);
      if (row === null) return { ok: false, reason: 'not_found' };
      if (params.requesterSub !== row.requesterSub) {
        return { ok: false, reason: 'not_requester' };
      }
      // An authenticated owning-requester retry of the exact execution that already committed
      // is idempotent: no storage write and no duplicate executed audit event.
      if (row.status === 'executed' && row.infisicalVersion === params.infisicalVersion) {
        return { ok: true, request: toView(row) };
      }
      if (row.status !== 'executing') {
        return { ok: false, reason: 'request_not_awaiting_write' };
      }
      const next = applyExecuted(row, params, params.now);
      await this.#commitAudit(
        [this.#rowRecord('executed', row.requesterSub, next, 'success')],
        () => this.#save(next)
      );
      return { ok: true, request: toView(next) };
    });
  }

  async markFailed(
    params: {
      requestId: string;
      requesterSub: string;
      failureCode: string;
      attemptId?: string;
      now: number;
    },
    capability?: string
  ): Promise<CrudDoResult> {
    if (await this.#capabilityRefused('markFailed', capability)) {
      return { ok: false, reason: 'not_configured' };
    }
    return await this.#serialized(async () => {
      const row = await this.#settlementRow(params);
      if ('reason' in row) return { ok: false, reason: row.reason };
      // A terminal row is never overwritten: a lost reply from a committed execution makes the
      // caller retry settlement, and that retry must not turn `executed` back into `failed`.
      if (row.status !== 'executing') {
        return { ok: false, reason: 'request_not_awaiting_write' };
      }
      // A timeout cleanup may only fail the executing attempt that owns this claim: a stale
      // caller can never release a newer attempt's per-key lock and quota.
      if (params.attemptId !== undefined && row.claimAttemptId !== params.attemptId) {
        return { ok: false, reason: 'request_not_awaiting_write' };
      }
      const next = applyFailed(row, params.failureCode, params.now);
      await this.#commitAudit(
        [
          this.#rowRecord('failed', row.requesterSub, next, 'failure', {
            refusalReason: params.failureCode,
          }),
        ],
        () => this.#save(next)
      );
      return { ok: true, request: toView(next) };
    });
  }

  /**
   * Resolves the target row for settlement RPCs. Every settlement caller must pass the
   * owning requester subject: this check is what authorizes settlement independently of the
   * `settlement_auth_attempt_id` marker, including legacy rows where that column is NULL.
   */
  async #settlementRow(params: {
    requestId: string;
    requesterSub: string;
    now: number;
  }): Promise<SecretChangeRow | { reason: SecretCrudRefusalReason }> {
    const reason = this.#staffRefusal(params.requesterSub);
    if (reason !== null) return { reason };
    const row = this.#get(params.requestId);
    if (row === null) return { reason: 'not_found' };
    if (row.requesterSub !== params.requesterSub) {
      return { reason: 'not_requester' };
    }
    return this.#refresh(row, params.now);
  }
}
