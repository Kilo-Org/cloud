import { beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { organizations, usage_daily, usage_daily_days } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { insertUsageHourly, lookupId } from '@/tests/helpers/usage-hourly.helper';
import {
  buildOrgUsageCsvs,
  formatMicrodollars,
  loadOrgUsageExport,
  MAX_EXPORT_ORGANIZATIONS,
  MAX_ORGANIZATION_DEPTH,
  monthsInRange,
  OrgUsageExportTooLargeError,
  parseOrgUsageExportParams,
  type OrgUsageExportParams,
} from './org-usage-export';

type TestOrganization = { id: string; numericId: number };

async function createOrg(name: string, parent?: TestOrganization): Promise<TestOrganization> {
  const organization = await createOrganization(name);
  if (parent) {
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, organization.id));
  }
  const [row] = await db
    .select({ numericId: organizations.organization_numeric_id })
    .from(organizations)
    .where(eq(organizations.id, organization.id));
  return { id: organization.id, numericId: row.numericId as number };
}

async function insertDaily(row: {
  day: string;
  org: TestOrganization;
  userNumericId: number | null;
  cost: number;
  requests?: number;
  model: string | null;
  requestedModel?: string | null;
}) {
  await db.insert(usage_daily).values({
    day: row.day,
    organization_numeric_id: row.org.numericId,
    user_numeric_id: row.userNumericId,
    model_id: await lookupId('model', row.model),
    requested_model_id: await lookupId('model', row.requestedModel),
    cost_microdollars: row.cost,
    market_cost_microdollars: row.cost,
    request_count: row.requests ?? 1,
    input_tokens: 0,
    output_tokens: 0,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    latency_ms_sum: 0,
    generation_time_ms_sum: 0,
    error_count: 0,
    cancelled_count: 0,
    latency_count: 0,
    generation_time_count: 0,
    is_user_byok: false,
    is_free: false,
  });
}

const MARKERS_BUILT_AT = '2026-12-01T00:00:00.000Z';
const DAILY_BUILT_AT = '2026-12-02T00:00:00.000Z';

/** Records all 24 hours of `day` as built and, when `daily`, the day as built from them. */
async function recordDay(day: string, { daily }: { daily: boolean }) {
  await db.execute(sql`
    INSERT INTO usage_hourly_hours (hour, rows, built_at)
    SELECT hour, 0, ${MARKERS_BUILT_AT}::timestamptz
    FROM generate_series(${day}::date::timestamptz, ${day}::date::timestamptz + interval '23 hours', interval '1 hour') AS hour
  `);
  if (daily) {
    await db.insert(usage_daily_days).values({ day, rows: 1, hours_built_at: DAILY_BUILT_AT });
  }
}

function parseCsv(content: string): string[][] {
  return content
    .trim()
    .split('\r\n')
    .map(line => {
      const fields: string[] = [];
      let current = '';
      let quoted = false;
      for (let index = 0; index < line.length; index++) {
        const char = line[index];
        if (quoted && char === '"' && line[index + 1] === '"') {
          current += '"';
          index++;
        } else if (char === '"') {
          quoted = !quoted;
        } else if (char === ',' && !quoted) {
          fields.push(current);
          current = '';
        } else {
          current += char;
        }
      }
      fields.push(current);
      return fields;
    });
}

