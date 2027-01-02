import { sql } from 'drizzle-orm';
import { index, sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';

export const ingestItems = sqliteTable(
  'ingest_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    item_id: text('item_id').notNull().unique(),
    item_type: text('item_type').notNull(),
    item_data: text('item_data').notNull(),
    item_data_r2_key: text('item_data_r2_key'),
    ingested_at: integer('ingested_at'),
    /**
     * A message row's contribution to the session's running assistant cost in USD,
     * decided once from the body this row stores.
     *
     * - Non-message rows store NULL and do not contribute to running assistant cost.
     * - Message rows with a non-NULL `item_data_r2_key` store 0; offloaded bodies are
     *   not read for running assistant cost.
     * - Only message rows that predate the column have NULL `cost_usd`; their
     *   contribution is read from `item_data` when `item_data_r2_key` is NULL.
     */
    cost_usd: real('cost_usd'),
  },
  table => [
    index('ingest_items_ingested_at_id_idx').on(table.ingested_at, table.id),
    // Legacy-layout probes filter on item_type plus item_id ranges; without this composite index
    // SQLite walks every item_id index entry below the current part prefix.
    index('ingest_items_item_type_item_id_idx').on(table.item_type, table.item_id),
    // Running-cost seeding reads inline message rows in id order; a partial index keeps the scan
    // off part rows and R2-offloaded rows and avoids sorting messages into a temporary B-tree.
    index('ingest_items_inline_message_id_idx')
      .on(table.id)
      .where(sql`${table.item_type} = 'message' AND ${table.item_data_r2_key} IS NULL`),
    // Message history paging seeks messages in id order and checks the item_id prefix straight
    // from the index, avoiding temp B-tree sorts and scans past intervening part rows.
    index('ingest_items_item_type_id_item_id_idx').on(table.item_type, table.id, table.item_id),
    // Recent-message reads scan messages in descending ingest order without walking past
    // intervening part and metadata rows.
    index('ingest_items_item_type_ingested_at_id_idx').on(
      table.item_type,
      table.ingested_at,
      table.id
    ),
  ]
);

export const ingestMeta = sqliteTable('ingest_meta', {
  key: text('key').primaryKey(),
  value: text('value'),
});

export const sessions = sqliteTable(
  'sessions',
  {
    session_id: text('session_id').primaryKey(),
    organization_id: text('organization_id'),
    cloud_agent_session_scope_id: text('cloud_agent_session_scope_id'),
    authorization_expires_at: integer('authorization_expires_at').notNull().default(0),
  },
  table => [
    index('sessions_organization_id_idx').on(table.organization_id),
    // The write path purges by expiry; without this index every cache write scans the table.
    index('sessions_authorization_expires_at_idx').on(table.authorization_expires_at),
  ]
);

/**
 * Durable per-identity dispatch state for `agent_notification` items (§4.10).
 *
 * Insert-if-absent on ingest; the DO emits the `agent_notification` signal in the ingest
 * response WHENEVER state is `pending` (fresh insert or replay). The dispatching caller
 * flips the state to `dispatched` once the attempt reaches a terminal local decision.
 *
 * `identity` is `agent_notification/<data.id>` — the same form the ingest item table
 * uses (`getItemIdentity()` returns `agent_notification/<data.id>`; we use the typed
 * dispatch table form for clarity, but a downstream marker query joins on the
 * well-known prefix).
 */
export const agentNotificationDispatch = sqliteTable('agent_notification_dispatch', {
  identity: text('identity').primaryKey(),
  state: text('state', { enum: ['pending', 'dispatched'] }).notNull(),
  created_at: integer('created_at').notNull(),
});

/**
 * Scope-identity fences for validated session access, indexed by expiry so the write path can
 * drop lapsed and excess fences without scanning the KV store.
 */
export const scopeIdentityFences = sqliteTable(
  'scope_identity_fences',
  {
    session_id: text('session_id').primaryKey(),
    identity: text('identity').notNull(),
    expires_at: integer('expires_at').notNull(),
  },
  table => [index('scope_identity_fences_expires_at_idx').on(table.expires_at)]
);

/**
 * Cached scoped child-session resolutions, indexed by organization for invalidation and by
 * expiry for pruning and capacity eviction.
 */
export const scopedChildAccess = sqliteTable(
  'scoped_child_access',
  {
    session_id: text('session_id').primaryKey(),
    organization_id: text('organization_id'),
    cloud_agent_session_scope_id: text('cloud_agent_session_scope_id').notNull(),
    cloud_agent_worktree_id: text('cloud_agent_worktree_id').notNull(),
    member_root_kilo_session_id: text('member_root_kilo_session_id').notNull(),
    expires_at: integer('expires_at').notNull(),
  },
  table => [
    index('scoped_child_access_organization_id_idx').on(table.organization_id),
    index('scoped_child_access_expires_at_idx').on(table.expires_at),
  ]
);
