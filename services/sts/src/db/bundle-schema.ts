import type { SecretName, StsEnvironment, WorkloadName } from '@kilocode/sts-contracts';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export { auditEvent, auditPrune, auditWatermark } from './audit-tables';

/** One row, id 1: the workload's current bundle, sealed with the object's seal key. */
export const bundle = sqliteTable('bundle', {
  id: integer('id').primaryKey(),
  workload: text('workload').$type<WorkloadName>().notNull(),
  environment: text('environment').$type<StsEnvironment>().notNull(),
  etag: text('etag').notNull(),
  policyHash: text('policy_hash').notNull(),
  fetchedAt: text('fetched_at').notNull(),
  stale: integer('stale', { mode: 'boolean' }).notNull(),
  missing: text('missing', { mode: 'json' }).$type<SecretName[]>().notNull(),
  iv: text('iv').notNull(),
  ciphertext: text('ciphertext').notNull(),
  /** Plain JSON, authenticated against the row's ETag. Null when the policy lists no setting. */
  settings: text('settings'),
});

/** Revalidations that returned 304, counted per UTC minute (`YYYY-MM-DDTHH:MM`). */
export const deliveryCounter = sqliteTable('delivery_counter', {
  minute: text('minute').primaryKey(),
  count: integer('count').notNull(),
});
