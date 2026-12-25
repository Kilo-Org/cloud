/**
 * Client-safe staleness thresholds shared by dispatch queries and admin
 * telemetry labels. Kept free of database/drizzle imports so client components
 * can read the same values as the server dispatch logic.
 */
export const STALE_QUEUED_CODE_REVIEW_MINUTES = 5;
export const STALE_RUNNING_CODE_REVIEW_MINUTES = 90;
