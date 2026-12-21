import { z } from 'zod';

/**
 * Canonical persisted notification-preference category keys, in the order the
 * notification-preferences API returns them. The web API, mobile screen, and
 * notification workers all derive their views from this list, so adding or
 * renaming a category is a single edit here.
 */
export const NOTIFICATION_PREFERENCE_CATEGORY_KEYS = [
  'chatMessages',
  'agentAttention',
  'agentUpdates',
  'sessionStatus',
  'kiloclawActivity',
  'balanceAlerts',
  'spendAlerts',
  'securityFindings',
] as const;

export type NotificationPreferenceCategoryKey =
  (typeof NOTIFICATION_PREFERENCE_CATEGORY_KEYS)[number];

/** The two persisted message-preview modes stored in `notification_previews`. */
export const NOTIFICATION_PREVIEW_MODES = ['generic', 'full'] as const;

export type NotificationPreviewMode = (typeof NOTIFICATION_PREVIEW_MODES)[number];

/** The server and client fallback when no stored preview choice exists. */
export const DEFAULT_NOTIFICATION_PREVIEW_MODE: NotificationPreviewMode = 'generic';

export const notificationPreviewModeSchema = z.enum(NOTIFICATION_PREVIEW_MODES);
