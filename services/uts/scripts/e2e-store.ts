import { createHash, randomBytes } from 'node:crypto';
import { KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE } from '@kilocode/uts-contracts';
import pg from 'pg';
import { z } from 'zod';
import { isLoopbackHost } from './connection';
import { localAdminUrl } from './local-postgres';
import { applyMigrations, loadMigrations } from './migrator';

/**
 * A fresh identity-store database for one local end-to-end run.
 *
 * `UTS_E2E_ADMIN_URL` names the local admin login (`scripts/local-db.sh up`), on a loopback host
 * and without query parameters. The run drops and recreates the database it asks for, applies
 * every migration, and gives the logins random passwords so no password from the repository
 * reaches a Worker. Roles are cluster-wide, so run the end-to-end scripts one at a time.
 */

/** The mint Worker's local Hyperdrive bindings and their Postgres logins. */
export const E2E_HYPERDRIVE_BINDINGS = [
  { key: 'app', login: 'uts_app_a', binding: 'IDENTITY_STORE' },
  { key: 'import', login: 'uts_import', binding: 'IDENTITY_STORE_IMPORT' },
  { key: 'pat', login: 'uts_pat_a', binding: 'IDENTITY_STORE_PAT' },
  { key: 'reader', login: 'uts_reader_a', binding: 'IDENTITY_STORE_REPLICA' },
] as const;

export type E2eHyperdriveBinding = (typeof E2E_HYPERDRIVE_BINDINGS)[number];
export type E2eHyperdriveKey = E2eHyperdriveBinding['key'];
export type E2eHyperdriveLogin = E2eHyperdriveBinding['login'];
export type E2eHyperdriveUrls = Record<E2eHyperdriveKey, string>;

/** The Wrangler env var that gives a local Hyperdrive binding its connection string. */
export function hyperdriveEnvName(binding: string): string {
  return `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
}

/** The mint Worker's Hyperdrive environment, from a URL per binding or one shared URL. */
export function hyperdriveEnv(urls: E2eHyperdriveUrls | string): NodeJS.ProcessEnv {
  return Object.fromEntries(
    E2E_HYPERDRIVE_BINDINGS.map(({ key, binding }) => [
      hyperdriveEnvName(binding),
      typeof urls === 'string' ? urls : urls[key],
    ])
  );
}

export type E2eStore = {
  /** Admin connection to the fresh database: the run's seed and its assertions. */
  admin: pg.Client;
  /** Hyperdrive local connection strings for each of the mint Worker's bindings. */
  urls: E2eHyperdriveUrls;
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
  for (const { login } of E2E_HYPERDRIVE_BINDINGS) {
    await admin.query(
      `ALTER ROLE ${pg.escapeIdentifier(login)} PASSWORD ${pg.escapeLiteral(password)}`
    );
  }

  return {
    admin,
    urls: Object.fromEntries(
      E2E_HYPERDRIVE_BINDINGS.map(({ key, login }) => [key, loginUrl(url, login, password)])
    ) as E2eHyperdriveUrls,
  };
}
