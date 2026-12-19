import { defineConfig } from 'drizzle-kit';

// The SandboxContainers Durable Object owns its own SQLite schema (egress audit)
// alongside its KV state.
export default defineConfig({
  out: './src/sandbox-containers/drizzle',
  schema: './src/sandbox-containers/sqlite-schema.ts',
  dialect: 'sqlite',
  driver: 'durable-sqlite',
});
