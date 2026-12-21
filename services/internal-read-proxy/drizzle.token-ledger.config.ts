import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  out: './drizzle.token-ledger',
  schema: './src/token-ledger/sqlite-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
