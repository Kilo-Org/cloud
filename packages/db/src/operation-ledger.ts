/**
 * Shared per-intent operation ledger (P1-A-08a / DEC-01).
 *
 * One row per `(kilo_user_id, domain, operation_key)` identity. Admission is
 * concurrent-safe: exactly one caller admits, the rest receive the typed
 * duplicate/takeover outcome and never re-execute the effect. Reconciliation
 * of a `reconcile_pending` row is serialized by the same `lease_expires_at`
 * column: exactly one retry atomically claims the lease and reconciles, the
 * rest receive `duplicate_reconcile_in_progress`, and an expired
 * reconciliation lease can be claimed by a later retry. Terminal settles
 * are CAS from `admitted | reconcile_pending`; a second settle is a no-op.
 * The analytics outbox row is written in the same transaction as the settle,
 * so settle-plus-outbox is atomic, and ONLY the helpers in this file insert
 * `analytics_event_outbox` rows (grep-enforced invariant).
 *
 * Retention defaults to `LEDGER_RETENTION_DAYS` (30) after `admitted_at`.
 * An expired row can be deleted and re-admitted by the next admit.
 * `canonical_result` is bounded at `MAX_CANONICAL_RESULT_BYTES` (4096)
 * serialized bytes.
 *
 * Event identity: a definitive outbox `event_uuid` is a deterministic UUIDv5
 * of `` `${ledger_row_id}:${event_name}` ``. An ambiguous phase adds the
 * `:ambiguous` suffix, so later reconciliation can emit the terminal outcome.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { ExtractTablesWithRelations, SQL } from 'drizzle-orm';
import type { NodePgDatabase, NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import { ANALYTICS_EVENT_SCHEMAS } from '@kilocode/app-shared/analytics';
import type { AnalyticsEventMap, TerminalOutcomeEventName } from '@kilocode/app-shared/analytics';

import type * as schema from './schema';
import {
  analytics_event_outbox,
  operation_ledgers,
  type AnalyticsEventOutboxRow,
  type NewAnalyticsEventOutboxRow,
  type OperationLedgerRow,
} from './schema';

// ----- constants -----------------------------------------------------------

/** Default retention in days after admission (the dedupe window). */
export const LEDGER_RETENTION_DAYS = 30;

/** `canonical_result` is bounded at 4096 serialized bytes (DEC-01). */
export const MAX_CANONICAL_RESULT_BYTES = 4096;

/** Fixed UUIDv5 namespace literal for outbox event identities (DEC-01). */
export const EVENT_UUID_NAMESPACE = 'c3a4f8e0-8e34-45b2-9c1d-7a2b5e6d4f10';

/** Mutation taxonomy (DEC-01). */
export const OPERATION_TAXONOMIES = ['safe-retry', 'reconcile-first', 'never-replay'] as const;
export type OperationTaxonomy = (typeof OPERATION_TAXONOMIES)[number];

/** Ledger domains. `create_remote` session identity lives in the DO, not here. */
export const OPERATION_DOMAINS = [
  'session',
  'pr',
  'security',
  'code_review',
  'purchase',
  'admin_kiloclaw_stripe_renewals',
  'sandbox_v1',
] as const;
export type OperationDomain = (typeof OPERATION_DOMAINS)[number];

export const OPERATION_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'no_op',
  'interrupted',
  'superseded',
] as const;
export type TerminalOperationStatus = (typeof OPERATION_TERMINAL_STATUSES)[number];

export const OPERATION_NON_TERMINAL_STATUSES = ['admitted', 'reconcile_pending'] as const;

export function isTerminalOperationStatus(status: string): status is TerminalOperationStatus {
  return (OPERATION_TERMINAL_STATUSES as readonly string[]).includes(status);
}

// ----- connection types ------------------------------------------------------

export type LedgerTransaction = PgTransaction<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

/** Accepts either a `NodePgDatabase` or an open transaction. */
export type LedgerDatabase = NodePgDatabase<typeof schema> | LedgerTransaction;

// ----- public errors ---------------------------------------------------------

/** Thrown when `canonical_result` would exceed 4096 serialized bytes. */
export class CanonicalResultTooLargeError extends Error {
  constructor(bytes: number) {
    super(
      `Operation ledger canonical_result is ${bytes} serialized bytes; the limit is ${MAX_CANONICAL_RESULT_BYTES}`
    );
    this.name = 'CanonicalResultTooLargeError';
  }
}

/** Thrown when an outbox event payload fails the shared catalog schema. */
export class OutboxEventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboxEventValidationError';
  }
}

export class SandboxClaimError extends Error {
  constructor(readonly code: 'claim_token_required' | 'claim_token_reused') {
    super(code);
    this.name = 'SandboxClaimError';
  }
}

// ----- input / output types ---------------------------------------------------

export type AdmitOperationInput = {
  /** The acting user. */
  userId: string;
  /** Organization context when the operation is organization-scoped. */
  orgId?: string | null;
  domain: OperationDomain;
  intent: string;
  /** Stable key for retries of one user intent. */
  operationKey: string;
  /** Domain resource identity (for example `owner/repo#number`). Never analytics. */
  resourceKey?: string | null;
  taxonomy: OperationTaxonomy;
  /** Lease duration for the `admitted` claim, in seconds. */
  leaseSeconds: number;
  /** Retention from first admission, in seconds. Defaults to 30 days. */
  retentionSeconds?: number;
  /** Canonical data written atomically with a newly admitted row. */
  initialCanonicalResult?: Record<string, unknown> | null;
  /** Check a field on an existing live row before classifying or claiming it. */
  expectedCanonicalField?: { key: string; value: string };
  /** Re-admit a failed operation without changing its retention deadline. */
  retryFailed?: boolean;
  /** New token for this attempt. Required for sandbox_v1. Pass it back when marking or settling. */
  claimToken?: string;
};

