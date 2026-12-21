/**
 * Canonical user-data-export lifecycle rules shared by the web app, mobile app,
 * database schema, and export Worker.
 */

export const USER_EXPORT_STATUSES = [
  'queued',
  'processing',
  'finalizing',
  'ready',
  'failed',
  'expired',
] as const;

export type UserExportStatus = (typeof USER_EXPORT_STATUSES)[number];

/** Statuses that represent an export still in flight. */
export const ACTIVE_USER_EXPORT_STATUSES = [
  'queued',
  'processing',
  'finalizing',
] as const satisfies readonly UserExportStatus[];

export function isActiveUserExportStatus(status: UserExportStatus): boolean {
  return (ACTIVE_USER_EXPORT_STATUSES as readonly UserExportStatus[]).includes(status);
}

/** In-flight statuses that can hold a worker lease. */
export const LEASED_USER_EXPORT_STATUSES = [
  'processing',
  'finalizing',
] as const satisfies readonly UserExportStatus[];

export function isLeasedUserExportStatus(status: UserExportStatus): boolean {
  return (LEASED_USER_EXPORT_STATUSES as readonly UserExportStatus[]).includes(status);
}

/**
 * Digits in an emailed download code.
 *
 * The per-code attempt budget resets whenever a new code is issued, so it caps
 * the guess *rate*, not the total. The search space is therefore what bounds a
 * held session's odds over time, which is why this is wider than the 6 digits a
 * sign-in code uses: those are spent in one sitting, this one is not.
 */
export const DOWNLOAD_CODE_LENGTH = 8;

/** The shape the server accepts for a download code: exactly eight digits. */
export const DOWNLOAD_CODE_PATTERN = new RegExp(`^\\d{${DOWNLOAD_CODE_LENGTH}}$`);
