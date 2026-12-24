import { cloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

export {
  MIN_WEBHOOK_SECRET_LENGTH,
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_PATTERN,
  meetsWebhookSecretStrength,
} from '@kilocode/app-shared/utils';

export const webhookTriggerTargetSchema = z.enum([
  'cloud_agent',
  'cloud_agent_chat',
  'kiloclaw_chat',
]);
export type WebhookTriggerTarget = z.infer<typeof webhookTriggerTargetSchema>;

export function supportsSkipIfRunning(target: string): boolean {
  return target === 'cloud_agent';
}

export const skipIfRunningUnsupported =
  'Skip if running is only available for triggers that start a new Cloud Agent run.';

export const triggerChatIdSchema = cloudAgentSessionIdSchema;
export const triggerChatIdRequired = 'Enter the Cloud Agent chat ID (workspace_…).';
export const triggerChatRequiresCreator =
  'Organization triggers for an existing chat must run as their creator.';

export const existingChatWorkspaceSettings = [
  'githubRepo',
  'profileId',
  'environmentId',
  'sandboxAllocation',
  'kiloclawInstanceId',
] as const;

export function hasExistingChatWorkspaceSettings(
  input: Partial<Record<(typeof existingChatWorkspaceSettings)[number], unknown>>
): boolean {
  return existingChatWorkspaceSettings.some(field => input[field] != null);
}

export const existingChatWorkspaceSettingsError =
  'An existing chat uses its workspace settings. Do not specify a repository, profile, environment, sandbox, or KiloClaw instance.';

/** Canonical webhook auth header normalization shared by web and worker writers. */
export function normalizeAuthHeader(header: string): string {
  return header.trim().toLowerCase();
}

/** Canonical SHA-256 hex digest for webhook auth secrets shared by web and worker writers. */
export async function hashWebhookSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const view = new Uint8Array(digest);
  let hex = '';
  for (const byte of view) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

export {
  MIN_CRON_INTERVAL_MS,
  validateCronExpression,
  enforcesMinimumInterval,
  computeNextCronTime,
  isValidTimezone,
  type CronFactory,
  type CronJob,
} from './cron-validation';
