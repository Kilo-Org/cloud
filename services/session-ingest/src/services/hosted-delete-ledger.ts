import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  HOSTED_DELETE_INTENT,
  OPERATION_NON_TERMINAL_STATUSES,
  OPERATION_STATUS_ADMITTED,
  OPERATION_STATUS_COMPLETED,
  OPERATION_STATUS_FAILED,
  OPERATION_STATUS_RECONCILE_PENDING,
  SESSION_DELETE_CANONICAL_KEYS,
  hostedDeleteOperationKey,
  ledgerRetentionExpiresAtSql,
  mergeHostedDeleteCanonicalResult,
  parseHostedDeleteBindings,
  parseHostedDeleteOperationKey,
  sessionDeleteLeaseExpiresAtSql,
  type HostedDeleteBinding,
} from '@kilocode/db/operation-ledger';
import { operation_ledgers } from '@kilocode/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Env } from '../env';
import { errorClass } from '../util/error-class';
import { tombstoneSessionSyncSession } from './session-sync-hosted-lifecycle';

/**
 * The durable record of a verified hosted session that a PostgreSQL deletion removed. A delete
 * records the exact binding in the same transaction as the row removal, so the tombstone can run
 * after the authorization and final-root checks, and a retry with no rows still knows the tenant.
 */
export {
  HOSTED_DELETE_INTENT,
  hostedDeleteOperationKey,
  parseHostedDeleteBindings as readHostedBindings,
  type HostedDeleteBinding,
} from '@kilocode/db/operation-ledger';
const HOSTED_DELETE_BATCH = 8;

export type HostedDeleteIdentity = { kiloUserId: string; sessionId: string };

type HostedDeleteTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

/**
 * Writes the committed delete record inside the row-removal transaction. A completed record for
 * the same chat is reopened only when a new delete commits; a concurrent admitted record is left
 * alone so two deletes cannot overwrite each other's bindings.
 */
export async function recordHostedDeleteBindings(
  tx: HostedDeleteTransaction,
  input: HostedDeleteIdentity & {
    organizationId: string | null;
    bindings: readonly HostedDeleteBinding[];
  }
): Promise<void> {
  if (input.bindings.length === 0) return;
  const first = input.bindings[0];
  if (first === undefined) return;
  const canonical = mergeHostedDeleteCanonicalResult(
    { [SESSION_DELETE_CANONICAL_KEYS.kiloSessionId]: input.sessionId },
    input.bindings
  );
  await tx
    .insert(operation_ledgers)
    .values({
      kilo_user_id: input.kiloUserId,
      domain: 'session',
      intent: HOSTED_DELETE_INTENT,
      operation_key: hostedDeleteOperationKey(input.sessionId),
      resource_key: first.cloudAgentSessionId,
      organization_id: input.organizationId,
      taxonomy: 'safe-retry',
      canonical_result: canonical,
      status: OPERATION_STATUS_ADMITTED,
      lease_expires_at: sessionDeleteLeaseExpiresAtSql(),
      expires_at: ledgerRetentionExpiresAtSql(),
    })
    .onConflictDoUpdate({
      target: [
        operation_ledgers.kilo_user_id,
        operation_ledgers.domain,
        operation_ledgers.operation_key,
      ],
      set: {
        status: OPERATION_STATUS_ADMITTED,
        outcome_code: null,
        settled_at: null,
        resource_key: first.cloudAgentSessionId,
        organization_id: input.organizationId,
        canonical_result: canonical,
        lease_expires_at: sessionDeleteLeaseExpiresAtSql(),
        expires_at: ledgerRetentionExpiresAtSql(),
      },
      setWhere: inArray(operation_ledgers.status, [
        OPERATION_STATUS_COMPLETED,
        OPERATION_STATUS_FAILED,
      ]),
    });
}

export async function loadHostedDeleteRecord(
  db: WorkerDb,
  identity: HostedDeleteIdentity
): Promise<{ status: string; bindings: HostedDeleteBinding[] } | undefined> {
  const [row] = await db
    .select({
      status: operation_ledgers.status,
      canonical_result: operation_ledgers.canonical_result,
    })
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, identity.kiloUserId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
        eq(operation_ledgers.operation_key, hostedDeleteOperationKey(identity.sessionId))
      )
    )
    .limit(1);
  if (row === undefined) return undefined;
  return { status: row.status, bindings: parseHostedDeleteBindings(row.canonical_result) };
}

async function settleHostedDelete(db: WorkerDb, identity: HostedDeleteIdentity): Promise<void> {
  await db
    .update(operation_ledgers)
    .set({ status: OPERATION_STATUS_COMPLETED, outcome_code: 'ok', settled_at: sql`now()` })
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, identity.kiloUserId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
        eq(operation_ledgers.operation_key, hostedDeleteOperationKey(identity.sessionId)),
        inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES)
      )
    );
}

async function tombstoneHostedDeleteIfPending(
  db: WorkerDb,
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  identity: HostedDeleteIdentity,
  record: { status: string; bindings: readonly HostedDeleteBinding[] } | undefined
): Promise<'settled' | 'pending'> {
  if (record === undefined || record.status === OPERATION_STATUS_COMPLETED) return 'settled';
  for (const binding of record.bindings) {
    const outcome = await tombstoneSessionSyncSession({
      env,
      ctx,
      kiloUserId: identity.kiloUserId,
      organizationId: binding.organizationId,
      kiloSessionId: binding.kiloSessionId,
      cloudAgentSessionId: binding.cloudAgentSessionId,
    });
    if (outcome === 'failed') return 'pending';
  }
  await settleHostedDelete(db, identity);
  return 'settled';
}

