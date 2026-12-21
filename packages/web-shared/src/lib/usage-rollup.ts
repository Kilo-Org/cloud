/**
 * First UTC hour the scheduler can build and ingestion can queue for repair.
 * Migration 0399 provisioned partitions from April 2025. Provision earlier
 * partitions before moving the start back.
 */
export const USAGE_HOURLY_START = '2025-04-01T00:00:00.000Z';
