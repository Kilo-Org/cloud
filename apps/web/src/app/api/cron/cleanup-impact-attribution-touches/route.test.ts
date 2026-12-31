import { NextRequest, NextResponse } from 'next/server';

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

import {
  impact_advocate_participants,
  impact_advocate_registration_attempts,
  impact_attribution_touch_markers,
  impact_attribution_touches,
  impact_referral_conversions,
  impact_referrals,
} from '@kilocode/db/schema';
import {
  ImpactAdvocateAttemptDeliveryState,
  ImpactAdvocateRegistrationState,
  ImpactAttributionTouchProvider,
  ImpactAttributionTouchType,
  ImpactReferralProduct,
} from '@kilocode/db/schema-types';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockCronAuthorizationRefusal = jest.mocked(cronAuthorizationRefusal);
const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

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

  it('purges expired terminal registration attempts while preserving in-flight, retrying, and recent rows', async () => {
    const terminalUser = await insertTestUser();
    const retryingUser = await insertTestUser();
    const [terminalParticipant, retryingParticipant] = await db
      .insert(impact_advocate_participants)
      .values([
        {
          user_id: terminalUser.id,
          advocate_id: 'canary-advocate-one',
          advocate_account_id: 'canary-advocate-one',
          registration_state: ImpactAdvocateRegistrationState.Registered,
        },
        {
          user_id: retryingUser.id,
          advocate_id: 'canary-advocate-two',
          advocate_account_id: 'canary-advocate-two',
          registration_state: ImpactAdvocateRegistrationState.Retrying,
        },
      ])
      .returning();

    const buildAttempt = (
      participantId: string,
      overrides: Partial<typeof impact_advocate_registration_attempts.$inferInsert>
    ) => ({
      participant_id: participantId,
      dedupe_key: crypto.randomUUID(),
      cookie_value_length: 21,
      delivery_state: ImpactAdvocateAttemptDeliveryState.Succeeded,
      updated_at: isoFromNow(-40 * DAY_MS),
      ...overrides,
    });

    const canaryEmail = 'canary-registration@example.com';
    const canaryCookie = 'canary-registration-cookie';

    await db.insert(impact_advocate_registration_attempts).values([
      buildAttempt(terminalParticipant.id, {
        opaque_cookie_value: canaryCookie,
        request_payload: { email: canaryEmail },
        response_payload: { email: canaryEmail },
      }),
      buildAttempt(terminalParticipant.id, {
        delivery_state: ImpactAdvocateAttemptDeliveryState.Failed,
      }),
      buildAttempt(retryingParticipant.id, {
        delivery_state: ImpactAdvocateAttemptDeliveryState.Failed,
      }),
      buildAttempt(terminalParticipant.id, {
        delivery_state: ImpactAdvocateAttemptDeliveryState.Queued,
      }),
      buildAttempt(terminalParticipant.id, {
        delivery_state: ImpactAdvocateAttemptDeliveryState.Sending,
      }),
      buildAttempt(terminalParticipant.id, { updated_at: isoFromNow(-10 * DAY_MS) }),
    ]);

    const response = await GET(makeRequest());
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.registrationAttempts.deletedCount).toBe(2);
    expect(body.registrationAttempts.timedOut).toBe(false);
    expect(serializedResponse).not.toContain(canaryEmail);
    expect(serializedResponse).not.toContain(canaryCookie);
    expect(emittedEvents).not.toContain(canaryEmail);
    expect(emittedEvents).not.toContain(canaryCookie);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deleted_impact_advocate_registration_attempts_count: 2,
        registration_attempt_cleanup_has_more: false,
        registration_attempt_cleanup_timed_out: false,
      })
    );

    const remaining = await db
      .select({
        participantId: impact_advocate_registration_attempts.participant_id,
        deliveryState: impact_advocate_registration_attempts.delivery_state,
      })
      .from(impact_advocate_registration_attempts);
    expect(remaining.map(row => row.deliveryState).sort()).toEqual([
      ImpactAdvocateAttemptDeliveryState.Failed,
      ImpactAdvocateAttemptDeliveryState.Queued,
      ImpactAdvocateAttemptDeliveryState.Sending,
      ImpactAdvocateAttemptDeliveryState.Succeeded,
    ]);
    expect(
      remaining.filter(row => row.deliveryState === ImpactAdvocateAttemptDeliveryState.Failed)
    ).toEqual([
      expect.objectContaining({
        participantId: retryingParticipant.id,
        deliveryState: ImpactAdvocateAttemptDeliveryState.Failed,
      }),
    ]);
    const participants = await db.select().from(impact_advocate_participants);
    expect(participants).toHaveLength(2);
  });
});
