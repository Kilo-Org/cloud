/**
 * The single canonical vocabulary of notification category keys. Every surface
 * (notification history, mobile preferences, server capabilities) derives its
 * own subset from this list, so a category added or renamed here can not be
 * silently missed by a filter, toggle, or capability map.
 */
export const NOTIFICATION_CATEGORY_KEYS = [
  'chatMessages',
  'agentAttention',
  'agentUpdates',
  'sessionStatus',
  'kiloclawActivity',
  'balanceAlerts',
  'spendAlerts',
  'securityFindings',
] as const;

export type NotificationCategoryKey = (typeof NOTIFICATION_CATEGORY_KEYS)[number];
