import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions, organizations } from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-base-types';
import { GET } from './route';

jest.setTimeout(30_000);

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

const MONTHLY_AMOUNT_MICRODOLLARS = 50_000_000;
const OSS_GITHUB_URL = 'https://github.com/example/sponsored-project';
const FIXED_CUTOFF = '2026-06-01T00:00:00.000Z';
const OSS_SPONSORSHIP_INDEX = 'IDX_organizations_active_oss_sponsorship_name';
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type CapturedQuery = { text: string; params: unknown[] };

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

/**
 * Observe the discovery query the route actually sends without replacing its
 * execution, and pin its cutoff parameter so fixtures are deterministic.
 */
async function captureDiscoveryQuery(): Promise<CapturedQuery> {
  const probeId = randomUUID();
  await db.insert(organizations).values({
    id: probeId,
    name: `oss-discovery-probe-${probeId}`,
    settings: {
      oss_sponsorship_tier: 1,
      oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
      oss_credits_last_reset_at: '2020-01-01T00:00:00.000Z',
    },
  });

  const querySpy = jest.spyOn(pool, 'query');
  let captured: CapturedQuery | undefined;
  try {
    await GET(createRequest());
    captured = (querySpy.mock.calls as unknown as unknown[][])
      .map(readCapturedQuery)
      .find(query => query.text.includes("->>'oss_monthly_credit_amount_microdollars'"));
  } finally {
    querySpy.mockRestore();
    await db.delete(organizations).where(eq(organizations.id, probeId));
  }

  if (!captured) throw new Error('route did not issue the discovery query');

  let replacedCutoff = false;
  const params = captured.params.map(param => {
    if (typeof param === 'string' && ISO_TIMESTAMP.test(param)) {
      replacedCutoff = true;
      return FIXED_CUTOFF;
    }
    return param;
  });
  if (!replacedCutoff) throw new Error('discovery query did not parameterize the reset cutoff');

  return { text: captured.text, params };
}

type DiscoveryFixture = {
  id: string;
  name: string;
  settings: OrganizationSettings;
  deleted_at?: string;
  total_microdollars_acquired: number;
  microdollars_used: number;
  due: boolean;
};

function discoveryFixture(
  label: string,
  settings: OrganizationSettings,
  due: boolean,
  overrides: Partial<DiscoveryFixture> = {}
): DiscoveryFixture {
  const id = randomUUID();
  return {
    id,
    name: `${label}-${id}`,
    settings,
    total_microdollars_acquired: 0,
    microdollars_used: 0,
    due,
    ...overrides,
  };
}

async function insertDiscoveryFixtures(fixtures: DiscoveryFixture[]): Promise<void> {
  await db.insert(organizations).values(
    fixtures.map(fixture => ({
      id: fixture.id,
      name: fixture.name,
      settings: fixture.settings,
      total_microdollars_acquired: fixture.total_microdollars_acquired,
      microdollars_used: fixture.microdollars_used,
      ...(fixture.deleted_at ? { deleted_at: fixture.deleted_at } : {}),
    }))
  );
}

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
};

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

function summarizeOrganizationScan(plan: unknown) {
  const nodes = collectPlanNodes(plan);
  const organizationScans = nodes.filter(
    node => node['Relation Name'] === 'organizations' && typeof node['Actual Rows'] === 'number'
  );
  const scanWork = organizationScans.reduce(
    (total, node) =>
      total +
      (node['Actual Rows'] ?? 0) +
      (node['Rows Removed by Filter'] ?? 0) +
      (node['Rows Removed by Index Recheck'] ?? 0),
    0
  );
  return {
    scanWork,
    usesOssIndex: nodes.some(node => node['Index Name'] === OSS_SPONSORSHIP_INDEX),
    hasSequentialScan: organizationScans.some(node => node['Node Type'] === 'Seq Scan'),
  };
}

