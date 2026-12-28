export const NOTIFICATION_PREVIEW_MODES = ['generic', 'full'] as const;
export type NotificationPreviews = (typeof NOTIFICATION_PREVIEW_MODES)[number];
export const DEFAULT_NOTIFICATION_PREVIEW_MODE = NOTIFICATION_PREVIEW_MODES[0];
