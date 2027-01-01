import { NextRequest, NextResponse } from 'next/server';
import type * as ImpactReferral from '@/lib/impact/referral';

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

jest.mock('@/lib/impact/referral', () => {
  const actual = jest.requireActual<typeof ImpactReferral>('@/lib/impact/referral');
  return {
    ...actual,
    cleanupExpiredImpactAttributionTouches: jest.fn(actual.cleanupExpiredImpactAttributionTouches),
    cleanupExpiredImpactAdvocateRegistrationAttempts: jest.fn(
      actual.cleanupExpiredImpactAdvocateRegistrationAttempts
    ),
  };
});

import {
  impact_advocate_participants,
  impact_advocate_registration_attempts,
  impact_attribution_touch_markers,
  impact_attribution_touches,
  impact_referral_conversions,
  impact_referrals,
} from '@kilocode/db/schema';
import {
  ImpactAttributionTouchProvider,
  ImpactAttributionTouchType,
  ImpactReferralProduct,
} from '@kilocode/db/schema-types';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import {
  cleanupExpiredImpactAdvocateRegistrationAttempts,
  cleanupExpiredImpactAttributionTouches,
} from '@/lib/impact/referral';
import { RETENTION_TIME_BUDGET_MS } from '@/lib/retention-batch';
import { GET, maxDuration } from './route';

const mockCronAuthorizationRefusal = jest.mocked(cronAuthorizationRefusal);
const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);
const mockCleanupTouches = jest.mocked(cleanupExpiredImpactAttributionTouches);
const mockCleanupRegistrationAttempts = jest.mocked(
  cleanupExpiredImpactAdvocateRegistrationAttempts
);

const DAY_MS = 24 * 60 * 60 * 1_000;

function isoFromNow(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-impact-attribution-touches', {
    method: 'GET',
    headers,
  });
}

