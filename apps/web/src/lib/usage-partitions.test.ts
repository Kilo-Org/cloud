import {
  buildExaUsageLogPartitionIndexDefinitions,
  buildExaUsageLogPartitionIndexDropStatement,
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

const TEST_API_ROLES = ['anon', 'authenticated', 'service_role'] as const;
const TEST_RUNTIME_ROLES = ['kilocode_web', 'kilocode_worker'] as const;
const API_ROLE_FILTER =
  "SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')";
const MIGRATION_0654_SQL_PATH = join(
  __dirname,
  '../../../../packages/db/src/migrations/0654_harden_public_schema_default_and_post_0549_privileges.sql'
);
const RESTRICT_USAGE_VIEW_SQL_PATH = join(
  __dirname,
  '../../../../services/sts/sql/restrict-usage-view.sql'
);
const VIEW_OWNER_ROLE = 'privilege_regression_view_owner';

type SqlExecutor = { execute: (query: SQL) => Promise<unknown> };

async function ensureTestRoles(tx: SqlExecutor, roles: readonly string[]): Promise<void> {
  await tx.execute(
    sql`SELECT pg_catalog.pg_advisory_xact_lock(hashtext('kilocode_privilege_regression_roles'))`
  );
  for (const role of roles) {
    await tx.execute(
      sql.raw(
        `DO $$ BEGIN IF pg_catalog.to_regrole('${role}') IS NULL THEN EXECUTE 'CREATE ROLE ${role} NOLOGIN'; END IF; END $$;`
      )
    );
  }
}

async function exposeTableToTestPrincipals(executor: SqlExecutor, relation: string) {
  for (const target of ['PUBLIC', ...TEST_API_ROLES]) {
    await executor.execute(sql.raw(`GRANT ALL ON TABLE ${relation} TO ${target}`));
  }
}

async function revokeViewGrants(executor: SqlExecutor): Promise<void> {
  for (const target of ['PUBLIC', ...TEST_API_ROLES]) {
    await executor.execute(
      sql.raw(`REVOKE ALL ON TABLE public.microdollar_usage_with_metadata FROM ${target}`)
    );
    await executor.execute(
      sql.raw(`REVOKE ALL (id) ON TABLE public.microdollar_usage_with_metadata FROM ${target}`)
    );
  }
}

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
    expect(statements).toHaveLength(names.length);
    for (const [index, name] of names.entries()) {
      expect(statements[index]).toMatch(/^DO \$\$[\s\S]*END \$\$;$/);
      expect(statements[index]).toContain(
        `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_hourly" FOR VALUES FROM ('${months[index]}-01T00:00:00.000Z') TO ('${months[index + 1]}-01T00:00:00.000Z');`
      );
      expect(statements[index]).toContain(
        `REVOKE ALL ON TABLE "public"."${name}" FROM PUBLIC RESTRICT;`
      );
      expect(statements[index]).toContain(
        "FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::text[] LOOP"
      );
      expect(statements[index]).toContain('pg_catalog.to_regrole(api_role) IS NOT NULL');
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
      provisionUsageHourlyPartitions(fakeDb as never, new Date('2026-11-15T12:00:00Z'))
    ).resolves.toEqual({
      created: ['usage_hourly_2026_11', 'usage_hourly_2027_01'],
      errors: [{ name: 'usage_hourly_2026_12', error }],
    });
  });

  test('creates new months without inherited PUBLIC or API role privileges', async () => {
    const rollback = new Error('rollback hourly partition privilege test');
    await expect(
      db.transaction(async tx => {
        await ensureTestRoles(tx, TEST_API_ROLES);
        await tx.execute(sql`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO PUBLIC`);
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC`
        );
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon, authenticated, service_role`
        );
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role`
        );
        const result = await provisionUsageHourlyPartitions(tx, new Date('2027-05-15T12:00:00Z'));
        expect(result.errors).toEqual([]);
        const { rows } = await tx.execute<{ restricted_access: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class c,
                LATERAL pg_catalog.aclexplode(
                  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
                ) AS acl
              WHERE c.oid = 'public.usage_hourly_2027_05'::regclass
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS restricted_access
          `)
        );
        expect(rows).toEqual([{ restricted_access: false }]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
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
    expect(statements).toHaveLength(names.length);
    for (const [index, name] of names.entries()) {
      expect(statements[index]).toMatch(/^DO \$\$[\s\S]*END \$\$;$/);
      expect(statements[index]).toContain(
        `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."usage_daily" FOR VALUES FROM ('${months[index]}-01') TO ('${months[index + 1]}-01');`
      );
      expect(statements[index]).toContain(
        `REVOKE ALL ON TABLE "public"."${name}" FROM PUBLIC RESTRICT;`
      );
      expect(statements[index]).toContain(
        "FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::text[] LOOP"
      );
      expect(statements[index]).toContain('pg_catalog.to_regrole(api_role) IS NOT NULL');
    }
  });

  test('creates new months without inherited PUBLIC or API role privileges', async () => {
    const rollback = new Error('rollback daily partition privilege test');
    await expect(
      db.transaction(async tx => {
        await ensureTestRoles(tx, TEST_API_ROLES);
        await tx.execute(sql`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO PUBLIC`);
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC`
        );
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon, authenticated, service_role`
        );
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role`
        );
        const result = await provisionUsageDailyPartitions(tx, new Date('2027-05-15T12:00:00Z'));
        expect(result.errors).toEqual([]);
        const { rows } = await tx.execute<{ restricted_access: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class c,
                LATERAL pg_catalog.aclexplode(
                  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
                ) AS acl
              WHERE c.oid = 'public.usage_daily_2027_05'::regclass
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS restricted_access
          `)
        );
        expect(rows).toEqual([{ restricted_access: false }]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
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

describe('public schema privilege hardening migration', () => {
  test('revokes global defaults and post-0549 object privileges while preserving runtime routine access', async () => {
    const migrationSql = readFileSync(MIGRATION_0654_SQL_PATH, 'utf-8');
    const rollback = new Error('rollback 0653 privilege regression test');
    await expect(
      db.transaction(async tx => {
        await ensureTestRoles(tx, [...TEST_API_ROLES, ...TEST_RUNTIME_ROLES]);
        for (const target of ['PUBLIC', ...TEST_API_ROLES]) {
          await tx.execute(sql.raw(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${target}`));
          await tx.execute(sql.raw(`ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO ${target}`));
          await tx.execute(sql.raw(`ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO ${target}`));
          await tx.execute(
            sql.raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${target}`)
          );
          await tx.execute(
            sql.raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${target}`)
          );
          await tx.execute(
            sql.raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO ${target}`)
          );
        }
        await tx.execute(
          sql.raw('ALTER VIEW public.microdollar_usage_with_metadata RESET (security_invoker)')
        );
        await exposeTableToTestPrincipals(tx, 'public.microdollar_usage_with_metadata');
        await exposeTableToTestPrincipals(tx, 'public.microdollar_usage_v2');
        await exposeTableToTestPrincipals(tx, 'public.microdollar_usage_v2_2025_03');
        await exposeTableToTestPrincipals(tx, 'public.usage_machine');
        for (const target of ['PUBLIC', ...TEST_API_ROLES]) {
          await tx.execute(
            sql.raw(`GRANT SELECT (machine_id) ON TABLE public.usage_machine TO ${target}`)
          );
          await tx.execute(
            sql.raw(
              `GRANT SELECT (id) ON TABLE public.microdollar_usage_with_metadata TO ${target}`
            )
          );
          await tx.execute(
            sql.raw(
              `GRANT ALL ON SEQUENCE public.usage_machine_machine_numeric_id_seq TO ${target}`
            )
          );
          await tx.execute(
            sql.raw(
              `GRANT EXECUTE ON ROUTINE public.cli_session_ingest_scope_revision() TO ${target}`
            )
          );
        }
        await tx.execute(
          sql`REVOKE EXECUTE ON ROUTINE public.cli_session_ingest_scope_revision() FROM kilocode_web, kilocode_worker`
        );

        await tx.execute(sql.raw(migrationSql));

        const { rows: defaultRows } = await tx.execute<{ exposed: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_default_acl d,
                LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl
              WHERE d.defaclrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
                AND (d.defaclnamespace = 0 OR d.defaclnamespace = 'public'::regnamespace)
                AND d.defaclobjtype IN ('r', 'S', 'f')
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS exposed
          `)
        );
        expect(defaultRows).toEqual([{ exposed: false }]);

        await tx.execute(sql.raw('CREATE TABLE public.privilege_regression_new_table (id int)'));
        await tx.execute(sql.raw('CREATE SEQUENCE public.privilege_regression_new_seq'));
        await tx.execute(
          sql.raw(
            "CREATE FUNCTION public.privilege_regression_new_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'"
          )
        );
        const { rows: createdRows } = await tx.execute<{ exposed: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class c,
                LATERAL pg_catalog.aclexplode(
                  COALESCE(
                    c.relacl,
                    pg_catalog.acldefault(
                      CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END,
                      c.relowner
                    )
                  )
                ) AS acl
              WHERE c.oid IN (
                'public.privilege_regression_new_table'::regclass,
                'public.privilege_regression_new_seq'::regclass
              )
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
              UNION ALL
              SELECT 1
              FROM pg_catalog.pg_proc p,
                LATERAL pg_catalog.aclexplode(
                  COALESCE(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
                ) AS acl
              WHERE p.oid = 'public.privilege_regression_new_fn()'::regprocedure
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS exposed
          `)
        );
        expect(createdRows).toEqual([{ exposed: false }]);

        const { rows: viewRows } = await tx.execute<{ hardened: boolean; exposed: boolean }>(
          sql.raw(`
            SELECT
              EXISTS (
                SELECT 1
                FROM pg_catalog.unnest(COALESCE(c.reloptions, ARRAY[]::text[])) AS opt(value)
                WHERE lower(opt.value) IN (
                  'security_invoker=true', 'security_invoker=on', 'security_invoker=1'
                )
              ) AS hardened,
              EXISTS (
                SELECT 1
                FROM pg_catalog.aclexplode(
                  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
                ) AS acl
                WHERE acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER})
              ) AS exposed
            FROM pg_catalog.pg_class c
            WHERE c.oid = 'public.microdollar_usage_with_metadata'::regclass
          `)
        );
        expect(viewRows).toEqual([{ hardened: true, exposed: false }]);

        const { rows: post0549Rows } = await tx.execute<{ exposed: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
                LATERAL pg_catalog.aclexplode(
                  COALESCE(
                    c.relacl,
                    pg_catalog.acldefault(
                      CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END,
                      c.relowner
                    )
                  )
                ) AS acl
              WHERE n.nspname = 'public'
                AND c.relkind IN ('r', 'p', 'S')
                AND (
                  c.relname LIKE 'microdollar_usage_v2%'
                  OR c.relname IN ('usage_machine', 'usage_machine_machine_numeric_id_seq')
                )
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS exposed
          `)
        );
        expect(post0549Rows).toEqual([{ exposed: false }]);

        const { rows: columnRows } = await tx.execute<{ exposed: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class c
              JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
              CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
              WHERE n.nspname = 'public'
                AND (
                  (c.relname = 'usage_machine' AND a.attname = 'machine_id')
                  OR (c.relname = 'microdollar_usage_with_metadata' AND a.attname = 'id')
                )
                AND a.attacl IS NOT NULL
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS exposed
          `)
        );
        expect(columnRows).toEqual([{ exposed: false }]);

        const { rows: routineRows } = await tx.execute<{
          web_grant: boolean;
          worker_grant: boolean;
          public_grant: boolean;
          api_grant: boolean;
        }>(
          sql.raw(`
            SELECT
              pg_catalog.has_function_privilege(
                'kilocode_web',
                'public.cli_session_ingest_scope_revision()'::regprocedure,
                'EXECUTE'
              ) AS web_grant,
              pg_catalog.has_function_privilege(
                'kilocode_worker',
                'public.cli_session_ingest_scope_revision()'::regprocedure,
                'EXECUTE'
              ) AS worker_grant,
              EXISTS (
                SELECT 1
                FROM pg_catalog.aclexplode(
                  COALESCE(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
                ) AS acl
                WHERE acl.grantee = 0
              ) AS public_grant,
              EXISTS (
                SELECT 1
                FROM pg_catalog.aclexplode(
                  COALESCE(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
                ) AS acl
                WHERE acl.grantee IN (${API_ROLE_FILTER})
              ) AS api_grant
            FROM pg_catalog.pg_proc p
            WHERE p.oid = 'public.cli_session_ingest_scope_revision()'::regprocedure
          `)
        );
        expect(routineRows).toEqual([
          { web_grant: true, worker_grant: true, public_grant: false, api_grant: false },
        ]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  test('fails closed for another owner and passes after the owner remediates the view', async () => {
    const migrationSql = readFileSync(MIGRATION_0654_SQL_PATH, 'utf-8');
    const restrictViewSql = readFileSync(RESTRICT_USAGE_VIEW_SQL_PATH, 'utf-8');
    const rollback = new Error('rollback 0653 non-owner view regression test');
    await expect(
      db.transaction(async tx => {
        await ensureTestRoles(tx, [...TEST_API_ROLES, VIEW_OWNER_ROLE]);
        await tx.execute(sql.raw(`GRANT ${VIEW_OWNER_ROLE} TO CURRENT_USER`));
        await tx.execute(
          sql.raw('ALTER VIEW public.microdollar_usage_with_metadata RESET (security_invoker)')
        );
        await revokeViewGrants(tx);
        await tx.execute(
          sql.raw(`ALTER VIEW public.microdollar_usage_with_metadata OWNER TO ${VIEW_OWNER_ROLE}`)
        );

        await expect(
          tx.transaction(savepoint => savepoint.execute(sql.raw(restrictViewSql)))
        ).rejects.toMatchObject({
          cause: {
            code: 'P0001',
            message: expect.stringContaining(
              'public.microdollar_usage_with_metadata must be altered by its owner'
            ),
          },
        });

        await expect(
          tx.transaction(savepoint => savepoint.execute(sql.raw(migrationSql)))
        ).rejects.toMatchObject({
          cause: {
            code: 'P0001',
            message: expect.stringContaining(
              'public view microdollar_usage_with_metadata is owned by'
            ),
          },
        });

        await tx.execute(sql.raw(`SET ROLE ${VIEW_OWNER_ROLE}`));
        try {
          await tx.execute(
            sql.raw(
              'ALTER VIEW public.microdollar_usage_with_metadata SET (security_invoker = true)'
            )
          );
          for (const target of ['PUBLIC', ...TEST_API_ROLES]) {
            await tx.execute(
              sql.raw(`GRANT SELECT ON TABLE public.microdollar_usage_with_metadata TO ${target}`)
            );
            await tx.execute(
              sql.raw(
                `GRANT SELECT (id) ON TABLE public.microdollar_usage_with_metadata TO ${target}`
              )
            );
          }
        } finally {
          await tx.execute(sql.raw('RESET ROLE'));
        }

        await expect(
          tx.transaction(savepoint => savepoint.execute(sql.raw(migrationSql)))
        ).rejects.toMatchObject({
          cause: {
            code: 'P0001',
            message: expect.stringContaining(
              'public view microdollar_usage_with_metadata is owned by'
            ),
          },
        });

        await tx.execute(sql.raw(`SET ROLE ${VIEW_OWNER_ROLE}`));
        try {
          await tx.execute(sql.raw(restrictViewSql));
        } finally {
          await tx.execute(sql.raw('RESET ROLE'));
        }

        const { rows: remediatedRows } = await tx.execute<{
          hardened: boolean;
          table_exposed: boolean;
          column_exposed: boolean;
        }>(
          sql.raw(`
            SELECT
              EXISTS (
                SELECT 1
                FROM pg_catalog.unnest(COALESCE(c.reloptions, ARRAY[]::text[])) AS opt(value)
                WHERE lower(opt.value) IN (
                  'security_invoker=true', 'security_invoker=on', 'security_invoker=1'
                )
              ) AS hardened,
              EXISTS (
                SELECT 1
                FROM pg_catalog.aclexplode(
                  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
                ) AS acl
                WHERE acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER})
              ) AS table_exposed,
              EXISTS (
                SELECT 1
                FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = c.oid
                  AND a.attnum > 0
                  AND NOT a.attisdropped
                  AND a.attacl IS NOT NULL
                  AND EXISTS (
                    SELECT 1
                    FROM pg_catalog.aclexplode(a.attacl) AS acl
                    WHERE acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER})
                  )
              ) AS column_exposed
            FROM pg_catalog.pg_class c
            WHERE c.oid = 'public.microdollar_usage_with_metadata'::regclass
          `)
        );
        expect(remediatedRows).toEqual([
          { hardened: true, table_exposed: false, column_exposed: false },
        ]);

        await expect(
          tx.transaction(savepoint => savepoint.execute(sql.raw(migrationSql)))
        ).resolves.toBeDefined();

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
