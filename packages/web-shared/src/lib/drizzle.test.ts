import {
  cleanupDbForTest,
  pool,
  db,
  createReadDb,
  isUSRegion,
  replicaAffinityKey,
  requireIntegerEnv,
  selectReplicaIndex,
  selectReplicas,
  shouldExitOnPoolError,
  sql,
} from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { inspect } from 'node:util';
import { computeDatabaseUrl } from '@kilocode/db';
import { exa_usage_log, http_ip, http_user_agent } from '@kilocode/db/schema';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import type { ServerSecretName } from '@kilocode/web-shared/lib/server-secret-names';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';

describe('drizzle', () => {
  describe('pool', () => {
    it('should have application_name set', async () => {
      const client = await pool.connect();
      const res = await client.query("SELECT current_setting('application_name')");
      expect(res.rows[0].current_setting).toBe('kilocode-web');
      client.release();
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

    it('does not throw on an idle-client error in test mode', () => {
      // The test-mode handler catches errors without exit.
      // Verifying the emit does not throw proves the listener works.
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(() => pool.emit('error', new Error('idle client disconnect'))).not.toThrow();
      } finally {
        consoleSpy.mockRestore();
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

    it('never exits in test mode, so pool.end() cleanup cannot kill the runner', () => {
      expect(shouldExitOnPoolError('primary', 'test')).toBe(false);
      expect(shouldExitOnPoolError('replica', 'test')).toBe(false);
      expect(shouldExitOnPoolError('tagged-writer', 'test')).toBe(false);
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
        selectReplicas({
          primary: primaryUrl,
          nodeEnv: 'development',
          vercelRegion: undefined,
          usReplica: 'postgres://us-replica',
          euReplicas: ['postgres://eu-replica'],
        })
      ).toEqual([primaryUrl]);
    });

    it('preserves EU replica selection for regionless non-development processes', () => {
      expect(
        selectReplicas({
          primary: primaryUrl,
          nodeEnv: 'production',
          vercelRegion: undefined,
          usReplica: 'postgres://us-replica',
          euReplicas: ['postgres://eu-replica'],
        })
      ).toEqual(['postgres://eu-replica']);
    });

    it('uses the US replica in a US Vercel region', () => {
      expect(
        selectReplicas({
          primary: primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'sfo1',
          usReplica: 'postgres://us-replica',
          euReplicas: ['postgres://eu-replica'],
        })
      ).toEqual(['postgres://us-replica']);
    });

    it('uses every EU replica in an EU Vercel region', () => {
      expect(
        selectReplicas({
          primary: primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'fra1',
          usReplica: 'postgres://us-replica',
          euReplicas: ['postgres://eu-1', 'postgres://eu-2'],
        })
      ).toEqual(['postgres://eu-1', 'postgres://eu-2']);
    });

    it('falls back to the primary when the regional replica is unavailable', () => {
      expect(
        selectReplicas({
          primary: primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'sfo1',
          usReplica: undefined,
          euReplicas: ['postgres://eu-replica'],
        })
      ).toEqual([primaryUrl]);
      expect(
        selectReplicas({
          primary: primaryUrl,
          nodeEnv: 'production',
          vercelRegion: 'fra1',
          usReplica: 'postgres://us-replica',
          euReplicas: [],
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

  describe('cleanupDbForTest', () => {
    async function publicRelations() {
      const { rows } = await db.execute<{ name: string }>(sql`
        SELECT format('%I', c.relname) AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname <> 'migrations'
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

      const { rows } = await db.execute<{ name: string }>(sql`
        SELECT c.relname AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname <> 'migrations'
          AND pg_relation_size(c.oid) > 0
      `);
      expect(rows).toEqual([]);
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
  });

  it('throws when the variable is empty', () => {
    expect(() => requireIntegerEnv('POSTGRES_CONNECT_TIMEOUT', '')).toThrow(
      'Missing required environment variable POSTGRES_CONNECT_TIMEOUT'
    );
  });
});

describe('database URLs from STS', () => {
  const testDatabaseUrl = computeDatabaseUrl();
  const DATABASE_URL_NAMES = [
    'POSTGRES_URL',
    'POSTGRES_REPLICA_US_URL',
    'POSTGRES_REPLICA_EU_URL',
    'POSTGRES_REPLICA_EU_URL_2',
  ];

  type Drizzle = typeof DrizzleModule;
  const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
  const requestContextSlot = globalThis as unknown as Record<symbol, unknown>;

  afterEach(() => {
    delete requestContextSlot[REQUEST_CONTEXT];
    globalThis.__kilocodeServerSecretRead = undefined;
    jest.restoreAllMocks();
  });

  /** Serves the next `readDb` affinity decision from a request with this client address. */
  function withRequestIp(ip: string): void {
    requestContextSlot[REQUEST_CONTEXT] = { get: () => ({ headers: { 'x-real-ip': ip } }) };
  }

  /** A client address that maps to `index` of `count` replicas, for every affinity share. */
  function ipForReplicaIndex(index: number, count: number): string {
    for (let suffix = 1; suffix < 256; suffix++) {
      const ip = `198.51.100.${suffix}`;
      if (selectReplicaIndex(ip, count, 0) === index) return ip;
    }
    throw new Error(`test could not find an address for replica index ${index}`);
  }

  /** An STS stand-in: a missing name answers '' to an optional read and rejects a required one. */
  function stsRead(secrets: Partial<Record<ServerSecretName, string>>) {
    return jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(
      async (name, optional) => {
        const value = secrets[name];
        if (value !== undefined) return value;
        if (optional) return '';
        throw new Error(`${name} is missing`);
      }
    );
  }

  /** The original error behind drizzle's `DrizzleQueryError` wrapper. */
  function errorCause(error: unknown): unknown {
    return error !== null && typeof error === 'object' && 'cause' in error
      ? error.cause
      : undefined;
  }

  /** Loads drizzle.ts fresh with `sts` selected and no database URL in the environment. */
  async function loadUnderSts(
    read: ServerSecretRead,
    overrides: Record<string, string> = {}
  ): Promise<Drizzle> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of DATABASE_URL_NAMES) delete env[name];
    jest.replaceProperty(process, 'env', {
      ...env,
      SECRETS_SOURCE: 'sts',
      IS_SCRIPT: 'false',
      USE_PRODUCTION_DB: 'false',
      POSTGRES_REPLICAS_DISABLED: '',
      ...overrides,
    });
    installServerSecretRead(read);
    let loaded: Drizzle | undefined;
    await jest.isolateModulesAsync(async () => {
      // A fresh module instance, so its load runs with the STS read installed.
      loaded = await import('@kilocode/web-shared/lib/drizzle');
    });
    if (!loaded) throw new Error('drizzle.ts did not load');
    return loaded;
  }

  async function applicationName(database: DrizzleDatabase): Promise<unknown> {
    const { rows } = await database.execute<{ name: string }>(
      sql`SELECT current_setting('application_name') AS name`
    );
    return rows[0]?.name;
  }

  it('reads nothing at load and reads POSTGRES_URL once, on the first query', async () => {
    const read = stsRead({ POSTGRES_URL: testDatabaseUrl });
    const drizzle = await loadUnderSts(read);
    try {
      expect(read).not.toHaveBeenCalled();
      expect(drizzle.pool.options.max).toBe(10);
      expect(drizzle.taggedWriterPool.options.max).toBe(2);
      expect(drizzle.pool.totalCount).toBe(0);

      const names = await Promise.all([applicationName(drizzle.db), applicationName(drizzle.db)]);
      expect(names).toEqual(['kilocode-web', 'kilocode-web']);
      await applicationName(drizzle.db);

      expect(read.mock.calls).toEqual([['POSTGRES_URL', false]]);
      expect(drizzle.pool.totalCount).toBeGreaterThan(0);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('runs a transaction on one checked-out connection', async () => {
    const drizzle = await loadUnderSts(stsRead({ POSTGRES_URL: testDatabaseUrl }));
    try {
      // SET LOCAL lasts only inside a transaction on one connection, so this reads it back only
      // if drizzle detected the stand-in as a pool and checked a connection out.
      const name = await drizzle.db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL application_name = 'sts-transaction'`);
        const { rows } = await tx.execute<{ name: string }>(
          sql`SELECT current_setting('application_name') AS name`
        );
        return rows[0]?.name;
      });
      expect(name).toBe('sts-transaction');
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('fails closed while STS cannot answer, even with POSTGRES_URL in the environment', async () => {
    let available = false;
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(async () => {
      if (!available) throw new Error('STS unavailable');
      return testDatabaseUrl;
    });
    const drizzle = await loadUnderSts(read, { POSTGRES_URL: testDatabaseUrl });
    try {
      await expect(drizzle.db.execute(sql`SELECT 1`)).rejects.toThrow();

      // The failed read is not remembered: the next query reads again and connects.
      available = true;
      await expect(applicationName(drizzle.db)).resolves.toBe('kilocode-web');
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('rejects an invalid URL without naming it', async () => {
    const drizzle = await loadUnderSts(
      stsRead({ POSTGRES_URL: 'postgres://user:hunter2@primary.example:notaport/db' })
    );
    try {
      const error: unknown = await drizzle.db.execute(sql`SELECT 1`).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(inspect(error, { depth: 10 })).toContain('The primary database URL is invalid');
      expect(inspect(error, { depth: 10 })).not.toContain('hunter2');
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('sends a missing EU slot to the surviving EU replica, never the primary', async () => {
    const read = stsRead({
      POSTGRES_URL: testDatabaseUrl,
      POSTGRES_REPLICA_EU_URL: testDatabaseUrl,
    });
    const drizzle = await loadUnderSts(read, { VERCEL_REGION: 'fra1' });
    try {
      // Each affinity index: the unset EU slot reuses the configured replica.
      for (const index of [0, 1]) {
        withRequestIp(ipForReplicaIndex(index, 2));
        await expect(applicationName(drizzle.readDb)).resolves.toBe('kilocode-web-replica');
      }
      expect(read.mock.calls).toEqual([
        ['POSTGRES_REPLICA_EU_URL', true],
        ['POSTGRES_REPLICA_EU_URL_2', true],
      ]);
      // The primary's URL was never read, so its stand-in pool has no connection.
      expect(drizzle.pool.totalCount).toBe(0);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('reads from the primary when the only EU replica is disabled or its URL is unset', async () => {
    const read = stsRead({ POSTGRES_URL: testDatabaseUrl });
    const drizzle = await loadUnderSts(read, {
      VERCEL_REGION: 'fra1',
      POSTGRES_REPLICAS_DISABLED: 'eu-central-2',
    });
    try {
      await expect(applicationName(drizzle.readDb)).resolves.toBe('kilocode-web');
      expect(read.mock.calls).toEqual([
        ['POSTGRES_REPLICA_EU_URL', true],
        ['POSTGRES_URL', false],
      ]);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('rejects a configured EU slot whose read fails instead of reading from the primary', async () => {
    const failure = new Error('STS denied the bundle request for this workload');
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(async name => {
      if (name === 'POSTGRES_REPLICA_EU_URL') throw failure;
      throw new Error(`${name} is missing`);
    });
    const drizzle = await loadUnderSts(read, {
      VERCEL_REGION: 'fra1',
      POSTGRES_REPLICAS_DISABLED: 'eu-central-2',
    });
    try {
      const error: unknown = await applicationName(drizzle.readDb).catch((e: unknown) => e);
      expect(inspect(error, { depth: 10 })).toContain('STS denied the bundle request');
      // Only the configured slot was read: the failure is not an unset slot and never falls back.
      expect(read.mock.calls).toEqual([['POSTGRES_REPLICA_EU_URL', true]]);

      // The failed build is forgotten, so the slot's next use retries the read.
      const retried: unknown = await applicationName(drizzle.readDb).catch((e: unknown) => e);
      expect(inspect(retried, { depth: 10 })).toContain('STS denied the bundle request');
      expect(read.mock.calls).toEqual([
        ['POSTGRES_REPLICA_EU_URL', true],
        ['POSTGRES_REPLICA_EU_URL', true],
      ]);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('returns a configured sibling read failure for a missing selected EU slot, not the primary', async () => {
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(async name => {
      if (name === 'POSTGRES_REPLICA_EU_URL') return '';
      throw new Error('STS denied the bundle request for this workload');
    });
    const drizzle = await loadUnderSts(read, { VERCEL_REGION: 'fra1' });
    try {
      // Index 0 is eu-central-1 (`POSTGRES_REPLICA_EU_URL`): missing, and its sibling's read
      // failed. Neither the missing slot nor the failure may reach the primary.
      withRequestIp(ipForReplicaIndex(0, 2));
      const error: unknown = await applicationName(drizzle.readDb).catch((e: unknown) => e);
      expect(inspect(error, { depth: 10 })).toContain('STS denied the bundle request');
      expect(read.mock.calls).toEqual([
        ['POSTGRES_REPLICA_EU_URL', true],
        ['POSTGRES_REPLICA_EU_URL_2', true],
      ]);
      expect(drizzle.pool.totalCount).toBe(0);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('shares one cold pool creation across concurrent first uses without an environment fallback', async () => {
    // A cold STS failure: no database, credential or egress is involved, and POSTGRES_URL is in
    // the environment only to prove that the installed read is used instead of it.
    const coldFailure = new Error('STS unavailable');
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(async () => {
      throw coldFailure;
    });
    const drizzle = await loadUnderSts(read, { POSTGRES_URL: testDatabaseUrl });
    try {
      const results = await Promise.allSettled([
        drizzle.db.execute(sql`SELECT 1`),
        drizzle.db.execute(sql`SELECT 1`),
        drizzle.db.execute(sql`SELECT 1`),
      ]);
      expect(results.every(result => result.status === 'rejected')).toBe(true);
      expect(read.mock.calls).toEqual([['POSTGRES_URL', false]]);
      expect(drizzle.pool.totalCount).toBe(0);

      // The failed creation is not remembered, so the next use retries the same read.
      const retried: unknown = await drizzle.db.execute(sql`SELECT 1`).catch((e: unknown) => e);
      expect(
        retried !== null && typeof retried === 'object' && 'cause' in retried
          ? retried.cause
          : undefined
      ).toBe(coldFailure);
      expect(read.mock.calls).toEqual([
        ['POSTGRES_URL', false],
        ['POSTGRES_URL', false],
      ]);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('builds the regional replica pool from its STS URL', async () => {
    const read = stsRead({
      POSTGRES_URL: testDatabaseUrl,
      POSTGRES_REPLICA_US_URL: testDatabaseUrl,
    });
    const drizzle = await loadUnderSts(read, { VERCEL_REGION: 'sfo1' });
    try {
      await expect(applicationName(drizzle.readDb)).resolves.toBe('kilocode-web-replica');
      expect(read.mock.calls).toEqual([['POSTGRES_REPLICA_US_URL', true]]);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('reads from the primary when the US replica URL is unset', async () => {
    const read = stsRead({ POSTGRES_URL: testDatabaseUrl });
    const drizzle = await loadUnderSts(read, { VERCEL_REGION: 'sfo1' });
    try {
      // The US slot reads the optional US URL once, then the primary's URL.
      await expect(applicationName(drizzle.readDb)).resolves.toBe('kilocode-web');
      expect(read.mock.calls).toEqual([
        ['POSTGRES_REPLICA_US_URL', true],
        ['POSTGRES_URL', false],
      ]);
      expect(drizzle.pool.totalCount).toBeGreaterThan(0);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('surfaces a configured US replica read failure instead of the primary', async () => {
    const failure = new Error('STS denied the bundle request for this workload');
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(async name => {
      if (name === 'POSTGRES_REPLICA_US_URL') throw failure;
      throw new Error(`${name} is missing`);
    });
    const drizzle = await loadUnderSts(read, { VERCEL_REGION: 'sfo1' });
    try {
      const error: unknown = await applicationName(drizzle.readDb).catch((e: unknown) => e);
      expect(errorCause(error)).toBe(failure);
      // The failed build is forgotten, so the next use retries and reads only the US slot again.
      const retried: unknown = await applicationName(drizzle.readDb).catch((e: unknown) => e);
      expect(errorCause(retried)).toBe(failure);
      expect(read.mock.calls).toEqual([
        ['POSTGRES_REPLICA_US_URL', true],
        ['POSTGRES_REPLICA_US_URL', true],
      ]);
      // The primary's URL was never read, so its stand-in pool has no connection.
      expect(drizzle.pool.totalCount).toBe(0);
    } finally {
      await drizzle.closeAllDrizzleConnections();
    }
  });

  it('has no synchronous primary host under sts', async () => {
    const drizzle = await loadUnderSts(stsRead({ POSTGRES_URL: testDatabaseUrl }));
    expect(() => drizzle.primaryDatabaseHost()).toThrow(
      'primaryDatabaseHost() is unavailable when database URLs come from STS'
    );
  });

  it('refuses the environment pools once the process reads its secrets from STS', async () => {
    // `pool` and `db` above were built from the environment when this file loaded.
    jest.replaceProperty(process, 'env', { ...process.env, SECRETS_SOURCE: 'sts' });
    installServerSecretRead(stsRead({ POSTGRES_URL: testDatabaseUrl }));
    const refusal =
      'This database pool was built from the environment, but this process reads its secrets from STS';

    await expect(pool.connect()).rejects.toThrow(refusal);
    const error: unknown = await db.execute(sql`SELECT 1`).catch((e: unknown) => e);
    expect(inspect(error, { depth: 10 })).toContain(refusal);
  });
});
