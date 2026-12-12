import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { initialAllocationState, type AllocationState } from './allocation.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { allocation as allocationTable } from './sqlite-schema.js';

/**
 * The Sandbox DO's one allocation row: its state machine's state and the provider pin. The table,
 * its single row id and the column names are a contract with stored objects.
 */
type AllocationDatabase = ReturnType<typeof drizzle>;
type AllocationWriter = Pick<AllocationDatabase, 'insert' | 'update'>;
export type AllocationRow = typeof allocationTable.$inferSelect;

const ALLOCATION_ROW_ID = 'current';

export async function readAllocationRow(db: AllocationDatabase): Promise<AllocationRow | null> {
  const rows = await db
    .select()
    .from(allocationTable)
    .where(eq(allocationTable.id, ALLOCATION_ROW_ID));
  return rows[0] ?? null;
}

/** The stored state, or the initial one when this object has never allocated. */
export async function readAllocationState(db: AllocationDatabase): Promise<AllocationState> {
  const row = await readAllocationRow(db);
  return row === null ? initialAllocationState() : rowToState(row);
}

/** Writes the state, creating the row on the first write. Runs inside the caller's transaction. */
export function upsertAllocationState(tx: AllocationWriter, state: AllocationState): void {
  const row = stateToRow(state);
  tx.insert(allocationTable)
    .values(row)
    .onConflictDoUpdate({ target: allocationTable.id, set: row })
    .run();
}

/** Overwrites the state of an existing row. Runs inside the caller's transaction. */
export function updateAllocationState(tx: AllocationWriter, state: AllocationState): void {
  tx.update(allocationTable)
    .set(stateToRow(state))
    .where(eq(allocationTable.id, ALLOCATION_ROW_ID))
    .run();
}

/** The stored provider pin as written, before the caller parses and checks it. */
export async function readProviderPinJson(db: AllocationDatabase): Promise<unknown> {
  const rows = await db
    .select({ pin: allocationTable.provider_pin })
    .from(allocationTable)
    .where(eq(allocationTable.id, ALLOCATION_ROW_ID));
  return rows[0]?.pin;
}

export async function writeProviderPin(
  db: AllocationDatabase,
  pin: StoredProviderPin
): Promise<void> {
  await db
    .update(allocationTable)
    .set({ provider_pin: JSON.stringify(pin) })
    .where(eq(allocationTable.id, ALLOCATION_ROW_ID));
}

export function rowToState(row: AllocationRow): AllocationState {
  return {
    kind: row.state,
    allocationId: row.allocation_id,
    connectionId: row.connection_id,
    providerRef: row.provider_ref,
    wrapperId: row.wrapper_id,
    lastFrameAt: row.last_frame_at,
    lastActivityAt: row.last_activity_at,
    createDeadlineAt: row.create_deadline_at,
    firstConnectDeadlineAt: row.first_connect_deadline_at,
    createAttempt: row.create_attempt,
    createStorageRetry:
      row.create_storage_retry_until === null
        ? null
        : {
            until: row.create_storage_retry_until,
            retries: row.create_storage_retry_count,
            paused: row.create_storage_retry_paused,
          },
    startupFailureRetry:
      row.startup_failure_retry_until === null
        ? null
        : {
            until: row.startup_failure_retry_until,
            attempts: row.startup_failure_retry_attempts,
          },
    stopAttempt: row.stop_attempt,
    stopPending: row.stop_pending,
    stopAt: row.stop_at,
    unconfirmedProviderRef: row.unconfirmed_provider_ref,
  };
}

function stateToRow(state: AllocationState): typeof allocationTable.$inferInsert {
  return {
    id: ALLOCATION_ROW_ID,
    state: state.kind,
    allocation_id: state.allocationId,
    connection_id: state.connectionId,
    provider_ref: state.providerRef,
    wrapper_id: state.wrapperId,
    last_frame_at: state.lastFrameAt,
    last_activity_at: state.lastActivityAt,
    create_deadline_at: state.createDeadlineAt,
    first_connect_deadline_at: state.firstConnectDeadlineAt,
    create_attempt: state.createAttempt,
    create_storage_retry_until: state.createStorageRetry?.until ?? null,
    create_storage_retry_count: state.createStorageRetry?.retries ?? 0,
    create_storage_retry_paused: state.createStorageRetry?.paused ?? false,
    startup_failure_retry_until: state.startupFailureRetry?.until ?? null,
    startup_failure_retry_attempts: state.startupFailureRetry?.attempts ?? 0,
    stop_attempt: state.stopAttempt,
    stop_pending: state.stopPending,
    stop_at: state.stopAt,
    unconfirmed_provider_ref: state.unconfirmedProviderRef,
  };
}