export type AdmitOperationResult =
  | { admission: 'admitted'; row: OperationLedgerRow }
  | { admission: 'duplicate_settled'; row: OperationLedgerRow }
  | { admission: 'duplicate_in_flight'; row: OperationLedgerRow }
  | { admission: 'takeover'; row: OperationLedgerRow }
  | { admission: 'duplicate_reconcile_pending'; row: OperationLedgerRow }
  | { admission: 'duplicate_reconcile_in_progress'; row: OperationLedgerRow }
  | { admission: 'canonical_mismatch'; row: OperationLedgerRow }
  /**
   * The live row for this identity was admitted in a different organization
   * scope, so it belongs to a different operation. No row is returned.
   */
  | { admission: 'organization_mismatch' };

/** Terminal outbox event input, correlated by event name. */
export type OutboxEventInput = {
  [K in TerminalOutcomeEventName]: {
    eventName: K;
    /** Identity channel (the user's email), not an event property. */
    distinctId: string;
    properties: AnalyticsEventMap[K];
  };
}[TerminalOutcomeEventName];

export type SettleOperationInput = {
  rowId: string;
  /** Current claim token, required for sandbox_v1 rows. */
  expectedClaimToken?: string;
  status: TerminalOperationStatus;
  outcomeCode?: string | null;
  canonicalResult?: Record<string, unknown> | null;
  outboxEvent?: OutboxEventInput | null;
};

export type SettleOperationResult =
  | { settled: true; row: OperationLedgerRow }
  | { settled: false; row: OperationLedgerRow | null };

export type MarkReconcilePendingInput = {
  rowId: string;
  /** Current claim token, required for sandbox_v1 rows. */
  expectedClaimToken?: string;
  outboxEvent?: OutboxEventInput | null;
};

// ----- unit-of-work helpers ----------------------------------------------------

/** True when `value` is a database instance rather than an open transaction. */
function isDatabase(database: LedgerDatabase): database is NodePgDatabase<typeof schema> {
  // `drizzle()` attaches `$client` to database instances; transactions never have it.
  return typeof (database as { $client?: unknown }).$client !== 'undefined';
}

/** Runs `work` in its own transaction, or inline when given an open transaction. */
async function runInTransaction<T>(
  database: LedgerDatabase,
  work: (tx: LedgerTransaction) => Promise<T>
): Promise<T> {
  if (isDatabase(database)) {
    return database.transaction(work);
  }
  return work(database);
}

/**
 * Merges `patch` over the row's stored `canonical_result` and enforces the
 * `MAX_CANONICAL_RESULT_BYTES` bound. Throws before any write, so an oversized
 * merge leaves the row unchanged.
 */
function mergeCanonicalResult(
  row: OperationLedgerRow,
  patch: Record<string, unknown> | null | undefined,
  claimToken?: string
): Record<string, unknown> {
  const merged = { ...(row.canonical_result ?? {}), ...(patch ?? {}) };
  if (claimToken !== undefined) {
    merged._claimToken = claimToken;
  } else if (row.domain === 'sandbox_v1' && '_claimToken' in merged) {
    // Only claim admission can change the fence.
    merged._claimToken = row.canonical_result?._claimToken;
  }
  assertCanonicalResultSize(merged);
  return merged;
}

function assertCanonicalResultSize(result: Record<string, unknown>): void {
  const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
  if (bytes > MAX_CANONICAL_RESULT_BYTES) {
    throw new CanonicalResultTooLargeError(bytes);
  }
}

/** Selected ledger columns with timestamps cast to their string wire format. */
function ledgerRowColumns(alias?: string): SQL {
  const prefix = alias === undefined ? '' : `${alias}.`;
  return sql.raw(
    [
      `${prefix}id`,
      `${prefix}operation_key`,
      `${prefix}domain`,
      `${prefix}intent`,
      `${prefix}kilo_user_id`,
      `${prefix}organization_id`,
      `${prefix}resource_key`,
      `${prefix}provider_ref`,
      `${prefix}taxonomy`,
      `${prefix}status`,
      `${prefix}outcome_code`,
      `${prefix}canonical_result`,
      `${prefix}admitted_at::text AS admitted_at`,
      `${prefix}settled_at::text AS settled_at`,
      `${prefix}lease_expires_at::text AS lease_expires_at`,
      `${prefix}expires_at::text AS expires_at`,
    ].join(', ')
  );
}

/** Sandbox rows require a matching non-empty claim token; other domains pass. */
function sandboxWriteClaimGate(alias: string, expectedClaimToken: string | undefined): SQL {
  const target = sql.raw(alias);
  const token = expectedClaimToken ?? null;
  return sql`(
    ${target}.domain <> 'sandbox_v1'
    OR (
      ${token}::text IS NOT NULL
      AND btrim(${token}::text) <> ''
      AND ${target}.canonical_result->'_claimToken' = to_jsonb(${token}::text)
    )
  )`;
}

/**
 * Claim gate for settle/reconcile: non-sandbox rows accept a matching supplied
 * token (or no token), while sandbox rows require a matching non-empty token.
 */
function writeClaimGate(alias: string, expectedClaimToken: string | undefined): SQL {
  const target = sql.raw(alias);
  const token = expectedClaimToken ?? null;
  const matches = sql`${target}.canonical_result->'_claimToken' = to_jsonb(${token}::text)`;
  return sql`CASE
    WHEN ${target}.domain = 'sandbox_v1' THEN (
      ${token}::text IS NOT NULL
      AND btrim(${token}::text) <> ''
      AND ${matches}
    )
    ELSE (${token}::text IS NULL OR ${matches})
  END`;
}

