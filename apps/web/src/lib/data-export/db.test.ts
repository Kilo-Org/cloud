import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  dataExportClientConfig,
  MAX_POOL_CONNECTIONS,
  parseDataExportDatabaseUrl,
  QUERY_TIMEOUT_MS,
} from './db';
import type { DataExportDb } from './db';

jest.mock('@vercel/functions', () => ({
  ...jest.requireActual<Record<string, unknown>>('@vercel/functions'),
  attachDatabasePool: jest.fn(),
}));

/** The exported reader surface these tests load freshly, without a runtime import of the module. */
type DataExportModule = {
  isDataExportDbConfigured(): Promise<boolean>;
  getDataExportDb(): Promise<DataExportDb>;
};

const VALID_EXPORT_URL = 'postgresql://user:password@127.0.0.1:5432/data_export';

// Assigning undefined to process.env stores the truthy string 'undefined', which would leak into
// every other test file sharing this Jest worker and give their drizzle pools a bogus PEM CA.
// Delete the key instead.
function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

const originalVercel = process.env.VERCEL;
const originalNextPhase = process.env.NEXT_PHASE;
const originalExportUrl = process.env.DATA_EXPORT_POSTGRES_URL;
const originalNodeEnv = process.env.NODE_ENV;
const originalUseProductionDb = process.env.USE_PRODUCTION_DB;
const originalCa = process.env.DATABASE_CA;
const originalExportCa = process.env.DATA_EXPORT_DATABASE_CA;

function setNodeEnv(value: string): void {
  Object.defineProperty(process.env, 'NODE_ENV', {
    value,
    writable: true,
    configurable: true,
  });
}

afterEach(() => {
  restoreEnv('VERCEL', originalVercel);
  restoreEnv('NEXT_PHASE', originalNextPhase);
  restoreEnv('DATA_EXPORT_POSTGRES_URL', originalExportUrl);
  restoreEnv('NODE_ENV', originalNodeEnv);
  restoreEnv('USE_PRODUCTION_DB', originalUseProductionDb);
  restoreEnv('DATABASE_CA', originalCa);
  restoreEnv('DATA_EXPORT_DATABASE_CA', originalExportCa);
  globalThis.__kilocodeServerSecretRead = undefined;
});

/**
 * Loads a fresh copy of the module, so its load-time environment/STS decision runs again. A static
 * import would reuse the registry this file already loaded, whose decision was already made.
 */
async function loadDataExportModule(): Promise<DataExportModule> {
  let loaded: DataExportModule | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = await import('./db');
  });
  if (loaded === undefined) throw new Error('the data export module did not load');
  return loaded;
}

