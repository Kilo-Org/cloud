import { and, eq, isNull } from 'drizzle-orm';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import {
  createTriggerConfigInputSchema,
  createTriggerConfigUpdateInputSchema,
  formatTriggerConfigIssues,
  isCanonicalWebhookTriggerRow,
  mapWebhookTriggerRowToConfig,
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
import type { TriggerDO } from '../dos/TriggerDO';
import { getWorkerDb } from '../db/queries';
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

export type ReadTriggerConfigOptions = {
  env: Env;
  namespace: string;
  triggerId: string;
};

function canonicalTriggerOwnerFilter(namespace: string) {
  return namespace.startsWith('user/')
    ? and(
        eq(cloud_agent_webhook_triggers.user_id, namespace.slice('user/'.length)),
        isNull(cloud_agent_webhook_triggers.organization_id)
      )
    : eq(cloud_agent_webhook_triggers.organization_id, namespace.slice('org/'.length));
}

async function readCanonicalTriggerRow(env: Env, namespace: string, triggerId: string) {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const rows = await db
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
        canonicalTriggerOwnerFilter(namespace)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. This function boundary restores
 * `TriggerConfig | null` without a cast.
 */
async function readDoTriggerConfig(
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfig | null> {
  return await stub.getConfig();
}

/**
 * Reads the canonical trigger config through the Durable Object stub. The DO must exist, and
 * PostgreSQL must still own the row; pre-migration rows with a null prompt_template fall back to
 * the DO config. Runtime scheduling state is always read from the DO.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  options?: ReadTriggerConfigOptions
): Promise<TriggerConfig | null> {
  const doConfig = await readDoTriggerConfig(stub);
  if (!doConfig) return null;
  if (!options?.env.HYPERDRIVE) return doConfig;

  const row = await readCanonicalTriggerRow(options.env, options.namespace, options.triggerId);
  if (!row) return null;
  if (!isCanonicalWebhookTriggerRow(row)) return doConfig;

  const config = mapWebhookTriggerRowToConfig(row, {
    lastScheduledAt: doConfig.lastScheduledAt,
    nextScheduledAt: doConfig.nextScheduledAt,
  });
  return row.uts_work_grant_id === null && doConfig.utsWorkGrantId
    ? { ...config, utsWorkGrantId: doConfig.utsWorkGrantId }
    : config;
}

/**
 * Copies the DO-owned work grant id into the canonical PostgreSQL row after a successful
 * mutation. The work grant is never returned from the worker API, so PostgreSQL cannot rely on
 * the web projection to record it.
 */
export async function syncCanonicalTriggerWorkGrantId(
  stub: DurableObjectStub<TriggerDO>,
  options: ReadTriggerConfigOptions
): Promise<void> {
  if (!options.env.HYPERDRIVE) return;
  const doConfig = await readDoTriggerConfig(stub);
  if (!doConfig) return;
  const db = getWorkerDb(options.env.HYPERDRIVE.connectionString);
  await db
    .update(cloud_agent_webhook_triggers)
    .set({ uts_work_grant_id: doConfig.utsWorkGrantId ?? null })
    .where(
      and(
        eq(cloud_agent_webhook_triggers.trigger_id, options.triggerId),
        canonicalTriggerOwnerFilter(options.namespace)
      )
    );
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
