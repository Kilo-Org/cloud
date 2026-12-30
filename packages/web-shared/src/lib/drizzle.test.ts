import {
  checkoutLockPool,
  seatUpdateLockPool,
  cleanupDbForTest,
  pool,
  db,
  createReadDb,
  isUSRegion,
  markDbTouched,
  replicaAffinityKey,
  requireIntegerEnv,
  resetDbTouched,
  selectReplicaIndex,
  selectReplicaUrls,
  shouldExitOnPoolError,
  sql,
  wasDbTouched,
  type CleanupVacuumAttempt,
} from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import type { Client as PgClient, Pool as PgPool, PoolClient } from 'pg';
import { MissingDatabaseConfigError } from '@kilocode/db';
import { exa_usage_log, http_ip, http_user_agent } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';

/** Ends a pinned reader, destroying the client when the rollback itself fails. */
async function endPinnedReader(reader: PoolClient, ended: boolean): Promise<'ended' | 'destroyed'> {
  if (ended) return 'ended';
  try {
    await reader.query('ROLLBACK');
    return 'ended';
  } catch (error) {
    // Never return an open or aborted transaction to the pool.
    reader.release(error as Error);
    return 'destroyed';
  }
}

describe('drizzle', () => {
  describe('pool', () => {
    it('should have application_name set', async () => {
      const client = await pool.connect();
      const res = await client.query("SELECT current_setting('application_name')");
      expect(res.rows[0].current_setting).toBe('kilocode-web');
      client.release();
    });

    it('uses a dedicated checkout-lock pool with its own application name', async () => {
      expect(checkoutLockPool).not.toBe(pool);
      expect(checkoutLockPool.options.application_name).toBe('kilocode-web-checkout-lock');
      // Bounded auxiliary pool: the primary pool keeps its own connection envelope.
      expect(checkoutLockPool.options.max).toBe(2);
      const client = await checkoutLockPool.connect();
      try {
        const res = await client.query("SELECT current_setting('application_name') AS name");
        expect(res.rows[0]?.name).toBe('kilocode-web-checkout-lock');
      } finally {
        client.release();
      }
    });

    it('uses a dedicated seat-update-lock pool with its own application name', async () => {
      expect(seatUpdateLockPool).not.toBe(pool);
      expect(seatUpdateLockPool).not.toBe(checkoutLockPool);
      expect(seatUpdateLockPool.options.application_name).toBe('kilocode-web-seat-update-lock');
      // Bounded auxiliary pool: the primary pool keeps its own connection envelope.
      expect(seatUpdateLockPool.options.max).toBe(2);
      const client = await seatUpdateLockPool.connect();
      try {
        const res = await client.query("SELECT current_setting('application_name') AS name");
        expect(res.rows[0]?.name).toBe('kilocode-web-seat-update-lock');
      } finally {
        client.release();
      }
    });
  });

  it('should use application name', async () => {
    const res = await db.execute("SELECT current_setting('application_name')");
    expect(res.rows[0].current_setting).toBe('kilocode-web');
  });

  describe('pool error listeners', () => {
    it('attaches a non-exiting error listener in test mode', () => {
      // If no listener is attached, Node treats an 'error' emit as a throw.
      // In test mode, pool.end() during cleanup triggers idle client errors
      // that must not crash the test runner.
      expect(pool.listenerCount('error')).toBeGreaterThan(0);
    });

    it('does not throw on an idle-client error and logs only safe fields', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // On the lazy STS path the proxy builds the real pool on first query.
        await pool.query('SELECT 1');
        const fatal = Object.assign(
          new Error(
            'terminating connection due to conflict with recovery ' +
              ['postgres:', '//', 'user', ':', 'secret', '@db.example/db'].join('')
          ),
          { name: 'error', code: '40001' }
        );
        expect(() => pool.emit('error', fatal)).not.toThrow();
        expect(warn).toHaveBeenCalledWith('Unexpected error on idle database client (primary)', {
          error_name: 'error',
          sqlstate: '40001',
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
        expect(JSON.stringify(warn.mock.calls)).not.toContain('terminating connection');

        const result = await pool.query('SELECT 1 AS ok');
        expect(result.rows[0]).toEqual({ ok: 1 });
      } finally {
        warn.mockRestore();
      }
    });

    it('exits on a primary pool error outside test mode', () => {
      // A dead primary pool means the process cannot serve traffic at all.
      expect(shouldExitOnPoolError('primary', 'production')).toBe(true);
    });

    it('does not exit on a replica pool error outside test mode', () => {
      // Regression guard: exiting here escalated a replica-only outage into 107
      // instance terminations on 2026-08-12 while the primary was healthy.
      // The replica is a read-path optimisation with a primary fallback, so a
      // broken replica must degrade reads rather than kill the process.
      expect(shouldExitOnPoolError('replica', 'production')).toBe(false);
    });

    it('does not exit on a tagged-writer pool error outside test mode', () => {
      // A tagged-pool idle-client error must not terminate an instance whose primary is healthy.
      expect(shouldExitOnPoolError('tagged-writer', 'production')).toBe(false);
    });

    it('does not exit on a checkout-lock pool error outside test mode', () => {
      // A checkout fails per request while the primary pool keeps serving the instance.
      expect(shouldExitOnPoolError('checkout-lock', 'production')).toBe(false);
    });

    it('does not exit on a seat-update-lock pool error outside test mode', () => {
      // A seat update fails per request while the primary pool keeps serving the instance.
      expect(shouldExitOnPoolError('seat-update-lock', 'production')).toBe(false);
    });

    it('never exits in test mode, so pool.end() cleanup cannot kill the runner', () => {
      expect(shouldExitOnPoolError('primary', 'test')).toBe(false);
      expect(shouldExitOnPoolError('replica', 'test')).toBe(false);
      expect(shouldExitOnPoolError('tagged-writer', 'test')).toBe(false);
      expect(shouldExitOnPoolError('checkout-lock', 'test')).toBe(false);
      expect(shouldExitOnPoolError('seat-update-lock', 'test')).toBe(false);
    });
  });

  describe('replica selection', () => {
    const primaryUrl = 'postgres://primary';

    it('treats only documented function regions as US, never an edge region', () => {
      // AGENTS.md "Vercel Function Regions" is the region list: functions run in
      // `fra1` and `sfo1`, and any other region is a proxy or edge hop. An edge
      // region must never route a Frankfurt function to the US replica.
      expect(isUSRegion('sfo1')).toBe(true);
      expect(isUSRegion('fra1')).toBe(false);
      expect(isUSRegion('iad1')).toBe(false);
      expect(isUSRegion('pdx1')).toBe(false);
      expect(isUSRegion('cle1')).toBe(false);
      // An empty region must not reach the prefix check. Pass it explicitly, because
      // `undefined` (or no argument) selects the module's ambient VERCEL_REGION default.
      expect(isUSRegion('')).toBe(false);
    });

    it('uses the primary in local development even when replicas are configured', () => {
      expect(
        selectReplicaUrls({
          primaryUrl,
          nodeEnv: 'development',
          vercelRegion: undefined,
          usReplicaUrl: 'postgres://us-replica',
          euReplicaUrls: ['postgres://eu-replica'],
        })
      ).toEqual([primaryUrl]);
    });

    it('preserves EU replica selection for regionless non-development processes', () => {
      expect(
        selectReplicaUrls({
          primaryUrl,
          nodeEnv: 'production',
          vercelRegion: undefined,
          usReplicaUrl: 'postgres://us-replica',
          euReplicaUrls: ['postgres://eu-replica'],
        })
      ).toEqual(['postgres://eu-replica']);
    });

    it('uses the US replica in a US Vercel region', () => {
      expect(
        selectReplicaUrls({
          primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'sfo1',
          usReplicaUrl: 'postgres://us-replica',
          euReplicaUrls: ['postgres://eu-replica'],
        })
      ).toEqual(['postgres://us-replica']);
    });

    it('uses every EU replica in an EU Vercel region', () => {
      expect(
        selectReplicaUrls({
          primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'fra1',
          usReplicaUrl: 'postgres://us-replica',
          euReplicaUrls: ['postgres://eu-1', 'postgres://eu-2'],
        })
      ).toEqual(['postgres://eu-1', 'postgres://eu-2']);
    });

    it('falls back to the primary when the regional replica is unavailable', () => {
      expect(
        selectReplicaUrls({
          primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'sfo1',
          usReplicaUrl: undefined,
          euReplicaUrls: ['postgres://eu-replica'],
        })
      ).toEqual([primaryUrl]);
      expect(
        selectReplicaUrls({
          primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'fra1',
          usReplicaUrl: 'postgres://us-replica',
          euReplicaUrls: [],
        })
      ).toEqual([primaryUrl]);
    });
  });

  describe('readDb startup routing', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function readHostAtStartup(
      vercelRegion: string,
      disabled: string,
      overrides: Record<string, string> = {}
    ) {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_REGION: vercelRegion,
        USE_PRODUCTION_DB: 'false',
        IS_SCRIPT: 'false',
        POSTGRES_URL: 'postgres://primary.example/db',
        POSTGRES_REPLICA_US_URL: 'postgres://us.example/db',
        POSTGRES_REPLICA_EU_URL: 'postgres://eu-1.example/db',
        POSTGRES_REPLICA_EU_URL_2: 'postgres://eu-2.example/db',
        POSTGRES_REPLICAS_DISABLED: disabled,
        ...overrides,
      });
      jest.spyOn(Math, 'random').mockReturnValue(0.75);

      let host: string | undefined;
      await jest.isolateModulesAsync(async () => {
        const { readDb, closeAllDrizzleConnections } =
          await import('@kilocode/web-shared/lib/drizzle');
        host = readDb.$client.options.host;
        await closeAllDrizzleConnections();
      });
      return host;
    }

    it.each([
      ['sfo1', '', 'us.example'],
      ['sfo1', 'us-west', 'primary.example'],
      ['fra1', '', 'eu-2.example'],
      ['fra1', 'eu-central-2', 'eu-1.example'],
    ])('routes %s with disabled list "%s" to %s', async (region, disabled, host) => {
      await expect(readHostAtStartup(region, disabled)).resolves.toBe(host);
    });

    it('warns about unknown names without changing routing', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(readHostAtStartup('sfo1', 'us_west')).resolves.toBe('us.example');

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'POSTGRES_REPLICAS_DISABLED names unknown replicas: ["us_west"]; valid names: us-west, eu-central-1, eu-central-2'
      );
    });

    it('reports the TLS policy when skipping an unverified environment replica', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(
        readHostAtStartup('sfo1', 'eu-central-1,eu-central-2', {
          USE_PRODUCTION_DB: 'true',
          DATABASE_CA: '',
          POSTGRES_URL_PRODUCTION: 'postgres://primary.example/db?sslmode=verify-full',
        })
      ).resolves.toBe('primary.example');

      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^Skipping read replica us-west: .*requires verified TLS/)
      );
    });

    it('skips a replica whose URL does not parse, without logging the URL', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const invalidUrl = 'postgres://user:secret@eu-2.example:notaport/db';

      await expect(
        readHostAtStartup('fra1', '', { POSTGRES_REPLICA_EU_URL_2: invalidUrl })
      ).resolves.toBe('eu-1.example');

      expect(warn).toHaveBeenCalledWith('Skipping read replica eu-central-2: its URL is invalid');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    });
  });

  describe('STS database URLs', () => {
    const DATABASE_SECRET_NAMES = new Set([
      'POSTGRES_URL',
      'POSTGRES_REPLICA_US_URL',
      'POSTGRES_REPLICA_EU_URL',
      'POSTGRES_REPLICA_EU_URL_2',
    ]);

    afterEach(() => {
      globalThis.__kilocodeServerSecretRead = undefined;
      jest.restoreAllMocks();
    });

    function installStsRead(read: (name: string, envValue: string) => Promise<string>): void {
      const fake: ServerSecretRead = Object.assign(read, {
        fromSts: (name: string) => DATABASE_SECRET_NAMES.has(name),
      });
      installServerSecretRead(fake);
    }

    function stsEnv(overrides: Record<string, string> = {}): void {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        NEXT_PHASE: '',
        VERCEL_REGION: 'fra1',
        USE_PRODUCTION_DB: 'false',
        IS_SCRIPT: 'false',
        POSTGRES_URL: 'postgres://env.example/never-used',
        POSTGRES_REPLICAS_DISABLED: '',
        ...overrides,
      });
    }

    it('preserves the TLS policy error for an unverified primary', async () => {
      stsEnv({ NODE_ENV: 'production', DATABASE_CA: '' });
      installStsRead(async () => 'postgres://primary.example/db?sslmode=require');

      await jest.isolateModulesAsync(async () => {
        // The class and the pool must come from the same isolated module registry.
        const { DatabaseTlsPolicyError } = await import('@kilocode/db');
        const { pool, closeAllDrizzleConnections } =
          await import('@kilocode/web-shared/lib/drizzle');
        await expect(pool.query('select 1')).rejects.toBeInstanceOf(DatabaseTlsPolicyError);
        await closeAllDrizzleConnections();
      });
    });

    it.each([
      ['sfo1', 'us-west'],
      ['fra1', 'eu-central-1'],
    ])('distinguishes TLS and malformed URL errors in %s', async (region, name) => {
      stsEnv({
        NODE_ENV: 'production',
        DATABASE_CA: '',
        VERCEL_REGION: region,
        POSTGRES_REPLICAS_DISABLED: 'eu-central-2',
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      installStsRead(async key =>
        key === 'POSTGRES_URL'
          ? 'postgres://primary.example:notaport/db'
          : 'postgres://replica.example/db?sslmode=disable'
      );

      await jest.isolateModulesAsync(async () => {
        // Replica routing captures the region at import time.
        const { readDb, closeAllDrizzleConnections } =
          await import('@kilocode/web-shared/lib/drizzle');
        await expect(readDb.$client.query('select 1')).rejects.toThrow(
          /^The primary database URL is invalid$/
        );
        expect(warn).toHaveBeenCalledWith(
          `Skipping read replica ${name}: Remote production PostgreSQL requires verified TLS: set DATABASE_CA or sslmode=verify-full`
        );
        await closeAllDrizzleConnections();
      });
    });

    it('reads nothing at load, then fails the first use closed when STS fails', async () => {
      stsEnv();
      Object.defineProperty(process.env, 'POSTGRES_URL', {
        get(): never {
          throw new Error('legacy primary database credential was read');
        },
      });
      const failure = new Error('STS denied the bundle request');
      const read = jest.fn(async (): Promise<string> => {
        throw failure;
      });
      installStsRead(read);

      await jest.isolateModulesAsync(async () => {
        const stsDrizzle = await import('@kilocode/web-shared/lib/drizzle');
        expect(read).not.toHaveBeenCalled();
        expect(() => stsDrizzle.primaryDatabaseHost()).toThrow(
          'primaryDatabaseHost() is unavailable when database URLs come from STS'
        );

        // The environment POSTGRES_URL is never a fallback for a failed STS read.
        await expect(stsDrizzle.pool.query('select 1')).rejects.toBe(failure);
        expect(read).toHaveBeenCalledWith('POSTGRES_URL', '');
        await stsDrizzle.closeAllDrizzleConnections();
      });
    });

    it('keeps the environment URLs while the database names are not enrolled', async () => {
      const testDatabaseUrl = process.env.POSTGRES_URL;
      stsEnv({ POSTGRES_URL: testDatabaseUrl ?? '' });
      // A read enrolling none of the database names (the original allowlist): `fromSts` is
      // false for them, so the installed read must not take the pools off the environment.
      const read = jest.fn(async (_name: string, envValue: string) => envValue);
      const fake: ServerSecretRead = Object.assign(read, { fromSts: () => false });
      installServerSecretRead(fake);

      await jest.isolateModulesAsync(async () => {
        const envDrizzle = await import('@kilocode/web-shared/lib/drizzle');
        const primary = await envDrizzle.db.execute(
          "SELECT current_setting('application_name') AS app"
        );
        expect(primary.rows[0]?.app).toBe('kilocode-web');
        expect(envDrizzle.primaryDatabaseHost()).toBe(new URL(testDatabaseUrl ?? '').hostname);
        expect(read).toHaveBeenCalledWith('POSTGRES_URL', testDatabaseUrl);
        await envDrizzle.closeAllDrizzleConnections();
      });
    });

    it('fails the first use closed when no secret read is installed', async () => {
      stsEnv();
      await jest.isolateModulesAsync(async () => {
        globalThis.__kilocodeServerSecretRead = undefined;
        const uninstalledDrizzle = await import('@kilocode/web-shared/lib/drizzle');
        // Enrollment is unknowable without the installed read, so the environment URL must
        // not be used as a guess.
        await expect(uninstalledDrizzle.pool.query('select 1')).rejects.toThrow(
          'The server secret read is not installed, so the database URL source cannot be selected'
        );
        await uninstalledDrizzle.closeAllDrizzleConnections();
      });
    });

    it('imports before the read is installed and still uses STS: a poisoned env URL never applies', async () => {
      const testDatabaseUrl = process.env.POSTGRES_URL;
      stsEnv({ POSTGRES_URL: 'postgres://poisoned.invalid/never-used' });
      const missing = Object.assign(new Error('missing from the bundle'), {
        name: 'SecretUnavailableError',
        reason: 'missing',
      });
      const read = jest.fn(async (name: string): Promise<string> => {
        if (name === 'POSTGRES_URL') return testDatabaseUrl ?? '';
        throw missing;
      });

      await jest.isolateModulesAsync(async () => {
        // Route bundle loads first: no secret read is installed yet when drizzle evaluates,
        // so eager env construction would have taken the poisoned URL at load.
        globalThis.__kilocodeServerSecretRead = undefined;
        const stsDrizzle = await import('@kilocode/web-shared/lib/drizzle');
        expect(read).not.toHaveBeenCalled();

        // `register()` installs the read before the first request, as Next guarantees.
        installStsRead(read);
        const primary = await stsDrizzle.db.execute(
          "SELECT current_setting('application_name') AS app"
        );
        expect(primary.rows[0]?.app).toBe('kilocode-web');

        // A missing enrolled replica rejects even after the primary pool has been opened.
        await expect(stsDrizzle.readDb.execute('SELECT 1')).rejects.toThrow();
        await stsDrizzle.closeAllDrizzleConnections();
      });
    });

    it('collects the database module during a Next build without a database URL', async () => {
      stsEnv({ NEXT_PHASE: 'phase-production-build', POSTGRES_URL: '' });
      await jest.isolateModulesAsync(async () => {
        const { pool } = await import('@kilocode/web-shared/lib/drizzle');
        expect(pool.totalCount).toBe(0);
      });
    });

    it('never reads from STS in a script run; the script URL stays authoritative', async () => {
      stsEnv({
        IS_SCRIPT: 'true',
        POSTGRES_URL: 'postgres://primary.example/db',
        POSTGRES_SCRIPT_URL: 'postgres://script.example/db',
      });
      const read = jest.fn(async (): Promise<string> => 'postgres://sts.example/db');
      installStsRead(read);

      await jest.isolateModulesAsync(async () => {
        const scriptDrizzle = await import('@kilocode/web-shared/lib/drizzle');
        expect(scriptDrizzle.primaryDatabaseHost()).toBe('script.example');
        expect(read).not.toHaveBeenCalled();
        await scriptDrizzle.closeAllDrizzleConnections();
      });
    });
  });

  describe('replica affinity', () => {
    const addresses = Array.from({ length: 200 }, (_, i) => `203.0.${i >> 4}.${i}`);

    it('sends one address to the same replica every time', () => {
      for (const ip of addresses) {
        expect(selectReplicaIndex(ip, 2, 0)).toBe(selectReplicaIndex(ip, 2, 1));
      }
    });

    it('spreads addresses across replicas', () => {
      const onFirst = addresses.filter(ip => selectReplicaIndex(ip, 2, 0) === 0).length;
      expect(onFirst).toBeGreaterThan(60);
      expect(onFirst).toBeLessThan(140);
    });

    it('depends on more than the parity of odd characters', () => {
      // Every address here has the same number of odd digits; plain FNV-1a % 2 puts them all
      // on one replica.
      const sameParity = Array.from({ length: 40 }, (_, i) => `10.0.${2 * i}.${2 * i}`);
      const indexes = new Set(sameParity.map(ip => selectReplicaIndex(ip, 2, 0)));
      expect(indexes.size).toBe(2);
    });

    it('uses the instance fallback without an address', () => {
      expect(selectReplicaIndex(null, 2, 1)).toBe(1);
      expect(selectReplicaIndex(null, 2, 0)).toBe(0);
    });

    it('needs no choice for a single replica', () => {
      expect(selectReplicaIndex('203.0.113.1', 1, 0)).toBe(0);
    });

    it('keys an IPv6 address by its /64 prefix', () => {
      expect(replicaAffinityKey('2001:db8:1:2:aaaa::1')).toBe(
        replicaAffinityKey('2001:db8:1:2:bbbb:cccc:dddd:eeee')
      );
      expect(replicaAffinityKey('2001:db8:1:2::1')).not.toBe(replicaAffinityKey('2001:db8:1:3::1'));
      expect(replicaAffinityKey('203.0.113.1')).toBe('203.0.113.1');
    });

    it('keys an IPv4-mapped address as its IPv4 address in either form', () => {
      expect(replicaAffinityKey('::ffff:192.0.2.1')).toBe('192.0.2.1');
      expect(replicaAffinityKey('::ffff:c000:201')).toBe('192.0.2.1');
      expect(replicaAffinityKey('::FFFF:C000:0201')).toBe('192.0.2.1');
      expect(replicaAffinityKey('0:0:0:0:0:ffff:192.0.2.1')).toBe('192.0.2.1');
      expect(replicaAffinityKey('0:0:0:0:0:FFFF:c000:201')).toBe('192.0.2.1');
      expect(replicaAffinityKey('2001:db8:1:2::192.0.2.1')).toBe(
        replicaAffinityKey('2001:db8:1:2::1')
      );
      expect(replicaAffinityKey('::ffff:c000:202')).not.toBe(replicaAffinityKey('::ffff:c000:201'));
    });
  });

  describe('createReadDb', () => {
    const contextSymbol = Symbol.for('@vercel/request-context');
    const global = globalThis as typeof globalThis & {
      [contextSymbol]?: { get: () => { headers?: Record<string, string> } };
    };
    let headers: Record<string, string> | undefined;

    function fakeDb(name: string) {
      const db = {
        name,
        whoami(this: { name: string }) {
          return this.name;
        },
      };
      return db as unknown as DrizzleDatabase;
    }
    const dbs = [fakeDb('eu-1'), fakeDb('eu-2')];
    const nameOf = (db: DrizzleDatabase) => (db as unknown as { whoami(): string }).whoami();

    beforeEach(() => {
      headers = undefined;
      global[contextSymbol] = { get: () => ({ headers }) };
    });
    afterEach(() => {
      delete global[contextSymbol];
    });

    it('returns the only database unwrapped', () => {
      expect(createReadDb([dbs[0]!])).toBe(dbs[0]);
    });

    it('routes each request to the replica its client address selects', () => {
      const readDb = createReadDb(dbs);
      const first = addressFor(0);
      const second = addressFor(1);
      headers = { 'x-vercel-forwarded-for': `${first}, 10.0.0.1` };
      expect(nameOf(readDb)).toBe('eu-1');
      headers = { 'x-real-ip': second };
      expect(nameOf(readDb)).toBe('eu-2');
      headers = { 'x-vercel-forwarded-for': first };
      expect(nameOf(readDb)).toBe('eu-1');
    });

    it('stays on one replica without a request', () => {
      const readDb = createReadDb(dbs);
      const name = nameOf(readDb);
      for (let i = 0; i < 20; i++) expect(nameOf(readDb)).toBe(name);
    });

    function addressFor(index: number): string {
      const ip = Array.from({ length: 50 }, (_, i) => `198.51.100.${i}`).find(
        candidate => selectReplicaIndex(candidate, 2, -1) === index
      );
      if (!ip) throw new Error(`no address hashes to replica ${index}`);
      return ip;
    }
  });

  describe('lazy database touch tracking', () => {
    afterEach(resetDbTouched);

    it('marks touched only after a real query or connection, and resets', async () => {
      resetDbTouched();
      expect(wasDbTouched()).toBe(false);

      await pool.query('SELECT 1');
      expect(wasDbTouched()).toBe(true);
      resetDbTouched();
      expect(wasDbTouched()).toBe(false);

      await db.execute(sql`SELECT 1`);
      expect(wasDbTouched()).toBe(true);
      resetDbTouched();

      const client = await pool.connect();
      try {
        expect(wasDbTouched()).toBe(true);
      } finally {
        client.release();
      }
      resetDbTouched();

      await db.transaction(async tx => {
        await tx.execute(sql`SELECT 1`);
      });
      expect(wasDbTouched()).toBe(true);
      resetDbTouched();

      markDbTouched();
      expect(wasDbTouched()).toBe(true);
    });

    it('shares touch state across module resets and wraps pg prototypes once', async () => {
      const tracked = Symbol.for('kilocode.test.pgTouchTracked');
      resetDbTouched();
      try {
        await jest.isolateModulesAsync(async () => {
          const pgModule = jest.requireActual<{
            Pool: typeof PgPool;
            Client: typeof PgClient;
          }>('pg');
          jest.doMock('pg', () => pgModule);
          // Dynamic imports re-evaluate the module in a fresh registry.
          await import('@kilocode/web-shared/lib/drizzle');
          const poolPrototype = pgModule.Pool.prototype as unknown as Record<symbol, unknown>;
          const clientPrototype = pgModule.Client.prototype as unknown as Record<symbol, unknown>;
          expect(poolPrototype[tracked]).toBe(true);
          expect(clientPrototype[tracked]).toBe(true);
          const wrappedPoolQuery = pgModule.Pool.prototype.query;
          const wrappedClientQuery = pgModule.Client.prototype.query;

          jest.resetModules();
          // The reset clears the module registry, so a dynamic import loads the second copy.
          const isolated = await import('@kilocode/web-shared/lib/drizzle');
          expect(pgModule.Pool.prototype.query).toBe(wrappedPoolQuery);
          expect(pgModule.Client.prototype.query).toBe(wrappedClientQuery);

          await isolated.pool.query('SELECT 1');
          expect(isolated.wasDbTouched()).toBe(true);
        });
        expect(wasDbTouched()).toBe(true);
      } finally {
        jest.dontMock('pg');
        resetDbTouched();
      }
    });
  });

  describe('cleanupDbForTest', () => {
    // `cleanupDbForTest` restores migration-seeded runtime controls to their seeded value
    // rather than leaving them empty, so the emptiness invariant skips those relations.
    const SEEDED_CONFIG_RELATIONS = ['legacy_device_auth_issuance'];

    async function publicRelations() {
      const { rows } = await db.execute<{ name: string }>(sql`
        SELECT format('%I', c.relname) AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> 'migrations'
          AND NOT (c.relname = ANY(${sql.param(SEEDED_CONFIG_RELATIONS)}::text[]))
        ORDER BY c.relname
      `);
      return rows.map(row => row.name);
    }

    async function nonEmptyRelations() {
      const relations = await publicRelations();
      const { rows } = await db.execute<{ name: string; rows: string }>(
        sql.raw(
          relations
            .map(name => `SELECT '${name}' AS name, count(*) AS rows FROM ONLY ${name}`)
            .join(' UNION ALL ')
        )
      );
      return rows.filter(row => Number(row.rows) > 0);
    }

    async function usedOwnedSequences() {
      const { rows } = await db.execute<{ name: string }>(sql`
        SELECT s.seqrelid::regclass::text AS name
        FROM pg_sequence s
        JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.seqrelid
          AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
        JOIN pg_class t ON t.oid = d.refobjid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND pg_sequence_last_value(s.seqrelid) IS NOT NULL
      `);
      return rows.map(row => row.name);
    }

    /** Every application heap that still has pages. */
    async function zeroPageHeaps() {
      const { rows } = await db.execute<{ name: string }>(sql`
        SELECT c.relname AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname <> 'migrations'
          AND NOT (c.relname = ANY(${sql.param(SEEDED_CONFIG_RELATIONS)}::text[]))
          AND pg_relation_size(c.oid) > 0
      `);
      return rows;
    }

    /** Physical pages of a partitioned table's leaves, which hold every row it stores. */
    async function leafPages(root: string) {
      const { rows } = await db.execute<{ bytes: string }>(sql`
        SELECT coalesce(sum(pg_relation_size(c.oid)), 0)::bigint AS bytes
        FROM pg_class parent
        JOIN pg_namespace n ON n.oid = parent.relnamespace
        JOIN pg_inherits inherited ON inherited.inhparent = parent.oid
        JOIN pg_class c ON c.oid = inherited.inhrelid
        WHERE n.nspname = 'public' AND parent.relname = ${root}
      `);
      return Number(rows[0].bytes);
    }

    beforeEach(cleanupDbForTest);

    it('empties every table and partition, including FK-dependent rows', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Cleanup pin', owner.id, 0);
      await db.insert(exa_usage_log).values({
        kilo_user_id: owner.id,
        organization_id: organization.id,
        path: '/search',
        cost_microdollars: 1,
      });
      const removed = await insertTestUser();
      await db.execute(sql`DELETE FROM kilocode_users WHERE id = ${removed.id}`);
      expect((await nonEmptyRelations()).length).toBeGreaterThanOrEqual(3);

      await cleanupDbForTest();

      expect(await nonEmptyRelations()).toEqual([]);
    });

    it('restarts identity and serial sequences, with or without rows', async () => {
      const first = await db
        .insert(http_user_agent)
        .values([{ http_user_agent: 'a' }, { http_user_agent: 'b' }])
        .returning();
      expect(first.map(row => row.http_user_agent_id)).toEqual([1, 2]);
      await db.execute(sql`SELECT nextval(pg_get_serial_sequence('http_ip', 'http_ip_id'))`);
      expect(await usedOwnedSequences()).toEqual(
        expect.arrayContaining(['http_user_agent_http_user_agent_id_seq', 'http_ip_http_ip_id_seq'])
      );

      await cleanupDbForTest();

      expect(await usedOwnedSequences()).toEqual([]);
      const [agent] = await db.insert(http_user_agent).values({ http_user_agent: 'c' }).returning();
      const [ip] = await db.insert(http_ip).values({ http_ip: '127.0.0.1' }).returning();
      expect(agent.http_user_agent_id).toBe(1);
      expect(ip.http_ip_id).toBe(1);
    });

    it('restarts sequences advanced only by another pooled connection', async () => {
      const writer = await pool.connect();
      try {
        const { rows: writerRows } = await writer.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid'
        );
        await writer.query(`SELECT nextval('http_ip_http_ip_id_seq') FROM generate_series(1, 2)`);
        const { rows: observerRows } = await db.execute<{ pid: number; last_value: string }>(sql`
          SELECT pg_backend_pid() AS pid,
            pg_sequence_last_value('http_ip_http_ip_id_seq'::regclass) AS last_value
        `);
        expect(observerRows[0].pid).not.toBe(writerRows[0].pid);
        // Raw SQL through Drizzle keeps pg's text decoding for int8; the pool hands its
        // own clients a BigInt parser, which the assertion below covers.
        expect(observerRows[0].last_value).toBe('2');

        await cleanupDbForTest();

        const { rows } = await writer.query<{ id: bigint }>(
          `SELECT nextval('http_ip_http_ip_id_seq') AS id`
        );
        expect(rows[0].id).toBe(BigInt(1));
      } finally {
        writer.release();
      }
    });

    it('rolls back sequence restarts with table deletes when commit fails', async () => {
      await db
        .insert(http_user_agent)
        .values([{ http_user_agent: 'rollback-a' }, { http_user_agent: 'rollback-b' }]);
      await db.execute(sql`
        CREATE FUNCTION public.cleanup_forced_commit_failure() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF (SELECT is_called FROM public.http_user_agent_http_user_agent_id_seq) THEN
            RAISE EXCEPTION 'cleanup failed before sequence restart';
          END IF;
          RAISE EXCEPTION 'forced cleanup commit failure';
        END;
        $$;
        CREATE CONSTRAINT TRIGGER cleanup_forced_commit_failure
          AFTER DELETE ON public.http_user_agent
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION public.cleanup_forced_commit_failure();
        ALTER TABLE public.http_user_agent ENABLE ALWAYS TRIGGER cleanup_forced_commit_failure;
      `);
      try {
        await expect(cleanupDbForTest()).rejects.toMatchObject({
          cause: { message: 'forced cleanup commit failure' },
        });
        const retained = await db.select().from(http_user_agent);
        expect(retained.map(row => row.http_user_agent_id).sort()).toEqual([1, 2]);
        const [next] = await db
          .insert(http_user_agent)
          .values({ http_user_agent: 'rollback-c' })
          .returning();
        expect(next.http_user_agent_id).toBe(3);
      } finally {
        await db.execute(sql`
          DROP TRIGGER cleanup_forced_commit_failure ON public.http_user_agent;
          DROP FUNCTION public.cleanup_forced_commit_failure();
        `);
      }
    });

    it('leaves every emptied heap with zero pages, as TRUNCATE does', async () => {
      const owner = await insertTestUser();
      await createTestOrganization('Cleanup heap pin', owner.id, 0);

      await cleanupDbForTest();

      expect(await zeroPageHeaps()).toEqual([]);
    });

    it('retries VACUUM until a concurrent reader releases its snapshot', async () => {
      const reader = await pool.connect();
      let ended = false;
      let destroyed = false;
      try {
        // A snapshot older than the DELETE keeps every deleted page until it ends, so the first
        // VACUUM cannot truncate. The horizon is database-wide: reading any table takes one.
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        try {
          await reader.query('SELECT count(*) FROM web_uts_authority.uts_web_authority_outbox');

          const owner = await insertTestUser();
          await createTestOrganization('Cleanup reader pin', owner.id, 0);
          // A partitioned table stores its rows only in its leaves, so the page check must follow
          // pg_inherits instead of trusting the root's own size.
          await db.insert(exa_usage_log).values({
            kilo_user_id: owner.id,
            path: '/search',
            cost_microdollars: 1,
          });
          expect(await leafPages('exa_usage_log')).toBeGreaterThan(0);

          const attempts: CleanupVacuumAttempt[] = [];
          await cleanupDbForTest({
            async onVacuumAttempt(attempt) {
              attempts.push(attempt);
              // Release the snapshot after the first pass finished without truncating, so the
              // retry can truncate. Without the retry this test never reaches zero pages.
              if (!ended) {
                await reader.query('COMMIT');
                ended = true;
              }
            },
          });

          expect(attempts.length).toBeGreaterThan(1);
          expect(attempts[0].untruncated).toContain('public.exa_usage_log');
          expect(await zeroPageHeaps()).toEqual([]);
        } finally {
          // End the pinned transaction however the fixtures or the cleanup failed.
          destroyed = (await endPinnedReader(reader, ended)) === 'destroyed';
        }
      } finally {
        if (!destroyed) reader.release();
      }
    });

    it('ends the pinned reader when the cleanup fails', async () => {
      const reader = await pool.connect();
      let ended = false;
      let destroyed = false;
      try {
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await insertTestUser();
        await expect(
          cleanupDbForTest({
            async onVacuumAttempt() {
              throw new Error('cleanup fixture failure');
            },
          })
        ).rejects.toThrow('cleanup fixture failure');
        // End the transaction through the shared helper, then assert the pool state it leaves.
        destroyed = (await endPinnedReader(reader, ended)) === 'destroyed';
        ended = true;
        // The backend must be idle, never idle in transaction, so no open transaction returns to
        // the pool even though the cleanup threw.
        const { rows } = await db.execute<{ open: number }>(sql`
          SELECT count(*)::int AS open FROM pg_stat_activity
          WHERE datname = current_database() AND state LIKE 'idle in transaction%'
        `);
        expect(rows[0].open).toBe(0);
      } finally {
        if (!ended) destroyed = (await endPinnedReader(reader, ended)) === 'destroyed';
        if (!destroyed) reader.release();
      }
    });

    it('returns well within the default 5s hook timeout when a concurrent reader never releases', async () => {
      const reader = await pool.connect();
      let ended = false;
      let destroyed = false;
      try {
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await reader.query('SELECT count(*) FROM web_uts_authority.uts_web_authority_outbox');
        await insertTestUser();

        const startedAt = Date.now();
        await cleanupDbForTest();
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(3_000);
        expect(await nonEmptyRelations()).toEqual([]);
      } finally {
        destroyed = (await endPinnedReader(reader, ended)) === 'destroyed';
        ended = true;
        if (!destroyed) reader.release();
      }
    });
  });
});