describe('parseDataExportDatabaseUrl', () => {
  it('accepts a postgres URL', () => {
    expect(parseDataExportDatabaseUrl('postgresql://u:p@localhost:5432/data_export')).toEqual({
      ok: true,
      url: 'postgresql://u:p@localhost:5432/data_export',
    });
  });

  it('reports an unset variable separately from a malformed one', () => {
    expect(parseDataExportDatabaseUrl(undefined)).toEqual({ ok: false, reason: 'unset' });
    expect(parseDataExportDatabaseUrl('')).toEqual({ ok: false, reason: 'unset' });
  });

  it.each([
    ['missing port', 'postgresql://u:p@localhost/data_export'],
    ['wrong scheme', 'https://u:p@localhost:5432/data_export'],
    ['not a URL', 'localhost:5432'],
  ])('rejects %s', (_label, value) => {
    expect(parseDataExportDatabaseUrl(value)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('dataExportClientConfig', () => {
  function resolveSslConfig(host: string) {
    return dataExportClientConfig(`postgresql://${host}:5432/data_export`).ssl;
  }
  const originalCa = process.env.DATABASE_CA;
  const originalExportCa = process.env.DATA_EXPORT_DATABASE_CA;

  afterEach(() => {
    restoreEnv('DATABASE_CA', originalCa);
    restoreEnv('DATA_EXPORT_DATABASE_CA', originalExportCa);
  });

  it('disables TLS only for local hosts', () => {
    expect(resolveSslConfig('localhost')).toBe(false);
    expect(resolveSslConfig('127.0.0.1')).toBe(false);
  });

  it('treats a bracketed IPv6 loopback as local', () => {
    expect(resolveSslConfig('[::1]')).toBe(false);
  });

  it('requires TLS for remote hosts even with no CA configured', () => {
    delete process.env.DATABASE_CA;
    delete process.env.DATA_EXPORT_DATABASE_CA;

    // The failure mode that matters: a missing CA must not silently downgrade a
    // remote connection to plaintext.
    expect(resolveSslConfig('aws-0-eu-central-1.pooler.supabase.com')).toEqual({
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
    });
  });

  it('prefers an export specific CA over the primary CA', () => {
    process.env.DATABASE_CA = 'primary-ca';
    process.env.DATA_EXPORT_DATABASE_CA = 'export-ca';

    expect(resolveSslConfig('db.example.supabase.co')).toEqual({
      ca: 'export-ca',
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      servername: 'db.example.supabase.co',
    });
  });

  it('expands escaped newlines in a PEM CA', () => {
    delete process.env.DATA_EXPORT_DATABASE_CA;
    process.env.DATABASE_CA = '-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----';

    const ssl = resolveSslConfig('db.example.supabase.co');
    expect(ssl).toMatchObject({
      ca: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----',
    });
  });
});

describe('pool sizing', () => {
  it('sets its own query timeout independent of interactive query settings', () => {
    expect(QUERY_TIMEOUT_MS).toBe(60_000);
  });

  it('keeps the pool small so it does not contend with the primary', () => {
    expect(MAX_POOL_CONNECTIONS).toBe(3);
  });
});

describe('when the app reads secrets from STS', () => {
  async function loadWithSts(read: ServerSecretRead): Promise<DataExportModule> {
    process.env.VERCEL = '1';
    installServerSecretRead(read);
    return loadDataExportModule();
  }

  it('reads the secret on first use', async () => {
    // A usable environment value must not be used: a deployed runtime never falls back to it.
    process.env.DATA_EXPORT_POSTGRES_URL = VALID_EXPORT_URL;
    const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => '');

    const db = await loadWithSts(read);

    await expect(db.isDataExportDbConfigured()).resolves.toBe(false);
    await expect(db.getDataExportDb()).rejects.toThrow('DATA_EXPORT_POSTGRES_URL not configured');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('DATA_EXPORT_POSTGRES_URL', VALID_EXPORT_URL);
  });

  it('propagates an STS read failure without failing startup and retries it', async () => {
    let calls = 0;
    const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => {
      calls += 1;
      if (calls === 1) throw new Error('STS is unavailable');
      return '';
    });

    // Loading must not throw: a failed read belongs to this optional feature, not to startup.
    const db = await loadWithSts(read);

    await expect(db.isDataExportDbConfigured()).rejects.toThrow('STS is unavailable');
    await expect(db.isDataExportDbConfigured()).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('never guesses the source before request instrumentation installs the reader', async () => {
    process.env.VERCEL = '1';
    process.env.DATA_EXPORT_POSTGRES_URL = VALID_EXPORT_URL;
    const db = await loadDataExportModule();

    await expect(db.isDataExportDbConfigured()).rejects.toThrow(
      'The server secret read is not installed'
    );
    installServerSecretRead(async () => '');
    await expect(db.isDataExportDbConfigured()).resolves.toBe(false);
  });

  it('disables the feature and reports a malformed STS value once', async () => {
    const report = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => 'not-a-url');
      const db = await loadWithSts(read);

      await expect(db.isDataExportDbConfigured()).resolves.toBe(false);
      await expect(db.getDataExportDb()).rejects.toThrow(
        'DATA_EXPORT_POSTGRES_URL is set but is not a valid postgres:// URL.'
      );
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      report.mockRestore();
    }
  });

  it('does not validate the environment value when the process reads STS', async () => {
    process.env.DATA_EXPORT_POSTGRES_URL = 'not-a-url';
    const report = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await loadWithSts(jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => ''));
      expect(report).not.toHaveBeenCalled();
    } finally {
      report.mockRestore();
    }
  });

  it('reads the URL once between concurrent first uses', async () => {
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let reads = 0;
    const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => {
      reads += 1;
      await gate;
      // Unset, so the shared creation rejects before any pool exists and no database is opened.
      return '';
    });
    const db = await loadWithSts(read);

    const first = expect(db.getDataExportDb()).rejects.toThrow(
      'DATA_EXPORT_POSTGRES_URL not configured'
    );
    const second = expect(db.getDataExportDb()).rejects.toThrow(
      'DATA_EXPORT_POSTGRES_URL not configured'
    );
    // Both calls are now waiting on the one read this test holds open.
    expect(reads).toBe(1);
    resolve();

    await Promise.all([first, second]);
    expect(reads).toBe(1);
  });

  it('waits for an in-flight initialization and closes its pool', async () => {
    const credential = Promise.withResolvers<string>();
    process.env.VERCEL = '1';
    installServerSecretRead(() => credential.promise);

    // The isolated module must capture the deployment label afresh and use the pool prototype we
    // spy on.
    await jest.isolateModulesAsync(async () => {
      const { pg } = await import('@kilocode/db/client');
      const end = jest.spyOn(pg.Pool.prototype, 'end');
      try {
        const { getDataExportDb, closeDataExportDbConnection } = await import('./db');
        const firstUse = getDataExportDb();
        let closed = false;
        const close = closeDataExportDbConnection().then(() => {
          closed = true;
        });
        await Promise.resolve();
        expect(closed).toBe(false);
        expect(end).not.toHaveBeenCalled();

        credential.resolve(VALID_EXPORT_URL);
        await Promise.all([firstUse, close]);
        expect(end).toHaveBeenCalledTimes(1);
      } finally {
        end.mockRestore();
      }
    });
  });
});