/**
 * SQL equivalent of `mergeCanonicalResult(row, patch)` (without a new claim
 * token): top-level JSONB merge, undefined/omitted patch keys removing stored
 * keys, and sandbox_v1 `_claimToken` immutability.
 */
function canonicalMergeSql(alias: string, patch: Record<string, unknown> | null | undefined): SQL {
  const target = sql.raw(alias);
  const patchObject: Record<string, unknown> = patch ?? {};
  const patchJson = JSON.stringify(patchObject);
  const omittedKeys = Object.keys(patchObject).filter(key => {
    const value = patchObject[key];
    return value === undefined || typeof value === 'function' || typeof value === 'symbol';
  });
  let merged = sql`(coalesce(${target}.canonical_result, '{}'::jsonb) || ${patchJson}::jsonb)`;
  if (omittedKeys.length > 0) {
    const keysArray = sql`ARRAY[${sql.join(
      omittedKeys.map(key => sql`${key}::text`),
      sql`, `
    )}]`;
    merged = sql`(${merged} - ${keysArray})`;
  }
  return sql`CASE
    WHEN ${target}.domain = 'sandbox_v1' THEN
      CASE
        WHEN ${target}.canonical_result ? '_claimToken' THEN
          ${merged} || jsonb_build_object('_claimToken', ${target}.canonical_result->'_claimToken')
        ELSE
          ${merged} - '_claimToken'
      END
    ELSE ${merged}
  END`;
}

type LedgerCteOutcome = {
  outcome: 'updated' | 'blocked';
  row: OperationLedgerRow;
};

function mapLedgerCteRows(result: unknown): LedgerCteOutcome[] {
  const rows = (result as { rows?: Array<Record<string, unknown>> }).rows ?? [];
  return rows.map(row => {
    const { outcome, ...ledgerRow } = row;
    // The blocked branch selects through the `merged` CTE, which also carries
    // the computed next value. It is an internal column, not a ledger field.
    delete ledgerRow.next_canonical_result;
    return {
      outcome: outcome === 'updated' ? 'updated' : 'blocked',
      row: ledgerRow as unknown as OperationLedgerRow,
    };
  });
}

type AdmissionInsertValues = {
  operation_key: string;
  domain: string;
  intent: string;
  kilo_user_id: string;
  organization_id: string | null;
  resource_key: string | null;
  taxonomy: string;
  status: 'admitted';
  canonical_result: Record<string, unknown> | null;
  admitted_at: string;
  lease_expires_at: string;
  expires_at: string;
};

// ----- admission ----------------------------------------------------------------

type ClaimWriteAction =
  | 'settle'
  | 'mark_reconcile_pending'
  | 'record_progress'
  | 'record_acceptance';

function logSandboxLedgerRefusal(
  action: 'admit' | ClaimWriteAction,
  reason: SandboxClaimError['code'] | 'claim_token_mismatch' | 'canonical_mismatch'
): void {
  console.warn({ event: 'sandbox_v1_ledger_refused', action, reason });
}

function canWriteClaimedOperation(
  row: OperationLedgerRow,
  expectedClaimToken: string | undefined,
  action: ClaimWriteAction
): boolean {
  const storedToken = row.canonical_result?._claimToken;
  if (row.domain !== 'sandbox_v1') {
    return expectedClaimToken === undefined || expectedClaimToken === storedToken;
  }
  if (!expectedClaimToken?.trim()) {
    logSandboxLedgerRefusal(action, 'claim_token_required');
    return false;
  }
  if (expectedClaimToken !== storedToken) {
    logSandboxLedgerRefusal(action, 'claim_token_mismatch');
    return false;
  }
  return true;
}

export function formatSandboxV1OperationKey(parts: {
  orgId: string | null;
  operation: string;
  parentId?: string;
  idempotencyKey: string;
}): string {
  return JSON.stringify([
    parts.orgId ?? '',
    parts.operation,
    parts.parentId ?? '',
    parts.idempotencyKey,
  ]);
}

function claimedCanonicalResult(
  row: OperationLedgerRow,
  claimToken: string | undefined
): Record<string, unknown> | undefined {
  if (row.domain === 'sandbox_v1' && claimToken === row.canonical_result?._claimToken) {
    logSandboxLedgerRefusal('admit', 'claim_token_reused');
    throw new SandboxClaimError('claim_token_reused');
  }
  if (claimToken === undefined) return undefined;
  return mergeCanonicalResult(row, null, claimToken);
}

function admissionInsertValues(input: AdmitOperationInput, now: Date): AdmissionInsertValues {
  const retentionSeconds = input.retentionSeconds ?? LEDGER_RETENTION_DAYS * 86_400;
  const canonicalResult =
    input.claimToken === undefined
      ? (input.initialCanonicalResult ?? null)
      : { ...input.initialCanonicalResult, _claimToken: input.claimToken };
  if (canonicalResult !== null) assertCanonicalResultSize(canonicalResult);
  return {
    operation_key: input.operationKey,
    domain: input.domain,
    intent: input.intent,
    kilo_user_id: input.userId,
    organization_id: input.orgId ?? null,
    resource_key: input.resourceKey ?? null,
    taxonomy: input.taxonomy,
    status: 'admitted',
    canonical_result: canonicalResult,
    admitted_at: now.toISOString(),
    lease_expires_at: new Date(now.getTime() + input.leaseSeconds * 1000).toISOString(),
    expires_at: new Date(now.getTime() + retentionSeconds * 1000).toISOString(),
  };
}

