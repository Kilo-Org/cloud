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
  /**
   * The bundle's settings, not secret, so in plain text beside the sealed secrets: JSON
   * `{ etag, values }` (`resolve.ts` `servedSettings`), each entry delivered or refused (without its
   * value). Served only while `etag` equals the row's own; otherwise, or when unreadable, every
   * listed setting reads as unavailable. Null when the policy lists no setting.
   */
  settings: text('settings'),
});

/** Revalidations that returned 304, counted per UTC minute (`YYYY-MM-DDTHH:MM`). */
export const deliveryCounter = sqliteTable('delivery_counter', {
  minute: text('minute').primaryKey(),
  count: integer('count').notNull(),
});
