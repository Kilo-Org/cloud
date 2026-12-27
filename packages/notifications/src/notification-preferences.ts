import { z } from 'zod';

import {
  NOTIFICATION_CATEGORY_KEYS,
  type NotificationCategoryKey,
} from './notification-categories';
import { classifyCloudAgentSessionPush, type PushData } from './push-data';

/**
 * Notification-settings categories that gate a push. These are the per-category
 * keys the settings screen toggles, so history rows and dispatch gates resolve
 * the same category for a given push.
 */
export type PushNotificationCategory = Exclude<
  NotificationCategoryKey,
  'chatMessages' | 'agentUpdates' | 'kiloclawActivity'
>;

/**
 * The single push-kind to settings-category mapping. Both notification history
 * categorization and the notifications worker's preference gates read this
 * table, so a push can never be recorded under a different category than the
 * switch that suppresses it.
 *
 * The table is total over `PushData['type']`, so a new push kind fails
 * typecheck here until its category (or `null` for ungated kinds) is declared.
 */
export const PUSH_PREFERENCE_CATEGORY_BY_TYPE = {
  cloud_agent_session: (data: PushData) =>
    classifyCloudAgentSessionPush(data) === 'attention' ? 'agentAttention' : 'sessionStatus',
  agent_briefing: (_data: PushData) => null,
  low_balance: (_data: PushData) => 'balanceAlerts',
  spend_alert: (_data: PushData) => 'spendAlerts',
  security_finding: (_data: PushData) => 'securityFindings',
  security_lifecycle: (_data: PushData) => 'securityFindings',
  account_security: (_data: PushData) => null,
  active_agents_glanceable: (_data: PushData) => null,
  session_live_update: (_data: PushData) => null,
} as const satisfies Record<PushData['type'], (data: PushData) => PushNotificationCategory | null>;

/**
 * Resolve the settings category that governs a push payload, or `null` when
 * the kind has no preference switch. Payloads reach the worker unparsed, so a
 * kind this build does not hold resolves to `null` instead of throwing.
 */
export function notificationPreferenceCategoryForPushData(
  data: PushData
): PushNotificationCategory | null {
  if (!Object.hasOwn(PUSH_PREFERENCE_CATEGORY_BY_TYPE, data.type)) return null;
  return PUSH_PREFERENCE_CATEGORY_BY_TYPE[data.type](data);
}

/**
 * The canonical preview-mode vocabulary. Every surface derives accepted values,
 * defaults and comparisons from this list so a mode change can not leave one
 * layer reading or rendering a stale literal.
 */
export const NOTIFICATION_PREVIEW_MODES = ['generic', 'full'] as const;

export type NotificationPreviews = (typeof NOTIFICATION_PREVIEW_MODES)[number];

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
  // The first canonical mode is the stored default.
  notificationPreviews: NOTIFICATION_PREVIEW_MODES[0],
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