function buildTouch(overrides: Partial<typeof impact_attribution_touches.$inferInsert>) {
  return {
    product: ImpactReferralProduct.KiloClaw,
    dedupe_key: crypto.randomUUID(),
    touch_type: ImpactAttributionTouchType.Referral,
    provider: ImpactAttributionTouchProvider.ImpactAdvocate,
    tracking_value_length: 8,
    is_tracking_value_accepted: true,
    touched_at: isoFromNow(-40 * DAY_MS),
    expires_at: isoFromNow(-10 * DAY_MS),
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
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    );
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockCronAuthorizationRefusal).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('deletes expired user and anonymous touches while preserving still-valid touches', async () => {
    const owner = await insertTestUser();
    await db.insert(impact_attribution_touches).values([
      buildTouch({
        user_id: owner.id,
        anonymous_id: 'expired-anon-one',
        opaque_tracking_value: 'expired-opaque-one',
        im_ref: 'expired-imref-one',
        rs_code: 'expired-rscode-one',
        landing_path: '/expired-path-one',
        utm_source: 'expired-utm-one',
      }),
      buildTouch({
        user_id: null,
        anonymous_id: 'expired-anon-two',
        opaque_tracking_value: 'expired-opaque-two',
        touched_at: isoFromNow(-45 * DAY_MS),
        expires_at: isoFromNow(-15 * DAY_MS),
      }),
      buildTouch({
        user_id: owner.id,
        opaque_tracking_value: 'recent-opaque-tracking',
        touched_at: isoFromNow(-10 * DAY_MS),
        expires_at: isoFromNow(20 * DAY_MS),
      }),
      buildTouch({
        user_id: owner.id,
        opaque_tracking_value: 'skewed-expires-but-valid-window',
        touched_at: isoFromNow(-29 * DAY_MS),
        expires_at: isoFromNow(-1 * DAY_MS),
      }),
    ]);

    const response = await GET(makeRequest());
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(2);
    expect(serializedResponse).not.toContain('expired-opaque-one');
    expect(serializedResponse).not.toContain('expired-opaque-two');
    expect(serializedResponse).not.toContain('expired-anon-one');
    expect(emittedEvents).not.toContain('expired-opaque-one');
    expect(emittedEvents).not.toContain('expired-opaque-two');
    expect(serializedResponse).not.toContain('recent-opaque-tracking');
    expect(serializedResponse).not.toContain('skewed-expires-but-valid-window');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deleted_impact_attribution_touches_count: 2,
        has_more: false,
        timed_out: false,
      })
    );

    const remaining = await db
      .select({
        opaqueTrackingValue: impact_attribution_touches.opaque_tracking_value,
      })
      .from(impact_attribution_touches);
    expect(remaining.map(row => row.opaqueTrackingValue).sort()).toEqual([
      'recent-opaque-tracking',
      'skewed-expires-but-valid-window',
    ]);
  });

  it('records a marker only for accepted expired touches', async () => {
    const owner = await insertTestUser();
    const unacceptedOwner = await insertTestUser();
    const expiredTouchedAt = isoFromNow(-40 * DAY_MS);
    await db.insert(impact_attribution_touches).values([
      buildTouch({
        user_id: owner.id,
        opaque_tracking_value: 'accepted-expired-touch',
        is_tracking_value_accepted: true,
        touched_at: expiredTouchedAt,
      }),
      buildTouch({
        user_id: unacceptedOwner.id,
        opaque_tracking_value: 'unaccepted-expired-touch',
        is_tracking_value_accepted: false,
      }),
    ]);

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(2);
    const markers = await db.select().from(impact_attribution_touch_markers);
    expect(markers).toHaveLength(1);
    expect(markers[0].user_id).toBe(owner.id);
    expect(markers[0].product).toBe(ImpactReferralProduct.KiloClaw);
    expect(new Date(markers[0].first_touched_at).getTime()).toBe(
      new Date(expiredTouchedAt).getTime()
    );
  });

  it('keeps the earliest touched_at when merging markers across cleanup batches', async () => {
    const owner = await insertTestUser();
    await db.insert(impact_attribution_touch_markers).values({
      user_id: owner.id,
      product: ImpactReferralProduct.KiloClaw,
      first_touched_at: isoFromNow(-50 * DAY_MS),
    });
    const laterTouchedAt = isoFromNow(-38 * DAY_MS);
    await db.insert(impact_attribution_touches).values(
      buildTouch({
        user_id: owner.id,
        opaque_tracking_value: 'accepted-expired-after-existing-marker',
        touched_at: laterTouchedAt,
      })
    );

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    const [marker] = await db.select().from(impact_attribution_touch_markers);
    expect(new Date(marker.first_touched_at).getTime()).toBeLessThan(
      new Date(laterTouchedAt).getTime()
    );
  });

  it('keeps recently expired touches through the webhook retry grace window', async () => {
    const owner = await insertTestUser();
    await db.insert(impact_attribution_touches).values(
      buildTouch({
        user_id: owner.id,
        opaque_tracking_value: 'recently-expired-within-grace',
        touched_at: isoFromNow(-31 * DAY_MS),
        expires_at: isoFromNow(-1 * DAY_MS),
      })
    );

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(0);
    expect(body.touchedAtCutoffDate).toBe(
      new Date(Date.parse(body.cutoffDate) - 30 * DAY_MS).toISOString()
    );
    expect(Date.parse(body.cutoffDate)).toBeLessThanOrEqual(Date.now() - 7 * DAY_MS);
    const remaining = await db.select().from(impact_attribution_touches);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].opaque_tracking_value).toBe('recently-expired-within-grace');
  });

  it('gives each retention cleanup its own time budget', async () => {
    mockCleanupTouches.mockResolvedValueOnce({
      deletedCount: 0,
      batchesRun: 1,
      hasMore: false,
      timedOut: false,
    });
    mockCleanupRegistrationAttempts.mockResolvedValueOnce({
      deletedCount: 0,
      batchesRun: 1,
      hasMore: false,
      timedOut: false,
    });

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    const touchParams = mockCleanupTouches.mock.calls[0]?.[0];
    const registrationParams = mockCleanupRegistrationAttempts.mock.calls[0]?.[0];
    expect(touchParams?.now).toBeInstanceOf(Date);
    expect(registrationParams?.now).toBe(touchParams?.now);
    expect(touchParams?.deadline).toBe(
      (touchParams?.now?.getTime() ?? 0) + RETENTION_TIME_BUDGET_MS
    );
    expect(registrationParams?.deadline).toBe(
      (touchParams?.now?.getTime() ?? 0) + 2 * RETENTION_TIME_BUDGET_MS
    );
  });

  it('reports combined and per-source deleted counts when both cleanups delete rows', async () => {
    mockCleanupTouches.mockResolvedValueOnce({
      deletedCount: 3,
      batchesRun: 2,
      hasMore: false,
      timedOut: false,
    });
    mockCleanupRegistrationAttempts.mockResolvedValueOnce({
      deletedCount: 4,
      batchesRun: 1,
      hasMore: true,
      timedOut: false,
    });

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(3);
    expect(body.deletedRegistrationAttemptsCount).toBe(4);
    expect(body.batchSize).toBe(2500);
    expect(body.batchesRun).toBe(2);
    expect(body.registrationAttemptBatchSize).toBe(2500);
    expect(body.registrationAttemptBatchesRun).toBe(1);
    expect(body.hasMore).toBe(true);
    expect(body.timedOut).toBe(false);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        deleted_impact_attribution_touches_count: 3,
        deleted_impact_advocate_registration_attempts_count: 4,
        deleted_count: 7,
        batch_size: 2500,
        batches_run: 2,
        registration_attempt_batch_size: 2500,
        registration_attempt_batches_run: 1,
        has_more: true,
        timed_out: false,
      })
    );
  });

  it('deletes expired completed registration attempts while preserving active attempts', async () => {
    const owner = await insertTestUser({
      google_user_email: 'canary-route-owner@example.test',
      normalized_email: 'canary-route-owner@example.test',
    });
    const failedOwner = await insertTestUser({
      google_user_email: 'canary-route-failed@example.test',
      normalized_email: 'canary-route-failed@example.test',
    });
    const retryingOwner = await insertTestUser({
      google_user_email: 'canary-route-retrying@example.test',
      normalized_email: 'canary-route-retrying@example.test',
    });
    const [registeredParticipant, failedParticipant, retryingParticipant] = await db
      .insert(impact_advocate_participants)
      .values([
        {
          program_key: 'kilo_pass',
          user_id: owner.id,
          advocate_id: owner.google_user_email,
          advocate_account_id: owner.google_user_email,
          registration_state: 'registered',
        },
        {
          program_key: 'kiloclaw',
          user_id: failedOwner.id,
          advocate_id: failedOwner.google_user_email,
          advocate_account_id: failedOwner.google_user_email,
          registration_state: 'failed',
        },
        {
          program_key: 'kilo_pass',
          user_id: retryingOwner.id,
          advocate_id: retryingOwner.google_user_email,
          advocate_account_id: retryingOwner.google_user_email,
          registration_state: 'retrying',
        },
      ])
      .returning({ id: impact_advocate_participants.id });

    const old = isoFromNow(-91 * DAY_MS);
    const recent = isoFromNow(-10 * DAY_MS);
    const canaryEmail = 'canary-attempt-route@example.test';
    const canaryCookie = 'canary-route-cookie-value';
    const buildAttempt = (
      overrides: Partial<typeof impact_advocate_registration_attempts.$inferInsert>
    ): typeof impact_advocate_registration_attempts.$inferInsert => ({
      program_key: 'kilo_pass',
      participant_id: registeredParticipant.id,
      dedupe_key: crypto.randomUUID(),
      opaque_cookie_value: canaryCookie,
      cookie_value_length: canaryCookie.length,
      delivery_state: 'succeeded',
      request_payload: { email: canaryEmail, cookies: canaryCookie },
      updated_at: old,
      ...overrides,
    });
    await db.insert(impact_advocate_registration_attempts).values([
      buildAttempt({}),
      buildAttempt({
        program_key: 'kiloclaw',
        participant_id: failedParticipant.id,
        delivery_state: 'failed',
      }),
      buildAttempt({ updated_at: recent, opaque_cookie_value: 'recent-cookie' }),
      buildAttempt({ delivery_state: 'queued', opaque_cookie_value: 'queued-cookie' }),
      buildAttempt({ delivery_state: 'sending', opaque_cookie_value: 'sending-cookie' }),
      buildAttempt({
        program_key: 'kilo_pass',
        participant_id: retryingParticipant.id,
        delivery_state: 'failed',
        opaque_cookie_value: 'retrying-cookie',
      }),
    ]);

    const response = await GET(makeRequest());
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedRegistrationAttemptsCount).toBe(2);
    expect(body.deletedCount).toBe(0);
    expect(body.hasMore).toBe(false);
    expect(body.timedOut).toBe(false);
    expect(serializedResponse).not.toContain(canaryEmail);
    expect(serializedResponse).not.toContain(canaryCookie);
    expect(emittedEvents).not.toContain(canaryEmail);
    expect(emittedEvents).not.toContain(canaryCookie);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deleted_impact_attribution_touches_count: 0,
        deleted_impact_advocate_registration_attempts_count: 2,
        deleted_count: 2,
        has_more: false,
        timed_out: false,
      })
    );

    const remaining = await db
      .select({ opaqueCookieValue: impact_advocate_registration_attempts.opaque_cookie_value })
      .from(impact_advocate_registration_attempts);
    expect(remaining.map(row => row.opaqueCookieValue).sort()).toEqual([
      'queued-cookie',
      'recent-cookie',
      'retrying-cookie',
      'sending-cookie',
    ]);
  });

  it('keeps referral and conversion history when deleting a linked expired touch', async () => {
    const owner = await insertTestUser();
    const [touch] = await db
      .insert(impact_attribution_touches)
      .values(buildTouch({ user_id: owner.id, opaque_tracking_value: 'expired-linked-one' }))
      .returning({ id: impact_attribution_touches.id });

    await db.insert(impact_referrals).values({
      referee_user_id: owner.id,
      referrer_user_id: owner.id,
      source_touch_id: touch.id,
    });
    await db.insert(impact_referral_conversions).values({
      referee_user_id: owner.id,
      referrer_user_id: owner.id,
      source_touch_id: touch.id,
      winning_touch_type: 'referral',
      source_payment_id: 'payment-history-one',
      qualified: true,
      converted_at: isoFromNow(-20 * DAY_MS),
    });

    const response = await GET(makeRequest());
    const body = await response.json();
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    expect(emittedEvents).not.toContain('payment-history-one');

    const touches = await db.select().from(impact_attribution_touches);
    expect(touches).toHaveLength(0);

    const referrals = await db.select().from(impact_referrals);
    expect(referrals).toHaveLength(1);
    expect(referrals[0].source_touch_id).toBeNull();

    const conversions = await db.select().from(impact_referral_conversions);
    expect(conversions).toHaveLength(1);
    expect(conversions[0].source_touch_id).toBeNull();
  });

  it.each([
    {
      name: 'only the touch cleanup reports hasMore',
      touch: { hasMore: true, timedOut: false },
      registrationAttempts: { hasMore: false, timedOut: false },
      expected: { hasMore: true, timedOut: false },
    },
    {
      name: 'only the registration-attempt cleanup reports hasMore',
      touch: { hasMore: false, timedOut: false },
      registrationAttempts: { hasMore: true, timedOut: false },
      expected: { hasMore: true, timedOut: false },
    },
    {
      name: 'only the touch cleanup reports timedOut',
      touch: { hasMore: false, timedOut: true },
      registrationAttempts: { hasMore: false, timedOut: false },
      expected: { hasMore: false, timedOut: true },
    },
    {
      name: 'only the registration-attempt cleanup reports timedOut',
      touch: { hasMore: false, timedOut: false },
      registrationAttempts: { hasMore: false, timedOut: true },
      expected: { hasMore: false, timedOut: true },
    },
    {
      name: 'both cleanups report both flags',
      touch: { hasMore: true, timedOut: true },
      registrationAttempts: { hasMore: true, timedOut: true },
      expected: { hasMore: true, timedOut: true },
    },
  ])('combines cleanup outcomes when $name', async ({ touch, registrationAttempts, expected }) => {
    mockCleanupTouches.mockResolvedValueOnce({
      deletedCount: 1,
      batchesRun: 2,
      ...touch,
    });
    mockCleanupRegistrationAttempts.mockResolvedValueOnce({
      deletedCount: 3,
      batchesRun: 4,
      ...registrationAttempts,
    });

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.hasMore).toBe(expected.hasMore);
    expect(body.timedOut).toBe(expected.timedOut);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deleted_impact_attribution_touches_count: 1,
        deleted_impact_advocate_registration_attempts_count: 3,
        deleted_count: 4,
        batches_run: 2,
        registration_attempt_batches_run: 4,
        has_more: expected.hasMore,
        timed_out: expected.timedOut,
      })
    );
  });

  it('emits a failure event and rethrows when registration-attempt cleanup rejects', async () => {
    const failure = new Error('registration attempt cleanup failed');
    failure.name = 'RegistrationCleanupError';
    mockCleanupTouches.mockResolvedValueOnce({
      deletedCount: 2,
      batchesRun: 1,
      hasMore: false,
      timedOut: false,
    });
    mockCleanupRegistrationAttempts.mockRejectedValueOnce(failure);

    await expect(GET(makeRequest())).rejects.toBe(failure);

    expect(mockCleanupTouches).toHaveBeenCalledTimes(1);
    expect(mockCleanupRegistrationAttempts).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed',
        exception_name: 'RegistrationCleanupError',
      })
    );
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'succeeded' })
    );
  });
});
