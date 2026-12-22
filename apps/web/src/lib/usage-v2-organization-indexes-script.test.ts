import {
  parseUsageV2OrganizationIndexArgs,
  provisionUsageV2OrganizationIndexes,
} from '@/scripts/db/usage-v2-organization-indexes';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const newest = 'microdollar_usage_v2_2027_01';
const middle = 'microdollar_usage_v2_2026_12';
const oldest = 'microdollar_usage_v2_2026_11';

function missingLeaf(partitionName: string) {
  return {
    partition_schema: 'public',
    partition_name: partitionName,
    partition_kind: 'r',
    index_kind: null,
  };
}

function validLeaf(partitionName: string) {
  return {
    ...missingLeaf(partitionName),
    index_kind: 'i',
    targets_partition: true,
    is_attached_index: false,
    is_valid: true,
    is_ready: true,
    is_live: true,
    index_definition: `CREATE INDEX ${partitionName}_org_numeric_created_at_idx ON public.${partitionName} USING btree (organization_numeric_id, created_at) WHERE (organization_numeric_id IS NOT NULL)`,
  };
}

const dialect = new PgDialect();
const dryRun = parseUsageV2OrganizationIndexArgs([]);
const execute = parseUsageV2OrganizationIndexArgs(['--execute', '--sleep-ms', '0']);

describe('microdollar usage v2 organization index operator', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test('defaults to a dry-run of one missing leaf, with pacing between larger batches', () => {
    expect(dryRun).toEqual({ execute: false, maxPartitions: 1, sleepMs: 1000 });
    expect(parseUsageV2OrganizationIndexArgs(['--execute', '--max-partitions', '2'])).toEqual({
      execute: true,
      maxPartitions: 2,
      sleepMs: 1000,
    });
    expect(() => parseUsageV2OrganizationIndexArgs(['--max-partitions', '0'])).toThrow();
    expect(() => parseUsageV2OrganizationIndexArgs(['--sleep-ms', '2147483648'])).toThrow();
    expect(() => parseUsageV2OrganizationIndexArgs(['--execute', '--execute'])).toThrow();
    expect(() => parseUsageV2OrganizationIndexArgs(['--all'])).toThrow();
  });

  test('dry-run inventories indexes without executing DDL and selects only missing leaves', async () => {
    const fromDb = {
      execute: jest.fn().mockResolvedValue({
        rows: [validLeaf(newest), missingLeaf(middle), missingLeaf(oldest)],
      }),
    };
    await provisionUsageV2OrganizationIndexes(fromDb as never, dryRun);

    expect(fromDb.execute).toHaveBeenCalledTimes(1);
    const compiled = dialect.sqlToQuery(fromDb.execute.mock.calls[0][0]);
    expect(compiled.sql).toContain(
      "attachment.inhparent = 'public.microdollar_usage_v2'::regclass"
    );
    expect(compiled.sql).toContain('NOT attachment.inhdetachpending');
    expect(compiled.sql).toContain('leaf.relname DESC');
    expect(console.log).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('"missingPartitionCount":2')
    );
    expect(console.log).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(`"partitionName":"${middle}"`)
    );
    expect(console.log).toHaveBeenCalledTimes(2);
  });

  test('executes and verifies the newest missing leaf, then progresses on rerun', async () => {
    let leaves = [validLeaf(newest), missingLeaf(middle), missingLeaf(oldest)];
    const statements: string[] = [];
    const fromDb = {
      execute: async (query: SQL) => {
        const compiled = dialect.sqlToQuery(query);
        statements.push(compiled.sql);
        if (compiled.sql.startsWith('CREATE INDEX')) {
          const name = compiled.sql.includes(`ON "public"."${middle}"`) ? middle : oldest;
          leaves = leaves.map(leaf => (leaf.partition_name === name ? validLeaf(name) : leaf));
          return { rows: [] };
        }
        const partition = compiled.params[1];
        const rows = leaves.filter(
          leaf => partition === undefined || leaf.partition_name === partition
        );
        return { rows };
      },
    };

    await provisionUsageV2OrganizationIndexes(fromDb as never, execute);
    expect(statements).toHaveLength(4); // inventory, recheck, create, verify
    await provisionUsageV2OrganizationIndexes(fromDb as never, execute);
    expect(statements).toHaveLength(8);
    await provisionUsageV2OrganizationIndexes(fromDb as never, execute);
    expect(statements).toHaveLength(9);
    expect(statements.filter(statement => statement.startsWith('CREATE INDEX'))).toEqual(
      [middle, oldest].map(
        name =>
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}_org_numeric_created_at_idx" ON "public"."${name}" USING btree (organization_numeric_id, created_at) WHERE (organization_numeric_id IS NOT NULL)`
      )
    );
  });

  test.each([
    { index_kind: 'r', index_definition: null },
    { targets_partition: false },
    { is_attached_index: true },
    { index_definition: validLeaf(newest).index_definition.replace('btree', 'brin') },
    { index_definition: validLeaf(newest).index_definition.replace('IS NOT NULL', 'IS NULL') },
    {
      index_definition: validLeaf(newest).index_definition.replace(
        'created_at)',
        'created_at DESC)'
      ),
    },
  ])('rejects a same-named object with the wrong catalog state: %j', async mismatch => {
    const fromDb = {
      execute: jest.fn().mockResolvedValue({ rows: [{ ...validLeaf(newest), ...mismatch }] }),
    };
    await expect(provisionUsageV2OrganizationIndexes(fromDb as never, execute)).rejects.toThrow(
      'conflicts with the expected standalone index'
    );
    expect(fromDb.execute).toHaveBeenCalledTimes(1);
  });

  test('prints manual remediation only for the matching invalid index, without dropping it', async () => {
    const fromDb = {
      execute: jest.fn().mockResolvedValue({ rows: [{ ...validLeaf(newest), is_valid: false }] }),
    };
    await expect(provisionUsageV2OrganizationIndexes(fromDb as never, execute)).rejects.toThrow(
      `DROP INDEX CONCURRENTLY "public"."${newest}_org_numeric_created_at_idx" outside a transaction`
    );
    expect(fromDb.execute).toHaveBeenCalledTimes(1);
  });

  test('fails when a concurrent name collision leaves the wrong index after DDL', async () => {
    const fromDb = {
      execute: jest
        .fn()
        .mockResolvedValueOnce({ rows: [missingLeaf(newest)] })
        .mockResolvedValueOnce({ rows: [missingLeaf(newest)] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ ...validLeaf(newest), targets_partition: false }] }),
    };
    await expect(provisionUsageV2OrganizationIndexes(fromDb as never, execute)).rejects.toThrow(
      'conflicts with the expected standalone index'
    );
    expect(fromDb.execute).toHaveBeenCalledTimes(4);
  });
});
