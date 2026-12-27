import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  E2E_HYPERDRIVE_BINDINGS,
  type E2eHyperdriveUrls,
  hyperdriveEnv,
  localDatabaseUrl,
} from '../../scripts/e2e-store';
import { localAdminUrl } from '../../scripts/local-postgres';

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
  delete process.env.UTS_PG_PORT;
});

describe('localAdminUrl', () => {
  it('uses the shared local admin defaults', () => {
    expect(localAdminUrl()).toBe('postgres://uts_admin:uts-local-admin@127.0.0.1:55432/uts');
  });

  it('honors UTS_PG_PORT', () => {
    process.env.UTS_PG_PORT = '55433';
    expect(localAdminUrl()).toBe('postgres://uts_admin:uts-local-admin@127.0.0.1:55433/uts');
  });

  it('refuses an out-of-range UTS_PG_PORT', () => {
    process.env.UTS_PG_PORT = '70000';
    expect(() => localAdminUrl()).toThrow();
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

describe('E2E_HYPERDRIVE_BINDINGS', () => {
  it('matches the wrangler.dev.jsonc Hyperdrive bindings and logins', () => {
    const source = readFileSync(join(process.cwd(), 'wrangler.dev.jsonc'), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,\s*([}\]])/g, '$1');
    const config = JSON.parse(source) as {
      hyperdrive: { binding: string; localConnectionString: string }[];
    };
    expect(E2E_HYPERDRIVE_BINDINGS.map(({ binding }) => binding).sort()).toEqual(
      config.hyperdrive.map(({ binding }) => binding).sort()
    );
    for (const { binding, login } of E2E_HYPERDRIVE_BINDINGS) {
      const entry = config.hyperdrive.find(candidate => candidate.binding === binding);
      expect(new URL(entry!.localConnectionString).username).toBe(login);
    }
  });

  it('emits all four Hyperdrive environment variables for a URL map and a shared URL', () => {
    const urls = Object.fromEntries(
      E2E_HYPERDRIVE_BINDINGS.map(({ key }) => [key, `postgres://127.0.0.1:55432/uts_${key}`])
    ) as E2eHyperdriveUrls;
    expect(hyperdriveEnv(urls)).toEqual(
      Object.fromEntries(
        E2E_HYPERDRIVE_BINDINGS.map(({ key, binding }) => [
          `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`,
          urls[key],
        ])
      )
    );
    const shared = 'postgres://127.0.0.1:55432/uts_shared';
    expect(hyperdriveEnv(shared)).toEqual(
      Object.fromEntries(
        E2E_HYPERDRIVE_BINDINGS.map(({ binding }) => [
          `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`,
          shared,
        ])
      )
    );
    expect(Object.keys(hyperdriveEnv(shared))).toHaveLength(4);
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

describe('scripts/signin-e2e.ts database URL', () => {
  it('validates the admin login through localDatabaseUrl', () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'signin-e2e.ts'), 'utf8');
    expect(source).toContain("localDatabaseUrl('UTS_E2E_ADMIN_URL')");
    expect(source).not.toContain('z.url().parse(process.env.UTS_E2E_ADMIN_URL)');
  });
});
