import * as z from 'zod';
import {
  AGENT_MODE_MAX_LENGTH,
  AGENT_MODE_PATTERN,
  MIN_CREATOR_WEBHOOK_SECRET_LENGTH,
  RESERVED_TRIGGER_IDS,
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_MIN_CREATE_LENGTH,
  TRIGGER_ID_PATTERN,
  isReservedTriggerId,
  normalizeTriggerId,
} from '@kilocode/app-shared/utils';

export { MIN_CREATOR_WEBHOOK_SECRET_LENGTH, RESERVED_TRIGGER_IDS, normalizeTriggerId };

export const webhookTriggerModeSchema = z
  .string()
  .min(1, 'Agent mode is required')
  .max(AGENT_MODE_MAX_LENGTH, `Agent mode must be ${AGENT_MODE_MAX_LENGTH} characters or less`)
  .regex(
    AGENT_MODE_PATTERN,
    'Use a named agent other than custom, starting with a lowercase letter and containing only lowercase letters, numbers, and hyphens'
  );

/**
 * Validation schema for trigger IDs (used by get/update/delete/list endpoints).
 * Accepts min(1) to remain compatible with any existing short IDs in production.
 */
export const triggerIdSchema = z
  .string()
  .min(1, 'Trigger ID is required')
  .max(TRIGGER_ID_MAX_LENGTH, `Trigger ID must be ${TRIGGER_ID_MAX_LENGTH} characters or less`)
  .regex(TRIGGER_ID_PATTERN, 'Trigger ID must be lowercase alphanumeric with hyphens')
  .refine(id => !isReservedTriggerId(id), 'This trigger ID is reserved');

/**
 * Stricter schema for new trigger creation.
 * Derives from triggerIdSchema to stay in sync, then adds the shared min-length guard.
 */
export const triggerIdCreateSchema = triggerIdSchema.refine(
  id => id.length >= TRIGGER_ID_MIN_CREATE_LENGTH,
  `Trigger ID must be at least ${TRIGGER_ID_MIN_CREATE_LENGTH} characters`
);

export const CREATOR_WEBHOOK_SECRET_LENGTH_MESSAGE = `Webhook auth secret must be at least ${MIN_CREATOR_WEBHOOK_SECRET_LENGTH} characters when running as the creator`;

export type WebhookTriggerEditRestriction = 'creator_run' | 'role' | null;