describe('parseOrgUsageExportParams', () => {
  const organizationId = '0f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b';
  const parse = (query: Record<string, string>) =>
    parseOrgUsageExportParams(new URLSearchParams(query));

  test('accepts a valid range and rejects bad input', () => {
    expect(parse({ organizationId, from: '2026-09', to: '2026-11' })).toEqual({
      ok: true,
      params: { organizationId, from: '2026-09', to: '2026-11' },
    });
    expect(parse({ organizationId: 'nope', from: '2026-09', to: '2026-11' }).ok).toBe(false);
    expect(parse({ organizationId, from: '2026-13', to: '2026-11' }).ok).toBe(false);
    expect(parse({ organizationId, from: '2026-09' }).ok).toBe(false);
    expect(parse({ organizationId, from: '2026-11', to: '2026-09' }).ok).toBe(false);
    expect(parse({ organizationId, from: '2024-01', to: '2025-12' }).ok).toBe(true);
    expect(parse({ organizationId, from: '2024-01', to: '2026-01' }).ok).toBe(false);
  });

  test('rejects years Postgres or the rollups cannot hold', () => {
    expect(parse({ organizationId, from: '0000-01', to: '0000-02' }).ok).toBe(false);
    expect(parse({ organizationId, from: '1999-12', to: '2000-01' }).ok).toBe(false);
    expect(parse({ organizationId, from: '2999-12', to: '3000-01' }).ok).toBe(false);
    expect(parse({ organizationId, from: '2000-01', to: '2000-02' }).ok).toBe(true);
  });

  test('lists inclusive months across a year boundary', () => {
    expect(monthsInRange('2026-11', '2027-02')).toEqual([
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
  });
});

describe('formatMicrodollars', () => {
  test('formats integer microdollars without floating point drift', () => {
    expect(formatMicrodollars(BigInt(0))).toBe('0.000000');
    expect(formatMicrodollars(BigInt(1))).toBe('0.000001');
    expect(formatMicrodollars(BigInt(1_234_567))).toBe('1.234567');
    expect(formatMicrodollars(BigInt('9007199254740993'))).toBe('9007199254.740993');
    expect(formatMicrodollars(BigInt(-1_500_000))).toBe('-1.500000');
  });
});

describe('organization usage export', () => {
  let parent: TestOrganization;
  let child: TestOrganization;
  let grandchild: TestOrganization;
  let unrelated: TestOrganization;
  let memberNumericId: number;
  const params = (organizationId: string): OrgUsageExportParams => ({
    organizationId,
    from: '2026-09',
    to: '2026-11',
  });

  beforeEach(async () => {
    await cleanupDbForTest();
    const member = await insertTestUser();
    memberNumericId = member.user_numeric_id as number;
    parent = await createOrg('Parent Org');
    child = await createOrg('Child, "Quoted" Org', parent);
    grandchild = await createOrg('Grandchild Org', child);
    unrelated = await createOrg('Unrelated Org');
    await db
      .update(organizations)
      .set({ deleted_at: '2026-10-15T08:30:00.000Z' })
      .where(eq(organizations.id, grandchild.id));

    // Spend inside the range.
    await insertDaily({
      day: '2026-09-30',
      org: parent,
      userNumericId: memberNumericId,
      cost: 1_000_001,
      requests: 2,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertDaily({
      day: '2026-10-01',
      org: parent,
      userNumericId: memberNumericId,
      cost: 2_500_000,
      requests: 3,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertDaily({
      day: '2026-10-02',
      org: parent,
      userNumericId: memberNumericId,
      cost: 500_000,
      requests: 1,
      model: 'vendor/model-b',
      requestedModel: 'vendor/model-b',
    });
    // A routed request reports the model that served it.
    await insertDaily({
      day: '2026-10-03',
      org: child,
      userNumericId: memberNumericId,
      cost: 7_000_000,
      requests: 4,
      model: 'vendor/served-model',
      requestedModel: 'kilo-auto/balanced',
    });
    await insertDaily({
      day: '2026-11-30',
      org: grandchild,
      userNumericId: memberNumericId,
      cost: 123_456,
      requests: 5,
      model: 'vendor/model-a',
      requestedModel: null,
    });
    // Excluded: no user, outside the range, and another organization.
    await insertDaily({
      day: '2026-10-04',
      org: parent,
      userNumericId: null,
      cost: 99_000_000,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertDaily({
      day: '2026-08-31',
      org: parent,
      userNumericId: memberNumericId,
      cost: 88_000_000,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertDaily({
      day: '2026-12-01',
      org: parent,
      userNumericId: memberNumericId,
      cost: 77_000_000,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertDaily({
      day: '2026-10-05',
      org: unrelated,
      userNumericId: memberNumericId,
      cost: 66_000_000,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });

    // Built days: every hour is recorded and the daily build is newer than all of them.
    for (const day of [
      '2026-08-31',
      '2026-09-30',
      '2026-10-01',
      '2026-10-02',
      '2026-10-03',
      '2026-10-04',
      '2026-10-05',
      '2026-11-30',
      '2026-12-01',
    ]) {
      await recordDay(day, { daily: true });
    }

    // A day whose hour was rebuilt after the daily build: the stale daily rows
    // must be ignored in favour of usage_hourly.
    await recordDay('2026-10-10', { daily: true });
    await db.execute(sql`
      UPDATE usage_hourly_hours SET built_at = '2026-12-03T00:00:00.000Z'::timestamptz
      WHERE hour = '2026-10-10T05:00:00Z'::timestamptz
    `);
    await insertDaily({
      day: '2026-10-10',
      org: parent,
      userNumericId: memberNumericId,
      cost: 40_000_000,
      requests: 40,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertUsageHourly({
      hour: '2026-10-10T05:00:00Z',
      organizationNumericId: parent.numericId,
      userNumericId: memberNumericId,
      cost: 3_000_000,
      requestCount: 1,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });

    // A day with no daily build, even though stray daily rows exist for it.
    await recordDay('2026-10-11', { daily: false });
    await insertDaily({
      day: '2026-10-11',
      org: parent,
      userNumericId: memberNumericId,
      cost: 50_000_000,
      requests: 50,
      model: 'vendor/model-a',
      requestedModel: 'vendor/model-a',
    });
    await insertUsageHourly({
      hour: '2026-10-11T07:00:00Z',
      organizationNumericId: parent.numericId,
      userNumericId: memberNumericId,
      cost: 2_000_000,
      requestCount: 1,
      model: 'vendor/model-b',
      requestedModel: 'vendor/model-b',
    });
  });

  test('returns null for an unknown organization', async () => {
    expect(await loadOrgUsageExport(db, params(crypto.randomUUID()))).toBeNull();
  });

  test('exports the organization tree, including soft-deleted descendants', async () => {
    const data = await loadOrgUsageExport(db, params(parent.id));
    const csvs = buildOrgUsageCsvs(data!);

    expect(Object.keys(csvs).sort()).toEqual([
      'coverage.csv',
      'monthly_totals.csv',
      'organizations.csv',
      'spend_by_model.csv',
    ]);
    expect(parseCsv(csvs['organizations.csv'])).toEqual([
      ['organization_id', 'organization_name', 'parent_organization_id', 'depth', 'deleted_at'],
      [parent.id, 'Parent Org', '', '0', ''],
      [child.id, 'Child, "Quoted" Org', parent.id, '1', ''],
      [grandchild.id, 'Grandchild Org', child.id, '2', '2026-10-15T08:30:00Z'],
    ]);

    const subtree = await loadOrgUsageExport(db, params(child.id));
    expect(subtree!.organizations.map(org => org.id)).toEqual([child.id, grandchild.id]);
  });

  test('writes a complete month grid with dashboard spend, excluding other usage', async () => {
    const data = await loadOrgUsageExport(db, params(parent.id));
    const rows = parseCsv(buildOrgUsageCsvs(data!)['monthly_totals.csv']);

    expect(rows[0]).toEqual([
      'organization_id',
      'organization_name',
      'month',
      'spend_usd',
      'requests',
    ]);
    const byKey = new Map(rows.slice(1).map(row => [`${row[0]}|${row[2]}`, row.slice(3)]));
    expect(rows).toHaveLength(1 + 3 * 3);
    expect(byKey.get(`${parent.id}|2026-09`)).toEqual(['1.000001', '2']);
    expect(byKey.get(`${parent.id}|2026-10`)).toEqual(['8.000000', '6']);
    expect(byKey.get(`${parent.id}|2026-11`)).toEqual(['0.000000', '0']);
    expect(byKey.get(`${child.id}|2026-10`)).toEqual(['7.000000', '4']);
    expect(byKey.get(`${grandchild.id}|2026-11`)).toEqual(['0.123456', '5']);
    expect(rows.some(row => row[0] === unrelated.id)).toBe(false);
  });

  test('reports the served model of routed requests, sorted by spend', async () => {
    const data = await loadOrgUsageExport(db, params(parent.id));
    const rows = parseCsv(buildOrgUsageCsvs(data!)['spend_by_model.csv']);

    expect(rows[0]).toEqual([
      'organization_id',
      'organization_name',
      'month',
      'model',
      'spend_usd',
      'requests',
    ]);
    const parentOctober = rows
      .filter(row => row[0] === parent.id && row[2] === '2026-10')
      .map(row => row.slice(3));
    expect(parentOctober).toEqual([
      ['vendor/model-a', '5.500000', '4'],
      ['vendor/model-b', '2.500000', '2'],
    ]);
    const childRows = rows.filter(row => row[0] === child.id).map(row => row.slice(2));
    expect(childRows).toEqual([['2026-10', 'vendor/served-model', '7.000000', '4']]);
    const grandchildRows = rows.filter(row => row[0] === grandchild.id).map(row => row.slice(3));
    expect(grandchildRows).toEqual([['vendor/model-a', '0.123456', '5']]);
    expect(rows.some(row => row.includes('kilo-auto/balanced'))).toBe(false);
  });

  test('reports how many hours of each month are built', async () => {
    const data = await loadOrgUsageExport(db, params(parent.id));

    expect(parseCsv(buildOrgUsageCsvs(data!)['coverage.csv'])).toEqual([
      ['month', 'days_in_month', 'hours_in_month', 'hours_built'],
      ['2026-09', '30', '720', '24'],
      ['2026-10', '31', '744', '168'],
      ['2026-11', '30', '720', '24'],
    ]);
  });

  test('reads days whose daily build is stale or missing from the hourly rollup', async () => {
    const data = await loadOrgUsageExport(db, params(parent.id));
    const rows = parseCsv(buildOrgUsageCsvs(data!)['spend_by_model.csv']);
    const october = rows.filter(row => row[0] === parent.id && row[2] === '2026-10');

    // 2026-10-10 contributes its hourly 3.0 (not the stale daily 40.0) and
    // 2026-10-11 its hourly 2.0 (not the unrecorded daily 50.0).
    expect(october.map(row => row.slice(3))).toEqual([
      ['vendor/model-a', '5.500000', '4'],
      ['vendor/model-b', '2.500000', '2'],
    ]);
  });

  test('keeps every header when the organization has no usage', async () => {
    const empty = await createOrg('Empty Org');
    const data = await loadOrgUsageExport(db, params(empty.id));
    const csvs = buildOrgUsageCsvs(data!);

    expect(parseCsv(csvs['spend_by_model.csv'])).toHaveLength(1);
    expect(parseCsv(csvs['monthly_totals.csv'])).toHaveLength(4);
  });

  test('stops a parent cycle instead of recursing forever', async () => {
    await db
      .update(organizations)
      .set({ parent_organization_id: grandchild.id })
      .where(eq(organizations.id, parent.id));

    const data = await loadOrgUsageExport(db, params(parent.id));

    expect(data!.organizations.map(org => org.id).sort()).toEqual(
      [parent.id, child.id, grandchild.id].sort()
    );
  });

  test('refuses a tree deeper than it supports instead of dropping levels', async () => {
    let leaf = grandchild;
    for (let level = 3; level <= MAX_ORGANIZATION_DEPTH + 1; level++) {
      leaf = await createOrg(`Level ${level}`, leaf);
    }

    await expect(loadOrgUsageExport(db, params(parent.id))).rejects.toBeInstanceOf(
      OrgUsageExportTooLargeError
    );
  });

  test('accepts a tree exactly as deep as it supports', async () => {
    let leaf = grandchild;
    for (let level = 3; level <= MAX_ORGANIZATION_DEPTH; level++) {
      leaf = await createOrg(`Level ${level}`, leaf);
    }

    const data = await loadOrgUsageExport(db, params(parent.id));

    expect(Math.max(...data!.organizations.map(org => org.depth))).toBe(MAX_ORGANIZATION_DEPTH);
  });

  test('refuses a tree with more organizations than it supports', async () => {
    await db.execute(sql`
      INSERT INTO organizations (name, parent_organization_id)
      SELECT 'Bulk ' || n, ${child.id}::uuid
      FROM generate_series(1, ${MAX_EXPORT_ORGANIZATIONS}) AS n
    `);

    await expect(loadOrgUsageExport(db, params(parent.id))).rejects.toThrow(
      `more than ${MAX_EXPORT_ORGANIZATIONS} organizations`
    );
  });
});
