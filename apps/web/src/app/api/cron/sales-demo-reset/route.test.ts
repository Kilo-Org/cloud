import { NextRequest } from 'next/server';
import type * as SalesDemoModule from '@/lib/organizations/sales-demo';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock('@/lib/organizations/sales-demo', () => {
  const actual = jest.requireActual<typeof SalesDemoModule>('@/lib/organizations/sales-demo');
  return {
    ...actual,
    restoreSalesDemoOrganization: jest.fn(actual.restoreSalesDemoOrganization),
  };
});

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

// Create + reset each run a full 30-day populate step, so a single test case
// needs more than the default 5s budget.
jest.setTimeout(30_000);

import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  compute_usage_charge,
  credit_transactions,
  exa_monthly_usage,
  exa_usage_log,
  kilocode_users,
  microdollar_usage,
  organization_groups,
  organization_group_memberships,
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
  organizations,
  sales_demo_spend_ledger,
} from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createSalesDemoOrganization,
  restoreSalesDemoOrganization,
  salesDemoMemberId,
} from '@/lib/organizations/sales-demo';
import { deleteUsageRows } from '@kilocode/db/microdollar-usage-v2';
import type { User } from '@kilocode/db/schema';
import { GET } from './route';

const SALES_DEMO_INDEX = 'UQ_organizations_live_sales_demo_per_owner';

type CapturedQuery = { text: string; params: unknown[] };
type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};

function readCapturedQuery(call: unknown[]): CapturedQuery {
  const first = call[0];
  let text = '';
  if (typeof first === 'string') {
    text = first;
  } else if (first && typeof first === 'object' && 'text' in first) {
    text = (first as { text?: string }).text ?? '';
  }

  const second = call[1];
  if (second !== undefined) return { text, params: second as unknown[] };
  if (first && typeof first === 'object' && 'values' in first) {
    return { text, params: (first as { values?: unknown[] }).values ?? [] };
  }
  return { text, params: [] };
}

function collectPlanNodes(value: unknown, nodes: PlanNode[] = []): PlanNode[] {
  if (Array.isArray(value)) {
    for (const item of value) collectPlanNodes(item, nodes);
    return nodes;
  }
  if (value === null || typeof value !== 'object') return nodes;
  const record = value as Record<string, unknown>;
  if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'Node Type') collectPlanNodes(child, nodes);
  }
  return nodes;
}

async function captureSalesDemoDiscoveryQueries(
  options: {
    failBooleanCastOnce?: boolean;
  } = {}
): Promise<CapturedQuery[]> {
  const querySpy = jest.spyOn(pool, 'query');
  if (options.failBooleanCastOnce) {
    querySpy.mockImplementationOnce((() =>
      Promise.reject(
        Object.assign(new Error('invalid input syntax for type boolean: "invalid"'), {
          code: '22P02',
        })
      )) as never);
  }
  try {
    const response = await GET(
      new NextRequest('https://example.test/api/cron/sales-demo-reset', {
        method: 'GET',
        headers: { authorization: 'Bearer cron-secret' },
      })
    );
    expect(response.status).toBe(200);

    return (querySpy.mock.calls as unknown as unknown[][])
      .map(readCapturedQuery)
      .filter(query => query.text.includes("->>'is_sales_demo'"));
  } finally {
    querySpy.mockRestore();
  }
}

async function captureSalesDemoDiscoveryQuery(): Promise<CapturedQuery> {
  const queries = await captureSalesDemoDiscoveryQueries();
  const captured = queries.find(query =>
    query.text.includes("->>'is_sales_demo')::boolean = true")
  );
  if (!captured) throw new Error('route did not issue the index-compatible discovery query');
  return captured;
}

async function deleteAllSalesDemoOrgs() {
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(sql`${organizations.settings}->>'is_sales_demo' = 'true'`);
  const ids = rows.map(row => row.id);
  if (ids.length === 0) return;
  await db.delete(credit_transactions).where(inArray(credit_transactions.organization_id, ids));
  await deleteUsageRows(db, inArray(microdollar_usage.organization_id, ids));
  await db
    .delete(organization_user_usage)
    .where(inArray(organization_user_usage.organization_id, ids));
  await db
    .delete(organization_user_limits)
    .where(inArray(organization_user_limits.organization_id, ids));
  await db.delete(exa_usage_log).where(inArray(exa_usage_log.organization_id, ids));
  await db.delete(exa_monthly_usage).where(inArray(exa_monthly_usage.organization_id, ids));
  await db.delete(compute_usage_charge).where(inArray(compute_usage_charge.organization_id, ids));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, ids));
  await db
    .delete(sales_demo_spend_ledger)
    .where(inArray(sales_demo_spend_ledger.organization_id, ids));
  await db.delete(organizations).where(inArray(organizations.id, ids));
}

