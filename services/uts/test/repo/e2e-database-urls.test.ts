import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localDatabaseUrl } from '../../scripts/e2e-store';
import { localAdminUrl } from '../../scripts/local-db';
import { adminUrl } from '../db/connection';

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

beforeEach(() => {
  delete process.env.UTS_PG_PORT;
  delete process.env.UTS_TEST_ADMIN_URL;
});

afterEach(() => {
  delete process.env[NAME];
  delete process.env.UTS_PG_PORT;
  delete process.env.UTS_TEST_ADMIN_URL;
});

describe('local database defaults', () => {
  it('default to the port published by scripts/local-db.sh', () => {
    expect(localAdminUrl()).toBe('postgres://uts_admin:uts-local-admin@127.0.0.1:55432/uts');
    expect(new URL(adminUrl()).port).toBe('55432');
  });

  it('follow UTS_PG_PORT for the scripts and the test guard', () => {
    process.env.UTS_PG_PORT = '55433';
    expect(localAdminUrl()).toBe('postgres://uts_admin:uts-local-admin@127.0.0.1:55433/uts');
    expect(new URL(adminUrl()).port).toBe('55433');
  });

  it.each(['0', 'not-a-port'])('reject UTS_PG_PORT=%s', port => {
    process.env.UTS_PG_PORT = port;
    expect(() => localAdminUrl()).toThrow();
    expect(() => adminUrl()).toThrow();
  });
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

describe('scripts/clients-e2e.ts exchange diagnostics', () => {
  it('does not query statistics for the dropped exchange_delegated_token function', () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'clients-e2e.ts'), 'utf8');
    expect(source).not.toContain('pg_stat_user_functions');
    expect(source).not.toContain('exchange_delegated_token');
    expect(source).not.toContain('exchangeStatements');
    expect(source).not.toContain('exchangeCalls');
  });
});
