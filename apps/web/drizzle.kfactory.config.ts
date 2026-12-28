import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: [
    './src/lib/kfactory/schema.ts',
    './src/lib/kfactory/handoff-schema.ts',
    './src/lib/kfactory/transition-schema.ts',
  ],
  out: './src/lib/kfactory/migrations',
  migrations: { schema: 'factory_migrations' },
});
