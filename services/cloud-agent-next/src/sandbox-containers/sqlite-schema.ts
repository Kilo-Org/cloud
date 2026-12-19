import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Egress audit rows of the SandboxContainers Durable Object. Rows are ordered
 * by their monotonic `id`; `request_id` is unique for retry deduplication and
 * `committed_at_ms` records when the row was written, guarding the retention
 * window at capacity.
 */
export const egressAudit = sqliteTable('egress_audit', {
  id: integer('id').primaryKey(),
  request_id: text('request_id').notNull().unique(),
  allocation_ref: text('allocation_ref').notNull(),
  timestamp: text('timestamp').notNull(),
  scope: text('scope'),
  method: text('method').notNull(),
  hostname: text('hostname').notNull(),
  protocol: text('protocol').notNull(),
  port: integer('port').notNull(),
  decision: text('decision').notNull(),
  credential_key: text('credential_key'),
  credential_decision: text('credential_decision'),
  credential_decisions: text('credential_decisions'),
  committed_at_ms: integer('committed_at_ms').notNull(),
});

/** One-time markers for the SandboxContainers SQLite storage lifecycle. */
export const egressAuditMeta = sqliteTable('egress_audit_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});
