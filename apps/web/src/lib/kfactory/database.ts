import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { KFactoryConfigurationError } from './errors';

export type KFactoryDatabase = NodePgDatabase;
export type KFactoryTransaction = Parameters<Parameters<KFactoryDatabase['transaction']>[0]>[0];

export function kfactoryPgConfig(connectionString: string | undefined): pg.PoolConfig {
  try {
    if (!connectionString) throw new Error();
    const url = new URL(connectionString);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.pathname !== '/factory' ||
      !url.hostname ||
      !url.username ||
      !url.password ||
      (local && process.env.VERCEL === '1')
    ) {
      throw new Error();
    }
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port ? Number(url.port) : 5432,
      database: 'factory',
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      ssl: local ? false : { minVersion: 'TLSv1.3', rejectUnauthorized: true },
      enableChannelBinding: !local,
      connectionTimeoutMillis: 2_000,
      idleTimeoutMillis: 5_000,
      max: 2,
      query_timeout: 4_000,
    };
  } catch {
    throw new KFactoryConfigurationError(
      'KFactory requires a PostgreSQL connection to the dedicated factory database'
    );
  }
}

export function openKFactoryDatabase(connectionString: string | undefined) {
  const pool = new pg.Pool(kfactoryPgConfig(connectionString));
  pool.on('error', () => console.error('KFactory database idle connection failed'));
  return { db: drizzle(pool), pool };
}
