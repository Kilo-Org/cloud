import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient, type WorkerDb } from '@kilocode/db/client';
import { WORKTREE_RUNTIME_HISTORY_UNAVAILABLE } from '@kilocode/session-ingest-contracts';
import { allocationLocation, readSessionAllocations } from '../../src/services/worktree-allocation';

const userId = 'oauth/worktree-allocation-owner';
const otherUserId = 'oauth/worktree-allocation-other';
const organizationId = '00000000-0000-4000-8000-000000000001';
const otherOrganizationId = '00000000-0000-4000-8000-000000000002';
const cloudIdA = 'workspace_00000000-0000-4000-8000-000000000003';
const cloudIdB = 'workspace_00000000-0000-4000-8000-000000000004';
const kiloSessionIdA = `ses_${'1'.repeat(26)}`;
const kiloSessionIdB = `ses_${'2'.repeat(26)}`;
const indexName = 'IDX_operation_ledgers_create_cloud_session_id';

type LedgerRow = {
  kiloUserId?: string;
  organizationId?: string | null;
  domain?: string;
  intent?: string;
  resourceKey?: string | null;
  canonicalResult?: unknown;
};

type CapturedQuery = { sql: string; params: unknown[] };

type PlanNode = {
  'Node Type'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
};

let client: DrizzleClient;

function allocationResult(
  cloudAgentSessionId = cloudIdA,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    cloudAgentSessionId,
    kiloSessionId: kiloSessionIdA,
    sandboxId: 'sbx-allocation',
    sandboxProvider: 'cloudflare',
    ...overrides,
  };
}

function sqlLiteral(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `ARRAY[${value.map(sqlLiteral).join(', ')}]`;
  throw new Error(`Unsupported benchmark parameter: ${typeof value}`);
}

function capturingDb(db: DrizzleClient['db']): {
  db: Pick<WorkerDb, 'select'>;
  query: () => CapturedQuery | undefined;
} {
  let captured: CapturedQuery | undefined;
  const wrap = (builder: object): object =>
    new Proxy(builder, {
      get(target, property) {
        if (property === 'then') {
          return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
            Promise.resolve(target as PromiseLike<unknown>).then(resolve, reject);
        }
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result = value.apply(target, args) as unknown;
          if (property === 'where' && result && typeof result === 'object' && 'toSQL' in result) {
            captured = (result as { toSQL(): CapturedQuery }).toSQL();
          }
          return result && typeof result === 'object' ? wrap(result) : result;
        };
      },
    });
  const wrapped = {
    select(fields: unknown) {
      const select = db.select as unknown as (fields: unknown) => object;
      return wrap(select.call(db, fields));
    },
  };
  return {
    db: wrapped as unknown as Pick<WorkerDb, 'select'>,
    query: () => captured,
  };
}

function findPlanNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(findPlanNodes)];
}

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('Worktree allocation tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  await client.db.execute(sql`
    CREATE TEMP TABLE operation_ledgers (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      kilo_user_id text NOT NULL,
      organization_id text,
      domain text NOT NULL,
      intent text NOT NULL,
      resource_key text,
      canonical_result jsonb
    )
  `);
  await client.db.execute(
    sql.raw(`
      CREATE INDEX "${indexName}" ON pg_temp.operation_ledgers USING btree (
        kilo_user_id, (canonical_result->>'cloudAgentSessionId')
      ) WHERE domain = 'session' AND intent = 'create_cloud' AND resource_key IS NULL
    `)
  );
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(sql`TRUNCATE pg_temp.operation_ledgers`);
});

async function insertLedger(row: LedgerRow = {}): Promise<void> {
  const values = {
    kiloUserId: row.kiloUserId ?? userId,
    organizationId: row.organizationId === undefined ? organizationId : row.organizationId,
    domain: row.domain ?? 'session',
    intent: row.intent ?? 'create_cloud',
    resourceKey: row.resourceKey === undefined ? null : row.resourceKey,
    canonicalResult: row.canonicalResult === undefined ? allocationResult() : row.canonicalResult,
  };
  await client.db.execute(sql`
    INSERT INTO pg_temp.operation_ledgers (
      kilo_user_id, organization_id, domain, intent, resource_key, canonical_result
    ) VALUES (
      ${values.kiloUserId},
      ${values.organizationId},
      ${values.domain},
      ${values.intent},
      ${values.resourceKey},
      ${JSON.stringify(values.canonicalResult)}::jsonb
    )
  `);
}

describe('readSessionAllocations', () => {
  it('returns only matching session create_cloud allocations with organization attribution', async () => {
    await insertLedger();
    await insertLedger({ organizationId: otherOrganizationId });
    await insertLedger({ canonicalResult: allocationResult(cloudIdB) });
    await insertLedger({ kiloUserId: otherUserId });
    await insertLedger({ domain: 'sandbox' });
    await insertLedger({ intent: 'delete_hosted_session' });
    await insertLedger({ resourceKey: 'resource-1' });
    await insertLedger({
      canonicalResult: allocationResult(cloudIdA, {
        sandboxId: 'sbx-second',
        sandboxProvider: 'vercel',
      }),
    });

    const duplicateIds = [cloudIdA, cloudIdA, cloudIdA];
    const allocations = await readSessionAllocations(client.db, userId, duplicateIds);

    expect(allocations).toHaveLength(3);
    expect(allocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudAgentSessionId: cloudIdA,
          kiloSessionId: kiloSessionIdA,
          sandboxId: 'sbx-allocation',
          sandboxProvider: 'cloudflare',
          organizationId,
        }),
        expect.objectContaining({
          cloudAgentSessionId: cloudIdA,
          kiloSessionId: kiloSessionIdA,
          sandboxId: 'sbx-allocation',
          sandboxProvider: 'cloudflare',
          organizationId: otherOrganizationId,
        }),
        expect.objectContaining({ sandboxId: 'sbx-second', sandboxProvider: 'vercel' }),
      ])
    );
  });

  it('returns an empty list without querying when no session ids are requested', async () => {
    const db = {
      select() {
        throw new Error('unexpected ledger query');
      },
    } as unknown as Pick<WorkerDb, 'select'>;

    await expect(readSessionAllocations(db, userId, [])).resolves.toEqual([]);
  });

  it('ignores malformed allocation results and normalizes the legacy AWS provider', async () => {
    await insertLedger({
      canonicalResult: allocationResult(cloudIdA, { kiloSessionId: 'invalid-session-id' }),
    });
    await insertLedger({
      canonicalResult: allocationResult(cloudIdA, { sandboxId: 'invalid sandbox id' }),
    });
    await insertLedger({
      canonicalResult: allocationResult(cloudIdA, { sandboxProvider: 'unknown-provider' }),
    });
    await insertLedger({
      canonicalResult: { cloudAgentSessionId: cloudIdA, kiloSessionId: kiloSessionIdA },
    });
    await insertLedger({ canonicalResult: null });
    await insertLedger({ canonicalResult: [] });
    await insertLedger({
      canonicalResult: allocationResult(cloudIdA, {
        kiloSessionId: kiloSessionIdB,
        sandboxId: 'sbx-aws',
        sandboxProvider: 'aws-ec2',
      }),
    });

    const allocations = await readSessionAllocations(client.db, userId, [cloudIdA]);

    expect(allocations).toEqual([
      {
        cloudAgentSessionId: cloudIdA,
        kiloSessionId: kiloSessionIdB,
        sandboxId: 'sbx-aws',
        sandboxProvider: 'aws',
        organizationId,
      },
    ]);
  });

  it('uses the existing partial expression index for a generic plan with parameterized ids', async () => {
    await client.db.execute(sql`
      INSERT INTO pg_temp.operation_ledgers (
        kilo_user_id, organization_id, domain, intent, resource_key, canonical_result
      )
      SELECT
        ${userId},
        NULL,
        'session',
        'create_cloud',
        NULL,
        jsonb_build_object(
          'cloudAgentSessionId', 'workspace-other-' || g,
          'kiloSessionId', ${kiloSessionIdA}::text,
          'sandboxId', 'sbx-filler',
          'sandboxProvider', 'cloudflare'
        )
      FROM generate_series(1, 200) AS g
    `);
    await insertLedger();
    await insertLedger({
      canonicalResult: allocationResult(cloudIdB, { sandboxId: 'sbx-b' }),
    });
    await client.db.execute(sql.raw(`ANALYZE pg_temp.operation_ledgers`));

    const capture = capturingDb(client.db);
    const allocations = await readSessionAllocations(capture.db, userId, [cloudIdA, cloudIdB]);
    expect(allocations).toHaveLength(2);

    const captured = capture.query();
    expect(captured).toBeDefined();
    if (!captured) throw new Error('Expected production query capture');
    expect(captured.sql).not.toContain(userId);
    expect(captured.sql).not.toContain(cloudIdA);
    expect(captured.sql).not.toContain(cloudIdB);
    expect(captured.params).toContain(userId);
    const serializedParams = JSON.stringify(captured.params);
    expect(serializedParams).toContain(cloudIdA);
    expect(serializedParams).toContain(cloudIdB);

    // Force a generic plan and make a sequential scan expensive so an eligible
    // partial index is observable without depending on production statistics.
    await client.db.execute(sql.raw(`SET plan_cache_mode = force_generic_plan`));
    await client.db.execute(sql.raw(`SET enable_seqscan = off`));
    await client.db.execute(sql.raw(`PREPARE worktree_allocation_probe AS ${captured.sql}`));
    try {
      const args = captured.params.map(sqlLiteral).join(', ');
      const result = await client.db.execute<{ 'QUERY PLAN': unknown }>(
        sql.raw(`EXPLAIN (FORMAT JSON) EXECUTE worktree_allocation_probe(${args})`)
      );
      const rawPlan = result.rows[0]['QUERY PLAN'];
      const plan = (typeof rawPlan === 'string' ? JSON.parse(rawPlan) : rawPlan) as Array<{
        Plan: PlanNode;
      }>;
      const indexNode = findPlanNodes(plan[0].Plan).find(node => node['Index Name'] === indexName);

      expect(indexNode).toBeDefined();
      const indexCond = indexNode?.['Index Cond'] ?? '';
      expect(indexCond).toMatch(/kilo_user_id/);
      expect(indexCond).toMatch(/canonical_result/);
      expect(indexCond).toMatch(/cloudAgentSessionId/);
    } finally {
      await client.db.execute(sql.raw(`DEALLOCATE worktree_allocation_probe`));
      await client.db.execute(sql.raw(`RESET enable_seqscan`));
      await client.db.execute(sql.raw(`RESET plan_cache_mode`));
    }
  });

  it('keeps duplicate allocation rows and rejects conflicting locations for one organization', async () => {
    await insertLedger();
    await insertLedger();
    const identity = {
      cloudAgentSessionId: cloudIdA,
      sessionId: kiloSessionIdA,
      organizationId,
    };

    const duplicates = await readSessionAllocations(client.db, userId, [cloudIdA]);
    expect(duplicates).toHaveLength(2);
    expect(allocationLocation(duplicates, identity)).toEqual({
      sandboxId: 'sbx-allocation',
      provider: 'cloudflare',
    });

    await insertLedger({
      canonicalResult: allocationResult(cloudIdA, { sandboxId: 'sbx-conflict' }),
    });
    const conflicting = await readSessionAllocations(client.db, userId, [cloudIdA]);
    expect(conflicting).toHaveLength(3);
    expect(() => allocationLocation(conflicting, identity)).toThrow(
      WORKTREE_RUNTIME_HISTORY_UNAVAILABLE
    );
  });
});

describe('allocationLocation', () => {
  const identity = {
    cloudAgentSessionId: cloudIdA,
    sessionId: kiloSessionIdA,
    organizationId,
  };
  const allocation = {
    cloudAgentSessionId: cloudIdA,
    kiloSessionId: kiloSessionIdA,
    sandboxId: 'sbx-allocation',
    sandboxProvider: 'cloudflare' as const,
    organizationId,
  };

  it('returns undefined when no allocation matches the session and organization', () => {
    expect(allocationLocation([], identity)).toBeUndefined();
    expect(
      allocationLocation([{ ...allocation, organizationId: otherOrganizationId }], identity)
    ).toBeUndefined();
    expect(
      allocationLocation([{ ...allocation, cloudAgentSessionId: cloudIdB }], identity)
    ).toBeUndefined();
  });

  it('rejects conflicting sandbox, provider, or session history', () => {
    const cases = [
      [{ ...allocation, sandboxId: 'sbx-other' }],
      [{ ...allocation, sandboxProvider: 'vercel' as const }],
      [{ ...allocation, kiloSessionId: kiloSessionIdB }],
    ];
    for (const allocations of cases) {
      expect(() => allocationLocation([allocation, ...allocations], identity)).toThrow(
        WORKTREE_RUNTIME_HISTORY_UNAVAILABLE
      );
    }
    expect(() =>
      allocationLocation([allocation], { ...identity, sessionId: kiloSessionIdB })
    ).toThrow(WORKTREE_RUNTIME_HISTORY_UNAVAILABLE);
  });
});
