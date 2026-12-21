import journal from './meta/_journal.json';

// Inlined so this Durable Object SQLite schema migration does not add a SQL
// migration file outside the shared PostgreSQL migration pipeline.
const m0000 = [
  'CREATE TABLE `stream_ticket_nonces` (`nonce` text PRIMARY KEY NOT NULL, `purge_at_ms` integer NOT NULL);',
  'CREATE INDEX `stream_ticket_nonces_purge_at_ms_idx` ON `stream_ticket_nonces` (`purge_at_ms`);',
].join('\n--> statement-breakpoint\n');

export default {
  journal,
  migrations: {
    m0000,
  },
};
