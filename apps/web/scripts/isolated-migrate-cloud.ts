import pg from 'pg';
import { migrateLocalDatabase } from '../src/tests/setup/template-db';

async function main(): Promise<void> {
  const connectionString = process.env.POSTGRES_URL;
  if (connectionString === undefined || connectionString === '') {
    throw new Error('POSTGRES_URL is required for isolated Cloud migrations');
  }

  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await migrateLocalDatabase(client);
  } finally {
    await client.end();
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
