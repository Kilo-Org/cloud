import { NextRequest } from 'next/server';

jest.mock('@/lib/cron-auth', () => ({
  cronAuthorizationRefusal: jest.fn(),
}));

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    exception_name: error instanceof Error ? error.name : 'UnknownError',
  })),
  emitScheduledJobEvent: jest.fn(),
}));

import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import {
  impact_attribution_touch_suppressions,
  impact_attribution_touches,
  impact_referrals,
} from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { eq } from 'drizzle-orm';
import { GET, maxDuration } from './route';

const mockCronAuthorizationRefusal = jest.mocked(cronAuthorizationRefusal);
const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function relativeDays(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1_000).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-impact-attribution-touches', {
    method: 'GET',
    headers,
  });
}

function touch(overrides: Partial<typeof impact_attribution_touches.$inferInsert>) {
  return {
    dedupe_key: crypto.randomUUID(),
    product: 'kiloclaw' as const,
    program_key: null,
    anonymous_id: null,
    user_id: null,
    touch_type: 'affiliate' as const,
    provider: 'impact_performance' as const,
    tracking_value_length: 0,
    landing_path: '/synthetic-landing',
    utm_source: 'synthetic-source',
    utm_medium: 'synthetic-medium',
    utm_campaign: 'synthetic-campaign',
    touched_at: relativeDays(-31),
    expires_at: relativeDays(-1),
    ...overrides,
  };
}

describe('GET /api/cron/cleanup-impact-attribution-touches', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCronAuthorizationRefusal.mockResolvedValue(null);
  });
  afterEach(cleanupDbForTest);

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization', async () => {
    mockCronAuthorizationRefusal.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 })
    );
    const response = await GET(makeRequest());

    expect(mockCronAuthorizationRefusal).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('deletes expired touches while preserving unexpired ones and referral history', async () => {
    const user = await insertTestUser();
    const [expiredUserTouch, expiredAnonymousTouch, unexpiredTouch] = await db
      .insert(impact_attribution_touches)
      .values([
        touch({
          user_id: user.id,
          anonymous_id: 'canary-anonymous-user',
          landing_path: '/canary-landing-user',
          utm_source: 'canary-utm-source-user',
          expires_at: relativeDays(-1),
        }),
        touch({
          user_id: null,
          anonymous_id: 'canary-anonymous-anon',
          touch_type: 'referral',
          provider: 'impact_advocate',
          landing_path: '/canary-landing-anon',
          utm_campaign: 'canary-utm-campaign-anon',
          expires_at: relativeDays(-10),
          sale_attributed_at: relativeDays(-5),
        }),
        touch({
          user_id: user.id,
          expires_at: relativeDays(10),
        }),
      ])
      .returning();

    await db.insert(impact_referrals).values({
      product: 'kiloclaw',
      referee_user_id: user.id,
      source_touch_id: expiredUserTouch.id,
    });

    const response = await GET(makeRequest());
    expect(mockCronAuthorizationRefusal).toHaveBeenCalledTimes(1);
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(2);
    expect(serializedResponse).not.toContain('canary');
    expect(emittedEvents).not.toContain('canary');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deleted_impact_attribution_touches_count: 2,
        has_more: false,
      })
    );

    const remaining = await db.select().from(impact_attribution_touches);
    expect(remaining.map(row => row.id)).toEqual([unexpiredTouch.id]);
    expect(remaining.map(row => row.id)).not.toContain(expiredAnonymousTouch.id);

    const [referral] = await db
      .select()
      .from(impact_referrals)
      .where(eq(impact_referrals.referee_user_id, user.id));
    expect(referral).toBeDefined();
    expect(referral.source_touch_id).toBeNull();
  });

  it('preserves a Kilo Pass suppression signal for expired user touches', async () => {
    const user = await insertTestUser();
    await db.insert(impact_attribution_touches).values([
      touch({
        user_id: user.id,
        product: 'kilo_pass',
        program_key: 'kilo_pass',
        touch_type: 'referral',
        provider: 'impact_advocate',
        landing_path: '/canary-kilo-pass-landing',
        utm_source: 'canary-kilo-pass-source',
        expires_at: relativeDays(-1),
      }),
      touch({
        user_id: user.id,
        product: 'kiloclaw',
        expires_at: relativeDays(-1),
      }),
    ]);

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(2);
    expect(JSON.stringify(body)).not.toContain('canary');
    expect(JSON.stringify(mockEmitScheduledJobEvent.mock.calls)).not.toContain('canary');
    expect(await db.select().from(impact_attribution_touches)).toEqual([]);
    expect(await db.select().from(impact_attribution_touch_suppressions)).toEqual([
      expect.objectContaining({ user_id: user.id, product: 'kilo_pass' }),
    ]);
  });
});
