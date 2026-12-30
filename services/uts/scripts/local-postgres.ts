import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';

/**
 * The synthetic local admin login that `scripts/local-db.sh up` provisions. Every local helper
 * script and the test database guard read these defaults from `local-postgres.env` so they cannot
 * drift apart.
 */

const envSchema = z.object({
  LOCAL_ADMIN_HOST: z.string().min(1),
  LOCAL_ADMIN_DATABASE: z.string().min(1),
  LOCAL_ADMIN_USER: z.string().min(1),
  LOCAL_ADMIN_PASSWORD: z.string().min(1),
  DEFAULT_UTS_PG_PORT: z.coerce.number().int().min(1).max(65535),
});

const envPath = fileURLToPath(new URL('./local-postgres.env', import.meta.url).href);
const rawEnv = Object.fromEntries(
  readFileSync(envPath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .map(line => {
      const separator = line.indexOf('=');
      const value = line.slice(separator + 1);
      const unquoted =
        value.length >= 2 && value.startsWith('"') && value.endsWith('"')
          ? value.slice(1, -1)
          : value;
      return [line.slice(0, separator), unquoted];
    })
);
const env = envSchema.parse(
  Object.fromEntries(
    Object.entries(rawEnv).map(([key, value]) => [
      key,
      value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => rawEnv[name] ?? ''),
    ])
  )
);

export const LOCAL_ADMIN_HOST = env.LOCAL_ADMIN_HOST;
export const LOCAL_ADMIN_DATABASE = env.LOCAL_ADMIN_DATABASE;
export const LOCAL_ADMIN_USER = env.LOCAL_ADMIN_USER;
export const LOCAL_ADMIN_PASSWORD = env.LOCAL_ADMIN_PASSWORD;
export const DEFAULT_UTS_PG_PORT = env.DEFAULT_UTS_PG_PORT;

const portSchema = z.coerce.number().int().min(1).max(65535).default(DEFAULT_UTS_PG_PORT);
const databaseSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

/** The local Postgres port, honoring `UTS_PG_PORT` with the same validation as `local-db.sh`. */
export function localAdminPort(): number {
  return portSchema.parse(process.env.UTS_PG_PORT);
}

/** The admin database name, honoring `UTS_PG_DATABASE` for an isolated identity store. */
export function localAdminDatabase(): string {
  const configured = process.env.UTS_PG_DATABASE;
  return configured === undefined || configured === ''
    ? LOCAL_ADMIN_DATABASE
    : databaseSchema.parse(configured);
}

/** The admin login, honoring `UTS_ADMIN_USER` for an isolated identity store. */
export function localAdminUser(): string {
  const configured = process.env.UTS_ADMIN_USER;
  return configured === undefined || configured === '' ? LOCAL_ADMIN_USER : configured;
}

/** The admin password, honoring `UTS_ADMIN_PASSWORD` for an isolated CI database server. */
export function localAdminPassword(): string {
  return process.env.UTS_ADMIN_PASSWORD ?? LOCAL_ADMIN_PASSWORD;
}

/** The default local admin connection URL, honoring the local identity-store overrides. */
export function localAdminUrl(): string {
  return `postgres://${localAdminUser()}:${localAdminPassword()}@${LOCAL_ADMIN_HOST}:${localAdminPort()}/${localAdminDatabase()}`;
}

/** The default local admin `pg` connection fields, honoring the local identity-store overrides. */
export function localAdminConfig(): Pick<
  pg.ClientConfig,
  'host' | 'port' | 'database' | 'user' | 'password'
> {
  return {
    host: LOCAL_ADMIN_HOST,
    port: localAdminPort(),
    database: localAdminDatabase(),
    user: localAdminUser(),
    password: localAdminPassword(),
  };
}
