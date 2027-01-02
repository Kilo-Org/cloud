import { defineConfig } from 'drizzle-kit';

// ConnectionTicketDO shards own their SQLite expiry index and migrations.
export default defineConfig({
  out: './src/do/connection-ticket-expiry/drizzle',
  schema: './src/do/connection-ticket-expiry/sqlite-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