describe('GET /api/cron/sales-demo-reset', () => {
  let admin: User;
  let target: User;
  let childOrgId: string;

  beforeAll(async () => {
    await deleteAllSalesDemoOrgs();

    admin = await insertTestUser({
      google_user_email: 'sales-demo-cron-admin@kilocode.ai',
      google_user_name: 'Sales Demo Cron Admin',
      is_admin: true,
    });

    target = await insertTestUser({
      google_user_email: 'sales-demo-cron-target@kilocode.ai',
      google_user_name: 'Sales Demo Cron Target',
      normalized_email: 'sales-demo-cron-target@kilocode.ai',
    });
  });

  afterAll(async () => {
    if (childOrgId) {
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, childOrgId));
      await db.delete(organizations).where(eq(organizations.id, childOrgId));
    }
    await deleteAllSalesDemoOrgs();
    const demoIds = Array.from({ length: 25 }, (_, i) => salesDemoMemberId(i + 1));
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [admin.id, target.id, ...demoIds]));
  });

  it('rejects requests without cron authorization', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/sales-demo-reset', { method: 'GET' })
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
  });

  it('rejects requests with invalid cron authorization', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/sales-demo-reset', {
        method: 'GET',
        headers: { authorization: 'Bearer wrong-secret' },
      })
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
  });

  it('selects only live organizations flagged as sales demos', async () => {
    const mockedRestore = jest.mocked(restoreSalesDemoOrganization);
    const actualRestore = jest.requireActual<typeof SalesDemoModule>(
      '@/lib/organizations/sales-demo'
    ).restoreSalesDemoOrganization;
    mockedRestore.mockResolvedValue({ organizationId: 'stub', organizationName: 'stub' });

    const createdIds: string[] = [];
    try {
      const rows = await db
        .insert(organizations)
        .values([
          {
            name: 'Selected JSON true demo',
            created_by_kilo_user_id: target.id,
            settings: { is_sales_demo: true },
          },
          {
            name: 'Selected string true demo',
            created_by_kilo_user_id: admin.id,
            settings: { is_sales_demo: 'true' } as never,
          },
          { name: 'Truthy yes demo', settings: { is_sales_demo: 'yes' } as never },
          { name: 'Truthy one demo', settings: { is_sales_demo: '1' } as never },
          { name: 'False demo', settings: { is_sales_demo: false } },
          { name: 'Missing flag demo', settings: {} },
          {
            name: 'Deleted live flag demo',
            created_by_kilo_user_id: target.id,
            settings: { is_sales_demo: true },
            deleted_at: '2020-01-01T00:00:00.000Z',
          },
          {
            name: 'Deleted string flag demo',
            created_by_kilo_user_id: admin.id,
            settings: { is_sales_demo: 'true' } as never,
            deleted_at: '2020-01-01T00:00:00.000Z',
          },
        ])
        .returning({ id: organizations.id, name: organizations.name });
      createdIds.push(...rows.map(row => row.id));

      const response = await GET(
        new NextRequest('https://example.test/api/cron/sales-demo-reset', {
          method: 'GET',
          headers: { authorization: 'Bearer cron-secret' },
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ reset: 2, failed: 0 });
      const expectedIds = rows
        .filter(row => ['Selected JSON true demo', 'Selected string true demo'].includes(row.name))
        .map(row => row.id);
      expect(mockedRestore.mock.calls.map(([arg]) => arg.organizationId).sort()).toEqual(
        expectedIds.sort()
      );
    } finally {
      mockedRestore.mockImplementation(actualRestore);
      if (createdIds.length > 0) {
        await db.delete(organizations).where(inArray(organizations.id, createdIds));
      }
    }
  });

  it('uses the sales demo partial index predicate for discovery', async () => {
    const query = await captureSalesDemoDiscoveryQuery();

    expect(query.text).toContain('"organizations"."deleted_at" is null');
    expect(query.text).toContain("->>'is_sales_demo' = 'true'");
    expect(query.text).toContain("->>'is_sales_demo')::boolean = true");

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON) ${query.text}`,
        query.params
      );
      const nodes = collectPlanNodes(rows[0]?.['QUERY PLAN']);
      expect(nodes.some(node => node['Index Name'] === SALES_DEMO_INDEX)).toBe(true);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('ignores malformed deleted settings during sequential scans via the fallback predicate', async () => {
    const queries = await captureSalesDemoDiscoveryQueries({ failBooleanCastOnce: true });
    expect(queries).toHaveLength(2);
    const [indexedQuery, fallbackQuery] = queries;
    expect(indexedQuery.text).toContain("->>'is_sales_demo')::boolean = true");
    expect(fallbackQuery.text).not.toContain('::boolean');
    expect(fallbackQuery.text).toContain("->>'is_sales_demo' = 'true'");
    expect(fallbackQuery.text).toContain('"organizations"."deleted_at" is null');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        CREATE TEMP TABLE organizations (
          id uuid PRIMARY KEY,
          created_by_kilo_user_id text,
          settings jsonb NOT NULL DEFAULT '{}'::jsonb,
          deleted_at timestamptz
        )
      `);
      await client.query(`
        INSERT INTO organizations (id, settings) VALUES
          ('00000000-0000-4000-8000-000000000101', '{"is_sales_demo": true}'),
          ('00000000-0000-4000-8000-000000000102', '{"is_sales_demo": "true"}'),
          ('00000000-0000-4000-8000-000000000103', '{"is_sales_demo": "invalid"}'),
          ('00000000-0000-4000-8000-000000000104', '{"is_sales_demo": ""}'),
          ('00000000-0000-4000-8000-000000000105', '{"is_sales_demo": {}}'),
          ('00000000-0000-4000-8000-000000000106', '{"is_sales_demo": 2}'),
          ('00000000-0000-4000-8000-000000000107', '{"is_sales_demo": "yes"}'),
          ('00000000-0000-4000-8000-000000000108', '{"is_sales_demo": "1"}'),
          ('00000000-0000-4000-8000-000000000109', '{"is_sales_demo": false}'),
          ('00000000-0000-4000-8000-000000000110', '{}'),
          ('00000000-0000-4000-8000-000000000111', '{"is_sales_demo": true}')
      `);
      await client.query(`
        UPDATE organizations
           SET deleted_at = '2020-01-01T00:00:00.000Z'
         WHERE id = '00000000-0000-4000-8000-000000000111'
      `);
      await client.query('SET LOCAL enable_seqscan = on');
      await client.query('SET LOCAL enable_indexscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');

      const { rows: discovered } = await client.query<{ id: string }>(
        fallbackQuery.text,
        fallbackQuery.params
      );
      expect(discovered.map(row => row.id).sort()).toEqual([
        '00000000-0000-4000-8000-000000000101',
        '00000000-0000-4000-8000-000000000102',
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('ignores truthy, missing, and deleted flags during sequential scans', async () => {
    const query = await captureSalesDemoDiscoveryQuery();
    const createdIds: string[] = [];
    try {
      const rows = await db
        .insert(organizations)
        .values([
          {
            name: 'Seqscan JSON true demo',
            settings: { is_sales_demo: true },
          },
          {
            name: 'Seqscan string true demo',
            settings: { is_sales_demo: 'true' } as never,
          },
          { name: 'Seqscan yes demo', settings: { is_sales_demo: 'yes' } as never },
          { name: 'Seqscan one demo', settings: { is_sales_demo: '1' } as never },
          { name: 'Seqscan false demo', settings: { is_sales_demo: false } },
          { name: 'Seqscan missing demo', settings: {} },
          {
            name: 'Seqscan deleted demo',
            settings: { is_sales_demo: true },
            deleted_at: '2020-01-01T00:00:00.000Z',
          },
        ])
        .returning({ id: organizations.id, name: organizations.name });
      createdIds.push(...rows.map(row => row.id));

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = on');
        await client.query('SET LOCAL enable_indexscan = off');
        await client.query('SET LOCAL enable_bitmapscan = off');
        const { rows: discovered } = await client.query<{ id: string }>(query.text, query.params);
        const expectedIds = rows
          .filter(row => ['Seqscan JSON true demo', 'Seqscan string true demo'].includes(row.name))
          .map(row => row.id)
          .sort();
        expect(discovered.map(row => row.id).sort()).toEqual(expectedIds);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    } finally {
      if (createdIds.length > 0) {
        await db.delete(organizations).where(inArray(organizations.id, createdIds));
      }
    }
  });

  it('refreshes demo credits and usage while preserving membership', async () => {
    const org = await db.transaction(async tx =>
      createSalesDemoOrganization({ targetUser: target, adminUser: admin, txn: tx })
    );
    const [child] = await db
      .insert(organizations)
      .values({
        name: 'Demo department',
        parent_organization_id: org.id,
        created_by_kilo_user_id: target.id,
      })
      .returning();
    childOrgId = child.id;
    await db.insert(organization_memberships).values([
      { organization_id: org.id, kilo_user_id: admin.id, role: 'admin' },
      { organization_id: child.id, kilo_user_id: target.id, role: 'owner' },
      { organization_id: child.id, kilo_user_id: admin.id, role: 'member' },
    ]);
    const [group] = await db
      .insert(organization_groups)
      .values({ organization_id: org.id, name: 'Demo model access' })
      .returning();
    await db.insert(organization_group_memberships).values([
      { organization_id: org.id, group_id: group.id, kilo_user_id: target.id },
      { organization_id: org.id, group_id: group.id, kilo_user_id: admin.id },
    ]);
    const membershipsBefore = await db
      .select()
      .from(organization_memberships)
      .where(inArray(organization_memberships.organization_id, [org.id, child.id]))
      .orderBy(organization_memberships.id);
    const groupsBefore = await db
      .select()
      .from(organization_group_memberships)
      .where(eq(organization_group_memberships.organization_id, org.id))
      .orderBy(organization_group_memberships.kilo_user_id);

    await db.insert(microdollar_usage).values({
      kilo_user_id: target.id,
      cost: 2_000_000,
      input_tokens: 0,
      output_tokens: 0,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      organization_id: org.id,
    });
    await db.insert(exa_usage_log).values({
      id: crypto.randomUUID(),
      kilo_user_id: target.id,
      organization_id: org.id,
      path: '/search',
      cost_microdollars: 1_000_000,
      created_at: new Date().toISOString(),
    });
    await db.insert(exa_monthly_usage).values({
      kilo_user_id: target.id,
      organization_id: org.id,
      month: sql`date_trunc('month', now())::date`.mapWith(String),
      total_cost_microdollars: 1_000_000,
      total_charged_microdollars: 0,
      request_count: 1,
      free_allowance_microdollars: 10_000_000,
    });

    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/sales-demo-reset', {
        method: 'GET',
        headers: { authorization: 'Bearer cron-secret' },
      })
    );
    const membershipsAfter = await db
      .select()
      .from(organization_memberships)
      .where(inArray(organization_memberships.organization_id, [org.id, child.id]))
      .orderBy(organization_memberships.id);
    const groupsAfter = await db
      .select()
      .from(organization_group_memberships)
      .where(eq(organization_group_memberships.organization_id, org.id))
      .orderBy(organization_group_memberships.kilo_user_id);

    expect(membershipsAfter).toEqual(membershipsBefore);
    expect(groupsAfter).toEqual(groupsBefore);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ reset: 1, failed: 0 });

    const [reloaded] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, org.id))
      .limit(1);

    expect(Number(reloaded.microdollars_used)).toBeGreaterThan(0);
    expect(Number(reloaded.total_microdollars_acquired) - Number(reloaded.microdollars_used)).toBe(
      25_030_000
    );
    expect(Number(reloaded.microdollars_balance)).toBe(25_030_000);

    const remainingExaLogs = await db
      .select()
      .from(exa_usage_log)
      .where(eq(exa_usage_log.organization_id, org.id));
    const remainingExaCounters = await db
      .select()
      .from(exa_monthly_usage)
      .where(eq(exa_monthly_usage.organization_id, org.id));
    expect(remainingExaLogs).toHaveLength(0);
    expect(remainingExaCounters).toHaveLength(0);
  });
});
