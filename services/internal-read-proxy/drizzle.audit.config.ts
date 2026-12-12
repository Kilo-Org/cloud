import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  out: './drizzle.audit',
  schema: './src/audit/sqlite-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
