import {
  buildTriggerConfigFromRow,
  createTriggerConfigInputSchema,
  createTriggerConfigUpdateInputSchema,
  formatTriggerConfigIssues,
  triggerConfigErrors,
  validateTriggerCreateCron as validateTriggerCreateCronWithFactory,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  validateTriggerUpdateCrossFields as validateTriggerUpdateCrossFieldsWithFactory,
  writableSandboxAllocationSchema,
  type TriggerConfig,
  type TriggerConfigIssue,
  type TriggerCreateCronInput,
  type TriggerCreateExecutionInput,
  type TriggerTargetSettingsInput,
  type TriggerUpdateCrossFieldInput,
  type TriggerUpdateExistingConfig,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import type { TriggerDO, TriggerDeliveryContext } from '../dos/TriggerDO';
import { getWorkerDb } from '../db/queries';
import { logger } from './logger';
import { createCron } from './cron';

export {
  formatTriggerConfigIssues,
  triggerConfigErrors,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  writableSandboxAllocationSchema,
};
export type {
  TriggerConfigIssue,
  TriggerCreateCronInput,
  TriggerCreateExecutionInput,
  TriggerTargetSettingsInput,
  TriggerUpdateCrossFieldInput,
  TriggerUpdateExistingConfig,
};

/**
 * Reads the delivery request and config through a Durable Object stub with their real types.
 * Mirrors `readTriggerConfig` to restore the full result across the RPC boundary without a cast.
 */
export async function readTriggerDeliveryContext(
  stub: DurableObjectStub<TriggerDO>,
  requestId: string
): Promise<TriggerDeliveryContext | null> {
  return await stub.getDeliveryContext(requestId);
}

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
 * Resolve the canonical trigger config. Postgres wins once its expand columns
 * are populated (`prompt_template IS NOT NULL`), merging runtime scheduling
 * fields and a missing work grant id from TriggerDO. Legacy rows fall back to
 * the Durable Object config, and a missing DO config stays null so callers keep
 * their missing-trigger guards.
 */
export async function resolveCanonicalTriggerConfig(
  env: Pick<Env, 'HYPERDRIVE'>,
  namespace: string,
  triggerId: string,
  legacyConfig: TriggerConfig | null
): Promise<TriggerConfig | null> {
  if (legacyConfig === null) return null;

  const connectionString = env?.HYPERDRIVE?.connectionString;
  if (!connectionString) return legacyConfig;

  const ownerFilter = namespace.startsWith('org/')
    ? and(
        eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
        eq(cloud_agent_webhook_triggers.organization_id, namespace.slice(4))
      )
    : namespace.startsWith('user/')
      ? and(
          eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
          eq(cloud_agent_webhook_triggers.user_id, namespace.slice(5)),
          isNull(cloud_agent_webhook_triggers.organization_id)
        )
      : undefined;
  if (!ownerFilter) return legacyConfig;

  try {
    const db = getWorkerDb(connectionString);
    const [row] = await db.select().from(cloud_agent_webhook_triggers).where(ownerFilter).limit(1);
    if (!row) return legacyConfig;

    return (
      buildTriggerConfigFromRow(row, {
        lastScheduledAt: legacyConfig.lastScheduledAt,
        nextScheduledAt: legacyConfig.nextScheduledAt,
        utsWorkGrantId: legacyConfig.utsWorkGrantId,
      }) ?? legacyConfig
    );
  } catch (error) {
    logger.warn('Failed to read canonical trigger config from Postgres', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return legacyConfig;
  }
}

export const TriggerConfigInput = createTriggerConfigInputSchema(createCron);
export const TriggerConfigUpdateInput = createTriggerConfigUpdateInputSchema(createCron);

export function validateTriggerCreateCron(input: TriggerCreateCronInput): TriggerConfigIssue[] {
  return validateTriggerCreateCronWithFactory(input, createCron);
}

export function validateTriggerUpdateCrossFields(
  updates: TriggerUpdateCrossFieldInput,
  existingConfig: TriggerUpdateExistingConfig
): TriggerConfigIssue[] {
  return validateTriggerUpdateCrossFieldsWithFactory(updates, existingConfig, createCron);
}
