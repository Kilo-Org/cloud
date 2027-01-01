import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import {
  E2E_HYPERDRIVE_BINDINGS,
  E2E_HYPERDRIVE_LOGINS,
  E2E_HYPERDRIVE_ROLES,
  e2eHyperdriveEnv,
  localDatabaseUrl,
} from '../../scripts/e2e-store';
import {
  DEFAULT_UTS_PG_PORT,
  LOCAL_ADMIN_DATABASE,
  LOCAL_ADMIN_HOST,
  LOCAL_ADMIN_PASSWORD,
  LOCAL_ADMIN_USER,
  localAdminConfig,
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
  vi.unstubAllEnvs();
});

describe('localAdminUrl', () => {
  beforeEach(() => {
    vi.stubEnv('UTS_PG_PORT', undefined);
    vi.stubEnv('UTS_PG_DATABASE', undefined);
    vi.stubEnv('UTS_ADMIN_USER', undefined);
    vi.stubEnv('UTS_ADMIN_PASSWORD', undefined);
  });

  it('uses the shared local admin defaults', () => {
    expect(localAdminUrl()).toBe('postgres://uts_admin:uts-local-admin@127.0.0.1:55432/uts');
  });

  it('treats empty identity-store overrides as unset', () => {
    process.env.UTS_PG_DATABASE = '';
    process.env.UTS_ADMIN_USER = '';
    process.env.UTS_ADMIN_PASSWORD = '';
    const url = new URL(localAdminUrl());
    expect(url.host).toBe(`${LOCAL_ADMIN_HOST}:${DEFAULT_UTS_PG_PORT}`);
    expect(url.pathname).toBe(`/${LOCAL_ADMIN_DATABASE}`);
    expect(decodeURIComponent(url.username)).toBe(LOCAL_ADMIN_USER);
    expect(decodeURIComponent(url.password)).toBe(LOCAL_ADMIN_PASSWORD);
    expect(localAdminConfig()).toEqual({
      host: LOCAL_ADMIN_HOST,
      port: DEFAULT_UTS_PG_PORT,
      database: LOCAL_ADMIN_DATABASE,
      user: LOCAL_ADMIN_USER,
      password: LOCAL_ADMIN_PASSWORD,
    });
  });

  it('round-trips reserved password characters without changing the connection target', () => {
    const password = 'fixture@:/#?%2F &=';
    process.env.UTS_ADMIN_USER = 'isolated_admin';
    process.env.UTS_ADMIN_PASSWORD = password;
    process.env.UTS_PG_DATABASE = 'isolated_1';
    process.env.UTS_PG_PORT = '55433';
    const url = new URL(localAdminUrl());
    expect(url).toMatchObject({
      username: 'isolated_admin',
      host: '127.0.0.1:55433',
      pathname: '/isolated_1',
      search: '',
      hash: '',
    });
    expect(decodeURIComponent(url.password)).toBe(password);
    expect(localAdminConfig().password).toBe(password);
  });

  it.each(['UTS_ADMIN_USER', 'UTS_PG_DATABASE'])('rejects an invalid %s in both forms', name => {
    process.env[name] = 'invalid@host';
    expect(localAdminUrl).toThrow();
    expect(localAdminConfig).toThrow();
  });

  it('refuses an out-of-range UTS_PG_PORT', () => {
    process.env.UTS_PG_PORT = '70000';
    expect(() => localAdminUrl()).toThrow();
  });
});

it('keeps local database passwords out of command arguments and output', () => {
  const output = execFileSync(
    'bash',
    [
      '-c',
      `
    docker() {
      if [[ "$*" == *"$UTS_ADMIN_PASSWORD"* || "$*" == *"$UTS_PG_SUPERUSER_PASSWORD"* ]]; then
        exit 1
      fi
      [[ $1 != container ]]
    }
    source scripts/local-db.sh up
  `,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        UTS_ADMIN_PASSWORD: 'fixture-admin@:/#?',
        UTS_PG_SUPERUSER_PASSWORD: 'fixture-superuser',
      },
    }
  );
  expect(output).not.toContain('fixture-');
});

describe('scripts/local-db.sh identifier validation', () => {
  const message = 'UTS_ADMIN_USER and UTS_PG_DATABASE must be valid local identifiers';

  it.each([
    ['UTS_ADMIN_USER', 'invalid@host'],
    ['UTS_ADMIN_USER', '1leading_digit'],
    ['UTS_ADMIN_USER', 'bad-name'],
    ['UTS_ADMIN_USER', 'name;drop'],
    ['UTS_PG_DATABASE', 'invalid@host'],
    ['UTS_PG_DATABASE', '1leading_digit'],
    ['UTS_PG_DATABASE', 'bad-name'],
    ['UTS_PG_DATABASE', 'name;drop'],
  ])('rejects an invalid %s before calling docker', (name, value) => {
    const result = spawnSync(
      'bash',
      [
        '-c',
        `
    docker() {
      echo docker-called >&2
      exit 99
    }
    source scripts/local-db.sh up
  `,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { PATH: process.env.PATH, [name]: value },
      }
    );
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(message);
  });

  it.each([
    ['isolated_admin', 'isolated_1'],
    ['_admin2', 'db_2'],
  ])('accepts valid custom identifiers (%s, %s)', (adminUser, adminDatabase) => {
    const result = spawnSync(
      'bash',
      [
        '-c',
        `
    docker() {
      echo "docker:$1" >&2
      if [[ "$1" == container ]]; then
        return 1
      fi
      return 0
    }
    source scripts/local-db.sh up
  `,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          UTS_ADMIN_USER: adminUser,
          UTS_PG_DATABASE: adminDatabase,
        },
      }
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('docker:run');
    expect(result.stderr).not.toContain('must be valid local identifiers');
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

describe('e2e Hyperdrive bindings', () => {
  it('matches the bindings and logins in wrangler.dev.jsonc', () => {
    const config = experimental_readRawConfig({
      config: join(process.cwd(), 'wrangler.dev.jsonc'),
    }).rawConfig;
    const hyperdrive = (config.hyperdrive ?? []) as {
      binding: string;
      localConnectionString: string;
    }[];
    const actual = Object.fromEntries(
      hyperdrive.map(({ binding, localConnectionString }) => [
        binding,
        new URL(localConnectionString).username,
      ])
    );
    const expected = Object.fromEntries(
      E2E_HYPERDRIVE_ROLES.map(role => [E2E_HYPERDRIVE_BINDINGS[role], E2E_HYPERDRIVE_LOGINS[role]])
    );
    expect(actual).toEqual(expected);
  });

  it('derives every local Hyperdrive env var from one URL', () => {
    const url = 'postgres://127.0.0.1:55432/uts';
    expect(e2eHyperdriveEnv(url)).toEqual({
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: url,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: url,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: url,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT: url,
    });
  });

  it('derives each local Hyperdrive env var from its role URL', () => {
    const urls = {
      app: 'postgres://127.0.0.1:55432/app',
      pat: 'postgres://127.0.0.1:55432/pat',
      reader: 'postgres://127.0.0.1:55432/reader',
      import: 'postgres://127.0.0.1:55432/import',
    };
    expect(e2eHyperdriveEnv(urls)).toEqual({
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE: urls.app,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_PAT: urls.pat,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_REPLICA: urls.reader,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE_IMPORT: urls.import,
    });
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
