import type pg from 'pg';
import { z } from 'zod';

/**
 * The synthetic local admin login that `scripts/local-db.sh up` provisions. Every local helper
 * script and the test database guard share these defaults so they cannot drift apart.
 */

export const LOCAL_ADMIN_HOST = '127.0.0.1';
export const LOCAL_ADMIN_DATABASE = 'uts';
export const LOCAL_ADMIN_USER = 'uts_admin';
export const LOCAL_ADMIN_PASSWORD = 'uts-local-admin';
export const DEFAULT_UTS_PG_PORT = 55432;

const portSchema = z.coerce.number().int().min(1).max(65535).default(DEFAULT_UTS_PG_PORT);

/** The local Postgres port, honoring `UTS_PG_PORT` with the same validation as `local-db.sh`. */
export function localAdminPort(): number {
  return portSchema.parse(process.env.UTS_PG_PORT);
}

/** The admin password, honoring `UTS_ADMIN_PASSWORD` for an isolated CI database server. */
export function localAdminPassword(): string {
  return process.env.UTS_ADMIN_PASSWORD ?? LOCAL_ADMIN_PASSWORD;
}

/** The default local admin connection URL, honoring `UTS_PG_PORT` and `UTS_ADMIN_PASSWORD`. */
export function localAdminUrl(): string {
  return `postgres://${LOCAL_ADMIN_USER}:${localAdminPassword()}@${LOCAL_ADMIN_HOST}:${localAdminPort()}/${LOCAL_ADMIN_DATABASE}`;
}

/** The default local admin `pg` connection fields, honoring `UTS_PG_PORT` and `UTS_ADMIN_PASSWORD`. */
export function localAdminConfig(): Pick<
  pg.ClientConfig,
  'host' | 'port' | 'database' | 'user' | 'password'
> {
  return {
    host: LOCAL_ADMIN_HOST,
    port: localAdminPort(),
    database: LOCAL_ADMIN_DATABASE,
    user: LOCAL_ADMIN_USER,
    password: localAdminPassword(),
  };
}
