import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Secondary expiry index for connection tickets whose payloads stay in
 * Durable Object KV under `ticket:<sha256(secret)>`. Rows are added after a
 * successful KV write and swept in expiry order by the shard alarm.
 */
export const connectionTicketExpiry = sqliteTable(
  'connection_ticket_expiry',
  {
    key: text('key').primaryKey(),
    expires_at: integer('expires_at').notNull(),
  },
  table => [index('connection_ticket_expiry_expires_at_idx').on(table.expires_at)]
);

/**
 * Single-row marker recording whether a shard has backfilled its pre-cutover
 * KV tickets into `connection_ticket_expiry`.
 */
export const connectionTicketExpiryMeta = sqliteTable('connection_ticket_expiry_meta', {
  id: integer('id').primaryKey(),
  backfilled: integer('backfilled').notNull().default(0),
});
