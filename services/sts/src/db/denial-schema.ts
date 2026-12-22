import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Denial } from '../audit/denials';

export { auditEvent, auditPrune, auditWatermark } from './audit-tables';

/**
 * Denials merged per UTC minute (`YYYY-MM-DDTHH:MM`) and key until the alarm after that minute
 * writes one audit event per row with the count.
 */
export const denialWindow = sqliteTable(
  'denial_window',
  {
    minute: text('minute').notNull(),
    key: text('key').notNull(),
    count: integer('count').notNull(),
    denial: text('denial', { mode: 'json' }).$type<Denial>().notNull(),
  },
  table => [primaryKey({ columns: [table.minute, table.key] })]
);

/**
 * The cumulative count already applied for each source row (`key`) of one isolate batch id.
 * A retried record with the same batch id applies only the increase, so a slow call that
 * committed after the caller's deadline is not counted twice.
 */
export const denialApplied = sqliteTable(
  'denial_applied',
  {
    batchId: text('batch_id').notNull(),
    minute: text('minute').notNull(),
    key: text('key').notNull(),
    count: integer('count').notNull(),
    appliedAt: integer('applied_at').notNull(),
  },
  table => [
    primaryKey({ columns: [table.batchId, table.minute, table.key] }),
    index('denial_applied_applied_at_idx').on(table.appliedAt),
  ]
);