/**
 * Admits an operation. Concurrent same-key admits produce exactly one
 * `admitted` row; the loser receives the typed duplicate outcome. An expired
 * row can be replaced in one transaction after `expires_at`. A sandbox row
 * with a live claim stays in flight past that deadline. An operation's identity
 * includes its organization scope. A retained row in a different scope is
 * `organization_mismatch` and carries no row. A live-lease `admitted` row is
 * `duplicate_in_flight`; an expired-lease `admitted` row is a `takeover` that renews
 * the lease. A `reconcile_pending` row with an expired/claimable lease is
 * claimed by exactly one retry (`duplicate_reconcile_pending`); concurrent
 * retries during the live reconciliation lease receive
 * `duplicate_reconcile_in_progress` and must not run the effect.
 */
export function admitOperation(
  database: LedgerDatabase,
  input: AdmitOperationInput & { expectedCanonicalField?: undefined }
): Promise<Exclude<AdmitOperationResult, { admission: 'canonical_mismatch' }>>;
export function admitOperation(
  database: LedgerDatabase,
  input: AdmitOperationInput
): Promise<AdmitOperationResult>;
export async function admitOperation(
  database: LedgerDatabase,
  input: AdmitOperationInput
): Promise<AdmitOperationResult> {
  if (input.domain === 'sandbox_v1' && !input.claimToken?.trim()) {
    logSandboxLedgerRefusal('admit', 'claim_token_required');
    throw new SandboxClaimError('claim_token_required');
  }
  if (
    input.retentionSeconds !== undefined &&
    (!Number.isFinite(input.retentionSeconds) || input.retentionSeconds <= 0)
  ) {
    throw new RangeError('Operation ledger retentionSeconds must be positive and finite');
  }
  const now = new Date();
  const values = admissionInsertValues(input, now);
  const canonicalJson =
    values.canonical_result === null ? null : JSON.stringify(values.canonical_result);
  const insertResult = await database.execute(sql`
    INSERT INTO operation_ledgers (
      operation_key, domain, intent, kilo_user_id, organization_id, resource_key,
      taxonomy, status, canonical_result, admitted_at, lease_expires_at, expires_at
    )
    VALUES (
      ${values.operation_key},
      ${values.domain},
      ${values.intent},
      ${values.kilo_user_id},
      ${values.organization_id},
      ${values.resource_key},
      ${values.taxonomy},
      ${values.status},
      ${canonicalJson}::jsonb,
      ${values.admitted_at}::timestamptz,
      ${values.lease_expires_at}::timestamptz,
      ${values.expires_at}::timestamptz
    )
    ON CONFLICT (kilo_user_id, domain, operation_key) DO NOTHING
    RETURNING ${ledgerRowColumns()}
  `);
  const insertedRows = (insertResult as unknown as { rows?: OperationLedgerRow[] }).rows ?? [];
  if (insertedRows[0]) {
    return { admission: 'admitted', row: insertedRows[0] };
  }
  return runInTransaction(database, tx => admitOperationInTransaction(tx, input, now));
}

/** Read an unexpired operation or a hosted teardown whose runtime identity is pinned. */
export async function getOperation(
  database: LedgerDatabase,
  input: { userId: string; domain: string; operationKey: string }
): Promise<OperationLedgerRow | null> {
  const [row] = await database
    .select()
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, input.userId),
        eq(operation_ledgers.domain, input.domain),
        eq(operation_ledgers.operation_key, input.operationKey),
        sql`(${operation_ledgers.expires_at} >= ${new Date().toISOString()}::timestamptz OR (
          ${operation_ledgers.domain} = 'session' AND ${operation_ledgers.intent} = 'delete_workspace_session'
          AND ${operation_ledgers.organization_id} IS NULL AND ${operation_ledgers.canonical_result} ? 'generation'
        ))`
      )
    )
    .limit(1);
  return row ?? null;
}

async function admitOperationInTransaction(
  tx: LedgerTransaction,
  input: AdmitOperationInput,
  now: Date = new Date()
): Promise<AdmitOperationResult> {
  const existing = await tx
    .select()
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, input.userId),
        eq(operation_ledgers.domain, input.domain),
        eq(operation_ledgers.operation_key, input.operationKey)
      )
    )
    .for('update')
    .limit(1);

  if (existing.length === 0) {
    // Conflict-safe insert: the unique index on
    // (kilo_user_id, domain, operation_key) arbitrates the race. When a
    // concurrent admit wins, this insert is a silent no-op instead of raising
    // a unique violation. A raised violation would abort the whole transaction
    // (PostgreSQL rejects every later statement with 25P02), so the winner
    // must never be read after a failure.
    const [row] = await tx
      .insert(operation_ledgers)
      .values(admissionInsertValues(input, now))
      .onConflictDoNothing({
        target: [
          operation_ledgers.kilo_user_id,
          operation_ledgers.domain,
          operation_ledgers.operation_key,
        ],
      })
      .returning();

    if (row) {
      return { admission: 'admitted', row };
    }

    // A concurrent admit won the insert race under the same identity key.
    // Read the committed winner and classify it.
    const [winner] = await tx
      .select()
      .from(operation_ledgers)
      .where(
        and(
          eq(operation_ledgers.kilo_user_id, input.userId),
          eq(operation_ledgers.domain, input.domain),
          eq(operation_ledgers.operation_key, input.operationKey)
        )
      )
      .for('update')
      .limit(1);
    if (!winner) {
      throw new Error('Operation ledger row vanished after a conflict-safe insert');
    }
    return evaluateExistingRow(tx, winner, input, now);
  }

  return evaluateExistingRow(tx, existing[0], input, now);
}

