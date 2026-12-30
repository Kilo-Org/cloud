import {
  buildExaUsageLogPartitionIndexDefinitions,
  buildExaUsageLogPartitionIndexDropStatement,
  provisionAutoRoutingSessionHourlyPartitions,
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionManualRequestLabelPartitions,
  provisionMicrodollarUsagePartitions,
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';

describe('Exa usage-log partition indexes', () => {
  test('builds regular local partial indexes for future partitions', () => {
    expect(
      buildExaUsageLogPartitionIndexDefinitions('public', 'exa_usage_log_2026_07', false)
    ).toEqual([
      {
        name: 'exa_usage_log_2026_07_charged_created_at_idx',
        statement:
          'CREATE INDEX IF NOT EXISTS "exa_usage_log_2026_07_charged_created_at_idx" ON "public"."exa_usage_log_2026_07" ("created_at") WHERE "charged_to_balance" = true AND "cost_microdollars" > 0',
      },
      {
        name: 'exa_usage_log_2026_07_charged_org_created_at_idx',
        statement:
          'CREATE INDEX IF NOT EXISTS "exa_usage_log_2026_07_charged_org_created_at_idx" ON "public"."exa_usage_log_2026_07" ("organization_id", "created_at") WHERE "organization_id" IS NOT NULL AND "charged_to_balance" = true AND "cost_microdollars" > 0',
      },
    ]);
  });

  test('builds concurrent statements for the historical operator path', () => {
    const definitions = buildExaUsageLogPartitionIndexDefinitions(
      'public',
      'exa_usage_log_2026_06',
      true
    );

    expect(definitions).toHaveLength(2);
    expect(
      definitions.every(({ statement }) =>
        statement.startsWith('CREATE INDEX CONCURRENTLY IF NOT EXISTS')
      )
    ).toBe(true);
  });

  test('builds a schema-qualified concurrent drop for a controlled index name', () => {
    expect(
      buildExaUsageLogPartitionIndexDropStatement(
        'public',
        'exa_usage_log_2026_07_charged_created_at_idx'
      )
    ).toBe(
      'DROP INDEX CONCURRENTLY IF EXISTS "public"."exa_usage_log_2026_07_charged_created_at_idx"'
    );
  });

  test('rejects identifiers outside the expected catalog naming contract', () => {
    expect(() =>
      buildExaUsageLogPartitionIndexDefinitions(
        'public',
        'exa_usage_log_2026_07"; DROP TABLE exa_usage_log; --',
        true
      )
    ).toThrow('Invalid Exa usage-log partition name');
    expect(() =>
      buildExaUsageLogPartitionIndexDefinitions(
        'public"; DROP SCHEMA public; --',
        'exa_usage_log_2026_07',
        true
      )
    ).toThrow('Unsafe PostgreSQL identifier');
    expect(() =>
      buildExaUsageLogPartitionIndexDropStatement(
        'public',
        'exa_usage_log_2026_07_charged_created_at_idx"; DROP TABLE exa_usage_log; --'
      )
    ).toThrow('Invalid Exa usage-log partition index name');
  });

  test('provisions indexes only on write-free future partitions', async () => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };

    const result = await provisionExaUsageLogPartitions(fakeDb as never, new Date(2026, 5, 15, 12));

    expect(result).toEqual({
      created: ['exa_usage_log_2026_06', 'exa_usage_log_2026_07', 'exa_usage_log_2026_08'],
      errors: [],
    });
    expect(statements).toEqual([
      'CREATE TABLE IF NOT EXISTS "public"."exa_usage_log_2026_06" PARTITION OF "public"."exa_usage_log" FOR VALUES FROM (\'2026-06-01\') TO (\'2026-07-01\')',
      'CREATE TABLE IF NOT EXISTS "public"."exa_usage_log_2026_07" PARTITION OF "public"."exa_usage_log" FOR VALUES FROM (\'2026-07-01\') TO (\'2026-08-01\')',
      'CREATE INDEX IF NOT EXISTS "exa_usage_log_2026_07_charged_created_at_idx" ON "public"."exa_usage_log_2026_07" ("created_at") WHERE "charged_to_balance" = true AND "cost_microdollars" > 0',
      'CREATE INDEX IF NOT EXISTS "exa_usage_log_2026_07_charged_org_created_at_idx" ON "public"."exa_usage_log_2026_07" ("organization_id", "created_at") WHERE "organization_id" IS NOT NULL AND "charged_to_balance" = true AND "cost_microdollars" > 0',
      'CREATE TABLE IF NOT EXISTS "public"."exa_usage_log_2026_08" PARTITION OF "public"."exa_usage_log" FOR VALUES FROM (\'2026-08-01\') TO (\'2026-09-01\')',
      'CREATE INDEX IF NOT EXISTS "exa_usage_log_2026_08_charged_created_at_idx" ON "public"."exa_usage_log_2026_08" ("created_at") WHERE "charged_to_balance" = true AND "cost_microdollars" > 0',
      'CREATE INDEX IF NOT EXISTS "exa_usage_log_2026_08_charged_org_created_at_idx" ON "public"."exa_usage_log_2026_08" ("organization_id", "created_at") WHERE "organization_id" IS NOT NULL AND "charged_to_balance" = true AND "cost_microdollars" > 0',
    ]);
  });
});

