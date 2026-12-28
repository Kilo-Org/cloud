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

/** The roles of the local identity-store Hyperdrive bindings in wrangler.dev.jsonc. */
export const E2E_HYPERDRIVE_ROLES = ['app', 'pat', 'reader', 'import'] as const;
export type E2eHyperdriveRole = (typeof E2E_HYPERDRIVE_ROLES)[number];

/** The binding name (after CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_) of each role. */
export const E2E_HYPERDRIVE_BINDINGS = {
  app: 'IDENTITY_STORE',
  pat: 'IDENTITY_STORE_PAT',
  reader: 'IDENTITY_STORE_REPLICA',
  import: 'IDENTITY_STORE_IMPORT',
} as const satisfies Record<E2eHyperdriveRole, string>;

/** The Postgres login of each role. */
export const E2E_HYPERDRIVE_LOGINS = {
  app: 'uts_app_a',
  pat: 'uts_pat_a',
  reader: 'uts_reader_a',
  import: 'uts_import',
} as const satisfies Record<E2eHyperdriveRole, string>;
export type E2eHyperdriveLogin = (typeof E2E_HYPERDRIVE_LOGINS)[E2eHyperdriveRole];
export type E2eHyperdriveUrls = Record<E2eHyperdriveRole, string>;

export type E2eStore = {
  /** Admin connection to the fresh database: the run's seed and its assertions. */
  admin: pg.Client;
  /** Hyperdrive local connection strings for each local binding's login. */
  urls: E2eHyperdriveUrls;
};

/** The `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*` env vars for every local binding. */
export function e2eHyperdriveEnv(urls: E2eHyperdriveUrls | string): NodeJS.ProcessEnv {
  return Object.fromEntries(
    E2E_HYPERDRIVE_ROLES.map(role => [
      `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${E2E_HYPERDRIVE_BINDINGS[role]}`,
      typeof urls === 'string' ? urls : urls[role],
    ])
  );
}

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

export function loginUrl(base: URL, login: string, password: string): string {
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
  for (const login of Object.values(E2E_HYPERDRIVE_LOGINS)) {
    await admin.query(
      `ALTER ROLE ${pg.escapeIdentifier(login)} PASSWORD ${pg.escapeLiteral(password)}`
    );
  }

  return {
    admin,
    urls: Object.fromEntries(
      E2E_HYPERDRIVE_ROLES.map(role => [role, loginUrl(url, E2E_HYPERDRIVE_LOGINS[role], password)])
    ) as E2eHyperdriveUrls,
  };
}
