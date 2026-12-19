import type { AuditEvent } from '@kilocode/sts-contracts';
import { getTableConfig, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * The audit log each Durable Object keeps, its relay watermark, and when rows past retention
 * were last deleted. Every schema that owns an audit stream re-exports these same tables, so
 * `AuditLog` reads one shape everywhere.
 */
export const auditEvent = sqliteTable('audit_event', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  event: text('event', { mode: 'json' }).$type<AuditEvent>().notNull(),
  createdAt: integer('created_at').notNull(),
});

/** One row, id 1: the highest sequence the queue accepted. */
export const auditWatermark = sqliteTable('audit_watermark', {
  id: integer('id').primaryKey(),
  relayedSeq: integer('relayed_seq').notNull(),
});

/** One row, id 1: when rows past retention were last deleted. */
export const auditPrune = sqliteTable('audit_prune', {
  id: integer('id').primaryKey(),
  prunedAt: integer('pruned_at').notNull(),
});

type SqliteTableInput = Parameters<typeof getTableConfig>[0];
type AuditColumn = ReturnType<typeof getTableConfig>['columns'][number] & {
  autoIncrement?: boolean;
};

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** Emits idempotent SQLite DDL from a Drizzle table schema, failing loud on unsupported features. */
export function sqliteTableDdl(table: SqliteTableInput): string {
  const config = getTableConfig(table);
  if (
    config.indexes.length ||
    config.foreignKeys.length ||
    config.checks.length ||
    config.primaryKeys.length ||
    config.uniqueConstraints.length
  ) {
    throw new Error(`Unsupported SQLite constraints on ${config.name}`);
  }
  const columns = config.columns.map(raw => {
    const column = raw as AuditColumn;
    const qualified = `${config.name}.${column.name}`;
    if (column.isUnique) {
      throw new Error(`Unsupported UNIQUE constraint on ${qualified}`);
    }
    if (
      (column.hasDefault && !column.primary) ||
      column.default !== undefined ||
      column.defaultFn !== undefined
    ) {
      throw new Error(`Unsupported DEFAULT constraint on ${qualified}`);
    }
    if (column.generated !== undefined) {
      throw new Error(`Unsupported generated column on ${qualified}`);
    }
    const type = column.getSQLType();
    if (column.autoIncrement && (!column.primary || type.toLowerCase() !== 'integer')) {
      throw new Error(`Unsupported AUTOINCREMENT column on ${qualified}`);
    }
    const parts = [quote(column.name), type];
    if (column.primary) parts.push('PRIMARY KEY');
    if (column.autoIncrement) parts.push('AUTOINCREMENT');
    if (column.notNull) parts.push('NOT NULL');
    return `  ${parts.join(' ')}`;
  });
  return `CREATE TABLE IF NOT EXISTS ${quote(config.name)} (\n${columns.join(',\n')}\n);`;
}

/** Cold-start DDL for the shared audit tables, derived from their canonical Drizzle schema. */
export function auditTablesDdl(): string {
  return [auditEvent, auditWatermark, auditPrune].map(sqliteTableDdl).join('\n');
}
