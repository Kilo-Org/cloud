import { computeDatabaseUrl } from '@kilocode/db';
import { createDrizzleClient } from '@kilocode/db/client';
import { db, pool, sql } from '@kilocode/web-shared/lib/drizzle';
import {
  DEFAULT_ANALYZE_LIMITS,
  analyzePartitionedTables,
  isMonthlyRun,
  listPartitionedTables,
} from './analyze-partitioned-tables';

// A name that only works quoted, so the test also covers identifier quoting.
const TEST_TABLE = 'Analyze Test Parent';
const QUALIFIED_TEST_TABLE = `public."${TEST_TABLE}"`;
const OTHER_SCHEMA = 'analyze_test_other';

const MONTHLY_RUN = new Date('2026-12-06T03:17:00Z');
const WEEKLY_RUN = new Date('2026-12-13T03:17:00Z');

async function createTestTables() {
  await db.execute(
    sql.raw(`
      CREATE TABLE ${QUALIFIED_TEST_TABLE} (id int NOT NULL, bucket int NOT NULL) PARTITION BY RANGE (id);
      CREATE TABLE public."${TEST_TABLE} low" PARTITION OF ${QUALIFIED_TEST_TABLE} FOR VALUES FROM (0) TO (500);
      CREATE TABLE public."${TEST_TABLE} high" PARTITION OF ${QUALIFIED_TEST_TABLE} FOR VALUES FROM (500) TO (1000);
      INSERT INTO ${QUALIFIED_TEST_TABLE} SELECT i, i % 7 FROM generate_series(0, 999) AS i;
      CREATE SCHEMA ${OTHER_SCHEMA};
      CREATE TABLE ${OTHER_SCHEMA}.events (id int NOT NULL) PARTITION BY RANGE (id);
      CREATE TABLE ${OTHER_SCHEMA}.events_all PARTITION OF ${OTHER_SCHEMA}.events FOR VALUES FROM (0) TO (1000);
      INSERT INTO ${OTHER_SCHEMA}.events SELECT generate_series(0, 999);
    `)
  );
  // Sets the partitions' relpages, without ANALYZE, so the table sorts after the empty ones.
  await db.execute(sql.raw(`VACUUM ${QUALIFIED_TEST_TABLE}`));
}

async function dropTestTables() {
  await db.execute(
    sql.raw(
      `DROP TABLE IF EXISTS ${QUALIFIED_TEST_TABLE}; DROP SCHEMA IF EXISTS ${OTHER_SCHEMA} CASCADE`
    )
  );
}

