import { defineConfig } from 'drizzle-kit';

// SignalStateDO owns its SQLite schema and migrations.
export default defineConfig({
  out: './src/signals/drizzle',
  schema: './src/signals/sqlite-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
