import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export { auditEvent, auditPrune, auditWatermark } from '../audit/sqlite-schema';

export const readProxyToken = sqliteTable(
  'read_proxy_token',
  {
    tokenId: text('token_id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    subject: text('subject').notNull(),
    service: text('service').notNull(),
    name: text('name').notNull(),
    lastFour: text('last_four').notNull(),
    permissionGeneration: integer('permission_generation').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
    revokedReason: text('revoked_reason'),
    allowedResources: text('allowed_resources'),
  },
  table => [
    index('idx_read_proxy_token_subject_service').on(table.subject, table.service),
    index('idx_read_proxy_token_expires_at').on(table.expiresAt),
    index('idx_read_proxy_token_revoked_at_expires_at').on(table.revokedAt, table.expiresAt),
    index('idx_read_proxy_token_subject_service_created_token').on(
      table.subject,
      table.service,
      table.createdAt,
      table.tokenId
    ),
    index('idx_read_proxy_token_subject_created_token').on(
      table.subject,
      table.createdAt,
      table.tokenId
    ),
    index('idx_read_proxy_token_active_expires_at')
      .on(table.expiresAt)
      .where(sql`${table.revokedAt} IS NULL`),
    index('idx_read_proxy_token_active_subject_service_expires_at')
      .on(table.subject, table.service, table.expiresAt)
      .where(sql`${table.revokedAt} IS NULL`),
  ]
);

export const subjectRevocationFloor = sqliteTable('subject_revocation_floor', {
  subject: text('subject').primaryKey(),
  minGeneration: integer('min_generation').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const revocationOperation = sqliteTable('revocation_operation', {
  operationId: text('operation_id').primaryKey(),
  subject: text('subject').notNull(),
  maxGeneration: integer('max_generation').notNull(),
  appliedAt: integer('applied_at').notNull(),
});

export const tokenRateWindow = sqliteTable('token_rate_window', {
  // Invariant: `token_rate_window.token_id` stores composite rate-limit keys, not raw
  // `read_proxy_token.token_id` values. Token-backed reads use `${subject}:${service}` (so
  // rotating to a new token shares the quota), and workload executions use
  // `workload:${workload}:${service}`.
  tokenId: text('token_id').primaryKey(),
  windowStartMs: integer('window_start_ms').notNull(),
  count: integer('count').notNull(),
});
