/**
 * Canonical missing-row defaults for per-user notification preferences.
 *
 * These mirror the nullable/default DDL on `user_notification_preferences`.
 * Every consumer (push worker, durable object, web API, mobile cache/UI) must
 * derive its absent-row fallback from this contract so a missing row resolves
 * identically everywhere.
 */
export type NotificationPreviews = 'generic' | 'full';

export const NOTIFICATION_PREFERENCE_DEFAULTS = {
  chatMessages: true,
  agentAttention: true,
  agentUpdates: true,
  sessionStatus: true,
  kiloclawActivity: true,
  balanceAlerts: true,
  spendAlerts: true,
  securityFindings: true,
  notificationPreviews: 'generic' as NotificationPreviews,
} as const;
