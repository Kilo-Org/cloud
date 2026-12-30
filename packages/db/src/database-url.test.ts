import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import {
  computeDatabaseUrl,
  DatabaseTlsPolicyError,
  getDatabaseClientConfig,
  MissingDatabaseConfigError,
  postgresConnectionTarget,
  selectedPostgresUrlVariable,
} from './database-url';

const originalCa = process.env.DATABASE_CA;
const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  JEST_WORKER_ID: process.env.JEST_WORKER_ID,
  POSTGRES_URL: process.env.POSTGRES_URL,
  POSTGRES_URL_PRODUCTION: process.env.POSTGRES_URL_PRODUCTION,
  USE_PRODUCTION_DB: process.env.USE_PRODUCTION_DB,
};

function withEnv(name: string, value: string | undefined): void {
  // Next augments several process.env keys as readonly, so assignment through
  // Reflect keeps the restore path type-safe.
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
  } else {
    Reflect.set(process.env, name, value);
  }
}

afterEach(() => {
  if (originalCa === undefined) {
    delete process.env.DATABASE_CA;
  } else {
    process.env.DATABASE_CA = originalCa;
  }
  withEnv('NODE_ENV', originalEnv.NODE_ENV);
  withEnv('JEST_WORKER_ID', originalEnv.JEST_WORKER_ID);
  withEnv('POSTGRES_URL', originalEnv.POSTGRES_URL);
  withEnv('POSTGRES_URL_PRODUCTION', originalEnv.POSTGRES_URL_PRODUCTION);
  withEnv('USE_PRODUCTION_DB', originalEnv.USE_PRODUCTION_DB);
});

describe('computeDatabaseUrl', () => {
  beforeEach(() => {
    withEnv('NODE_ENV', 'development');
    withEnv('USE_PRODUCTION_DB', undefined);
    withEnv('POSTGRES_URL_PRODUCTION', undefined);
  });

  it('appends the jest worker id to the database name, not the query string', () => {
    withEnv('NODE_ENV', 'test');
    withEnv('JEST_WORKER_ID', '3');
    withEnv('POSTGRES_URL', 'postgres://user:secret@db.example.com:5432/mydb?sslmode=require');

    expect(computeDatabaseUrl()).toBe(
      'postgres://user:secret@db.example.com:5432/mydb-3?sslmode=require'
    );
  });

  it('returns the configured URL untouched outside test runs', () => {
    withEnv('NODE_ENV', 'development');
    withEnv('POSTGRES_URL', 'postgres://user:secret@db.example.com:5432/mydb?sslmode=require');

    expect(computeDatabaseUrl()).toBe(
      'postgres://user:secret@db.example.com:5432/mydb?sslmode=require'
    );
  });

  it('uses POSTGRES_URL_PRODUCTION and ignores POSTGRES_URL in production mode', () => {
    withEnv('USE_PRODUCTION_DB', 'true');
    withEnv('POSTGRES_URL', 'postgres://dev:secret@db.example.com:5432/dev');
    withEnv('POSTGRES_URL_PRODUCTION', 'postgres://prod:secret@prod.example.com:5432/prod');

    expect(computeDatabaseUrl()).toBe('postgres://prod:secret@prod.example.com:5432/prod');
  });

  it('names POSTGRES_URL when the default mode has no URL', () => {
    withEnv('POSTGRES_URL', undefined);

    expect(() => computeDatabaseUrl()).toThrow('POSTGRES_URL not configured');
    try {
      computeDatabaseUrl();
    } catch (error) {
      expect(error).toBeInstanceOf(MissingDatabaseConfigError);
      expect((error as MissingDatabaseConfigError).variable).toBe('POSTGRES_URL');
    }
  });

  it('names POSTGRES_URL_PRODUCTION when production mode has no URL', () => {
    withEnv('USE_PRODUCTION_DB', 'true');
    withEnv('POSTGRES_URL', 'postgres://dev:secret@db.example.com:5432/dev');
    withEnv('POSTGRES_URL_PRODUCTION', undefined);

    expect(() => computeDatabaseUrl()).toThrow('POSTGRES_URL_PRODUCTION not configured');
    try {
      computeDatabaseUrl();
    } catch (error) {
      expect(error).toBeInstanceOf(MissingDatabaseConfigError);
      expect((error as MissingDatabaseConfigError).variable).toBe('POSTGRES_URL_PRODUCTION');
    }
  });

  it('uses a resolved URL instead of the environment and still applies the worker suffix', () => {
    withEnv('NODE_ENV', 'test');
    withEnv('JEST_WORKER_ID', '2');
    withEnv('POSTGRES_URL', 'postgres://env:secret@env.example.com:5432/envdb');

    expect(computeDatabaseUrl('postgres://sts:secret@sts.example.com:5432/stsdb')).toBe(
      'postgres://sts:secret@sts.example.com:5432/stsdb-2'
    );
  });

  it('names the selected variable when a resolved URL is empty', () => {
    withEnv('USE_PRODUCTION_DB', 'true');

    expect(() => computeDatabaseUrl('')).toThrow('POSTGRES_URL_PRODUCTION not configured');
  });
});

