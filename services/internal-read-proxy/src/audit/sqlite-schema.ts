import type { AuditEvent } from '@kilocode/sts-contracts';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const auditEvent = sqliteTable('audit_event', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  event: text('event', { mode: 'json' }).$type<AuditEvent>().notNull(),
  createdAt: integer('created_at').notNull(),
});

export const auditWatermark = sqliteTable('audit_watermark', {
  id: integer('id').primaryKey(),
  relayedSeq: integer('relayed_seq').notNull(),
});

export const auditPrune = sqliteTable('audit_prune', {
  id: integer('id').primaryKey(),
  prunedAt: integer('pruned_at').notNull(),
});
