import type { AuditEvent, SecretName, StsEnvironment, WorkloadName } from '@kilocode/sts-contracts';
import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export { auditPrune, auditWatermark } from './audit-tables';

/**
 * BundleDO's audit_event table, with a covering `created_at` index for newest-event lookups
 * and the delivery tail's recent-row window. Other Durable Objects keep the shared table
 * definition from `audit-tables.ts` without this index.
 */
export const auditEvent = sqliteTable(
  'audit_event',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    event: text('event', { mode: 'json' }).$type<AuditEvent>().notNull(),
    createdAt: integer('created_at').notNull(),
  },
  table => [index('audit_event_created_at').on(table.createdAt)]
);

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
});

/**
 * Legacy per-UTC-minute (`YYYY-MM-DDTHH:MM`) counter for 304 revalidations. No longer written:
 * 304s are not counted here. The table is retained so the alarm can detect pending pruning
 * and delete rows older than the retention window.
 */
export const deliveryCounter = sqliteTable('delivery_counter', {
  minute: text('minute').primaryKey(),
  count: integer('count').notNull(),
});

/**
 * One row per (delivery, secret key) a BundleDO handed out: the delivered-key index the
 * secret-CRUD delete gate scans in O(matches) instead of re-reading up to 5,000 audit rows.
 * `own_folder` is 0 when the event proved the key without this folder's own copy: a direct
 * `shared` fallback (`sources[i] === 'shared'`), a group-folder delivery
 * (`sources[i] === 'group'`), or any `ref:/shared/<key>` source. Missing, short, or
 * `unknown` provenance defaults to 1 (fail closed). Duplicate keys in one event merge with
 * logical OR, so an event contributes at most one row per key. Rows cascade away with their
 * audit row on prune.
 */
export const bundleDeliveredKey = sqliteTable(
  'bundle_delivered_key',
  {
    seq: integer('seq')
      .notNull()
      .references(() => auditEvent.seq, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    ownFolder: integer('own_folder').notNull(),
  },
  table => [
    primaryKey({ columns: [table.seq, table.key] }),
    index('bundle_delivered_key_key_seq').on(table.key, table.seq),
    check('bundle_delivered_key_own_folder_check', sql`${table.ownFolder} IN (0, 1)`),
  ]
);