async function inheritedStatsCount(schema: string, table: string): Promise<number> {
  const { rows } = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM pg_stats
    WHERE schemaname = ${schema} AND tablename = ${table} AND inherited
  `);
  return rows[0]?.count ?? 0;
}

async function testTablePages(): Promise<number> {
  const { rows } = await db.execute<{ pages: number }>(sql`
    SELECT sum(c.relpages)::int AS pages
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = ${QUALIFIED_TEST_TABLE}::regclass
  `);
  const pages = rows[0]?.pages ?? 0;
  expect(pages).toBeGreaterThan(0);
  return pages;
}

/** Holds an ACCESS EXCLUSIVE lock on the test table on its own connection until released. */
async function lockTestTable(): Promise<() => Promise<void>> {
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query(`LOCK TABLE ${QUALIFIED_TEST_TABLE} IN ACCESS EXCLUSIVE MODE`);
  return async () => {
    await client.query('ROLLBACK');
    client.release();
  };
}

function farDeadline() {
  return Date.now() + 3_600_000;
}

describe('analyze-partitioned-tables', () => {
  beforeEach(createTestTables);
  afterEach(dropTestTables);

  it('finds partitioned parents in public at runtime, cheapest first', async () => {
    const tables = await listPartitionedTables(db);
    const names = tables.map(table => table.name);

    expect(names).toEqual(
      expect.arrayContaining([
        TEST_TABLE,
        'enkrypt_usage_v2',
        'usage_hourly',
        'usage_daily',
        'webhook_events_v2',
      ])
    );
    // Partitions are analyzed with their parent, and other schemas are left alone.
    expect(names).not.toContain(`${TEST_TABLE} low`);
    expect(names).not.toContain('events');
    expect(tables.find(table => table.name === TEST_TABLE)).toEqual({
      name: TEST_TABLE,
      qualifiedName: QUALIFIED_TEST_TABLE,
      partitionCount: 2,
      // Each partition is smaller than the sample, so both are read whole, then sampled again.
      estimatedPages: 2 * (await testTablePages()),
      owned: true,
    });
    const pages = tables.map(table => table.estimatedPages);
    expect(pages).toEqual([...pages].sort((left, right) => left - right));
  });

  it('gives partitioned parents inherited statistics', async () => {
    expect(await inheritedStatsCount('public', TEST_TABLE)).toBe(0);

    const summary = await analyzePartitionedTables({
      db,
      deadline: farDeadline(),
      runDate: MONTHLY_RUN,
    });

    expect(summary.tables.length).toBeGreaterThanOrEqual(6);
    expect(summary.tables.filter(table => table.outcome !== 'analyzed')).toEqual([]);
    expect(summary.tables.find(table => table.table === TEST_TABLE)).toEqual({
      table: TEST_TABLE,
      partitionCount: 2,
      estimatedPages: expect.any(Number),
      outcome: 'analyzed',
      durationMs: expect.any(Number),
      statementTimeoutMs: DEFAULT_ANALYZE_LIMITS.statementTimeoutMs,
    });
    expect(await inheritedStatsCount('public', TEST_TABLE)).toBe(2);
    expect(await inheritedStatsCount(OTHER_SCHEMA, 'events')).toBe(0);
  });

  it('analyzes webhook_events_v2 on the first weekly run of a month only', async () => {
    expect(isMonthlyRun(MONTHLY_RUN)).toBe(true);
    expect(isMonthlyRun(WEEKLY_RUN)).toBe(false);

    const summary = await analyzePartitionedTables({
      db,
      deadline: farDeadline(),
      runDate: WEEKLY_RUN,
    });

    expect(summary.tables.find(table => table.table === 'webhook_events_v2')).toMatchObject({
      outcome: 'skipped',
      reason: 'not_monthly_run',
    });
    expect(summary.tables.find(table => table.table === TEST_TABLE)?.outcome).toBe('analyzed');
  });

  it('reports a failed table and still analyzes the others', async () => {
    const release = await lockTestTable();
    let summary;
    try {
      summary = await analyzePartitionedTables({
        db,
        deadline: farDeadline(),
        runDate: MONTHLY_RUN,
        // Longer than `deadlock_timeout`, so an autovacuum on another table yields first.
        limits: { ...DEFAULT_ANALYZE_LIMITS, lockTimeoutMs: 2_000 },
      });
    } finally {
      await release();
    }

    expect(summary.tables.filter(table => table.outcome !== 'analyzed')).toEqual([
      expect.objectContaining({
        table: TEST_TABLE,
        outcome: 'failed',
        code: '55P03',
        error: expect.stringContaining('lock timeout'),
      }),
    ]);
    expect(summary.tables.filter(table => table.outcome === 'analyzed').length).toBeGreaterThan(4);
    expect(await inheritedStatsCount('public', TEST_TABLE)).toBe(0);
  }, 20_000);

  it('applies the statement timeout to the ANALYZE on the same connection', async () => {
    const release = await lockTestTable();
    let summary;
    try {
      summary = await analyzePartitionedTables({
        db,
        deadline: farDeadline(),
        runDate: MONTHLY_RUN,
        limits: { ...DEFAULT_ANALYZE_LIMITS, lockTimeoutMs: 20_000, statementTimeoutMs: 300 },
      });
    } finally {
      await release();
    }

    const result = summary.tables.find(table => table.table === TEST_TABLE);
    expect(result).toMatchObject({ outcome: 'failed', code: '57014', statementTimeoutMs: 300 });
    expect(result?.outcome === 'failed' && result.durationMs).toBeLessThan(10_000);
  });

  it('does not run statements past the deadline and reports the tables it skipped', async () => {
    // Every clock read advances 10s: the first table starts at 10s with 35s left, but its
    // transaction starts at 20s, so its statement gets 25s. The second would start at 40s with 5s
    // left, under the 30s minimum.
    let now = -10_000;
    const clock = () => (now += 10_000);

    const summary = await analyzePartitionedTables({
      db,
      deadline: 45_000,
      runDate: MONTHLY_RUN,
      clock,
    });

    const [first, ...rest] = summary.tables;
    expect(first).toMatchObject({ outcome: 'analyzed', statementTimeoutMs: 25_000 });
    expect(rest.map(table => table.table)).toContain(TEST_TABLE);
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.map(table => [table.outcome, 'reason' in table && table.reason])).toEqual(
      rest.map(() => ['skipped', 'over_budget'])
    );
    expect(await inheritedStatsCount('public', TEST_TABLE)).toBe(0);
  });

  it('reports a table the role does not own instead of letting ANALYZE skip it', async () => {
    // ANALYZE only warns and skips a table its role does not own, so the run must not count it.
    const role = `analyze_test_${process.env.JEST_WORKER_ID ?? '0'}`;
    await db.execute(
      sql.raw(`
        DO $$ BEGIN CREATE ROLE ${role} NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
        ALTER TABLE ${QUALIFIED_TEST_TABLE} OWNER TO ${role};
      `)
    );
    const asRole = createDrizzleClient({
      connectionString: computeDatabaseUrl(),
      poolConfig: { max: 1, options: `-c role=${role}` },
      ssl: false,
    });
    try {
      const tables = await listPartitionedTables(asRole.db);
      expect(tables.find(table => table.name === TEST_TABLE)?.owned).toBe(true);
      expect(tables.find(table => table.name === 'enkrypt_usage_v2')?.owned).toBe(false);

      const summary = await analyzePartitionedTables({
        db: asRole.db,
        deadline: farDeadline(),
        runDate: MONTHLY_RUN,
      });

      expect(summary.tables.filter(table => table.outcome !== 'skipped')).toEqual([
        expect.objectContaining({ table: TEST_TABLE, outcome: 'analyzed' }),
      ]);
      expect(summary.tables.find(table => table.table === 'enkrypt_usage_v2')).toMatchObject({
        outcome: 'skipped',
        reason: 'not_owner',
      });
      expect(await inheritedStatsCount('public', TEST_TABLE)).toBe(2);
    } finally {
      await asRole.pool.end();
      await db.execute(
        sql.raw(`ALTER TABLE ${QUALIFIED_TEST_TABLE} OWNER TO CURRENT_USER; DROP ROLE ${role}`)
      );
    }
  });
});
