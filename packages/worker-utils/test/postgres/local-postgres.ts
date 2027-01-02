import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';

const LOCAL_POSTGRES_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function createLocalPostgresClient(suiteLabel: string): DrizzleClient {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!LOCAL_POSTGRES_HOSTNAMES.has(new URL(connectionString).hostname)) {
    throw new Error(`The ${suiteLabel} require a local PostgreSQL database`);
  }
  return createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
}

export async function closeLocalPostgresClient(
  client: DrizzleClient | undefined,
  cleanup?: () => Promise<void>
): Promise<void> {
  if (!client) return;
  try {
    await cleanup?.();
  } finally {
    await client.pool.end();
  }
}
