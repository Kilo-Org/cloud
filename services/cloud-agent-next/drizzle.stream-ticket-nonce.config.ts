import { defineConfig } from 'drizzle-kit';

// The StreamTicketNonceDO shards own their SQLite schema and migrations.
export default defineConfig({
  out: './src/persistence/stream-ticket-nonce/drizzle',
  schema: './src/persistence/stream-ticket-nonce/sqlite-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
