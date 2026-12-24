import { desc, sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Statuses that keep a waiting session visible in an active/recent list. */
export const ACTIVE_SESSION_STATUSES = ['busy', 'question', 'permission', 'retry'] as const;

const activeStatusSql = sql.raw(ACTIVE_SESSION_STATUSES.map(s => `'${s}'`).join(', '));

export const leases = sqliteTable('leases', {
  session_id: text('session_id').primaryKey(),
  bytes: integer('bytes').notNull(),
});

export const usage = sqliteTable('usage', {
  id: integer('id').primaryKey(),
  sessions: integer('sessions').notNull(),
  bytes: integer('bytes').notNull(),
});

/**
 * The personal tenant also indexes sessions its user creates in any tenant. The summary columns
 * serve one-round-trip hydration, tenant-scoped listing and search; only the session object writes
 * them, and only on create, rename, status, a coalesced activity bump or delete.
 */
export const createdSessions = sqliteTable(
  'created_sessions',
  {
    target: text('target').primaryKey(),
    tenant_type: text('tenant_type', { enum: ['user', 'organization'] }).notNull(),
    tenant_id: text('tenant_id').notNull(),
    session_id: text('session_id').notNull(),
    created_at: integer('created_at').notNull().default(0),
    title: text('title'),
    status: text('status'),
    status_updated_at: integer('status_updated_at'),
    updated_at: integer('updated_at').notNull().default(0),
    last_activity_at: integer('last_activity_at').notNull().default(0),
    cloud_agent_session_id: text('cloud_agent_session_id'),
    created_on_platform: text('created_on_platform'),
    deleted_at: integer('deleted_at'),
  },
  table => [
    index('created_sessions_newest').on(table.created_at, table.target),
    index('created_sessions_activity').on(
      table.tenant_type,
      table.tenant_id,
      desc(table.last_activity_at),
      desc(table.target)
    ),
    index('created_sessions_cloud_agent')
      .on(table.cloud_agent_session_id)
      .where(sql`${table.cloud_agent_session_id} IS NOT NULL`),
    index('created_sessions_active')
      .on(table.tenant_type, table.tenant_id, table.status)
      .where(sql`${table.status} IN (${activeStatusSql})`),
    index('created_sessions_session_live')
      .on(table.session_id, table.tenant_type, table.tenant_id)
      .where(sql`${table.deleted_at} IS NULL`),
    index('created_sessions_activity_live')
      .on(table.tenant_type, table.tenant_id, desc(table.last_activity_at), desc(table.target))
      .where(sql`${table.deleted_at} IS NULL`),
    index('created_sessions_tenant_newest_live')
      .on(table.tenant_type, table.tenant_id, desc(table.created_at), desc(table.target))
      .where(sql`${table.deleted_at} IS NULL`),
    index('created_sessions_newest_live')
      .on(desc(table.created_at), desc(table.target))
      .where(sql`${table.deleted_at} IS NULL`),
  ]
);

/** Permanent admission fence; content cleanup is alarm-driven. */
export const userErasure = sqliteTable('user_erasure', {
  id: integer('id').primaryKey(),
  user_id: text('user_id').notNull(),
});