describe('requireIntegerEnv', () => {
  it('parses a non-negative integer', () => {
    expect(requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', '10000')).toBe(10000);
  });

  it('accepts zero', () => {
    expect(requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', '0')).toBe(0);
  });

  it('tolerates surrounding spaces', () => {
    expect(requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', ' 10000 ')).toBe(10000);
  });

  it.each(['30s', 'PT30S', '10.5', '1e4', '-5', '0x10'])(
    'throws for the malformed value %p',
    value => {
      expect(() => requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', value)).toThrow(
        'Invalid required environment variable'
      );
      expect(() => requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', value)).toThrow(
        'POSTGRES_CONNECT_TIMEOUT'
      );
    }
  );

  it('throws when the variable is undefined', () => {
    expect(() => requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', undefined)).toThrow(
      'Missing required environment variable POSTGRES_CONNECT_TIMEOUT'
    );
    try {
      requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', undefined);
    } catch (error) {
      expect(error).toBeInstanceOf(MissingDatabaseConfigError);
      expect((error as MissingDatabaseConfigError).variable).toBe('POSTGRES_CONNECT_TIMEOUT');
    }
  });

  it('throws when the variable is empty', () => {
    expect(() => requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', '')).toThrow(
      'Missing required environment variable POSTGRES_CONNECT_TIMEOUT'
    );
  });
});