async function evaluateExistingRow(
  tx: LedgerTransaction,
  row: OperationLedgerRow,
  input: AdmitOperationInput,
  now: Date
): Promise<AdmitOperationResult> {
  const nowMs = now.getTime();
  const leaseExpiresAt = new Date(row.lease_expires_at).getTime();
  const hasLiveSandboxClaim =
    row.domain === 'sandbox_v1' &&
    OPERATION_NON_TERMINAL_STATUSES.some(status => status === row.status) &&
    leaseExpiresAt >= nowMs;
  const pinnedHostedTeardown =
    row.domain === 'session' &&
    row.intent === 'delete_workspace_session' &&
    row.organization_id === null &&
    row.canonical_result !== null &&
    'generation' in row.canonical_result;
  if (!pinnedHostedTeardown && !hasLiveSandboxClaim && new Date(row.expires_at).getTime() < nowMs) {
    await tx.delete(operation_ledgers).where(eq(operation_ledgers.id, row.id));
    const [fresh] = await tx
      .insert(operation_ledgers)
      .values(admissionInsertValues(input, now))
      .returning();
    if (!fresh) {
      throw new Error('Operation ledger re-insert returned no row');
    }
    return { admission: 'admitted', row: fresh };
  }

  // An operation's identity includes its organization scope, which the
  // uniqueness key does not. A row stored in another scope belongs to a
  // different operation, so it is reported before any status is classified.
  if (row.organization_id !== (input.orgId ?? null)) {
    return { admission: 'organization_mismatch' };
  }

  const expected = input.expectedCanonicalField;
  if (expected && row.canonical_result?.[expected.key] !== expected.value) {
    if (row.domain === 'sandbox_v1') logSandboxLedgerRefusal('admit', 'canonical_mismatch');
    return { admission: 'canonical_mismatch', row };
  }

  if (row.status === 'failed' && input.retryFailed) {
    // The row lock serializes retries, so only one can clear the failure.
    const [retried] = await tx
      .update(operation_ledgers)
      .set({
        status: 'admitted',
        outcome_code: null,
        settled_at: null,
        lease_expires_at: new Date(nowMs + input.leaseSeconds * 1000).toISOString(),
        canonical_result: claimedCanonicalResult(row, input.claimToken),
      })
      .where(eq(operation_ledgers.id, row.id))
      .returning();
    return { admission: 'takeover', row: retried };
  }

  if (row.status === 'admitted') {
    if (leaseExpiresAt >= nowMs) {
      return { admission: 'duplicate_in_flight', row };
    }
    // Compare-and-set lease takeover: renew only while the lease is still expired.
    const renewedLease = new Date(nowMs + input.leaseSeconds * 1000).toISOString();
    const [renewed] = await tx
      .update(operation_ledgers)
      .set({
        lease_expires_at: renewedLease,
        canonical_result: claimedCanonicalResult(row, input.claimToken),
      })
      .where(
        and(
          eq(operation_ledgers.id, row.id),
          eq(operation_ledgers.status, 'admitted'),
          sql`${operation_ledgers.lease_expires_at} < ${now.toISOString()}::timestamptz`
        )
      )
      .returning();
    return { admission: 'takeover', row: renewed ?? row };
  }

  if (row.status === 'reconcile_pending') {
    // A live reconciliation lease means another retry already claimed it and
    // is reconciling; the caller must surface an in-progress response and must
    // not run the effect.
    if (hasLiveSandboxClaim || leaseExpiresAt > nowMs) {
      return { admission: 'duplicate_reconcile_in_progress', row };
    }
    // Compare-and-set lease claim: reconcile only while the lease is still
    // claimable. The row lock serializes concurrent claims; the CAS guards a
    // claim renewed between the read and the update.
    const claimedLease = new Date(nowMs + input.leaseSeconds * 1000).toISOString();
    const [claimed] = await tx
      .update(operation_ledgers)
      .set({
        lease_expires_at: claimedLease,
        canonical_result: claimedCanonicalResult(row, input.claimToken),
      })
      .where(
        and(
          eq(operation_ledgers.id, row.id),
          eq(operation_ledgers.status, 'reconcile_pending'),
          sql`${operation_ledgers.lease_expires_at} <= ${now.toISOString()}::timestamptz`
        )
      )
      .returning();
    return { admission: 'duplicate_reconcile_pending', row: claimed ?? row };
  }

  return { admission: 'duplicate_settled', row };
}

// ----- progress and provider reference ------------------------------------------

type ProgressWriteResult = OperationLedgerRow | { settled: false; row: OperationLedgerRow } | null;

/**
 * Locks the row, merges `patch` into `canonical_result`, and writes it back
 * under a compare-and-set on non-terminal status. Optionally overwrites
 * `provider_ref` in the same statement. Returns null when the row is missing,
 * terminal, or the CAS did not match. Sandbox writes also verify the claim
 * under the row lock.
 */
async function updateNonTerminalRow(
  database: LedgerDatabase,
  rowId: string,
  patch: Record<string, unknown>,
  options: {
    action: 'record_progress' | 'record_acceptance';
    expectedClaimToken?: string;
    providerRef?: string | null;
  }
): Promise<ProgressWriteResult> {
  const providerRefAssignment =
    options.providerRef === undefined ? sql`` : sql`, provider_ref = ${options.providerRef}`;
  const result = await database.execute(sql`
    WITH target AS MATERIALIZED (
      SELECT * FROM operation_ledgers WHERE id = ${rowId}::uuid FOR UPDATE
    ),
    merged AS (
      SELECT t.*, ${canonicalMergeSql('t', patch)} AS next_canonical_result
      FROM target t
    ),
    updated AS (
      UPDATE operation_ledgers AS l
      SET canonical_result = m.next_canonical_result${providerRefAssignment}
      FROM merged m
      WHERE l.id = m.id
        AND m.status IN ('admitted', 'reconcile_pending')
        AND ${sandboxWriteClaimGate('m', options.expectedClaimToken)}
        AND octet_length(m.next_canonical_result::text) <= ${MAX_CANONICAL_RESULT_BYTES}
      RETURNING l.*
    )
    SELECT 'updated' AS outcome, ${ledgerRowColumns('u')} FROM updated u
    UNION ALL
    SELECT 'blocked' AS outcome, ${ledgerRowColumns('m')} FROM merged m
    WHERE NOT EXISTS (SELECT 1 FROM updated)
  `);

  const [outcome] = mapLedgerCteRows(result);
  if (!outcome) {
    return null;
  }
  if (outcome.outcome === 'updated') {
    return outcome.row;
  }
  const row = outcome.row;
  if (
    row.domain === 'sandbox_v1' &&
    !canWriteClaimedOperation(row, options.expectedClaimToken, options.action)
  ) {
    return options.expectedClaimToken === undefined ? null : { settled: false, row };
  }
  if (isTerminalOperationStatus(row.status)) {
    return null;
  }

  // The SQL jsonb::text guard can be wider than compact JSON.stringify due to
  // insignificant whitespace. Confirm the exact JS bound before the rare
  // locked-transaction fallback.
  mergeCanonicalResult(row, patch);
  return runInTransaction(database, tx =>
    updateNonTerminalRowInTransaction(tx, rowId, patch, options)
  );
}