describe('selectedPostgresUrlVariable', () => {
  it('selects POSTGRES_URL by default and POSTGRES_URL_PRODUCTION in production mode', () => {
    withEnv('USE_PRODUCTION_DB', undefined);
    expect(selectedPostgresUrlVariable()).toBe('POSTGRES_URL');

    withEnv('USE_PRODUCTION_DB', 'true');
    expect(selectedPostgresUrlVariable()).toBe('POSTGRES_URL_PRODUCTION');
  });
});

describe('getDatabaseClientConfig', () => {
  beforeEach(() => {
    withEnv('USE_PRODUCTION_DB', undefined);
  });

  describe('ssl derivation without DATABASE_CA', () => {
    beforeEach(() => {
      delete process.env.DATABASE_CA;
    });

    it('keeps TLS off when the URL carries no sslmode', () => {
      const config = getDatabaseClientConfig('postgres://user:secret@db.example.com:5432/mydb');

      expect(config.ssl).toBe(false);
    });

    it('encrypts without a certificate check for sslmode=require', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=require'
      );

      expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: false });
    });

    it('encrypts without a certificate check for sslmode=prefer', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=prefer'
      );

      expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: false });
    });

    it('accepts sslmode=no-verify as an encrypted mode', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=no-verify'
      );

      expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: false });
    });

    it('verifies the certificate against the system trust store for sslmode=verify-full', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=verify-full'
      );

      expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: true });
    });

    it('verifies the certificate for sslmode=verify-ca', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=verify-ca'
      );

      expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: true });
    });

    it('keeps TLS off for sslmode=disable', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=disable'
      );

      expect(config.ssl).toBe(false);
    });

    it('keeps TLS off for sslmode=allow because pg cannot negotiate an upgrade', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=allow'
      );

      expect(config.ssl).toBe(false);
    });

    it('accepts only the documented mode values', () => {
      expect(() =>
        getDatabaseClientConfig(
          'postgres://user:secret@db.example.com:5432/mydb?sslmode=constructor'
        )
      ).toThrow(/Unsupported sslmode/);
    });

    it('matches sslmode values case-insensitively and trims whitespace', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=REQUIRE'
      );

      expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: false });
    });

    it('rejects an unrecognized sslmode value', () => {
      expect(() =>
        getDatabaseClientConfig(
          'postgres://user:secret@db.example.com:5432/mydb?sslmode=re escalat'
        )
      ).toThrow(/Unsupported sslmode/);
    });

    it('preserves credentials and host parts alongside the ssl decision', () => {
      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=require'
      );

      expect(config).toMatchObject({
        user: 'user',
        password: 'secret',
        host: 'db.example.com',
        port: 5432,
        database: 'mydb',
      });
    });
  });

  describe('remote production connections', () => {
    beforeEach(() => {
      withEnv('NODE_ENV', 'production');
      delete process.env.DATABASE_CA;
    });

    it.each(['', 'disable', 'allow', 'no-verify', 'prefer', 'require'])(
      'rejects unverified connections with sslmode=%s',
      mode => {
        const query = mode ? `?sslmode=${mode}` : '';
        expect(() => getDatabaseClientConfig(`postgres://localhost.example/db${query}`)).toThrow(
          /verified TLS/
        );
      }
    );

    it('requires verified TLS when development selects the production database', () => {
      withEnv('NODE_ENV', 'development');
      withEnv('USE_PRODUCTION_DB', 'true');
      withEnv('POSTGRES_URL_PRODUCTION', 'postgres://remote/db?sslmode=require');

      expect(() => getDatabaseClientConfig(computeDatabaseUrl())).toThrow(DatabaseTlsPolicyError);
      expect(getDatabaseClientConfig('postgres://remote/db?sslmode=verify-full').ssl).toEqual({
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
      });
    });

    it.each(['localhost', '127.0.0.1', '[::1]'])('allows plaintext on %s', host => {
      expect(getDatabaseClientConfig(`postgres://${host}/db`).ssl).toBe(false);
    });

    it('uses verified TLS with system trust or a configured CA', () => {
      expect(getDatabaseClientConfig('postgres://remote/db?sslmode=verify-full').ssl).toEqual({
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
      });
      process.env.DATABASE_CA = 'primary-ca';
      expect(getDatabaseClientConfig('postgres://remote/db?sslmode=disable').ssl).toEqual({
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        ca: 'primary-ca',
        servername: 'remote',
      });
    });
  });

  describe('with percent-encoded credentials', () => {
    beforeEach(() => {
      delete process.env.DATABASE_CA;
    });

    it('decodes escaped characters in the user, password and database name', () => {
      const config = getDatabaseClientConfig(
        'postgres://us%40er:p%40ss@db.example.com:5432/db%2Fname?sslmode=require'
      );

      expect(config).toMatchObject({
        user: 'us@er',
        password: 'p@ss',
        host: 'db.example.com',
        port: 5432,
        database: 'db/name',
      });
    });

    it('decodes escaped characters in the host', () => {
      const config = getDatabaseClientConfig(
        'postgres://us%40er:p%40ss@db%2Eexample.com:5432/db%2Fname?sslmode=require'
      );

      expect(config).toMatchObject({
        user: 'us@er',
        password: 'p@ss',
        host: 'db.example.com',
        port: 5432,
        database: 'db/name',
      });
    });

    it('rejects a malformed escape instead of passing it through', () => {
      expect(() =>
        getDatabaseClientConfig('postgres://us%40er:p%zz@db.example.com:5432/mydb')
      ).toThrow(URIError);
    });
  });

  describe('with DATABASE_CA set', () => {
    const pem = '-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----';

    it('prefers the configured CA over any URL sslmode', () => {
      process.env.DATABASE_CA = pem;

      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=require'
      );

      expect(config.ssl).toEqual({
        ca: pem.replace(/\\n/g, '\n'),
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        servername: 'db.example.com',
      });
    });

    it('prefers the configured CA even when the URL disables TLS', () => {
      process.env.DATABASE_CA = pem;

      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=disable'
      );

      expect(config.ssl).toMatchObject({ rejectUnauthorized: true });
    });

    it('uses the decoded host as the TLS servername', () => {
      process.env.DATABASE_CA = pem;

      const config = getDatabaseClientConfig('postgres://user:secret@db%2Eexample.com:5432/mydb');

      expect(config.ssl).toMatchObject({ servername: 'db.example.com' });
    });

    it('expands escaped newlines in the CA', () => {
      process.env.DATABASE_CA = pem;

      const config = getDatabaseClientConfig('postgres://user:secret@db.example.com:5432/mydb');

      expect(config.ssl).toMatchObject({ ca: pem.replace(/\\n/g, '\n') });
    });

    it('suppresses the configured CA when sslOverride is false', () => {
      process.env.DATABASE_CA = pem;

      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=require',
        false
      );

      expect(config.ssl).toBe(false);
    });

    it('allows plaintext on local hosts in production when sslOverride is false', () => {
      process.env.DATABASE_CA = pem;
      withEnv('NODE_ENV', 'production');

      for (const host of ['localhost', '127.0.0.1', '[::1]']) {
        const config = getDatabaseClientConfig(`postgres://${host}/db?sslmode=require`, false);
        expect(config.ssl).toBe(false);
      }
    });

    it('throws instead of inheriting a configured CA on remote production hosts', () => {
      process.env.DATABASE_CA = pem;
      withEnv('NODE_ENV', 'production');

      expect(() =>
        getDatabaseClientConfig('postgres://db.example.com/db?sslmode=require', false)
      ).toThrow(DatabaseTlsPolicyError);
    });

    it('passes the local-host flag to a callback sslOverride and honors false', () => {
      process.env.DATABASE_CA = pem;
      const seen: boolean[] = [];
      const override = (local: boolean) => {
        seen.push(local);
        return false as const;
      };

      expect(getDatabaseClientConfig('postgres://localhost/db', override).ssl).toBe(false);
      expect(getDatabaseClientConfig('postgres://db.example.com/db', override).ssl).toBe(false);
      expect(seen).toEqual([true, false]);
    });

    it('throws for remote production hosts when a callback override returns false', () => {
      process.env.DATABASE_CA = pem;
      withEnv('NODE_ENV', 'production');

      expect(() =>
        getDatabaseClientConfig('postgres://db.example.com/db?sslmode=require', () => false)
      ).toThrow(DatabaseTlsPolicyError);
    });

    it.each([
      ['callback {}', () => ({})],
      ['callback { ca: undefined }', () => ({ ca: undefined })],
      ["callback { ca: '' }", () => ({ ca: '' })],
      ["direct { ca: '' }", { ca: '' }],
    ] as const)(
      'uses system-trust TLS without the configured CA for CA-less override %s',
      (_label, override) => {
        process.env.DATABASE_CA = pem;
        withEnv('NODE_ENV', 'production');

        const config = getDatabaseClientConfig(
          'postgres://db.example.com:5432/mydb?sslmode=disable',
          override
        );

        expect(config.ssl).toEqual({ minVersion: 'TLSv1.3', rejectUnauthorized: true });
        expect(config.ssl).not.toHaveProperty('ca');
        expect(config.ssl).not.toHaveProperty('servername');
      }
    );

    it('replaces the configured CA with an explicit direct CA override', () => {
      process.env.DATABASE_CA = pem;
      const explicitCa = 'override-ca\\nline';

      const config = getDatabaseClientConfig(
        'postgres://user:secret@db%2Eexample.com:5432/mydb?sslmode=disable',
        { ca: explicitCa }
      );

      expect(config.ssl).toEqual({
        ca: 'override-ca\nline',
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        servername: 'db.example.com',
      });
    });

    it('replaces the configured CA with an explicit callback CA override', () => {
      process.env.DATABASE_CA = pem;
      const explicitCa = 'callback-ca\\nline';

      const config = getDatabaseClientConfig(
        'postgres://user:secret@db.example.com:5432/mydb?sslmode=disable',
        () => ({ ca: explicitCa })
      );

      expect(config.ssl).toEqual({
        ca: 'callback-ca\nline',
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        servername: 'db.example.com',
      });
    });
  });
});

