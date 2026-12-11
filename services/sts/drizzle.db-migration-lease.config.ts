import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  out: './drizzle.db-migration-lease',
  schema: './src/db/db-migration-lease-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
