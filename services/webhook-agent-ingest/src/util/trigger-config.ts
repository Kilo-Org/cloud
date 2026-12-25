import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';
import {
  findCanonicalTriggerConfig,
  mergeCanonicalTriggerConfig,
  type WorkerDb,
} from '../db/queries';

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. This function boundary restores
 * `TriggerConfig | null` without a cast.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfig | null> {
  return await stub.getConfig();
}

/**
 * Reads the trigger configuration from canonical PostgreSQL when the row is
 * backfilled, preserving DO-local runtime fields. Legacy rows (null
 * prompt_template) and any canonical read failure fall back to the TriggerDO
 * SQLite mirror that is still maintained for inbound capture and alarms.
 */
export async function readCanonicalTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  db: WorkerDb | null,
  namespace: string,
  triggerId: string
): Promise<TriggerConfig | null> {
  const doConfig = await readTriggerConfig(stub);
  if (db === null) return doConfig;
  try {
    const canonicalRow = await findCanonicalTriggerConfig(db, namespace, triggerId);
    return mergeCanonicalTriggerConfig(doConfig, canonicalRow, namespace);
  } catch {
    return doConfig;
  }
}