describe('when the process reads its environment', () => {
  async function loadFromEnvironment(): Promise<DataExportModule> {
    delete process.env.VERCEL;
    globalThis.__kilocodeServerSecretRead = undefined;
    return loadDataExportModule();
  }

  it('keeps the environment URL validated at module load', async () => {
    process.env.DATA_EXPORT_POSTGRES_URL = VALID_EXPORT_URL;

    const db = await loadFromEnvironment();
    process.env.DATA_EXPORT_POSTGRES_URL = 'not-a-url';

    await expect(db.isDataExportDbConfigured()).resolves.toBe(true);
  });

  it('uses the environment URL during a Vercel build, when no reader is installed', async () => {
    process.env.VERCEL = '1';
    process.env.NEXT_PHASE = 'phase-production-build';
    process.env.DATA_EXPORT_POSTGRES_URL = VALID_EXPORT_URL;
    globalThis.__kilocodeServerSecretRead = undefined;

    const db = await loadDataExportModule();

    await expect(db.isDataExportDbConfigured()).resolves.toBe(true);
  });

  it('reports a malformed environment value at load', async () => {
    process.env.DATA_EXPORT_POSTGRES_URL = 'not-a-url';
    const report = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const db = await loadFromEnvironment();
      expect(report).toHaveBeenCalledTimes(1);
      await expect(db.isDataExportDbConfigured()).resolves.toBe(false);
    } finally {
      report.mockRestore();
    }
  });

  it('disables the feature when the environment value is unset', async () => {
    delete process.env.DATA_EXPORT_POSTGRES_URL;

    const db = await loadFromEnvironment();

    await expect(db.isDataExportDbConfigured()).resolves.toBe(false);
    await expect(db.getDataExportDb()).rejects.toThrow('DATA_EXPORT_POSTGRES_URL not configured');
  });

  describe('remote production pool creation', () => {
    const REMOTE_EXPORT_URL = 'postgresql://export.example.com:5432/data_export';

    /**
     * Builds a pool without opening a connection: `pg.Pool` connects lazily, and the only
     * listener attached during creation is captured from its prototype. The pool is closed
     * before isolation ends so no socket or timer outlives the test.
     */
    async function createdPoolSsl(url: string): Promise<unknown> {
      process.env.DATA_EXPORT_POSTGRES_URL = url;
      delete process.env.VERCEL;
      delete process.env.NEXT_PHASE;
      globalThis.__kilocodeServerSecretRead = undefined;

      let ssl: unknown;
      await jest.isolateModulesAsync(async () => {
        const { pg } = await import('@kilocode/db/client');
        const poolOn = jest.spyOn(pg.Pool.prototype, 'on');
        try {
          const { getDataExportDb, closeDataExportDbConnection } = await import('./db');
          await getDataExportDb();
          expect(poolOn).toHaveBeenCalledTimes(1);
          const pool = poolOn.mock.instances[0] as { options: { ssl?: unknown } };
          ssl = pool.options.ssl;
          await closeDataExportDbConnection();
        } finally {
          poolOn.mockRestore();
        }
      });
      return ssl;
    }

    beforeEach(() => {
      delete process.env.DATABASE_CA;
      delete process.env.DATA_EXPORT_DATABASE_CA;
      delete process.env.USE_PRODUCTION_DB;
      setNodeEnv('production');
    });

    it.each(['', '?sslmode=disable', '?sslmode=require'])(
      'creates a verified TLS pool for a remote URL with %s',
      async query => {
        await expect(createdPoolSsl(`${REMOTE_EXPORT_URL}${query}`)).resolves.toEqual({
          minVersion: 'TLSv1.3',
          rejectUnauthorized: true,
        });
      }
    );

    it('prefers the export CA over the primary CA', async () => {
      process.env.DATABASE_CA = 'primary-ca';
      process.env.DATA_EXPORT_DATABASE_CA = 'export-ca';

      await expect(createdPoolSsl(`${REMOTE_EXPORT_URL}?sslmode=disable`)).resolves.toEqual({
        ca: 'export-ca',
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        servername: 'export.example.com',
      });
    });

    it('falls back to the primary CA when no export CA is configured', async () => {
      process.env.DATABASE_CA = 'primary-ca';

      await expect(createdPoolSsl(REMOTE_EXPORT_URL)).resolves.toEqual({
        ca: 'primary-ca',
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
        servername: 'export.example.com',
      });
    });

    it('keeps plaintext for localhost', async () => {
      await expect(
        createdPoolSsl('postgresql://localhost:5432/data_export?sslmode=require')
      ).resolves.toBe(false);
    });

    it('enforces verified TLS when a test runtime selects the production database', async () => {
      setNodeEnv('test');
      process.env.USE_PRODUCTION_DB = 'true';

      await expect(createdPoolSsl(`${REMOTE_EXPORT_URL}?sslmode=require`)).resolves.toEqual({
        minVersion: 'TLSv1.3',
        rejectUnauthorized: true,
      });
    });
  });
});
