import type pg from 'pg';
import { z } from 'zod';

/**
 * Connection defaults for the local identity-store Postgres (`scripts/local-db.sh up`). The shell
 * script publishes the container on `UTS_PG_PORT` (default below) and creates the `uts` database
 * owned by `uts_admin`; these synthetic local credentials mirror it.
 */

export const LOCAL_PG_HOST = '127.0.0.1';
export const DEFAULT_LOCAL_PG_PORT = 55432;
export const LOCAL_PG_DATABASE = 'uts';
export const LOCAL_PG_ADMIN_USER = 'uts_admin';
export const LOCAL_PG_ADMIN_PASSWORD = 'uts-local-admin';

/** The local container's host port, from `UTS_PG_PORT`, defaulting to `scripts/local-db.sh`. */
export function localPgPort(): number {
  return z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(DEFAULT_LOCAL_PG_PORT)
    .parse(process.env.UTS_PG_PORT);
}

/** The default local admin connection, without TLS. */
export function localAdminClientConfig(): pg.ClientConfig {
  return {
    host: LOCAL_PG_HOST,
    port: localPgPort(),
    database: LOCAL_PG_DATABASE,
    user: LOCAL_PG_ADMIN_USER,
    password: LOCAL_PG_ADMIN_PASSWORD,
    ssl: false,
  };
}

/** The default local admin URL, following `UTS_PG_PORT`. */
export function localAdminUrl(): string {
  return `postgres://${LOCAL_PG_ADMIN_USER}:${LOCAL_PG_ADMIN_PASSWORD}@${LOCAL_PG_HOST}:${localPgPort()}/${LOCAL_PG_DATABASE}`;
}
