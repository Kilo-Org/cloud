import { NextRequest, NextResponse } from 'next/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { strFromU8, unzipSync } from 'fflate';
import { kilocode_users, usage_daily, usage_daily_days, type User } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { organizations } from '@kilocode/db/schema';
import { lookupId } from '@/tests/helpers/usage-hourly.helper';
import { GET } from './route';

jest.mock('next/server', () => {
  const actual = jest.requireActual('next/server');
  return { ...actual, connection: jest.fn() };
});

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

// The spy keeps the real recorder, so the route's audit scope sees the row it writes.
jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => {
  const actual = jest.requireActual<
    Record<string, unknown> & { recordAdminAction: typeof recordAdminAction }
  >('@kilocode/web-shared/lib/admin/admin-action-audit');
  return { ...actual, recordAdminAction: jest.fn(actual.recordAdminAction) };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedRecordAdminAction = jest.mocked(recordAdminAction);

function createRequest(query: Record<string, string>) {
  const params = new URLSearchParams(query);
  return new NextRequest(`http://localhost:3000/admin/api/org-usage-export?${params}`);
}

describe('GET /admin/api/org-usage-export', () => {
  let exporter: User;
  let logExporter: User;
  let organizationId: string;
  let query: Record<string, string>;

  beforeEach(async () => {
    await cleanupDbForTest();
    mockedRecordAdminAction.mockClear();
    exporter = await insertTestUser({ is_admin: true, can_export_org_usage: true });
    logExporter = await insertTestUser({ is_admin: true, can_export_api_request_logs: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: exporter, authFailedResponse: null });

    const organization = await createOrganization('Route Test Org');
    organizationId = organization.id;
    const [row] = await db
      .select({ numericId: organizations.organization_numeric_id })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    const modelId = await lookupId('model', 'vendor/model-a');
    await db.insert(usage_daily).values({
      day: '2026-10-02',
      organization_numeric_id: row.numericId,
      user_numeric_id: exporter.user_numeric_id,
      model_id: modelId,
      requested_model_id: modelId,
      cost_microdollars: 1_500_000,
      market_cost_microdollars: 1_500_000,
      request_count: 3,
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
    await db.execute(sql`
      INSERT INTO usage_hourly_hours (hour, rows, built_at)
      SELECT hour, 0, '2026-12-01T00:00:00Z'::timestamptz
      FROM generate_series('2026-10-02T00:00:00Z'::timestamptz, '2026-10-02T23:00:00Z'::timestamptz, interval '1 hour') AS hour
    `);
    await db
      .insert(usage_daily_days)
      .values({ day: '2026-10-02', rows: 1, hours_built_at: '2026-12-02T00:00:00.000Z' });
    query = { organizationId, from: '2026-10', to: '2026-10' };
  });

  afterEach(async () => {
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [exporter.id, logExporter.id]));
  });

  it('does not audit an export when authentication fails', async () => {
    const authFailedResponse = NextResponse.json<FailureResult<string>>(
      { success: false, error: 'Unauthorized' },
      { status: 401 }
    );
    mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse });

    const response = await GET(createRequest(query));

    expect(response).toBe(authFailedResponse);
    expect(mockedRecordAdminAction).not.toHaveBeenCalled();
  });

  it('requires the organization usage export permission', async () => {
    mockedGetUserFromAuth.mockResolvedValue({ user: logExporter, authFailedResponse: null });

    const response = await GET(createRequest(query));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Organization usage export permission required',
    });
    expect(mockedRecordAdminAction).not.toHaveBeenCalled();
  });

  it('applies a permission change to a session that is already signed in', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { ...logExporter, can_export_org_usage: true },
      authFailedResponse: null,
    });

    const response = await GET(createRequest(query));

    expect(response.status).toBe(403);
  });

  it.each([
    ['a missing organization', { organizationId: '' }],
    ['a non-UUID organization', { organizationId: 'not-a-uuid' }],
    ['a malformed month', { from: '2026-1' }],
    ['a reversed range', { from: '2026-11', to: '2026-10' }],
    ['more than 24 months', { from: '2024-01', to: '2026-01' }],
  ])('rejects %s with 400', async (_name, override) => {
    const response = await GET(createRequest({ ...query, ...override }));

    expect(response.status).toBe(400);
    expect(mockedRecordAdminAction).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown organization', async () => {
    const response = await GET(createRequest({ ...query, organizationId: crypto.randomUUID() }));

    expect(response.status).toBe(404);
    expect(mockedRecordAdminAction).not.toHaveBeenCalled();
  });

  it('returns a ZIP of the four CSV files and audits the export', async () => {
    const response = await GET(createRequest(query));

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/zip');
    expect(response.headers.get('Content-Disposition')).toBe(
      `attachment; filename="org-usage-${organizationId}-2026-10-2026-10.zip"`
    );
    const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual([
      'coverage.csv',
      'monthly_totals.csv',
      'organizations.csv',
      'spend_by_model.csv',
    ]);
    expect(strFromU8(entries['monthly_totals.csv'])).toBe(
      'organization_id,organization_name,month,spend_usd,requests\r\n' +
        `${organizationId},Route Test Org,2026-10,1.500000,3\r\n`
    );
    expect(strFromU8(entries['spend_by_model.csv'])).toContain(
      `${organizationId},Route Test Org,2026-10,vendor/model-a,1.500000,3`
    );

    expect(mockedRecordAdminAction).toHaveBeenCalledTimes(1);
    expect(mockedRecordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ user: exporter, trpcPath: '/admin/api/org-usage-export' }),
      {
        action: 'org_usage.export',
        target: { type: 'organization', id: organizationId },
        message: 'Exported organization usage',
        metadata: { organizationId, from: '2026-10', to: '2026-10', organizationCount: 1 },
      }
    );
  });
});
