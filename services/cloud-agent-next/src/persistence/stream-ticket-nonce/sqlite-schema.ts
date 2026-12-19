import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * One consumed stream/terminal/preview ticket nonce. Rows are retained until
 * `purge_at_ms` (ticket expiry plus the replay grace window) and then swept in
 * batches by the shard's coalesced alarm.
 */
export const streamTicketNonces = sqliteTable(
  'stream_ticket_nonces',
  {
    nonce: text('nonce').primaryKey(),
    purge_at_ms: integer('purge_at_ms').notNull(),
  },
  table => [index('stream_ticket_nonces_purge_at_ms_idx').on(table.purge_at_ms)]
);
