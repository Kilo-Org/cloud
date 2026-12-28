/**
 * Maximum rows each row-maintenance kind deletes per call. Kept in its own module so the
 * deleters and the cron's full-batch threshold share one value without an import cycle through
 * `outbox.ts`.
 */
export const ROW_MAINTENANCE_BATCH = 5_000;
