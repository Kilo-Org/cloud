import { z } from 'zod';

import {
  DEFAULT_NOTIFICATION_PREVIEW_MODE,
  NOTIFICATION_PREVIEW_MODES,
  type NotificationPreviews,
} from '@kilocode/app-shared/control-plane';

import {
  NOTIFICATION_CATEGORY_KEYS,
  type NotificationCategoryKey,
} from './notification-categories';

export { DEFAULT_NOTIFICATION_PREVIEW_MODE, NOTIFICATION_PREVIEW_MODES, type NotificationPreviews };

export const NotificationPreviewsSchema = z.enum(NOTIFICATION_PREVIEW_MODES);

/**
 * The physical preference column for each canonical category API key. Derives
 * from the canonical category vocabulary so a category can not lack a column.
 */
export const NOTIFICATION_PREFERENCE_COLUMNS = {
  chatMessages: 'chat_messages_enabled',
  agentAttention: 'agent_attention_enabled',
  agentUpdates: 'agent_push_enabled',
  sessionStatus: 'session_status_enabled',
  kiloclawActivity: 'kiloclaw_activity_enabled',
  balanceAlerts: 'balance_alerts_enabled',
  spendAlerts: 'spend_alerts_enabled',
  securityFindings: 'security_findings_enabled',
} as const satisfies Record<NotificationCategoryKey, string>;

/**
 * Canonical missing-row defaults for per-user notification preferences.
 *
 * These mirror the nullable/default DDL on `user_notification_preferences`.
 * Every consumer (push worker, durable object, web API, mobile cache/UI) must
 * derive its absent-row fallback from this contract so a missing row resolves
 * identically everywhere.
 */
export const NOTIFICATION_PREFERENCE_DEFAULTS = {
  ...(Object.fromEntries(NOTIFICATION_CATEGORY_KEYS.map(key => [key, true])) as Record<
    NotificationCategoryKey,
    true
  >),
  notificationPreviews: DEFAULT_NOTIFICATION_PREVIEW_MODE,
} as const;

const notificationCategoryFields = Object.fromEntries(
  NOTIFICATION_CATEGORY_KEYS.map(key => [key, z.boolean().optional()])
) as Record<NotificationCategoryKey, z.ZodOptional<z.ZodBoolean>>;

/**
 * Mutation input for `setNotificationPreferences`. Category keys derive from
 * the canonical vocabulary; `agentPushEnabled` remains accepted for shipped
 * clients and maps to the same physical column as `agentUpdates`.
 */
export const NotificationPreferenceUpdateSchema = z.object(notificationCategoryFields).extend({
  notificationPreviews: NotificationPreviewsSchema.optional(),
  agentPushEnabled: z.boolean().optional(),
});