/**
 * Tombstones every binding of a committed hosted delete and settles the record only when every
 * tombstone succeeded. A refusal leaves the record replayable by a retry or the scheduled sweep.
 */
export async function tombstoneHostedDeleteRecord(
  db: WorkerDb,
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  identity: HostedDeleteIdentity
): Promise<'settled' | 'pending'> {
  return tombstoneHostedDeleteIfPending(
    db,
    env,
    ctx,
    identity,
    await loadHostedDeleteRecord(db, identity)
  );
}

/** The route that observed a failed hosted-delete bookkeeping step. */
export type HostedDeletePendingRoute =
  | 'http_delete'
  | 'rpc_delete_hosted_workspace'
  | 'scheduled_replay_hosted_deletes';

/**
 * Logs the stable record of a hosted-delete bookkeeping failure. A database error can quote bound
 * parameters, including user and session ids, so the record carries only the route and a fixed
 * reason derived from the error class.
 */
export function logHostedDeletePending(route: HostedDeletePendingRoute, error: unknown): void {
  console.error('hosted_delete_tombstone_pending', {
    route,
    reason: errorClass(error) === 'DrizzleQueryError' ? 'ledger_query_failed' : 'unknown',
  });
}

/** The HTTP or RPC route that observed a delete transaction that failed and rolled back. */
export type HostedDeleteFailedRoute =
  | 'http_delete'
  | 'http_delete_personal'
  | 'rpc_delete_hosted_workspace'
  | 'rpc_prepare_managed_personal_delete'
  | 'rpc_confirm_managed_personal_teardown'
  | 'rpc_erase_managed_personal_session';

/**
 * Logs the stable record of a delete whose PostgreSQL transaction failed and rolled back. The
 * error is not passed on: a query failure message can quote bound parameters, including user and
 * session ids. Only the route and a fixed reason leave this process.
 */
export function logHostedDeleteFailed(route: HostedDeleteFailedRoute, error: unknown): void {
  const errorType = errorClass(error);
  console.error('hosted_delete_failed', {
    route,
    reason:
      errorType === 'DrizzleQueryError' || errorType === 'DatabaseError'
        ? 'database_error'
        : 'unknown',
  });
}

/**
 * The scheduled sweep of committed hosted deletes whose tombstone did not settle. A caller may
 * swallow the failure (a discarded sibling, an interrupted request); this sweep retries the exact
 * recorded binding until Session Sync accepts it.
 */
export async function replayHostedDeletes(env: Env, deadlineAt: number): Promise<void> {
  const attempted = new Set<string>();
  try {
    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    for (;;) {
      if (Date.now() >= deadlineAt) return;
      const due = await db
        .select({
          kiloUserId: operation_ledgers.kilo_user_id,
          operationKey: operation_ledgers.operation_key,
        })
        .from(operation_ledgers)
        .where(
          and(
            eq(operation_ledgers.domain, 'session'),
            eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
            inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES),
            sql`${operation_ledgers.lease_expires_at} < now()`
          )
        )
        .orderBy(operation_ledgers.lease_expires_at)
        .limit(HOSTED_DELETE_BATCH);
      const pending = due.filter(row => !attempted.has(`${row.kiloUserId}\n${row.operationKey}`));
      if (pending.length === 0) return;
      for (const row of pending) {
        attempted.add(`${row.kiloUserId}\n${row.operationKey}`);
        try {
          const [claimed] = await db
            .update(operation_ledgers)
            .set({
              status: OPERATION_STATUS_RECONCILE_PENDING,
              lease_expires_at: sessionDeleteLeaseExpiresAtSql(),
            })
            .where(
              and(
                eq(operation_ledgers.kilo_user_id, row.kiloUserId),
                eq(operation_ledgers.domain, 'session'),
                eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
                eq(operation_ledgers.operation_key, row.operationKey),
                inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES),
                sql`${operation_ledgers.lease_expires_at} < now()`
              )
            )
            .returning({
              status: operation_ledgers.status,
              canonical_result: operation_ledgers.canonical_result,
            });
          if (claimed !== undefined) {
            await tombstoneHostedDeleteIfPending(
              db,
              env,
              undefined,
              {
                kiloUserId: row.kiloUserId,
                sessionId: parseHostedDeleteOperationKey(row.operationKey),
              },
              {
                status: claimed.status,
                bindings: parseHostedDeleteBindings(claimed.canonical_result),
              }
            );
          }
        } catch (error) {
          // One record must not abort the rest of the batch or escape the scheduled handler; the
          // record stays due for the next sweep.
          logHostedDeletePending('scheduled_replay_hosted_deletes', error);
        }
        if (Date.now() >= deadlineAt) return;
      }
    }
  } catch (error) {
    // A scheduled handler must never pass a database failure to the runtime. An uncaught
    // exception message reaches the platform log pipeline and can quote bound identifiers.
    logHostedDeletePending('scheduled_replay_hosted_deletes', error);
  }
}
