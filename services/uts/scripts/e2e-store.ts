import { createHash, randomBytes } from 'node:crypto';
import { KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE } from '@kilocode/uts-contracts';
import pg from 'pg';
import { z } from 'zod';
import { isLoopbackHost } from './connection.ts';
import { localAdminUrl } from './local-postgres.ts';
import { applyMigrations, loadMigrations } from './migrator.ts';

/**
 * A fresh identity-store database for one local end-to-end run.
 *
 * `UTS_E2E_ADMIN_URL` names the local admin login (`scripts/local-db.sh up`), on a loopback host
 * and without query parameters. The run drops and recreates the database it asks for, applies
 * every migration, and gives the logins random passwords so no password from the repository
 * reaches a Worker. Roles are cluster-wide, so run the end-to-end scripts one at a time.
 */

/**
 * The mint Worker's local Hyperdrive bindings (`wrangler.dev.jsonc`) and the Postgres login each
 * one uses. This table is the one source of truth for local Hyperdrive env vars and logins.
 */
export const HYPERDRIVE_BINDINGS = {
  app: { binding: 'IDENTITY_STORE', login: 'uts_app_a' },
  pat: { binding: 'IDENTITY_STORE_PAT', login: 'uts_pat_a' },
  reader: { binding: 'IDENTITY_STORE_REPLICA', login: 'uts_reader_a' },
  import: { binding: 'IDENTITY_STORE_IMPORT', login: 'uts_import' },
} as const;

export type HyperdriveRole = keyof typeof HYPERDRIVE_BINDINGS;
export type HyperdriveLogin = (typeof HYPERDRIVE_BINDINGS)[HyperdriveRole]['login'];
export type HyperdriveUrls = Record<HyperdriveRole, string>;

export function hyperdriveEnvName(binding: string): string {
  return `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
}

/** The `wrangler dev` env vars for every local Hyperdrive binding. */
export function hyperdriveEnv(urls: HyperdriveUrls): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(HYPERDRIVE_BINDINGS).map(([role, { binding }]) => [
      hyperdriveEnvName(binding),
      urls[role as HyperdriveRole],
    ])
  );
}

export type E2eStore = {
  /** Admin connection to the fresh database: the run's seed and its assertions. */
  admin: pg.Client;
  /** Hyperdrive local connection strings for every local binding. */
  urls: HyperdriveUrls;
};

/**
 * `process.env[name]` (or `fallback`) as the URL of a local Postgres login: a loopback host, no
 * query parameter (`pg` reads TLS and other settings from it, so a parameter could point a local
 * run elsewhere or weaken it), and a password. Throws otherwise. Every end-to-end script that calls
 * this helper reads its database URLs through it; some scripts parse `UTS_E2E_ADMIN_URL` directly.
 */
export function localDatabaseUrl(name: string, fallback?: string): URL {
  const raw = z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env[name] ?? fallback);
  const url = new URL(raw);
  if (!isLoopbackHost(url)) {
    throw new Error(`${name} must name a loopback host, not ${url.hostname}`);
  }
  if (url.search !== '') {
    throw new Error(`${name} must not carry query parameters`);
  }
  if (url.password === '') {
    throw new Error(`${name} needs the login and its password`);
  }
  return url;
}

export async function lookupInferencePatId(admin: pg.Client, pat: string): Promise<string | null> {
  const hash = createHash('sha256').update(pat).digest();
  const { rows } = await admin.query<{ pat_id: string }>(
    'SELECT pat_id FROM uts.lookup_pat_v2($1) WHERE audience = $2 AND scope = $3',
    [hash, KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE]
  );
  return rows[0]?.pat_id ?? null;
}

function loginUrl(base: URL, login: string, password: string): string {
  const url = new URL(base.toString());
  url.username = login;
  url.password = password;
  return url.toString();
}

export async function openE2eStore(database: string): Promise<E2eStore> {
  const base = localDatabaseUrl('UTS_E2E_ADMIN_URL', localAdminUrl());
  const cluster = new pg.Client({ connectionString: base.toString() });
  await cluster.connect();
  try {
    await cluster.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(database)} WITH (FORCE)`);
    await cluster.query(`CREATE DATABASE ${pg.escapeIdentifier(database)}`);
  } finally {
    await cluster.end();
  }

  const url = new URL(base.toString());
  url.pathname = `/${database}`;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await applyMigrations(admin, await loadMigrations());

  const password = randomBytes(24).toString('base64url');
  for (const { login } of Object.values(HYPERDRIVE_BINDINGS)) {
    await admin.query(
      `ALTER ROLE ${pg.escapeIdentifier(login)} PASSWORD ${pg.escapeLiteral(password)}`
    );
  }

  return {
    admin,
    urls: Object.fromEntries(
      Object.entries(HYPERDRIVE_BINDINGS).map(([role, { login }]) => [
        role,
        loginUrl(url, login, password),
      ])
    ) as HyperdriveUrls,
  };
}