async function updateNonTerminalRowInTransaction(
  tx: LedgerTransaction,
  rowId: string,
  patch: Record<string, unknown>,
  options: {
    action: 'record_progress' | 'record_acceptance';
    expectedClaimToken?: string;
    providerRef?: string | null;
  }
): Promise<ProgressWriteResult> {
  const [row] = await tx
    .select()
    .from(operation_ledgers)
    .where(eq(operation_ledgers.id, rowId))
    .for('update');

  if (!row) {
    return null;
  }
  if (
    row.domain === 'sandbox_v1' &&
    !canWriteClaimedOperation(row, options.expectedClaimToken, options.action)
  ) {
    return options.expectedClaimToken === undefined ? null : { settled: false, row };
  }
  if (isTerminalOperationStatus(row.status)) {
    return null;
  }

  const [updated] = await tx
    .update(operation_ledgers)
    .set({
      canonical_result: mergeCanonicalResult(row, patch),
      ...(options.providerRef !== undefined ? { provider_ref: options.providerRef } : {}),
    })
    .where(
      and(
        eq(operation_ledgers.id, row.id),
        inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES)
      )
    )
    .returning();
  return updated ?? null;
}

/**
 * Merges allocated identifiers into `canonical_result` while the row is
 * non-terminal (`admitted` or `reconcile_pending`). A fresh takeover
 * allocation under a reconcile-pending row must record its new IDs so the next
 * same-key retry reconciles them instead of allocating a third time. Returns
 * the updated row, or null when the row is missing or terminal (the CAS did
 * not match). The merged result is bounded at `MAX_CANONICAL_RESULT_BYTES`
 * serialized bytes: an oversized merge throws `CanonicalResultTooLargeError`
 * and leaves the row unchanged.
 * Sandbox writes require the current claim token. An invalid supplied token
 * returns the same refusal as settlement. Omitting the token returns null.
 */
export function recordOperationProgress(
  database: LedgerDatabase,
  rowId: string,
  partialResult: Record<string, unknown>,
  expectedClaimToken?: undefined
): Promise<OperationLedgerRow | null>;
export function recordOperationProgress(
  database: LedgerDatabase,
  rowId: string,
  partialResult: Record<string, unknown>,
  expectedClaimToken?: string
): Promise<ProgressWriteResult>;
export async function recordOperationProgress(
  database: LedgerDatabase,
  rowId: string,
  partialResult: Record<string, unknown>,
  expectedClaimToken?: string
): Promise<ProgressWriteResult> {
  return updateNonTerminalRow(database, rowId, partialResult, {
    action: 'record_progress',
    expectedClaimToken,
  });
}

export type RecordAcceptanceInput = {
  rowId: string;
  /** The provider reference (for example the worker `messageId`) to store. */
  providerRef: string | null;
  /** Correlation data merged into `canonical_result` (for example `commandId`). */
  canonicalResult: Record<string, unknown>;
};

/**
 * Records a provider acceptance ATOMICALLY: `provider_ref` and the merged
 * `canonical_result` are written in one transaction (P1-A-08e). A failure
 * rolls back both writes, so no partial acceptance state — `provider_ref`
 * without `canonical_result`, or vice versa — can exist for a same-key retry
 * to blind-duplicate a command against. Same bound/CAS semantics as
 * `recordOperationProgress`: only non-terminal rows are updated, the merged
 * result is bounded at `MAX_CANONICAL_RESULT_BYTES` (an oversized merge
 * throws `CanonicalResultTooLargeError` and leaves the row unchanged), and a
 * missing or terminal row returns null. Sandbox rows use the same claim
 * token and refusal rules as `recordOperationProgress`.
 */
export function recordOperationAcceptance(
  database: LedgerDatabase,
  input: RecordAcceptanceInput & { expectedClaimToken?: undefined }
): Promise<OperationLedgerRow | null>;
export function recordOperationAcceptance(
  database: LedgerDatabase,
  input: RecordAcceptanceInput & { expectedClaimToken?: string }
): Promise<ProgressWriteResult>;
export async function recordOperationAcceptance(
  database: LedgerDatabase,
  input: RecordAcceptanceInput & { expectedClaimToken?: string }
): Promise<ProgressWriteResult> {
  return updateNonTerminalRow(database, input.rowId, input.canonicalResult, {
    action: 'record_acceptance',
    expectedClaimToken: input.expectedClaimToken,
    providerRef: input.providerRef,
  });
}

// ----- terminal settle and reconcile ----------------------------------------------

