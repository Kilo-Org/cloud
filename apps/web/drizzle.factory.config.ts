import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/lib/factory/schema.ts',
  out: './src/lib/factory/migrations',
  migrations: { schema: 'factory_migrations' },
});
