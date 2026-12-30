import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

export type KFactoryDatabase = NodePgDatabase;
export type KFactoryTransaction = Parameters<Parameters<KFactoryDatabase['transaction']>[0]>[0];

export type KFactoryPgConfigOptions = {
  connectionTimeoutMillis?: number;
};

export type KFactorySafeErrorFields = {
  errorName: string;
  code?: string;
  timeoutKind?: 'connect_timeout' | 'query_timeout';
};

const DEFAULT_KFACTORY_CONNECT_TIMEOUT_MS = 2_000;
export const KFACTORY_PG_POOL_MAX = 2;
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SAFE_ERROR_CODE_RE = /^(?:[0-9A-Z]{5}|E[A-Z]{2}[A-Z0-9_]{0,29}|ERR_[A-Z0-9_]{2,28})$/;
const SAFE_TLS_ERROR_CODES: Readonly<Record<string, true>> = {
  CERT_HAS_EXPIRED: true,
  CERT_NOT_YET_VALID: true,
  DEPTH_ZERO_SELF_SIGNED_CERT: true,
  HOSTNAME_MISMATCH: true,
  SELF_SIGNED_CERT_IN_CHAIN: true,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: true,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: true,
};
const MAX_ERROR_CAUSE_DEPTH = 4;

function resolveConnectionTimeoutMillis(override: number | undefined): number {
  if (override === undefined || !Number.isFinite(override) || override <= 0) {
    return DEFAULT_KFACTORY_CONNECT_TIMEOUT_MS;
  }
  return Math.max(1, Math.floor(override));
}

function classifyPgTimeoutMessage(
  message: unknown
): KFactorySafeErrorFields['timeoutKind'] | undefined {
  if (typeof message !== 'string') return undefined;
  if (
    message === 'timeout exceeded when trying to connect' ||
    message === 'Connection terminated due to connection timeout'
  ) {
    return 'connect_timeout';
  }
  if (message === 'Query read timeout') {
    return 'query_timeout';
  }
  return undefined;
}

/**
 * Extracts log-safe diagnostic fields from a KFactory PostgreSQL or Drizzle error.
 * Never returns raw messages, SQL text, parameters, connection URLs, or identifiers.
 */
export function kfactorySafeErrorFields(error: unknown): KFactorySafeErrorFields {
  const rawName: unknown =
    error instanceof DrizzleQueryError
      ? 'DrizzleQueryError'
      : error instanceof pg.DatabaseError
        ? 'DatabaseError'
        : error instanceof Error
          ? error.name
          : undefined;
  const errorName =
    typeof rawName === 'string' && SAFE_ERROR_NAME_RE.test(rawName)
      ? rawName
      : error instanceof Error
        ? 'Error'
        : 'NonErrorThrow';

  let code: string | undefined;
  let timeoutKind: KFactorySafeErrorFields['timeoutKind'];
  const seen = new Set<object>();
  let current: unknown = error;

  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null || seen.has(current)) break;
    seen.add(current);

    if (code === undefined && 'code' in current) {
      const rawCode = current.code;
      if (
        typeof rawCode === 'string' &&
        (SAFE_ERROR_CODE_RE.test(rawCode) || Object.hasOwn(SAFE_TLS_ERROR_CODES, rawCode))
      ) {
        code = rawCode;
      }
    }
    if (timeoutKind === undefined && 'message' in current) {
      timeoutKind = classifyPgTimeoutMessage(current.message);
    }
    if (code !== undefined && timeoutKind !== undefined) break;

    current = 'cause' in current ? current.cause : undefined;
  }

  return {
    errorName,
    ...(code === undefined ? {} : { code }),
    ...(timeoutKind === undefined ? {} : { timeoutKind }),
  };
}

export function kfactoryPgConfig(
  connectionString: string | undefined,
  options?: KFactoryPgConfigOptions
): pg.PoolConfig {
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
      connectionTimeoutMillis: resolveConnectionTimeoutMillis(options?.connectionTimeoutMillis),
      idleTimeoutMillis: 5_000,
      max: KFACTORY_PG_POOL_MAX,
      query_timeout: 4_000,
    };
  } catch {
    throw new Error('KFactory requires a PostgreSQL connection to the dedicated factory database');
  }
}

export function openKFactoryDatabase(
  connectionString: string | undefined,
  options?: KFactoryPgConfigOptions
) {
  const pool = new pg.Pool(kfactoryPgConfig(connectionString, options));
  pool.on('error', error =>
    console.error('KFactory database idle connection failed', kfactorySafeErrorFields(error))
  );
  return { db: drizzle(pool), pool };
}