async function prepareOutboxEvent(
  rowId: string,
  event: OutboxEventInput | null | undefined
): Promise<{ error: OutboxEventValidationError | null; eventUuid: string | null }> {
  if (!event) {
    return { error: null, eventUuid: null };
  }
  try {
    validateOutboxEvent(event);
  } catch (error) {
    if (error instanceof OutboxEventValidationError) {
      return { error, eventUuid: null };
    }
    throw error;
  }
  const eventIdentity =
    event.properties.outcome === 'ambiguous' ? `${event.eventName}:ambiguous` : event.eventName;
  return { error: null, eventUuid: await computeEventUuid(rowId, eventIdentity) };
}

function outboxInsertCte(
  event: OutboxEventInput | null | undefined,
  eventUuid: string | null
): SQL {
  if (!event || eventUuid === null) {
    return sql``;
  }
  return sql`,
    outbox_insert AS (
      INSERT INTO analytics_event_outbox (
        event_uuid, event_name, distinct_id, properties, status, attempts
      )
      SELECT
        ${eventUuid}::uuid,
        ${event.eventName},
        ${event.distinctId},
        ${JSON.stringify(event.properties)}::jsonb,
        'pending',
        0
      FROM updated
      ON CONFLICT (event_uuid) DO NOTHING
    )`;
}

/**
 * Settles a row to a terminal status, CAS from `admitted | reconcile_pending`.
 * A second settle is a no-op returning the stored row. When `outboxEvent` is
 * given, the outbox row is written in the same transaction: settle-plus-outbox
 * is atomic — any outbox failure rolls back the settle. The merged
 * `canonical_result` must fit `MAX_CANONICAL_RESULT_BYTES` serialized bytes.
 */
export async function settleOperation(
  database: LedgerDatabase,
  input: SettleOperationInput
): Promise<SettleOperationResult> {
  const { error: outboxError, eventUuid } = await prepareOutboxEvent(
    input.rowId,
    input.outboxEvent
  );
  const settledAt = new Date().toISOString();
  const result = await database.execute(sql`
    WITH target AS MATERIALIZED (
      SELECT * FROM operation_ledgers WHERE id = ${input.rowId}::uuid FOR UPDATE
    ),
    merged AS (
      SELECT t.*, ${canonicalMergeSql('t', input.canonicalResult)} AS next_canonical_result
      FROM target t
    ),
    updated AS (
      UPDATE operation_ledgers AS l
      SET status = ${input.status},
          outcome_code = ${input.outcomeCode ?? null},
          canonical_result = m.next_canonical_result,
          settled_at = ${settledAt}::timestamptz
      FROM merged m
      WHERE l.id = m.id
        AND m.status IN ('admitted', 'reconcile_pending')
        AND ${writeClaimGate('m', input.expectedClaimToken)}
        AND octet_length(m.next_canonical_result::text) <= ${MAX_CANONICAL_RESULT_BYTES}
        ${outboxError ? sql`AND FALSE` : sql``}
      RETURNING l.*
    )${outboxInsertCte(input.outboxEvent, eventUuid)}
    SELECT 'updated' AS outcome, ${ledgerRowColumns('u')} FROM updated u
    UNION ALL
    SELECT 'blocked' AS outcome, ${ledgerRowColumns('m')} FROM merged m
    WHERE NOT EXISTS (SELECT 1 FROM updated)
  `);

  const [outcome] = mapLedgerCteRows(result);
  if (!outcome) {
    return { settled: false, row: null };
  }
  if (outcome.outcome === 'updated') {
    return { settled: true, row: outcome.row };
  }
  const row = outcome.row;
  if (!canWriteClaimedOperation(row, input.expectedClaimToken, 'settle')) {
    return { settled: false, row };
  }
  if (isTerminalOperationStatus(row.status)) {
    return { settled: false, row };
  }
  mergeCanonicalResult(row, input.canonicalResult);
  if (outboxError) {
    throw outboxError;
  }

  // Borderline jsonb::text size: fall back to the locked transaction path.
  return runInTransaction(database, tx => settleOperationInTransaction(tx, input));
}

async function settleOperationInTransaction(
  tx: LedgerTransaction,
  input: SettleOperationInput
): Promise<SettleOperationResult> {
  const [row] = await tx
    .select()
    .from(operation_ledgers)
    .where(eq(operation_ledgers.id, input.rowId))
    .for('update');

  if (!row) {
    return { settled: false, row: null };
  }

  if (!canWriteClaimedOperation(row, input.expectedClaimToken, 'settle')) {
    return { settled: false, row };
  }

  if (isTerminalOperationStatus(row.status)) {
    // Double settle is a no-op.
    return { settled: false, row };
  }

  const mergedCanonical = mergeCanonicalResult(row, input.canonicalResult);

  if (input.outboxEvent) {
    validateOutboxEvent(input.outboxEvent);
  }

  const [updated] = await tx
    .update(operation_ledgers)
    .set({
      status: input.status,
      outcome_code: input.outcomeCode ?? null,
      canonical_result: mergedCanonical,
      settled_at: new Date().toISOString(),
    })
    .where(
      and(
        eq(operation_ledgers.id, row.id),
        inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES)
      )
    )
    .returning();

  if (!updated) {
    // Defensive: another writer settled between the lock and the update.
    const [current] = await tx
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, row.id));
    return { settled: false, row: current ?? null };
  }

  if (input.outboxEvent) {
    await insertOutboxEvent(tx, { rowId: row.id, event: input.outboxEvent });
  }

  return { settled: true, row: updated };
}

/**
 * Marks a row `reconcile_pending`, CAS from `admitted`. May emit an
 * `outcome: 'ambiguous'` outbox event (a ledger state change, not an HTTP
 * receipt). The transition also makes the reconciliation lease immediately
 * claimable (`lease_expires_at` set to now), so the next same-key retry can
 * atomically claim it and reconcile instead of waiting out the original
 * admitted lease. Returns the stored row when the CAS did not match (missing
 * or not `admitted`). An invalid or missing required claim token returns null.
 */
