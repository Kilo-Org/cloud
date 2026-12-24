import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';
import { getWorkerDb, lookupWebhookTriggerConfig } from '../db/queries';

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
 * Resolve the configuration a queued webhook delivery must execute.
 *
 * PostgreSQL is canonical when Hyperdrive is bound: canonical rows win, legacy
 * rows with prompt_template IS NULL fall back to TriggerDO SQLite, and rows
 * absent from PostgreSQL reject orphaned TriggerDO triggers. Without Hyperdrive
 * (older/partial deployments) the TriggerDO remains the source.
 */
export async function resolveTriggerConfig(
  env: Env,
  stub: DurableObjectStub<TriggerDO>,
  target: { namespace: string; triggerId: string }
): Promise<TriggerConfig | null> {
  if (env.HYPERDRIVE?.connectionString) {
    const lookup = await lookupWebhookTriggerConfig(
      getWorkerDb(env.HYPERDRIVE.connectionString),
      target.namespace,
      target.triggerId
    );
    if (lookup.status === 'missing') return null;
    if (lookup.status === 'canonical') return lookup.config;
  }
  return readTriggerConfig(stub);
}
