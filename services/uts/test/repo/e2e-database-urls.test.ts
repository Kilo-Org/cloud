import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { z } from 'zod';
import { HYPERDRIVE_BINDINGS, hyperdriveEnv, localDatabaseUrl } from '../../scripts/e2e-store';
import {
  DEFAULT_UTS_PG_PORT,
  LOCAL_ADMIN_DATABASE,
  LOCAL_ADMIN_HOST,
  LOCAL_ADMIN_PASSWORD,
  LOCAL_ADMIN_USER,
  localAdminUrl,
} from '../../scripts/local-postgres';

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

describe('local Hyperdrive bindings', () => {
  const devConfig = () =>
    z
      .object({
        hyperdrive: z.array(z.object({ binding: z.string(), localConnectionString: z.string() })),
      })
      .parse(
        experimental_readRawConfig({ config: join(process.cwd(), 'wrangler.dev.jsonc') }).rawConfig
      );

  it('matches every Hyperdrive binding and login in wrangler.dev.jsonc', () => {
    const expected = Object.fromEntries(
      devConfig().hyperdrive.map(({ binding, localConnectionString }) => [
        binding,
        new URL(localConnectionString).username,
      ])
    );
    const actual = Object.fromEntries(
      Object.values(HYPERDRIVE_BINDINGS).map(({ binding, login }) => [binding, login])
    );
    expect(actual).toEqual(expected);
  });

  it('emits an env var for every local Hyperdrive binding, including import', () => {
    const urls = { app: 'app', pat: 'pat', reader: 'reader', import: 'import' };
    const env = hyperdriveEnv(urls);
    const expected = Object.fromEntries(
      devConfig().hyperdrive.map(({ binding }) => {
        const role = Object.entries(HYPERDRIVE_BINDINGS).find(
          ([, entry]) => entry.binding === binding
        )?.[0] as keyof typeof urls;
        return [`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`, urls[role]];
      })
    );
    expect(env).toEqual(expected);
    expect(env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT).toBe('import');
  });
});

describe('scripts/local-postgres.env', () => {
  it('matches the TypeScript local admin defaults when sourced by bash', () => {
    const output = execFileSync(
      'bash',
      [
        '-c',
        'source scripts/local-postgres.env && printf "%s|%s|%s|%s|%s" "$LOCAL_ADMIN_HOST" "$LOCAL_ADMIN_DATABASE" "$LOCAL_ADMIN_USER" "$LOCAL_ADMIN_PASSWORD" "$DEFAULT_UTS_PG_PORT"',
      ],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(output).toBe(
      [
        LOCAL_ADMIN_HOST,
        LOCAL_ADMIN_DATABASE,
        LOCAL_ADMIN_USER,
        LOCAL_ADMIN_PASSWORD,
        DEFAULT_UTS_PG_PORT,
      ].join('|')
    );
  });

  it('is sourced by local-db.sh and migration-gate.sh without hardcoded defaults', () => {
    const lines = (path: string[]) =>
      readFileSync(join(process.cwd(), ...path), 'utf8')
        .split('\n')
        .map(line => line.replace(/(^|\s)#.*$/, '').trim())
        .filter(Boolean);
    for (const path of [
      ['scripts', 'local-db.sh'],
      ['test', 'migration-gate.sh'],
    ]) {
      const source = lines(path);
      expect(source.some(line => /^(?:source|\.)\s+\S*local-postgres\.env["']?$/.test(line))).toBe(
        true
      );
      const body = source.join('\n');
      expect(body).not.toContain(LOCAL_ADMIN_USER);
      expect(body).not.toContain(LOCAL_ADMIN_PASSWORD);
      expect(body).not.toContain(String(DEFAULT_UTS_PG_PORT));
    }
  });
});
