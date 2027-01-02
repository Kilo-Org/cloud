import {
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
import type { TriggerDO, TriggerDeliveryContext } from '../dos/TriggerDO';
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