export async function markReconcilePending(
  database: LedgerDatabase,
  input: MarkReconcilePendingInput
): Promise<OperationLedgerRow | null> {
  const { error: outboxError, eventUuid } = await prepareOutboxEvent(
    input.rowId,
    input.outboxEvent
  );
  const now = new Date().toISOString();
  const result = await database.execute(sql`
    WITH target AS MATERIALIZED (
      SELECT * FROM operation_ledgers WHERE id = ${input.rowId}::uuid FOR UPDATE
    ),
    updated AS (
      UPDATE operation_ledgers AS l
      SET status = 'reconcile_pending',
          lease_expires_at = ${now}::timestamptz
      FROM target t
      WHERE l.id = t.id
        AND t.status = 'admitted'
        AND ${writeClaimGate('t', input.expectedClaimToken)}
        ${outboxError ? sql`AND FALSE` : sql``}
      RETURNING l.*
    )${outboxInsertCte(input.outboxEvent, eventUuid)}
    SELECT 'updated' AS outcome, ${ledgerRowColumns('u')} FROM updated u
    UNION ALL
    SELECT 'blocked' AS outcome, ${ledgerRowColumns('t')} FROM target t
    WHERE NOT EXISTS (SELECT 1 FROM updated)
  `);

  const [outcome] = mapLedgerCteRows(result);
  if (!outcome) {
    return null;
  }
  if (outcome.outcome === 'updated') {
    return outcome.row;
  }
  const row = outcome.row;
  if (!canWriteClaimedOperation(row, input.expectedClaimToken, 'mark_reconcile_pending')) {
    return null;
  }
  if (row.status !== 'admitted') {
    return row;
  }
  if (outboxError) {
    throw outboxError;
  }

  // Unexpected blocker: preserve exact behavior via the locked transaction path.
  return runInTransaction(database, tx => markReconcilePendingInTransaction(tx, input));
}

async function markReconcilePendingInTransaction(
  tx: LedgerTransaction,
  input: MarkReconcilePendingInput
): Promise<OperationLedgerRow | null> {
  const [row] = await tx
    .select()
    .from(operation_ledgers)
    .where(eq(operation_ledgers.id, input.rowId))
    .for('update');

  if (!row) {
    return null;
  }
  if (!canWriteClaimedOperation(row, input.expectedClaimToken, 'mark_reconcile_pending')) {
    return null;
  }
  if (row.status !== 'admitted') {
    return row;
  }

  if (input.outboxEvent) {
    validateOutboxEvent(input.outboxEvent);
    await insertOutboxEvent(tx, { rowId: row.id, event: input.outboxEvent });
  }

  const now = new Date();
  const [updated] = await tx
    .update(operation_ledgers)
    .set({
      status: 'reconcile_pending',
      lease_expires_at: now.toISOString(),
    })
    .where(and(eq(operation_ledgers.id, row.id), eq(operation_ledgers.status, 'admitted')))
    .returning();
  return updated ?? row;
}

// ----- outbox insert (the only insert path for analytics_event_outbox) -------------

function validateOutboxEvent(event: OutboxEventInput): void {
  const schema = ANALYTICS_EVENT_SCHEMAS[event.eventName];
  if (!schema) {
    throw new OutboxEventValidationError(
      `No catalog schema for analytics event ${event.eventName}`
    );
  }
  const result = schema.safeParse(event.properties);
  if (!result.success) {
    throw new OutboxEventValidationError(
      `Analytics event ${event.eventName} failed schema validation: ${result.error.message}`
    );
  }
}

/**
 * Inserts an outbox row with the deterministic UUIDv5 `event_uuid`. Ambiguous
 * and definitive outcomes have separate identities. A conflict skips a repeat
 * of the same outcome phase. Callers must run `validateOutboxEvent` first.
 */
async function insertOutboxEvent(
  tx: LedgerTransaction,
  params: { rowId: string; event: OutboxEventInput }
): Promise<AnalyticsEventOutboxRow | null> {
  const eventIdentity =
    params.event.properties.outcome === 'ambiguous'
      ? `${params.event.eventName}:ambiguous`
      : params.event.eventName;
  const eventUuid = await computeEventUuid(params.rowId, eventIdentity);

  const values: NewAnalyticsEventOutboxRow = {
    event_uuid: eventUuid,
    event_name: params.event.eventName,
    distinct_id: params.event.distinctId,
    properties: params.event.properties,
    status: 'pending',
    attempts: 0,
  };

  const [inserted] = await tx
    .insert(analytics_event_outbox)
    .values(values)
    .onConflictDoNothing({ target: analytics_event_outbox.event_uuid })
    .returning();
  return inserted ?? null;
}

// ----- deterministic UUIDv5 ---------------------------------------------------------

const NAMESPACE_BYTES = Uint8Array.from(
  EVENT_UUID_NAMESPACE.replace(/-/g, '').match(/../g) ?? [],
  hex => Number.parseInt(hex, 16)
);

/**
 * Deterministic outbox `event_uuid` for a ledger row and event name: UUIDv5
 * (SHA-1 name-based, RFC 4122) of `${rowId}:${eventName}` under
 * `EVENT_UUID_NAMESPACE`. WebCrypto keeps it identical on Node and Workers.
 */
export async function computeEventUuid(rowId: string, eventName: string): Promise<string> {
  const name = new TextEncoder().encode(`${rowId}:${eventName}`);
  const digest = await crypto.subtle.digest('SHA-1', new Uint8Array([...NAMESPACE_BYTES, ...name]));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
