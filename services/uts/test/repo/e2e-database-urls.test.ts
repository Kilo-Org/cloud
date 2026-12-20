import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localDatabaseUrl } from '../../scripts/e2e-store';

/**
 * The end-to-end scripts connect `pg` as the local admin and app logins. `pg` takes TLS and other
 * settings from the URL's query, so each database URL must name a loopback host with no query
 * parameter (`localDatabaseUrl`, scripts/e2e-store.ts).
 */

const NAME = 'UTS_TEST_E2E_DATABASE_URL';

/**
 * `url` with the `uts_admin` login and a password made at run time, so the source holds no
 * credential URL.
 */
function withLogin(url: string): string {
  const parsed = new URL(url);
  parsed.username = 'uts_admin';
  parsed.password = crypto.randomUUID();
  return parsed.toString();
}

afterEach(() => {
  delete process.env[NAME];
});

describe('localDatabaseUrl', () => {
  it('accepts a loopback login with its password', () => {
    process.env[NAME] = withLogin('postgres://127.0.0.1:55432/uts');
    expect(localDatabaseUrl(NAME).hostname).toBe('127.0.0.1');
  });

  it.each([
    ['a query parameter', withLogin('postgres://127.0.0.1:55432/uts?sslmode=disable')],
    ['a host in the query', withLogin('postgres://localhost/uts?host=db.example.com')],
    ['a remote host', withLogin('postgres://db.example.com/uts')],
    ['no password', 'postgres://uts_admin@127.0.0.1/uts'],
    ['another scheme', withLogin('mysql://127.0.0.1/uts')],
  ])('refuses %s', (_name, url) => {
    process.env[NAME] = url;
    expect(() => localDatabaseUrl(NAME)).toThrow();
  });
});

const SCRIPTS_DIR = join(process.cwd(), 'scripts');
const SCRIPT_FILES = readdirSync(SCRIPTS_DIR)
  .filter(name => name.endsWith('.ts'))
  .sort();
const E2E_SCRIPT_FILES = SCRIPT_FILES.filter(name => name.endsWith('-e2e.ts'));

/** Environment variables whose values are database login URLs, not Worker or feed URLs. */
function isDatabaseUrlEnv(name: string): boolean {
  return (
    name === 'UTS_E2E_ADMIN_URL' ||
    name === 'UTS_E2E_APP_URL' ||
    name === 'UTS_E2E_WEB_DB_URL' ||
    name.startsWith('CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE')
  );
}

/** Names of database URL environment variables read directly from `process.env`. */
function directDatabaseEnvReads(source: string): string[] {
  const reads: string[] = [];
  for (const match of source.matchAll(
    /process\.env(?:\.([A-Za-z0-9_]+)|\[\s*['"]([A-Za-z0-9_]+)['"]\s*\])/g
  )) {
    const name = match[1] ?? match[2];
    if (name !== undefined && isDatabaseUrlEnv(name)) reads.push(name);
  }
  return reads;
}

describe('scripts database URLs', () => {
  it.each(SCRIPT_FILES)('scripts/%s does not read a database login from process.env', script => {
    const source = readFileSync(join(SCRIPTS_DIR, script), 'utf8');
    expect(directDatabaseEnvReads(source)).toEqual([]);
  });
});

describe.each(E2E_SCRIPT_FILES)('scripts/%s', script => {
  it('reads its database URLs only through localDatabaseUrl or openE2eStore', () => {
    const source = readFileSync(join(SCRIPTS_DIR, script), 'utf8');
    if (/from ['"]pg['"]/.test(source)) {
      expect(source).toMatch(/\b(?:localDatabaseUrl|openE2eStore)\(/);
    }
  });
});

describe('scripts/clients-e2e.ts exchange diagnostics', () => {
  it('does not query statistics for the dropped exchange_delegated_token function', () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'clients-e2e.ts'), 'utf8');
    expect(source).not.toContain('pg_stat_user_functions');
    expect(source).not.toContain('exchange_delegated_token');
    expect(source).not.toContain('exchangeStatements');
    expect(source).not.toContain('exchangeCalls');
  });
});
