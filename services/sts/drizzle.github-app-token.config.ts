import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  out: './drizzle.github-app-token',
  schema: './src/db/github-app-token-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