describe('postgresConnectionTarget', () => {
  it('fills in the default port when the URL omits one', () => {
    expect(postgresConnectionTarget('postgres://user:secret@localhost/mydb')).toEqual({
      host: 'localhost',
      port: 5432,
      database: 'mydb',
      user: 'user',
    });
  });

  it('keeps an explicit port', () => {
    expect(postgresConnectionTarget('postgres://user:secret@localhost:6543/mydb').port).toBe(6543);
  });

  it('decodes an escaped host and lowercases it', () => {
    expect(postgresConnectionTarget('postgres://user:secret@db%2Eexample.com:5432/mydb').host).toBe(
      'db.example.com'
    );
  });

  it('lowercases an uppercase host', () => {
    expect(postgresConnectionTarget('postgres://user:secret@LOCALHOST:5432/mydb').host).toBe(
      'localhost'
    );
  });

  it('decodes an escaped database name', () => {
    expect(
      postgresConnectionTarget('postgres://user:secret@localhost:5432/%70ostgres').database
    ).toBe('postgres');
  });

  it('names the user database when the URL has no path', () => {
    expect(postgresConnectionTarget('postgres://alice:p@localhost:5432/').database).toBe('alice');
  });

  it('keeps a trailing slash as part of the database name', () => {
    expect(postgresConnectionTarget('postgres://alice:p@localhost:5432/postgres/').database).toBe(
      'postgres/'
    );
  });

  it('ignores the host and port query parameters that pg never reads here', () => {
    expect(
      postgresConnectionTarget('postgres://user:secret@localhost:5432/mydb?host=other&port=1')
    ).toEqual({ host: 'localhost', port: 5432, database: 'mydb', user: 'user' });
  });

  it('reports the same target for a URL as for the equivalent string', () => {
    expect(postgresConnectionTarget(new URL('postgres://user:secret@localhost:6543/mydb'))).toEqual(
      postgresConnectionTarget('postgres://user:secret@localhost:6543/mydb')
    );
  });

  it('decodes an escaped host and database name from a URL argument', () => {
    expect(
      postgresConnectionTarget(new URL('postgres://us%40er:p%40ss@db%2Eexample.com:5432/db%2Fname'))
    ).toEqual({ host: 'db.example.com', port: 5432, database: 'db/name', user: 'us@er' });
  });

  it('fills in the default port when a URL argument omits one', () => {
    expect(postgresConnectionTarget(new URL('postgres://user:secret@localhost/mydb'))).toEqual({
      host: 'localhost',
      port: 5432,
      database: 'mydb',
      user: 'user',
    });
  });

  it('names the user database when a URL argument has an empty path', () => {
    expect(postgresConnectionTarget(new URL('postgres://alice:p@localhost:5432/')).database).toBe(
      'alice'
    );
  });
});