async function explainDiscovery(query: CapturedQuery) {
  const { rows } = await pool.query<{ 'QUERY PLAN': unknown }>(
    `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
    query.params
  );
  return summarizeOrganizationScan(rows[0]?.['QUERY PLAN']);
}

async function countOrganizations(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM "organizations"'
  );
  return rows[0]?.count ?? 0;
}

type ResetResultPayload = {
  organizationId: string;
  previousBalance: number;
  newBalance: number;
  creditsGranted: number;
  skippedReason?: string;
  success: boolean;
  error?: string;
};

function createRequest() {
  return new NextRequest('http://localhost:3000/api/cron/oss-monthly-reset', {
    method: 'GET',
    headers: { authorization: 'Bearer cron-secret' },
  });
}

async function resultsFor(response: Response, organizationId: string) {
  const payload = await response.json();
  return {
    payload,
    results: (payload.summary.results as ResetResultPayload[]).filter(
      entry => entry.organizationId === organizationId
    ),
  };
}

/**
 * Poll `pg_locks` until `expected` other backends wait on a row lock in this
 * database. The wait is a Postgres lock, not a timer: the short sleep only
 * spaces out the polls, and observing the waits proves both handler calls were
 * inside their transactions at the same time.
 */
async function waitForRowLockWaiters(expected: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await db.execute<{ n: number }>(sql`
      SELECT count(DISTINCT locked.pid)::int AS n
        FROM pg_locks locked
        JOIN pg_stat_activity activity ON activity.pid = locked.pid
       WHERE NOT locked.granted
         AND locked.pid <> pg_backend_pid()
         AND activity.datname = current_database()
    `);
    if (Number(rows[0]?.n ?? 0) >= expected) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${expected} row lock waiters`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('GET /api/cron/oss-monthly-reset', () => {
  it('rejects requests without cron authorization', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/oss-monthly-reset', { method: 'GET' })
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
  });

  it('replays discovery on due fixtures with only identity and balance fields', async () => {
    await pool.query('DELETE FROM "organizations"');
    const fixtures: DiscoveryFixture[] = [];
    const cutoffTime = Date.parse(FIXED_CUTOFF);
    const justBeforeCutoff = new Date(cutoffTime - 1).toISOString();
    const newerThanCutoff = new Date(cutoffTime + 86_400_000).toISOString();

    try {
      fixtures.push(
        discoveryFixture(
          'due-old-reset',
          {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          true,
          { total_microdollars_acquired: 1_000, microdollars_used: 250 }
        ),
        discoveryFixture(
          'due-missing-reset',
          {
            oss_sponsorship_tier: 1,
            oss_monthly_credit_amount_microdollars: 1_000,
          },
          true,
          { total_microdollars_acquired: 500, microdollars_used: 0 }
        ),
        discoveryFixture(
          'due-null-reset',
          {
            oss_sponsorship_tier: 3,
            oss_monthly_credit_amount_microdollars: 2_000,
            oss_credits_last_reset_at: null,
          },
          true,
          { total_microdollars_acquired: 0, microdollars_used: 0 }
        ),
        discoveryFixture(
          'absent-tier',
          {
            oss_monthly_credit_amount_microdollars: 1_000,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          false
        ),
        discoveryFixture(
          'null-tier',
          {
            oss_sponsorship_tier: null,
            oss_monthly_credit_amount_microdollars: 1_000,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          false
        ),
        discoveryFixture(
          'deleted-sponsor',
          {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: 1_000,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          false,
          { deleted_at: justBeforeCutoff }
        ),
        discoveryFixture(
          'missing-allocation',
          {
            oss_sponsorship_tier: 2,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          false
        ),
        discoveryFixture(
          'zero-allocation',
          {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: 0,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          false
        ),
        discoveryFixture(
          'negative-allocation',
          {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: -5,
            oss_credits_last_reset_at: justBeforeCutoff,
          },
          false
        ),
        discoveryFixture(
          'equal-cutoff',
          {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: 1_000,
            oss_credits_last_reset_at: FIXED_CUTOFF,
          },
          false
        ),
        discoveryFixture(
          'newer-reset',
          {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: 1_000,
            oss_credits_last_reset_at: newerThanCutoff,
          },
          false
        )
      );

      const query = await captureDiscoveryQuery();
      await insertDiscoveryFixtures(fixtures);

      const { rows } = await pool.query<Record<string, unknown>>(query.text, query.params);
      const dueFixtures = fixtures.filter(fixture => fixture.due);
      expect(rows.map(row => row.id).sort()).toEqual(dueFixtures.map(fixture => fixture.id).sort());
      expect(rows).toHaveLength(dueFixtures.length);

      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual([
          'id',
          'microdollars_used',
          'name',
          'total_microdollars_acquired',
        ]);
        expect(row).not.toHaveProperty('settings');
        const fixture = fixtures.find(candidate => candidate.id === row.id);
        if (!fixture) throw new Error(`unexpected discovery row ${String(row.id)}`);
        expect(row.name).toBe(fixture.name);
        const acquired = Number(row.total_microdollars_acquired);
        const used = Number(row.microdollars_used);
        expect(acquired).toBe(fixture.total_microdollars_acquired);
        expect(used).toBe(fixture.microdollars_used);
      }
    } finally {
      if (fixtures.length > 0) {
        const fixtureIds = fixtures.map(fixture => fixture.id);
        await db.delete(organizations).where(inArray(organizations.id, fixtureIds));
      }
    }
  });

  it('keeps discovery scan work bounded by live sponsors as non-sponsored rows grow', async () => {
    await pool.query('DELETE FROM "organizations"');
    const query = await captureDiscoveryQuery();
    const cutoffTime = Date.parse(FIXED_CUTOFF);
    const newerThanCutoff = new Date(cutoffTime + 86_400_000).toISOString();
    const sponsors: DiscoveryFixture[] = [
      discoveryFixture(
        'scan-due-old',
        {
          oss_sponsorship_tier: 1,
          oss_monthly_credit_amount_microdollars: 1_000,
          oss_credits_last_reset_at: '2020-01-01T00:00:00.000Z',
        },
        true
      ),
      discoveryFixture(
        'scan-due-missing',
        {
          oss_sponsorship_tier: 2,
          oss_monthly_credit_amount_microdollars: 2_000,
        },
        true
      ),
      discoveryFixture(
        'scan-due-null',
        {
          oss_sponsorship_tier: 3,
          oss_monthly_credit_amount_microdollars: 3_000,
          oss_credits_last_reset_at: null,
        },
        true
      ),
      discoveryFixture(
        'scan-recent',
        {
          oss_sponsorship_tier: 2,
          oss_monthly_credit_amount_microdollars: 1_000,
          oss_credits_last_reset_at: newerThanCutoff,
        },
        false
      ),
      discoveryFixture(
        'scan-no-allocation',
        {
          oss_sponsorship_tier: 2,
          oss_credits_last_reset_at: '2020-01-01T00:00:00.000Z',
        },
        false
      ),
    ];
    const liveSponsors = sponsors.length;

    try {
      await insertDiscoveryFixtures(sponsors);
      await pool.query('ANALYZE "organizations"');

      const { rows: indexRows } = await pool.query(
        `SELECT 1
           FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'organizations'
            AND indexname = $1`,
        [OSS_SPONSORSHIP_INDEX]
      );
      expect(indexRows).toHaveLength(1);
      expect(await countOrganizations()).toBe(liveSponsors);

      const before = await explainDiscovery(query);
      expect(before.scanWork).toBeLessThanOrEqual(liveSponsors);

      const nonSponsoredCount = 4_000;
      // Include both live and soft-deleted unrelated organizations so ANALYZE's
      // real column statistics describe the migrated schema without test-only
      // extended statistics.
      await pool.query(
        `INSERT INTO "organizations" ("name", "settings")
         SELECT 'oss-scan-non-sponsored-' || g, '{}'::jsonb
           FROM generate_series(1, $1::int) AS g`,
        [nonSponsoredCount / 2]
      );
      await pool.query(
        `INSERT INTO "organizations" ("name", "settings", "deleted_at")
         SELECT 'oss-scan-deleted-' || g, '{}'::jsonb, '2020-01-01T00:00:00Z'
           FROM generate_series(1, $1::int) AS g`,
        [nonSponsoredCount / 2]
      );
      await pool.query('ANALYZE "organizations"');

      const totalAfter = await countOrganizations();
      expect(totalAfter).toBe(liveSponsors + nonSponsoredCount);

      const after = await explainDiscovery(query);
      expect(after.usesOssIndex).toBe(true);
      expect(after.hasSequentialScan).toBe(false);
      expect(after.scanWork).toBeLessThanOrEqual(liveSponsors);
      expect(after.scanWork).toBeLessThan(totalAfter / 10);
      expect(after.scanWork).toBeLessThan(nonSponsoredCount / 10);
    } finally {
      await pool.query('DELETE FROM "organizations"');
    }
  });

  it('grants one top-up to an organization per reset window', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('OSS Latched', owner.id, 0, {
      oss_sponsorship_tier: 2,
      oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
      oss_github_url: OSS_GITHUB_URL,
    });

    // Hold the organization row in a separate transaction so both handler calls
    // reach their transactions before either can commit.
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, organization.id))
        .for('update');
      held.resolve();
      await release.promise;
    });

    try {
      await held.promise;

      const firstRun = GET(createRequest());
      const secondRun = GET(createRequest());

      await waitForRowLockWaiters(2);
      release.resolve();

      const [first, second] = await Promise.all([firstRun, secondRun, holder]);

      const firstOrgResults = await resultsFor(first, organization.id);
      const secondOrgResults = await resultsFor(second, organization.id);

      // Both runs discovered the organization before the window was recorded,
      // and exactly one of them owns it.
      expect(firstOrgResults.results).toHaveLength(1);
      expect(secondOrgResults.results).toHaveLength(1);
      const outcomes = [...firstOrgResults.results, ...secondOrgResults.results]
        .map(entry => entry.skippedReason ?? 'topped_up')
        .sort();
      expect(outcomes).toEqual(['not_due_anymore', 'topped_up']);

      const grants = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, organization.id));
      expect(grants).toHaveLength(1);
      expect(grants[0]!.credit_category).toBe('oss-monthly-reset');
      expect(grants[0]!.amount_microdollars).toBe(MONTHLY_AMOUNT_MICRODOLLARS);
      expect(grants[0]!.kilo_user_id).toBe(owner.id);

      const [reloaded] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, organization.id))
        .limit(1);

      expect(reloaded!.total_microdollars_acquired).toBe(MONTHLY_AMOUNT_MICRODOLLARS);
      expect(reloaded!.total_microdollars_acquired - reloaded!.microdollars_used).toBe(
        MONTHLY_AMOUNT_MICRODOLLARS
      );

      const settings = reloaded!.settings ?? {};
      expect(settings.oss_sponsorship_tier).toBe(2);
      expect(settings.oss_monthly_credit_amount_microdollars).toBe(MONTHLY_AMOUNT_MICRODOLLARS);
      expect(settings.oss_github_url).toBe(OSS_GITHUB_URL);
      const lastResetAt = Date.parse(settings.oss_credits_last_reset_at ?? '');
      expect(Number.isNaN(lastResetAt)).toBe(false);
      expect(Date.now() - lastResetAt).toBeLessThan(60_000);
    } finally {
      release.resolve();
      await holder;
    }
  });

  it('caps the top-up at the monthly allocation and reports the actual balance for negative balances', async () => {
    const owner = await insertTestUser();
    const settings: OrganizationSettings = {
      oss_sponsorship_tier: 2,
      oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
      oss_github_url: OSS_GITHUB_URL,
    };
    const deeplyOverdrawn = await createTestOrganization(
      'OSS Deeply Overdrawn',
      owner.id,
      -60_000_000,
      settings
    );
    const slightlyOverdrawn = await createTestOrganization(
      'OSS Slightly Overdrawn',
      owner.id,
      -10_000_000,
      settings
    );
    const partiallyFunded = await createTestOrganization(
      'OSS Partially Funded',
      owner.id,
      20_000_000,
      settings
    );

    const response = await GET(createRequest());
    const payload = await response.json();
    const allResults = payload.summary.results as ResetResultPayload[];

    const cases = [
      {
        organization: deeplyOverdrawn,
        previousBalance: -60_000_000,
        newBalance: -10_000_000,
        creditsGranted: MONTHLY_AMOUNT_MICRODOLLARS,
      },
      {
        organization: slightlyOverdrawn,
        previousBalance: -10_000_000,
        newBalance: 40_000_000,
        creditsGranted: MONTHLY_AMOUNT_MICRODOLLARS,
      },
      {
        organization: partiallyFunded,
        previousBalance: 20_000_000,
        newBalance: 50_000_000,
        creditsGranted: 30_000_000,
      },
    ];

    for (const expected of cases) {
      const results = allResults.filter(entry => entry.organizationId === expected.organization.id);
      expect(results).toHaveLength(1);
      expect(results[0]!.previousBalance).toBe(expected.previousBalance);
      expect(results[0]!.newBalance).toBe(expected.newBalance);
      expect(results[0]!.creditsGranted).toBe(expected.creditsGranted);
      expect(results[0]!.success).toBe(true);
      expect(results[0]!.skippedReason).toBeUndefined();

      const grants = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, expected.organization.id));
      expect(grants).toHaveLength(1);
      expect(grants[0]!.credit_category).toBe('oss-monthly-reset');
      expect(grants[0]!.amount_microdollars).toBe(expected.creditsGranted);

      const [reloaded] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, expected.organization.id))
        .limit(1);
      expect(reloaded!.total_microdollars_acquired - reloaded!.microdollars_used).toBe(
        expected.newBalance
      );
      expect(reloaded!.settings.oss_credits_last_reset_at).toBeTruthy();
    }
  });

  it('reports the persisted balance when the grant reconciles an expired credit lot', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('OSS Expiring', owner.id, 40_000_000, {
      oss_sponsorship_tier: 2,
      oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
      oss_github_url: OSS_GITHUB_URL,
    });
    await db.insert(credit_transactions).values({
      kilo_user_id: owner.id,
      organization_id: organization.id,
      amount_microdollars: 10_000_000,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      is_free: true,
      credit_category: 'expired-grant',
      expiry_date: new Date(Date.now() - 60_000).toISOString(),
    });

    const { results } = await resultsFor(await GET(createRequest()), organization.id);

    expect(results).toHaveLength(1);
    expect(results[0]!.success).toBe(true);
    expect(results[0]!.previousBalance).toBe(40_000_000);
    expect(results[0]!.creditsGranted).toBe(10_000_000);
    // The expired 10M lot is reconciled away during the grant, so the stored
    // balance ends at 40M rather than the pre-reconcile 50M.
    expect(results[0]!.newBalance).toBe(40_000_000);

    const [reloaded] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, organization.id))
      .limit(1);
    expect(reloaded!.total_microdollars_acquired - reloaded!.microdollars_used).toBe(40_000_000);
  });

  it('records the reset window without granting when the balance already meets the allocation', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      'OSS Allocated',
      owner.id,
      MONTHLY_AMOUNT_MICRODOLLARS,
      {
        oss_sponsorship_tier: 3,
        oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
        oss_github_url: OSS_GITHUB_URL,
      }
    );

    const { results } = await resultsFor(await GET(createRequest()), organization.id);

    expect(results).toHaveLength(1);
    expect(results[0]!.skippedReason).toBe('balance_already_sufficient');
    expect(results[0]!.creditsGranted).toBe(0);

    const grants = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, organization.id));
    expect(grants).toHaveLength(0);

    const [reloaded] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, organization.id))
      .limit(1);
    expect(reloaded!.settings.oss_github_url).toBe(OSS_GITHUB_URL);
    expect(reloaded!.settings.oss_credits_last_reset_at).toBeTruthy();
    expect(reloaded!.total_microdollars_acquired).toBe(MONTHLY_AMOUNT_MICRODOLLARS);
  });

  it('leaves an organization alone while its reset window is current', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('OSS Recent', owner.id, 0, {
      oss_sponsorship_tier: 1,
      oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
      oss_credits_last_reset_at: new Date(Date.now() - 60_000).toISOString(),
    });

    const { results } = await resultsFor(await GET(createRequest()), organization.id);

    expect(results).toHaveLength(0);

    const grants = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, organization.id));
    expect(grants).toHaveLength(0);
  });

  it('processes at most one deterministic batch per run and reports remaining work', async () => {
    const batchSize = 100;
    const batchPrefix = `oss-batch-${randomUUID()}-`;
    const fixtures = Array.from({ length: batchSize + 1 }, (_, index) =>
      discoveryFixture(
        `${batchPrefix}${String(index).padStart(3, '0')}`,
        {
          oss_sponsorship_tier: 1,
          oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
          oss_credits_last_reset_at: '2020-01-01T00:00:00.000Z',
        },
        true,
        {
          total_microdollars_acquired: MONTHLY_AMOUNT_MICRODOLLARS,
          microdollars_used: 0,
        }
      )
    );
    const fixtureIds = fixtures.map(fixture => fixture.id);
    const querySpy = jest.spyOn(pool, 'query');
    try {
      await insertDiscoveryFixtures(fixtures);
      const response = await GET(createRequest());

      const discoveryQueries = (querySpy.mock.calls as unknown as unknown[][])
        .map(readCapturedQuery)
        .filter(query => query.text.includes("->>'oss_monthly_credit_amount_microdollars'"));
      expect(discoveryQueries).toHaveLength(1);
      expect(discoveryQueries[0]!.text).toMatch(/\blimit\b/i);
      expect(discoveryQueries[0]!.params.some(param => Number(param) === batchSize + 1)).toBe(true);

      const payload = await response.json();
      const results = payload.summary.results as ResetResultPayload[];
      const batchIds = new Set(fixtureIds.slice(0, batchSize));

      expect(payload.summary.totalProcessed).toBe(batchSize);
      expect(payload.summary.hasMore).toBe(true);
      expect(results).toHaveLength(batchSize);
      expect(results.map(result => result.organizationId)).toEqual(
        fixtures.slice(0, batchSize).map(fixture => fixture.id)
      );
      expect(results.some(result => result.organizationId === fixtureIds[batchSize])).toBe(false);
      expect(results.every(result => batchIds.has(result.organizationId))).toBe(true);
    } finally {
      querySpy.mockRestore();
      await db.delete(organizations).where(inArray(organizations.id, fixtureIds));
    }
  });

  it('processes due organizations with bounded concurrency', async () => {
    const concurrency = 4;
    const fixtures = Array.from({ length: 8 }, (_, index) =>
      discoveryFixture(
        `oss-concurrency-${randomUUID()}-${index}`,
        {
          oss_sponsorship_tier: 1,
          oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
          oss_credits_last_reset_at: '2020-01-01T00:00:00.000Z',
        },
        true,
        {
          total_microdollars_acquired: MONTHLY_AMOUNT_MICRODOLLARS,
          microdollars_used: 0,
        }
      )
    );
    const fixtureIds = fixtures.map(fixture => fixture.id);
    const release = Promise.withResolvers<void>();
    let holder: Promise<void> | undefined;
    let runPromise: Promise<Response> | undefined;

    try {
      await insertDiscoveryFixtures(fixtures);

      const held = Promise.withResolvers<void>();
      holder = db.transaction(async tx => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(inArray(organizations.id, fixtureIds))
          .for('update');
        held.resolve();
        await release.promise;
      });
      await held.promise;

      runPromise = GET(createRequest());

      // A serial loop can only ever produce a single lock waiter here; bounded
      // concurrency must let multiple per-organization transactions wait at once.
      await waitForRowLockWaiters(concurrency);

      // Once the bound is reached it must stay capped even though more due
      // organizations are waiting for a slot.
      let maxWaiters = concurrency;
      const observeUntil = Date.now() + 300;
      while (Date.now() < observeUntil) {
        const { rows } = await db.execute<{ n: number }>(sql`
          SELECT count(DISTINCT locked.pid)::int AS n
            FROM pg_locks locked
            JOIN pg_stat_activity activity ON activity.pid = locked.pid
           WHERE NOT locked.granted
             AND locked.pid <> pg_backend_pid()
             AND activity.datname = current_database()
        `);
        maxWaiters = Math.max(maxWaiters, Number(rows[0]?.n ?? 0));
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      expect(maxWaiters).toBe(concurrency);

      release.resolve();
      const response = await runPromise;
      await holder;

      const payload = await response.json();
      const results = (payload.summary.results as ResetResultPayload[]).filter(result =>
        fixtureIds.includes(result.organizationId)
      );
      expect(results).toHaveLength(fixtures.length);
      expect(results.every(result => result.success)).toBe(true);
      expect(results.every(result => result.skippedReason === 'balance_already_sufficient')).toBe(
        true
      );
    } finally {
      release.resolve();
      if (holder) await holder.catch(() => undefined);
      if (runPromise) await runPromise.catch(() => undefined);
      await db.delete(organizations).where(inArray(organizations.id, fixtureIds));
    }
  });

  it('reports failure when the transaction fails after the callback resolves', async () => {
    await pool.query('DELETE FROM "organizations"');
    const owner = await insertTestUser();
    const organization = await createTestOrganization('OSS Commit Failure', owner.id, 0, {
      oss_sponsorship_tier: 2,
      oss_monthly_credit_amount_microdollars: MONTHLY_AMOUNT_MICRODOLLARS,
      oss_github_url: OSS_GITHUB_URL,
    });

    const commitTransaction = db.transaction.bind(db);
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      await commitTransaction(run);
      throw new Error('simulated commit failure');
    });

    try {
      const { payload, results } = await resultsFor(await GET(createRequest()), organization.id);

      expect(payload.success).toBe(false);
      expect(payload.summary.failureCount).toBe(1);
      expect(payload.summary.successCount).toBe(0);
      expect(results).toHaveLength(1);
      expect(results[0]!.success).toBe(false);
      expect(results[0]!.error).toBe('simulated commit failure');
      expect(results[0]!.creditsGranted).toBe(0);
      expect(results[0]!.newBalance).toBe(results[0]!.previousBalance);
      expect(results[0]!.skippedReason).toBeUndefined();
    } finally {
      transactionSpy.mockRestore();
    }
  });
});