describe('compute usage charge partitions', () => {
  test('provisions current and next two monthly partitions', async () => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };

    const result = await provisionComputeUsageChargePartitions(
      fakeDb as never,
      new Date(2026, 7, 4, 12)
    );

    expect(result).toEqual({
      created: [
        'compute_usage_charge_2026_08',
        'compute_usage_charge_2026_09',
        'compute_usage_charge_2026_10',
      ],
      errors: [],
    });
    expect(statements).toHaveLength(3);
    expect(statements[0]).toContain(
      'PARTITION OF "public"."compute_usage_charge" FOR VALUES FROM (\'2026-08-01\') TO (\'2026-09-01\')'
    );
    expect(statements[1]).toContain('"compute_usage_charge_2026_09"');
    expect(statements[2]).toContain('"compute_usage_charge_2026_10"');
  });
});

describe('Enkrypt usage partitions', () => {
  test.each([
    { now: new Date('2026-11-30T23:59:00Z'), months: ['2026-11', '2026-12', '2027-01', '2027-02'] },
    { now: new Date('2026-12-31T23:59:00Z'), months: ['2026-12', '2027-01', '2027-02', '2027-03'] },
    { now: new Date('2028-01-31T23:59:00Z'), months: ['2028-01', '2028-02', '2028-03', '2028-04'] },
    {
      now: new Date('2026-12-01T00:30:00+01:00'),
      months: ['2026-11', '2026-12', '2027-01', '2027-02'],
    },
    {
      now: new Date('2026-11-30T23:30:00-01:00'),
      months: ['2026-12', '2027-01', '2027-02', '2027-03'],
    },
  ])('provisions complete months across rollover from $now', async ({ now, months }) => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };

    const result = await provisionEnkryptUsagePartitions(fakeDb as never, now);
    const names = months.slice(0, 3).map(month => `enkrypt_usage_v2_${month.replace('-', '_')}`);

    expect(result).toEqual({ created: names, errors: [] });
    expect(statements).toEqual(
      names.map(
        (name, index) =>
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."enkrypt_usage_v2" FOR VALUES FROM ('${months[index]}-01T00:00:00.000Z') TO ('${months[index + 1]}-01T00:00:00.000Z')`
      )
    );
  });

  test('uses the current month when no date is supplied', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 5, 15, 12));
    const fakeDb = { execute: jest.fn().mockResolvedValue({ rows: [] }) };

    try {
      await expect(provisionEnkryptUsagePartitions(fakeDb as never)).resolves.toEqual({
        created: [
          'enkrypt_usage_v2_2026_06',
          'enkrypt_usage_v2_2026_07',
          'enkrypt_usage_v2_2026_08',
        ],
        errors: [],
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('repeats idempotent DDL without altering existing partitions', async () => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };
    const now = new Date(2026, 7, 4, 12);

    const first = await provisionEnkryptUsagePartitions(fakeDb as never, now);
    const second = await provisionEnkryptUsagePartitions(fakeDb as never, now);

    expect(first.errors).toEqual([]);
    expect(second).toEqual(first);
    expect(statements).toHaveLength(6);
    expect(statements.slice(3)).toEqual(statements.slice(0, 3));
    expect(statements.every(statement => statement.startsWith('CREATE TABLE IF NOT EXISTS '))).toBe(
      true
    );
  });

  test.each([new Error('permission denied'), 'connection lost'])(
    'reports a failed month and continues provisioning later months: %s',
    async error => {
      const fakeDb = {
        execute: jest
          .fn()
          .mockResolvedValueOnce({ rows: [] })
          .mockRejectedValueOnce(error)
          .mockResolvedValue({ rows: [] }),
      };
      const now = new Date(2026, 10, 15, 12);

      await expect(provisionEnkryptUsagePartitions(fakeDb as never, now)).resolves.toEqual({
        created: ['enkrypt_usage_v2_2026_11', 'enkrypt_usage_v2_2027_01'],
        errors: [{ name: 'enkrypt_usage_v2_2026_12', error }],
      });
      expect(fakeDb.execute).toHaveBeenCalledTimes(3);

      await expect(provisionEnkryptUsagePartitions(fakeDb as never, now)).resolves.toEqual({
        created: [
          'enkrypt_usage_v2_2026_11',
          'enkrypt_usage_v2_2026_12',
          'enkrypt_usage_v2_2027_01',
        ],
        errors: [],
      });
    }
  );

  test.each(['America/New_York', 'Asia/Tokyo'])(
    'extends the migration partitions with UTC boundaries in database timezone %s',
    async timeZone => {
      const now = new Date();
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 3, 1));
      const rollback = new Error('rollback Enkrypt timezone partitions');
      await expect(
        db.transaction(async tx => {
          await tx.execute(sql`SELECT set_config('TimeZone', ${timeZone}, true)`);
          const result = await provisionEnkryptUsagePartitions(tx, start);
          expect(result.errors).toEqual([]);
          await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
          const bounds = await tx.execute(sql`
            SELECT relname AS name, pg_get_expr(relpartbound, oid) AS bounds
            FROM pg_class
            WHERE relnamespace = 'public'::regnamespace AND relname IN (${sql.join(
              result.created.map(name => sql`${name}`),
              sql`, `
            )})
            ORDER BY relname
          `);
          expect(bounds.rows).toEqual(
            result.created.map((name, offset) => {
              const from = new Date(
                Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + offset, 1)
              );
              const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
              return {
                name,
                bounds: `FOR VALUES FROM ('${from.toISOString().slice(0, 10)} 00:00:00+00') TO ('${to.toISOString().slice(0, 10)} 00:00:00+00')`,
              };
            })
          );
          throw rollback;
        })
      ).rejects.toBe(rollback);
    }
  );
});

describe('microdollar usage partitions', () => {
  const now = new Date('2026-12-31T23:30:00-01:00');
  const names = [
    'microdollar_usage_v2_2027_01',
    'microdollar_usage_v2_2027_02',
    'microdollar_usage_v2_2027_03',
  ];
  function createPartitionDb() {
    const mockExecute = () =>
      jest
        .fn<Promise<{ rows: Array<{ attached: boolean }> }>, [SQL]>()
        .mockResolvedValue({ rows: [{ attached: false }] });
    const execute = mockExecute();
    const tx = { execute: mockExecute() };
    const transaction = jest.fn(async (run: (db: typeof tx) => Promise<void>) => run(tx));
    return { execute, transaction, tx };
  }

  test('attaches new UTC months with the bootstrap vacuum settings and only inherited indexes', async () => {
    const rollback = new Error('rollback future partitions');
    await expect(
      db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        const future = new Date('2098-12-31T23:30:00-01:00');
        const expected = [
          'microdollar_usage_v2_2099_01',
          'microdollar_usage_v2_2099_02',
          'microdollar_usage_v2_2099_03',
        ];
        const result = await provisionMicrodollarUsagePartitions(tx, future);
        expect(result).toEqual({ created: expected, errors: [] });
        const { rows } = await tx.execute(sql`
        SELECT child.relname, child.reloptions = bootstrap.reloptions AS tuned,
          (SELECT count(*)::int FROM pg_index i JOIN pg_inherits h ON h.inhrelid = i.indexrelid
           WHERE i.indrelid = child.oid AND i.indisvalid) AS attached_indexes,
          (SELECT count(*)::int FROM pg_index i WHERE i.indrelid = child.oid) AS total_indexes,
          (SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i
           JOIN pg_inherits h ON h.inhrelid = i.indexrelid
           WHERE i.indrelid = child.oid AND i.indisvalid
             AND h.inhparent = 'public."IDX_microdollar_usage_v2_org_numeric_created_at"'::regclass)
           AS organization_index
        FROM pg_inherits p JOIN pg_class child ON child.oid = p.inhrelid
        CROSS JOIN pg_class bootstrap
        WHERE p.inhparent = 'public.microdollar_usage_v2'::regclass
          AND bootstrap.oid = 'public.microdollar_usage_v2_2025_04'::regclass
          AND child.relname = ANY(${sql.param(expected)}::text[])
        ORDER BY child.relname
      `);
        expect(rows).toHaveLength(expected.length);
        for (const [position, relname] of expected.entries()) {
          const row = rows[position];
          expect(row).toMatchObject({
            relname,
            tuned: true,
            attached_indexes: 5,
            total_indexes: 5,
          });
          expect(row.organization_index).toContain(
            'USING btree (organization_numeric_id, created_at) WHERE (organization_numeric_id IS NOT NULL)'
          );
        }
        const probe = await tx.execute(sql`
        INSERT INTO microdollar_usage_v2 (id, created_at, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens)
        VALUES (gen_random_uuid(), '2099-01-01 00:00:00+00', 0, 0, 0, 0, 0)
        RETURNING tableoid::regclass::text AS leaf
      `);
        expect(probe.rows).toEqual([{ leaf: expected[0] }]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('skips locking the parent when leaves are already attached', async () => {
    const fakeDb = createPartitionDb();
    fakeDb.execute.mockResolvedValue({ rows: [{ attached: true }] });

    await expect(provisionMicrodollarUsagePartitions(fakeDb as never, now)).resolves.toEqual({
      created: names,
      errors: [],
    });
    expect(fakeDb.transaction).not.toHaveBeenCalled();
  });

  test('skips creation when another run attached the leaf before the parent lock', async () => {
    const fakeDb = createPartitionDb();
    fakeDb.execute
      .mockResolvedValueOnce({ rows: [{ attached: false }] })
      .mockResolvedValue({ rows: [{ attached: true }] });
    fakeDb.tx.execute.mockResolvedValue({ rows: [{ attached: true }] });

    await expect(provisionMicrodollarUsagePartitions(fakeDb as never, now)).resolves.toEqual({
      created: names,
      errors: [],
    });
    expect(fakeDb.transaction).toHaveBeenCalledTimes(1);
    expect(fakeDb.tx.execute).toHaveBeenCalledTimes(3);
  });

  test('reports a failed transaction and continues provisioning later months', async () => {
    const fakeDb = createPartitionDb();
    const error = new Error('lock timeout');
    fakeDb.transaction.mockRejectedValueOnce(error);

    await expect(provisionMicrodollarUsagePartitions(fakeDb as never, now)).resolves.toEqual({
      created: names.slice(1),
      errors: [{ name: names[0], error }],
    });
    expect(fakeDb.transaction).toHaveBeenCalledTimes(3);
  });
});

describe('hourly usage partitions', () => {
  test.each([
    { now: new Date('2026-11-30T23:59:00Z'), months: ['2026-11', '2026-12', '2027-01', '2027-02'] },
    { now: new Date('2026-12-31T23:59:00Z'), months: ['2026-12', '2027-01', '2027-02', '2027-03'] },
    {
      now: new Date('2026-11-30T23:30:00-01:00'),
      months: ['2026-12', '2027-01', '2027-02', '2027-03'],
    },
  ])('provisions complete UTC months from $now', async ({ now, months }) => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };

    const result = await provisionUsageHourlyPartitions(fakeDb as never, now);
    const names = months.slice(0, 3).map(month => `usage_hourly_${month.replace('-', '_')}`);

    expect(result).toEqual({ created: names, errors: [] });
    expect(statements).toEqual(
      names.map(
        (name, index) =>
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_hourly" FOR VALUES FROM ('${months[index]}-01T00:00:00.000Z') TO ('${months[index + 1]}-01T00:00:00.000Z')`
      )
    );
  });

  test('reports a failed month and continues provisioning later months', async () => {
    const error = new Error('permission denied');
    const fakeDb = {
      execute: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ rows: [] }),
    };

    await expect(
      provisionUsageHourlyPartitions(fakeDb as never, new Date('2026-11-15T12:00:00Z'))
    ).resolves.toEqual({
      created: ['usage_hourly_2026_11', 'usage_hourly_2027_01'],
      errors: [{ name: 'usage_hourly_2026_12', error }],
    });
  });

  test('is idempotent against the migrated database and routes rows by hour', async () => {
    const now = new Date('2026-11-15T12:00:00Z');
    const rollback = new Error('rollback hourly usage partitions');
    await expect(
      db.transaction(async tx => {
        const result = await provisionUsageHourlyPartitions(tx, now);
        expect(result.errors).toEqual([]);
        await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
        await tx.execute(sql`
          INSERT INTO usage_hourly (
            hour, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
            cost_microdollars, market_cost_microdollars, latency_ms_sum, generation_time_ms_sum,
            user_numeric_id, request_count, error_count, cancelled_count, latency_count,
            generation_time_count, is_user_byok, is_free
          ) VALUES (
            '2026-12-31 23:00:00+00', 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, false, false
          )
        `);
        const routed = await tx.execute(sql`
          SELECT tableoid::regclass::text AS partition FROM usage_hourly
          WHERE hour = '2026-12-31 23:00:00+00'
        `);
        expect(routed.rows).toEqual([{ partition: 'usage_hourly_2026_12' }]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('the backfill migration created a partition for every month from 2025-04 through 2026-10', async () => {
    const expected = Array.from({ length: 19 }, (_, index) => {
      const from = new Date(Date.UTC(2025, 3 + index, 1)).toISOString().slice(0, 7);
      const to = new Date(Date.UTC(2025, 4 + index, 1)).toISOString().slice(0, 7);
      return {
        name: `usage_hourly_${from.replace('-', '_')}`,
        bounds: `FOR VALUES FROM ('${from}-01 00:00:00+00') TO ('${to}-01 00:00:00+00')`,
      };
    });
    const rollback = new Error('rollback hourly usage partitions');
    await expect(
      db.transaction(async tx => {
        // Bounds print in the session time zone.
        await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
        const result = await tx.execute<{ name: string; bounds: string }>(sql`
          SELECT child.relname AS name, pg_get_expr(child.relpartbound, child.oid) AS bounds
          FROM pg_inherits
          JOIN pg_class child ON child.oid = pg_inherits.inhrelid
          WHERE pg_inherits.inhparent = 'public.usage_hourly'::regclass
            AND child.relname BETWEEN 'usage_hourly_2025_04' AND 'usage_hourly_2026_10'
          ORDER BY child.relname
        `);
        expect(result.rows).toEqual(expected);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('the backfill migration can be applied again and routes rows of its months', async () => {
    const migrationFile = readFileSync(
      join(
        process.cwd(),
        '../../packages/db/src/migrations/0399_usage_hourly_partitions_from_2025_04.sql'
      ),
      'utf8'
    );
    const statements = migrationFile.split('--> statement-breakpoint').map(s => s.trim());
    // Drizzle runs all pending migrations in one transaction, so the partition DDL
    // and its lock_timeout must be fenced into their own.
    expect(
      statements.map(statement =>
        statement
          .replace(/^--.*$/gm, '')
          .trim()
          .split(/\s/)[0]
          .replace(/;$/, '')
      )
    ).toEqual(['COMMIT', 'BEGIN', 'SET', 'DO', 'COMMIT', 'BEGIN']);
    const partitionStatements = statements.slice(2, 4);
    const rollback = new Error('rollback hourly usage partitions');
    await expect(
      db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        for (const statement of partitionStatements) await tx.execute(sql.raw(statement));
        await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
        await tx.execute(sql`
          INSERT INTO usage_hourly (
            hour, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
            cost_microdollars, market_cost_microdollars, latency_ms_sum, generation_time_ms_sum,
            user_numeric_id, request_count, error_count, cancelled_count, latency_count,
            generation_time_count, is_user_byok, is_free
          ) SELECT
            hour, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, false, false
          FROM (VALUES
            ('2025-04-01 00:00:00+00'::timestamptz),
            ('2025-04-30 23:00:00+00'),
            ('2026-10-31 23:00:00+00')
          ) AS hours(hour)
        `);
        const routed = await tx.execute(sql`
          SELECT hour, tableoid::regclass::text AS partition FROM usage_hourly ORDER BY hour
        `);
        expect(routed.rows.map(row => row.partition)).toEqual([
          'usage_hourly_2025_04',
          'usage_hourly_2025_04',
          'usage_hourly_2026_10',
        ]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});

describe('daily usage partitions', () => {
  test.each([
    { now: new Date('2026-11-30T23:59:00Z'), months: ['2026-11', '2026-12', '2027-01', '2027-02'] },
    { now: new Date('2026-12-31T23:59:00Z'), months: ['2026-12', '2027-01', '2027-02', '2027-03'] },
    {
      now: new Date('2026-11-30T23:30:00-01:00'),
      months: ['2026-12', '2027-01', '2027-02', '2027-03'],
    },
  ])('provisions complete UTC months with date bounds from $now', async ({ now, months }) => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };

    const result = await provisionUsageDailyPartitions(fakeDb as never, now);
    const names = months.slice(0, 3).map(month => `usage_daily_${month.replace('-', '_')}`);

    expect(result).toEqual({ created: names, errors: [] });
    expect(statements).toEqual(
      names.map(
        (name, index) =>
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_daily" FOR VALUES FROM ('${months[index]}-01') TO ('${months[index + 1]}-01')`
      )
    );
  });

  test('uses the current month when no date is supplied', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-15T12:00:00Z'));
    const fakeDb = { execute: jest.fn().mockResolvedValue({ rows: [] }) };

    try {
      await expect(provisionUsageDailyPartitions(fakeDb as never)).resolves.toEqual({
        created: ['usage_daily_2026_06', 'usage_daily_2026_07', 'usage_daily_2026_08'],
        errors: [],
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('reports a failed month and continues provisioning later months', async () => {
    const error = new Error('permission denied');
    const fakeDb = {
      execute: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ rows: [] }),
    };

    await expect(
      provisionUsageDailyPartitions(fakeDb as never, new Date('2026-11-15T12:00:00Z'))
    ).resolves.toEqual({
      created: ['usage_daily_2026_11', 'usage_daily_2027_01'],
      errors: [{ name: 'usage_daily_2026_12', error }],
    });
    expect(fakeDb.execute).toHaveBeenCalledTimes(3);
  });

  test.each(['America/New_York', 'Asia/Tokyo'])(
    'is idempotent against the migrated database, extends it, and routes rows by day in database timezone %s',
    async timeZone => {
      const rollback = new Error('rollback daily usage partitions');
      await expect(
        db.transaction(async tx => {
          await tx.execute(sql`SELECT set_config('TimeZone', ${timeZone}, true)`);
          // 2027-02 is the last month the migration created; 2027-03 and 2027-04 are new.
          const result = await provisionUsageDailyPartitions(tx, new Date('2027-02-15T12:00:00Z'));
          expect(result).toEqual({
            created: ['usage_daily_2027_02', 'usage_daily_2027_03', 'usage_daily_2027_04'],
            errors: [],
          });
          const again = await provisionUsageDailyPartitions(tx, new Date('2027-02-15T12:00:00Z'));
          expect(again).toEqual(result);
          await tx.execute(sql`
            INSERT INTO usage_daily (
              day, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
              cost_microdollars, market_cost_microdollars, latency_ms_sum, generation_time_ms_sum,
              user_numeric_id, request_count, error_count, cancelled_count, latency_count,
              generation_time_count, is_user_byok, is_free
            ) SELECT
              day, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, false, false
            FROM (VALUES
              ('2026-12-31'::date),
              ('2027-01-01'),
              ('2027-02-28'),
              ('2027-03-01'),
              ('2027-03-31'),
              ('2027-04-30')
            ) AS days(day)
          `);
          const routed = await tx.execute(sql`
            SELECT day::text AS day, tableoid::regclass::text AS partition
            FROM usage_daily ORDER BY day
          `);
          expect(routed.rows).toEqual([
            { day: '2026-12-31', partition: 'usage_daily_2026_12' },
            { day: '2027-01-01', partition: 'usage_daily_2027_01' },
            { day: '2027-02-28', partition: 'usage_daily_2027_02' },
            { day: '2027-03-01', partition: 'usage_daily_2027_03' },
            { day: '2027-03-31', partition: 'usage_daily_2027_03' },
            { day: '2027-04-30', partition: 'usage_daily_2027_04' },
          ]);
          throw rollback;
        })
      ).rejects.toBe(rollback);
    }
  );

  test('the migration created a partition for every month from 2025-04 through 2027-02', async () => {
    const expected = Array.from({ length: 23 }, (_, index) => {
      const from = new Date(Date.UTC(2025, 3 + index, 1)).toISOString().slice(0, 7);
      const to = new Date(Date.UTC(2025, 4 + index, 1)).toISOString().slice(0, 7);
      return {
        name: `usage_daily_${from.replace('-', '_')}`,
        bounds: `FOR VALUES FROM ('${from}-01') TO ('${to}-01')`,
      };
    });
    expect(expected[0].name).toBe('usage_daily_2025_04');
    expect(expected.at(-1)?.name).toBe('usage_daily_2027_02');
    const result = await db.execute<{ name: string; bounds: string }>(sql`
      SELECT child.relname AS name, pg_get_expr(child.relpartbound, child.oid) AS bounds
      FROM pg_inherits
      JOIN pg_class child ON child.oid = pg_inherits.inhrelid
      WHERE pg_inherits.inhparent = 'public.usage_daily'::regclass
        AND child.relname BETWEEN 'usage_daily_2025_04' AND 'usage_daily_2027_02'
      ORDER BY child.relname
    `);
    expect(result.rows).toEqual(expected);
  });
});

describe('Auto routing session partitions', () => {
  const migrationsDir = join(process.cwd(), '../../packages/db/src/migrations');
  const migrationTag = (
    JSON.parse(readFileSync(join(migrationsDir, 'meta/_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    }
  ).entries.find(entry => entry.tag.endsWith('_auto_routing_session_hourly'))?.tag;
  const utcMonth = (now: Date, offset: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const partitionName = (month: Date) =>
    `auto_routing_session_hourly_${month.toISOString().slice(0, 7).replace('-', '_')}`;
  const partitionBounds = (month: Date) =>
    `FOR VALUES FROM ('${month.toISOString().slice(0, 10)} 00:00:00+00') TO ('${utcMonth(month, 1).toISOString().slice(0, 10)} 00:00:00+00')`;

  async function partitions(tx: Pick<typeof db, 'execute'>) {
    // Bounds print in the session time zone.
    await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
    const result = await tx.execute<{ name: string; bounds: string }>(sql`
      SELECT child.relname AS name, pg_get_expr(child.relpartbound, child.oid) AS bounds
      FROM pg_inherits
      JOIN pg_class child ON child.oid = pg_inherits.inhrelid
      WHERE pg_inherits.inhparent = 'public.auto_routing_session_hourly'::regclass
      ORDER BY child.relname
    `);
    return result.rows;
  }

  test.each([
    { now: new Date('2026-11-30T23:59:00Z'), months: ['2026-11', '2026-12', '2027-01', '2027-02'] },
    { now: new Date('2026-12-31T23:59:00Z'), months: ['2026-12', '2027-01', '2027-02', '2027-03'] },
    {
      now: new Date('2026-11-30T23:30:00-01:00'),
      months: ['2026-12', '2027-01', '2027-02', '2027-03'],
    },
  ])('provisions complete UTC months from $now', async ({ now, months }) => {
    const statements: string[] = [];
    const dialect = new PgDialect();
    const fakeDb = {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      },
    };

    const result = await provisionAutoRoutingSessionHourlyPartitions(fakeDb as never, now);
    const names = months
      .slice(0, 3)
      .map(month => `auto_routing_session_hourly_${month.replace('-', '_')}`);

    expect(result).toEqual({ created: names, errors: [] });
    expect(statements).toEqual(
      names.map(
        (name, index) =>
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."auto_routing_session_hourly" FOR VALUES FROM ('${months[index]}-01T00:00:00.000Z') TO ('${months[index + 1]}-01T00:00:00.000Z')`
      )
    );
  });

  test('reports a failed month and continues provisioning later months', async () => {
    const error = new Error('permission denied');
    const fakeDb = {
      execute: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ rows: [] }),
    };

    await expect(
      provisionAutoRoutingSessionHourlyPartitions(fakeDb as never, new Date('2026-11-15T12:00:00Z'))
    ).resolves.toEqual({
      created: ['auto_routing_session_hourly_2026_11', 'auto_routing_session_hourly_2027_01'],
      errors: [{ name: 'auto_routing_session_hourly_2026_12', error }],
    });
  });

  test('maintenance creates the month after the migration window and routes rows into it', async () => {
    const start = utcMonth(new Date(), 3);
    const next = utcMonth(start, 3);
    const rollback = new Error('rollback session partitions');
    await expect(
      db.transaction(async tx => {
        await tx.execute(sql`SELECT set_config('TimeZone', 'America/New_York', true)`);
        expect((await provisionAutoRoutingSessionHourlyPartitions(tx, start)).errors).toEqual([]);
        const result = await provisionAutoRoutingSessionHourlyPartitions(tx, next);
        expect(result).toEqual({
          created: [0, 1, 2].map(offset => partitionName(utcMonth(next, offset))),
          errors: [],
        });
        expect(await provisionAutoRoutingSessionHourlyPartitions(tx, next)).toEqual(result);
        expect(await partitions(tx)).toContainEqual({
          name: partitionName(next),
          bounds: partitionBounds(next),
        });
        await tx.execute(sql`
          INSERT INTO auto_routing_session_hourly (
            hour, user_numeric_id, organization_numeric_id, session_key, routing_type, request_count
          ) VALUES
            (${next.toISOString()}, 1, 2, 9223372036854775807, 1, 3),
            (${new Date(next.getTime() - 3_600_000).toISOString()}, 1, NULL, NULL, 2, 1)
        `);
        const routed = await tx.execute<{ partition: string }>(sql`
          SELECT tableoid::regclass::text AS partition FROM auto_routing_session_hourly
          ORDER BY hour
        `);
        expect(routed.rows).toEqual([
          { partition: partitionName(utcMonth(next, -1)) },
          { partition: partitionName(next) },
        ]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('rejects routing types outside Auto, Manual and Unknown', async () => {
    await expect(
      db.transaction(async tx => {
        await provisionAutoRoutingSessionHourlyPartitions(tx, new Date('2026-12-01T00:00:00Z'));
        await tx.execute(sql`
          INSERT INTO auto_routing_session_hourly (hour, routing_type, request_count)
          VALUES ('2026-12-01T00:00:00Z', 4, 1)
        `);
      })
    ).rejects.toMatchObject({
      cause: expect.objectContaining({
        constraint: 'auto_routing_session_hourly_routing_type_check',
      }),
    });
  });

  test('rejects a duplicate key, treating NULL organization and session key as one value', async () => {
    const insert = (
      tx: Pick<typeof db, 'execute'>,
      organization: number | null,
      session: string | null
    ) =>
      tx.execute(sql`
        INSERT INTO auto_routing_session_hourly (
          hour, user_numeric_id, organization_numeric_id, session_key, routing_type, request_count
        ) VALUES ('2026-12-10T14:00:00Z', 42, ${organization}, ${session}, 2, 1)
      `);
    for (const [organization, session] of [
      [7, '9001'],
      [null, null],
    ] as const) {
      await expect(
        db.transaction(async tx => {
          const result = await provisionAutoRoutingSessionHourlyPartitions(
            tx,
            new Date('2026-12-10T14:00:00Z')
          );
          expect(result.errors).toEqual([]);
          await insert(tx, organization, session);
          await insert(tx, organization, session);
        })
      ).rejects.toMatchObject({
        // Partitions name their copy of the constraint, so match the unique violation.
        cause: expect.objectContaining({
          code: '23505',
          table: 'auto_routing_session_hourly_2026_12',
        }),
      });
    }
  });

  test('the migration applies on a database with existing rollups and leaves them unchanged', async () => {
    const statements = readFileSync(join(migrationsDir, `${migrationTag}.sql`), 'utf8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    const rollback = new Error('rollback session migration');
    await expect(
      db.transaction(async tx => {
        // PostgreSQL now() is fixed for this transaction, including the migration's DO block.
        const clock = await tx.execute<{ month: string }>(sql`
          SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-01') AS month
        `);
        const now = new Date(clock.rows[0].month + 'T00:00:00Z');
        const hour = now.toISOString();
        const snapshot = async (tx: Pick<typeof db, 'execute'>) => {
          const counts: string[] = [];
          for (const table of ['usage_hourly', 'auto_routing_usage_hourly', 'usage_hourly_hours']) {
            const result = await tx.execute<{ rows: string }>(
              sql`SELECT count(*)::text AS rows FROM ${sql.identifier(table)} WHERE hour = ${hour}`
            );
            counts.push(result.rows[0].rows);
          }
          return counts;
        };
        await tx.execute(sql`
          INSERT INTO usage_hourly (
            hour, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
            cost_microdollars, market_cost_microdollars, latency_ms_sum, generation_time_ms_sum,
            user_numeric_id, request_count, error_count, cancelled_count, latency_count,
            generation_time_count, is_user_byok, is_free
          ) VALUES (${hour}, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, false, false)
        `);
        await tx.execute(sql`
          INSERT INTO auto_routing_usage_hourly (
            hour, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
            cost_microdollars, market_cost_microdollars, latency_ms_sum, generation_time_ms_sum,
            user_numeric_id, request_count, error_count, cancelled_count, latency_count,
            generation_time_count
          ) VALUES (${hour}, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1)
        `);
        await tx.execute(sql`
          INSERT INTO usage_hourly_hours (hour, rows) VALUES (${hour}, 1) ON CONFLICT DO NOTHING
        `);
        const before = await snapshot(tx);
        await tx.execute(
          sql`DROP TABLE auto_routing_session_hourly, auto_routing_session_hourly_hours`
        );
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        for (const statement of statements) await tx.execute(sql.raw(statement));

        expect(await snapshot(tx)).toEqual(before);
        expect(await partitions(tx)).toEqual(
          [0, 1, 2].map(offset => ({
            name: partitionName(utcMonth(now, offset)),
            bounds: partitionBounds(utcMonth(now, offset)),
          }))
        );
        const indexes = await tx.execute<{ indexname: string }>(sql`
          SELECT indexname FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = 'auto_routing_session_hourly'
          ORDER BY indexname
        `);
        expect(indexes.rows.map(row => row.indexname)).toEqual([
          'IDX_auto_routing_session_hourly_hour',
          'IDX_auto_routing_session_hourly_org_hour',
          'IDX_auto_routing_session_hourly_user_hour',
          'UQ_auto_routing_session_hourly',
        ]);
        await tx.execute(sql`
          INSERT INTO auto_routing_session_hourly_hours (hour, rows) VALUES (${hour}, 0)
        `);
        const marker = await tx.execute(sql`
          SELECT general_usage_built_at, general_usage_matches, build_version
          FROM auto_routing_session_hourly_hours WHERE hour = ${hour}
        `);
        expect(marker.rows).toEqual([
          { general_usage_built_at: null, general_usage_matches: false, build_version: 1 },
        ]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});

test('provisions both manual label tables across UTC year rollover and retries a failed leaf', async () => {
  const now = new Date('2027-01-01T00:30:00+01:00');
  const months = ['2026-12', '2027-01', '2027-02', '2027-03'];
  const names = months
    .slice(0, 3)
    .flatMap(month =>
      ['manual_request_labels', 'manual_request_label_attempts'].map(
        parent => parent + '_' + month.replace('-', '_')
      )
    );
  const statements: string[] = [];
  const dialect = new PgDialect();
  const error = new Error('failed leaf');
  const fakeDb = {
    execute: async (query: SQL) => {
      statements.push(dialect.sqlToQuery(query).sql);
      if (statements.length === 2) throw error;
      return { rows: [] };
    },
  };
  expect(await provisionManualRequestLabelPartitions(fakeDb as never, now)).toEqual({
    created: names.filter(name => name !== names[1]),
    errors: [{ name: names[1], error }],
  });
  expect(await provisionManualRequestLabelPartitions(fakeDb as never, now)).toEqual({
    created: names,
    errors: [],
  });
  const expected = names.map((name, index) => {
    const month = Math.floor(index / 2);
    const parent = name.slice(0, -8);
    return `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."${parent}" FOR VALUES FROM ('${months[month]}-01T00:00:00.000Z') TO ('${months[month + 1]}-01T00:00:00.000Z')`;
  });
  expect(statements).toEqual([...expected, ...expected]);
});
