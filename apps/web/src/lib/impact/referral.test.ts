process.env.NEXTAUTH_SECRET ||= 'test-nextauth-secret';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  deleted_user_email_tombstones,
  impact_advocate_participants,
  impact_advocate_registration_attempts,
  impact_attribution_touches,
  kilocode_users,
  referral_codes,
} from '@kilocode/db/schema';

function buildReferralTouch(opaqueTrackingValue: string) {
  return {
    opaqueTrackingValue,
    trackingValueLength: opaqueTrackingValue.length,
    isTrackingValueAccepted: true,
    rsCode: null,
    rsShareMedium: null,
    rsEngagementMedium: null,
    landingPath: '/get-started',
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmTerm: null,
    utmContent: null,
    touchedAt: new Date('2026-04-23T00:00:00.000Z'),
    expiresAt: new Date('2026-05-23T00:00:00.000Z'),
  };
}

function buildWrappedDatabaseError(fields: { code: string; constraint?: string }): Error {
  return new Error('query failed', {
    cause: Object.assign(new Error('database error'), fields),
  });
}

async function waitForBlockedQuery(pattern: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await db.execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND query ILIKE ${`%${pattern}%`}
    `);
    if (Number(rows[0]?.waiting ?? 0) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for blocked query matching ${pattern}`);
}

describe('impact referral participant registration dispatch', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
    process.env.IMPACT_ACCOUNT_SID = 'impact-account-sid';
    process.env.IMPACT_ADVOCATE_ACCOUNT_SID = 'impact-advocate-account-sid';
    process.env.IMPACT_ADVOCATE_AUTH_TOKEN = 'impact-advocate-auth-token';
    process.env.IMPACT_ADVOCATE_TENANT_ALIAS = 'tenant-alias';
    process.env.IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID = '52766';
    process.env.IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID = 'p/52766/w/referrerWidget';
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.delete(deleted_user_email_tombstones).where(sql`true`);
    await db.delete(impact_advocate_registration_attempts).where(sql`true`);
    await db.delete(impact_advocate_participants).where(sql`true`);
    await db.delete(impact_attribution_touches).where(sql`true`);
    await db.delete(referral_codes).where(sql`true`);
    await db.delete(kilocode_users).where(sql`true`);
  });

  it('stores one canonical tombstone for a legacy Unicode address', async () => {
    const { createDeletedUserEmailTombstone, hashNormalizedEmailForDeletionTombstone } =
      await import('@/lib/impact/referral');

    await createDeletedUserEmailTombstone({
      normalizedEmail: 'User@münchen.example.test',
    });

    const rows = await db.select().from(deleted_user_email_tombstones);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.normalized_email_hash).toBe(
      hashNormalizedEmailForDeletionTombstone('user@xn--mnchen-3ya.example.test')
    );
  });

  it('delivers queued participant registrations and marks the participant registered', async () => {
    // Realistic SaaSquatch upsert response shape — the dispatcher must parse
    // referralCodes[programId] and persist it as the participant's
    // opaque_referral_identifier so future referee touches can resolve back
    // to this user as their advocate.
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'sq-hash-id',
          accountId: 'sq-hash-id',
          email: 'participant@example.com',
          referralCodes: { '52766': 'PARTICIPANT9001' },
          referable: true,
        }),
        { status: 200 }
      )
    );
    global.fetch = fetchMock;

    const user = await insertTestUser({
      google_user_email: 'participant@example.com',
      normalized_email: 'participant@example.com',
    });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch: {
        opaqueTrackingValue: 'sq-cookie',
        trackingValueLength: 9,
        isTrackingValueAccepted: true,
        rsCode: 'ref-code',
        rsShareMedium: 'email',
        rsEngagementMedium: 'link',
        landingPath: '/get-started?_saasquatch=sq-cookie',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-04-23T00:00:00.000Z'),
        expiresAt: new Date('2026-05-23T00:00:00.000Z'),
      },
      locale: 'en-US',
      countryCode: 'US',
    });

    const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(summary).toEqual({
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    const [participant] = await db.select().from(impact_advocate_participants);
    expect(participant.registration_state).toBe('registered');
    expect(participant.registered_at).toBeTruthy();
    expect(participant.last_error_code).toBeNull();
    // The advocate's program-scoped SaaSquatch code is now persisted so the
    // attribution lookup in kilo-pass-referrals.ts can resolve referrerUserId.
    expect(participant.opaque_referral_identifier).toBe('PARTICIPANT9001');

    const [attempt] = await db.select().from(impact_advocate_registration_attempts);
    expect(attempt.delivery_state).toBe('succeeded');
    expect(attempt.attempt_count).toBe(1);
    expect(attempt.next_retry_at).toBeNull();
    expect(attempt.response_status_code).toBe(200);

    const encodedEmail = encodeURIComponent(user.google_user_email);
    expect(fetchMock).toHaveBeenCalledWith(
      `https://app.referralsaasquatch.com/api/v1/tenant-alias/open/account/${encodedEmail}/user/${encodedEmail}`,
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({
          Authorization:
            'Basic ' +
            Buffer.from('impact-advocate-account-sid:impact-advocate-auth-token').toString(
              'base64'
            ),
          Accept: 'application/json',
          'Content-Type': 'application/json',
        }),
      })
    );
    const requestBody = fetchMock.mock.calls[0]?.[1]?.body;
    expect(typeof requestBody).toBe('string');
    expect(JSON.parse(String(requestBody))).toEqual({
      id: user.google_user_email,
      accountId: user.google_user_email,
      email: user.google_user_email,
      cookies: 'sq-cookie',
      locale: 'en_US',
      countryCode: 'US',
    });
  });

  it('delivers Kilo Pass participant registrations through Kilo Pass-scoped config', async () => {
    process.env.IMPACT_ADVOCATE_ACCOUNT_SID = 'kilo-pass-account-sid';
    process.env.IMPACT_ADVOCATE_AUTH_TOKEN = 'kilo-pass-auth-token';
    process.env.IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID = '52766';
    process.env.IMPACT_ADVOCATE_TENANT_ALIAS = 'kilo-pass-tenant';
    process.env.IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID = 'p/52766/w/referrerWidget';

    const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'sq-kilo-pass-id',
          email: 'pass-participant@example.com',
          referralCodes: { '52766': 'PASS9001' },
          referable: true,
        }),
        { status: 200 }
      )
    );
    global.fetch = fetchMock;

    const user = await insertTestUser({
      google_user_email: 'pass-participant@example.com',
      normalized_email: 'pass-participant@example.com',
    });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    await queueImpactAdvocateParticipantRegistration({
      programKey: 'kilo_pass',
      user,
      referralTouch: {
        opaqueTrackingValue: 'pass-sq-cookie',
        trackingValueLength: 14,
        isTrackingValueAccepted: true,
        rsCode: 'pass-ref-code',
        rsShareMedium: 'email',
        rsEngagementMedium: 'link',
        landingPath: '/subscriptions/kilo-pass?_saasquatch=pass-sq-cookie',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-05-23T00:00:00.000Z'),
        expiresAt: new Date('2026-06-22T00:00:00.000Z'),
      },
    });

    const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(summary).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });

    const [participant] = await db.select().from(impact_advocate_participants);
    expect(participant.program_key).toBe('kilo_pass');
    expect(participant.registration_state).toBe('registered');
    expect(participant.opaque_referral_identifier).toBe('PASS9001');

    const [attempt] = await db.select().from(impact_advocate_registration_attempts);
    expect(attempt.program_key).toBe('kilo_pass');
    expect(attempt.delivery_state).toBe('succeeded');

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://app.referralsaasquatch.com/api/v1/kilo-pass-tenant/open/account/pass-participant%40example.com/user/pass-participant%40example.com'
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({
        Authorization:
          'Basic ' + Buffer.from('kilo-pass-account-sid:kilo-pass-auth-token').toString('base64'),
      }),
    });
  });

  it('allows the same SaaSquatch referral code in different Advocate programs', async () => {
    process.env.IMPACT_ADVOCATE_ACCOUNT_SID = 'kilo-pass-account-sid';
    process.env.IMPACT_ADVOCATE_AUTH_TOKEN = 'kilo-pass-auth-token';
    process.env.IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID = '52766';
    process.env.IMPACT_ADVOCATE_TENANT_ALIAS = 'kilo-pass-tenant';
    process.env.IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID = 'p/52766/w/referrerWidget';

    const clawUser = await insertTestUser({
      google_user_email: 'claw-holder@example.com',
      normalized_email: 'claw-holder@example.com',
    });
    await db.insert(impact_advocate_participants).values({
      program_key: 'kiloclaw',
      user_id: clawUser.id,
      advocate_id: clawUser.google_user_email,
      advocate_account_id: clawUser.google_user_email,
      opaque_referral_identifier: 'SHARED_CODE',
      registration_state: 'registered',
    });

    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ referralCodes: { '52766': 'SHARED_CODE' } }), { status: 200 })
      );
    global.fetch = fetchMock;

    const passUser = await insertTestUser({
      google_user_email: 'pass-holder@example.com',
      normalized_email: 'pass-holder@example.com',
    });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    await queueImpactAdvocateParticipantRegistration({
      programKey: 'kilo_pass',
      user: passUser,
      referralTouch: {
        opaqueTrackingValue: 'pass-cookie',
        trackingValueLength: 11,
        isTrackingValueAccepted: true,
        rsCode: null,
        rsShareMedium: null,
        rsEngagementMedium: null,
        landingPath: '/subscriptions/kilo-pass',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-05-23T00:00:00.000Z'),
        expiresAt: new Date('2026-06-22T00:00:00.000Z'),
      },
    });

    await dispatchQueuedImpactAdvocateRegistrationAttempts();

    const passParticipant = await db.query.impact_advocate_participants.findFirst({
      where: eq(impact_advocate_participants.user_id, passUser.id),
    });
    expect(passParticipant?.program_key).toBe('kilo_pass');
    expect(passParticipant?.opaque_referral_identifier).toBe('SHARED_CODE');
  });

  it('records Kilo Pass-scoped affiliate and referral touches without KiloClaw defaults', async () => {
    const user = await insertTestUser({
      google_user_email: 'kilo-pass-touch@example.com',
      normalized_email: 'kilo-pass-touch@example.com',
    });

    const { recordImpactAffiliateTouch, recordImpactReferralTouch } =
      await import('@/lib/impact/referral');

    await recordImpactAffiliateTouch({
      product: 'kilo_pass',
      userId: user.id,
      touch: {
        product: 'kilo_pass',
        trackingId: 'impact-click-pass',
        trackingValueLength: 17,
        isTrackingValueAccepted: true,
        landingPath: '/subscriptions/kilo-pass?im_ref=impact-click-pass',
        utmSource: 'impact',
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-05-23T00:00:00.000Z'),
        expiresAt: new Date('2026-06-22T00:00:00.000Z'),
      },
    });
    await recordImpactReferralTouch({
      userId: user.id,
      touch: {
        product: 'kilo_pass',
        programKey: 'kilo_pass',
        opaqueTrackingValue: 'pass-cookie',
        trackingValueLength: 11,
        isTrackingValueAccepted: true,
        rsCode: 'PASSCODE',
        rsShareMedium: 'email',
        rsEngagementMedium: 'link',
        landingPath: '/subscriptions/kilo-pass?_saasquatch=pass-cookie&rsCode=PASSCODE',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-05-23T00:01:00.000Z'),
        expiresAt: new Date('2026-06-22T00:01:00.000Z'),
      },
    });

    const touches = await db
      .select()
      .from(impact_attribution_touches)
      .orderBy(impact_attribution_touches.touch_type);
    expect(touches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          product: 'kilo_pass',
          program_key: null,
          touch_type: 'affiliate',
          provider: 'impact_performance',
          im_ref: 'impact-click-pass',
        }),
        expect.objectContaining({
          product: 'kilo_pass',
          program_key: 'kilo_pass',
          touch_type: 'referral',
          provider: 'impact_advocate',
          rs_code: 'PASSCODE',
        }),
      ])
    );
  });

  it('keeps transient failures retryable until a later dispatch succeeds', async () => {
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    global.fetch = fetchMock;

    const user = await insertTestUser({
      google_user_email: 'retrying@example.com',
      normalized_email: 'retrying@example.com',
    });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch: {
        opaqueTrackingValue: 'sq-cookie',
        trackingValueLength: 9,
        isTrackingValueAccepted: true,
        rsCode: 'ref-code',
        rsShareMedium: null,
        rsEngagementMedium: null,
        landingPath: '/get-started',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-04-23T00:00:00.000Z'),
        expiresAt: new Date('2026-05-23T00:00:00.000Z'),
      },
    });

    const firstSummary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(firstSummary).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 1,
      failed: 0,
    });

    const [afterFirstAttempt] = await db.select().from(impact_advocate_registration_attempts);
    expect(afterFirstAttempt.delivery_state).toBe('failed');
    expect(afterFirstAttempt.next_retry_at).toBeTruthy();

    const [retryingParticipant] = await db.select().from(impact_advocate_participants);
    expect(retryingParticipant.registration_state).toBe('retrying');

    await db
      .update(impact_advocate_registration_attempts)
      .set({ next_retry_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(impact_advocate_registration_attempts.id, afterFirstAttempt.id));

    const secondSummary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(secondSummary).toEqual({
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    const [registeredParticipant] = await db.select().from(impact_advocate_participants);
    expect(registeredParticipant.registration_state).toBe('registered');
  });

  it('does not regress a registered participant when the same referral touch is queued again', async () => {
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ participantId: 'impact-participant-1' }), { status: 200 })
      );
    global.fetch = fetchMock;

    const user = await insertTestUser({
      google_user_email: 'already-registered@example.com',
      normalized_email: 'already-registered@example.com',
    });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    const referralTouch = {
      opaqueTrackingValue: 'sq-cookie',
      trackingValueLength: 9,
      isTrackingValueAccepted: true,
      rsCode: 'ref-code',
      rsShareMedium: 'email',
      rsEngagementMedium: 'link',
      landingPath: '/get-started?_saasquatch=sq-cookie',
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmTerm: null,
      utmContent: null,
      touchedAt: new Date('2026-04-23T00:00:00.000Z'),
      expiresAt: new Date('2026-05-23T00:00:00.000Z'),
    } as const;

    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch,
      locale: 'en-US',
      countryCode: 'US',
    });

    const firstSummary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(firstSummary).toEqual({
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    const [registeredParticipant] = await db.select().from(impact_advocate_participants);
    expect(registeredParticipant.registration_state).toBe('registered');

    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch,
      locale: 'en-US',
      countryCode: 'US',
    });

    const participants = await db.select().from(impact_advocate_participants);
    expect(participants).toHaveLength(1);
    expect(participants[0]?.registration_state).toBe('registered');

    const attempts = await db.select().from(impact_advocate_registration_attempts);
    expect(attempts).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('marks 4xx failures terminal, logs them, and does not retry unchanged payloads', async () => {
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('bad request', { status: 400 }));
    global.fetch = fetchMock;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const user = await insertTestUser({
      google_user_email: 'terminal@example.com',
      normalized_email: 'terminal@example.com',
    });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch: {
        opaqueTrackingValue: 'sq-cookie',
        trackingValueLength: 9,
        isTrackingValueAccepted: true,
        rsCode: null,
        rsShareMedium: null,
        rsEngagementMedium: null,
        landingPath: '/get-started',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmTerm: null,
        utmContent: null,
        touchedAt: new Date('2026-04-23T00:00:00.000Z'),
        expiresAt: new Date('2026-05-23T00:00:00.000Z'),
      },
    });

    const firstSummary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(firstSummary).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      failed: 1,
    });

    const [participant] = await db.select().from(impact_advocate_participants);
    expect(participant.registration_state).toBe('failed');
    expect(participant.last_error_code).toBe('http_4xx');

    const secondSummary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    expect(secondSummary).toEqual({
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
    });
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[impact-referral] Impact Advocate participant registration failed permanently',
      expect.objectContaining({
        userId: user.id,
        statusCode: 400,
        failureKind: 'http_4xx',
      })
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not rewrite an unchanged participant profile on repeat ensure calls', async () => {
    const user = await insertTestUser({
      google_user_email: 'profile-noop@example.com',
      normalized_email: 'profile-noop@example.com',
    });

    const { ensureImpactAdvocateParticipantProfile } = await import('@/lib/impact/referral');
    const participant = await ensureImpactAdvocateParticipantProfile({
      user,
      locale: 'en-US',
      countryCode: 'US',
    });

    await db.execute(sql`
      UPDATE impact_advocate_participants
      SET registration_state = 'registered',
          opaque_referral_identifier = 'KEEP-CODE',
          updated_at = '2020-01-01T00:00:00.000Z'
      WHERE id = ${participant.id}
    `);

    const { Client } = await import('@kilocode/web-shared/lib/drizzle');
    // A pooled statement invokes both Pool.prototype.query and
    // Client.prototype.query; counting Client calls measures actual SQL
    // statements dispatched to PostgreSQL.
    const clientQuerySpy = jest.spyOn(Client.prototype, 'query');
    const queriesBefore = clientQuerySpy.mock.calls.length;
    const repeated = await ensureImpactAdvocateParticipantProfile({
      user,
      locale: 'en-US',
      countryCode: 'US',
    });
    const repeatQueries = clientQuerySpy.mock.calls.length - queriesBefore;
    clientQuerySpy.mockRestore();

    expect(repeatQueries).toBe(1);
    expect(repeated).toEqual({
      id: participant.id,
      registration_state: 'registered',
      opaque_referral_identifier: 'KEEP-CODE',
    });

    const [stored] = await db
      .select()
      .from(impact_advocate_participants)
      .where(eq(impact_advocate_participants.id, participant.id));
    expect(new Date(stored?.updated_at ?? 0).getTime()).toBe(
      new Date('2020-01-01T00:00:00.000Z').getTime()
    );
  });

  it('dispatches a batch with bounded concurrency and constant database work', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = jest.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 25));
      inFlight -= 1;
      const body = JSON.parse(String(init?.body)) as { email: string };
      const index = body.email.match(/bulk-(\d+)@/)?.[1] ?? 'unknown';
      const code = index === '0' || index === '1' ? 'BATCH_SHARED_CODE' : `CODE_${index}`;
      return new Response(JSON.stringify({ referralCodes: { '52766': code } }), { status: 200 });
    });
    global.fetch = fetchMock;

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');
    const { Client, Pool } = await import('@kilocode/web-shared/lib/drizzle');

    const userIds: string[] = [];
    for (let index = 0; index < 12; index++) {
      const email = `bulk-${index}@example.com`;
      const user = await insertTestUser({ google_user_email: email, normalized_email: email });
      userIds.push(user.id);
      await queueImpactAdvocateParticipantRegistration({
        user,
        referralTouch: {
          opaqueTrackingValue: `sq-cookie-${index}`,
          trackingValueLength: 14,
          isTrackingValueAccepted: true,
          rsCode: null,
          rsShareMedium: null,
          rsEngagementMedium: null,
          landingPath: '/get-started',
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmTerm: null,
          utmContent: null,
          touchedAt: new Date('2026-04-23T00:00:00.000Z'),
          expiresAt: new Date('2026-05-23T00:00:00.000Z'),
        },
      });
    }

    const clientQuerySpy = jest.spyOn(Client.prototype, 'query');
    const poolQuerySpy = jest.spyOn(Pool.prototype, 'query');
    const queryCount = () => clientQuerySpy.mock.calls.length + poolQuerySpy.mock.calls.length;
    const queriesBefore = queryCount();
    const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
    const dispatchQueries = queryCount() - queriesBefore;
    clientQuerySpy.mockRestore();
    poolQuerySpy.mockRestore();

    expect(summary).toEqual({ claimed: 12, delivered: 12, retried: 0, failed: 0 });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(10);
    expect(dispatchQueries).toBeLessThanOrEqual(16);

    const participants = await db
      .select()
      .from(impact_advocate_participants)
      .where(sql`${impact_advocate_participants.user_id} IN (${userIds[0]}, ${userIds[1]})`);
    expect(participants).toHaveLength(2);
    expect(participants.every(participant => participant.registration_state === 'registered')).toBe(
      true
    );
    expect(
      participants.filter(
        participant => participant.opaque_referral_identifier === 'BATCH_SHARED_CODE'
      )
    ).toHaveLength(1);
    expect(
      participants.filter(participant => participant.opaque_referral_identifier === null)
    ).toHaveLength(1);
  });

  it(
    'leaves opaque_referral_identifier untouched when another participant ' +
      'already holds the SaaSquatch code',
    async () => {
      // Existing participant on a *different* user already holds the code.
      // The unique constraint on opaque_referral_identifier means we must not
      // try to write the same code on a second participant — doing so would
      // roll back the success transaction and the cron would loop forever.
      const incumbent = await insertTestUser({
        google_user_email: 'incumbent@example.com',
        normalized_email: 'incumbent@example.com',
      });
      await db.insert(impact_advocate_participants).values({
        program_key: 'kilo_pass',
        user_id: incumbent.id,
        advocate_id: incumbent.google_user_email,
        advocate_account_id: incumbent.google_user_email,
        opaque_referral_identifier: 'COLLIDING_CODE',
        registration_state: 'registered',
      });

      const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'sq-hash-id-other',
            email: 'other@example.com',
            referralCodes: { '52766': 'COLLIDING_CODE' },
            referable: true,
          }),
          { status: 200 }
        )
      );
      global.fetch = fetchMock;

      const newUser = await insertTestUser({
        google_user_email: 'other@example.com',
        normalized_email: 'other@example.com',
      });

      const {
        dispatchQueuedImpactAdvocateRegistrationAttempts,
        queueImpactAdvocateParticipantRegistration,
      } = await import('@/lib/impact/referral');

      await queueImpactAdvocateParticipantRegistration({
        user: newUser,
        referralTouch: {
          opaqueTrackingValue: 'sq-cookie-other',
          trackingValueLength: 15,
          isTrackingValueAccepted: true,
          rsCode: 'ref-other',
          rsShareMedium: 'email',
          rsEngagementMedium: 'link',
          landingPath: '/get-started?_saasquatch=sq-cookie-other',
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmTerm: null,
          utmContent: null,
          touchedAt: new Date('2026-04-23T00:00:00.000Z'),
          expiresAt: new Date('2026-05-23T00:00:00.000Z'),
        },
        locale: 'en-US',
        countryCode: 'US',
      });

      const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
      expect(summary).toEqual({
        claimed: 1,
        delivered: 1,
        retried: 0,
        failed: 0,
      });

      // The new participant is registered but does NOT receive the colliding
      // code; the incumbent keeps it.
      const newParticipant = await db.query.impact_advocate_participants.findFirst({
        where: eq(impact_advocate_participants.user_id, newUser.id),
      });
      expect(newParticipant?.registration_state).toBe('registered');
      expect(newParticipant?.opaque_referral_identifier).toBeNull();

      const incumbentParticipant = await db.query.impact_advocate_participants.findFirst({
        where: eq(impact_advocate_participants.user_id, incumbent.id),
      });
      expect(incumbentParticipant?.opaque_referral_identifier).toBe('COLLIDING_CODE');
    }
  );

  it('reads fresh participant state when an unchanged profile upsert skips', async () => {
    const user = await insertTestUser({
      google_user_email: 'profile-race@example.com',
      normalized_email: 'profile-race@example.com',
    });

    const { ensureImpactAdvocateParticipantProfile } = await import('@/lib/impact/referral');
    const participant = await ensureImpactAdvocateParticipantProfile({
      user,
      locale: 'en-US',
      countryCode: 'US',
    });

    const updateStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const holderTransaction = db.transaction(async tx => {
      await tx
        .update(impact_advocate_participants)
        .set({
          registration_state: 'registered',
          opaque_referral_identifier: 'CONCURRENTLY_REGISTERED_CODE',
        })
        .where(eq(impact_advocate_participants.id, participant.id));
      updateStarted.resolve();
      await release.promise;
    });
    await updateStarted.promise;

    try {
      const ensurePromise = ensureImpactAdvocateParticipantProfile({
        user,
        locale: 'en-US',
        countryCode: 'US',
      });
      await waitForBlockedQuery('INSERT INTO impact_advocate_participants');
      release.resolve();
      await holderTransaction;
      const result = await ensurePromise;

      expect(result).toEqual({
        id: participant.id,
        registration_state: 'registered',
        opaque_referral_identifier: 'CONCURRENTLY_REGISTERED_CODE',
      });
    } finally {
      release.resolve();
      await holderTransaction.catch(() => undefined);
    }
  });

  it('persists retryable completions for all attempts when secret resolution fails', async () => {
    const fetchMock = jest.fn<typeof fetch>();
    global.fetch = fetchMock;

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');

    for (let index = 0; index < 3; index++) {
      const email = `secret-failure-${index}@example.com`;
      const user = await insertTestUser({ google_user_email: email, normalized_email: email });
      await queueImpactAdvocateParticipantRegistration({
        user,
        referralTouch: buildReferralTouch(`sq-cookie-secret-${index}`),
      });
    }

    const previousSecretRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async () => {
      throw new Error('secret store unavailable');
    });
    try {
      const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
      expect(summary).toEqual({
        claimed: 3,
        delivered: 0,
        retried: 3,
        failed: 0,
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = previousSecretRead;
    }

    expect(fetchMock).not.toHaveBeenCalled();
    const attempts = await db.select().from(impact_advocate_registration_attempts);
    expect(attempts).toHaveLength(3);
    expect(
      attempts.every(
        attempt =>
          attempt.delivery_state === 'failed' &&
          attempt.attempt_count === 1 &&
          attempt.next_retry_at !== null
      )
    ).toBe(true);
    const participants = await db.select().from(impact_advocate_participants);
    expect(participants.every(participant => participant.registration_state === 'retrying')).toBe(
      true
    );
  });

  it('persists the batch when one referral code write collides concurrently', async () => {
    const incumbent = await insertTestUser({
      google_user_email: 'incumbent-race@example.com',
      normalized_email: 'incumbent-race@example.com',
    });
    const [incumbentParticipant] = await db
      .insert(impact_advocate_participants)
      .values({
        program_key: 'kilo_pass',
        user_id: incumbent.id,
        advocate_id: incumbent.google_user_email,
        advocate_account_id: incumbent.google_user_email,
        registration_state: 'pending',
      })
      .returning();

    const conflictingUser = await insertTestUser({
      google_user_email: 'batch-conflict@example.com',
      normalized_email: 'batch-conflict@example.com',
    });
    const otherUser = await insertTestUser({
      google_user_email: 'batch-other@example.com',
      normalized_email: 'batch-other@example.com',
    });
    const fetchMock = jest.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { email: string };
      const code =
        body.email === 'batch-conflict@example.com'
          ? 'CONCURRENT_COLLISION_CODE'
          : 'OTHER_BATCH_CODE';
      return new Response(JSON.stringify({ referralCodes: { '52766': code } }), { status: 200 });
    });
    global.fetch = fetchMock;

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');
    await queueImpactAdvocateParticipantRegistration({
      user: conflictingUser,
      referralTouch: buildReferralTouch('sq-cookie-conflict'),
    });
    await queueImpactAdvocateParticipantRegistration({
      user: otherUser,
      referralTouch: buildReferralTouch('sq-cookie-other-batch'),
    });

    const holderReady = Promise.withResolvers<void>();
    const holderRelease = Promise.withResolvers<void>();
    const holderTransaction = db.transaction(async tx => {
      await tx
        .update(impact_advocate_participants)
        .set({ opaque_referral_identifier: 'CONCURRENT_COLLISION_CODE' })
        .where(eq(impact_advocate_participants.id, incumbentParticipant.id));
      holderReady.resolve();
      await holderRelease.promise;
    });
    await holderReady.promise;

    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const dispatchPromise = dispatchQueuedImpactAdvocateRegistrationAttempts();
      await waitForBlockedQuery('UPDATE impact_advocate_participants AS participant');
      holderRelease.resolve();
      await holderTransaction;
      const summary = await dispatchPromise;
      expect(summary).toEqual({
        claimed: 2,
        delivered: 2,
        retried: 0,
        failed: 0,
      });
    } finally {
      consoleErrorSpy.mockRestore();
      holderRelease.resolve();
      await holderTransaction.catch(() => undefined);
    }

    const attempts = await db.select().from(impact_advocate_registration_attempts);
    expect(attempts).toHaveLength(2);
    expect(
      attempts.every(
        attempt => attempt.delivery_state === 'succeeded' && attempt.attempt_count === 1
      )
    ).toBe(true);

    const conflictingParticipant = await db.query.impact_advocate_participants.findFirst({
      where: eq(impact_advocate_participants.user_id, conflictingUser.id),
    });
    expect(conflictingParticipant?.registration_state).toBe('registered');
    expect(conflictingParticipant?.opaque_referral_identifier).toBeNull();

    const otherParticipant = await db.query.impact_advocate_participants.findFirst({
      where: eq(impact_advocate_participants.user_id, otherUser.id),
    });
    expect(otherParticipant?.registration_state).toBe('registered');
    expect(otherParticipant?.opaque_referral_identifier).toBe('OTHER_BATCH_CODE');

    const incumbentAfter = await db.query.impact_advocate_participants.findFirst({
      where: eq(impact_advocate_participants.id, incumbentParticipant.id),
    });
    expect(incumbentAfter?.opaque_referral_identifier).toBe('CONCURRENT_COLLISION_CODE');
  });

  it.each([
    ['transient deadlock', { code: '40P01' }],
    ['unrelated unique violation', { code: '23505', constraint: 'some_other_unique_index' }],
  ] as const)('does not retry without the referral code after %s', async (_label, errorFields) => {
    const user = await insertTestUser({
      google_user_email: 'persist-transient@example.com',
      normalized_email: 'persist-transient@example.com',
    });
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ referralCodes: { '52766': 'KEEP_THIS_CODE' } }), {
        status: 200,
      })
    );
    global.fetch = fetchMock;

    const { db: dispatchDb } = await import('@kilocode/web-shared/lib/drizzle');
    const originalTransaction = dispatchDb.transaction.bind(dispatchDb);
    let transactionCalls = 0;
    const transactionSpy = jest
      .spyOn(dispatchDb, 'transaction')
      .mockImplementation(async callback => {
        transactionCalls += 1;
        if (transactionCalls <= 2) {
          throw buildWrappedDatabaseError(errorFields);
        }
        return originalTransaction(callback);
      });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');
    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch: buildReferralTouch('sq-cookie-transient'),
    });

    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await dispatchQueuedImpactAdvocateRegistrationAttempts();
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(transactionSpy).toHaveBeenCalledTimes(2);

    const participant = await db.query.impact_advocate_participants.findFirst({
      where: eq(impact_advocate_participants.user_id, user.id),
    });
    expect(participant?.registration_state).toBe('pending');
    expect(participant?.opaque_referral_identifier).toBeNull();
    const [attempt] = await db
      .select()
      .from(impact_advocate_registration_attempts)
      .where(eq(impact_advocate_registration_attempts.participant_id, participant?.id ?? ''));
    expect(attempt?.delivery_state).toBe('sending');
    expect(attempt?.attempt_count).toBe(0);
  });

  it('retries without the referral code only for the referral code unique constraint', async () => {
    const user = await insertTestUser({
      google_user_email: 'persist-code-conflict@example.com',
      normalized_email: 'persist-code-conflict@example.com',
    });
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ referralCodes: { '52766': 'CONFLICTING_CODE' } }), {
        status: 200,
      })
    );
    global.fetch = fetchMock;

    const { db: dispatchDb } = await import('@kilocode/web-shared/lib/drizzle');
    const originalTransaction = dispatchDb.transaction.bind(dispatchDb);
    let transactionCalls = 0;
    const transactionSpy = jest
      .spyOn(dispatchDb, 'transaction')
      .mockImplementation(async callback => {
        transactionCalls += 1;
        if (transactionCalls <= 2) {
          throw buildWrappedDatabaseError({
            code: '23505',
            constraint: 'UQ_impact_advocate_participants_program_referral_identifier',
          });
        }
        return originalTransaction(callback);
      });

    const {
      dispatchQueuedImpactAdvocateRegistrationAttempts,
      queueImpactAdvocateParticipantRegistration,
    } = await import('@/lib/impact/referral');
    await queueImpactAdvocateParticipantRegistration({
      user,
      referralTouch: buildReferralTouch('sq-cookie-code-conflict'),
    });

    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
      expect(summary).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(transactionSpy).toHaveBeenCalledTimes(3);

    const participant = await db.query.impact_advocate_participants.findFirst({
      where: eq(impact_advocate_participants.user_id, user.id),
    });
    expect(participant?.registration_state).toBe('registered');
    expect(participant?.opaque_referral_identifier).toBeNull();
    const [attempt] = await db
      .select()
      .from(impact_advocate_registration_attempts)
      .where(eq(impact_advocate_registration_attempts.participant_id, participant?.id ?? ''));
    expect(attempt?.delivery_state).toBe('succeeded');
    expect(attempt?.attempt_count).toBe(1);
  });

  describe('queueImpactAdvocateSelfRegistration', () => {
    it('queues an Upsert User attempt with empty cookies and persists the SaaSquatch code on dispatch', async () => {
      const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'sq-self-id',
            email: 'advocate@example.com',
            referralCodes: { '52766': 'ADVOCATE7777' },
            referable: true,
          }),
          { status: 200 }
        )
      );
      global.fetch = fetchMock;

      const user = await insertTestUser({
        google_user_email: 'advocate@example.com',
        normalized_email: 'advocate@example.com',
      });

      const {
        dispatchQueuedImpactAdvocateRegistrationAttempts,
        queueImpactAdvocateSelfRegistration,
      } = await import('@/lib/impact/referral');

      await queueImpactAdvocateSelfRegistration({
        user,
        locale: 'en-US',
        countryCode: 'US',
      });

      // Attempt was queued without a cookie value.
      const [queued] = await db.select().from(impact_advocate_registration_attempts);
      expect(queued.delivery_state).toBe('queued');
      expect(queued.opaque_cookie_value).toBeNull();
      expect(queued.cookie_value_length).toBe(0);

      const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
      expect(summary).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });

      // Body sent over the wire has empty cookies and locale normalised.
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(requestBody).toEqual({
        id: 'advocate@example.com',
        accountId: 'advocate@example.com',
        email: 'advocate@example.com',
        cookies: '',
        locale: 'en_US',
        countryCode: 'US',
      });

      // Participant now carries the SaaSquatch code so future referee touches
      // resolve back to this user.
      const participant = await db.query.impact_advocate_participants.findFirst({
        where: eq(impact_advocate_participants.user_id, user.id),
      });
      expect(participant?.registration_state).toBe('registered');
      expect(participant?.opaque_referral_identifier).toBe('ADVOCATE7777');
    });

    it('is idempotent across repeat calls (deduped by user id)', async () => {
      const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'sq-id',
            email: 'advocate@example.com',
            referralCodes: { '52766': 'ADVOCATE7777' },
            referable: true,
          }),
          { status: 200 }
        )
      );
      global.fetch = fetchMock;

      const user = await insertTestUser({
        google_user_email: 'advocate@example.com',
        normalized_email: 'advocate@example.com',
      });

      const { queueImpactAdvocateSelfRegistration } = await import('@/lib/impact/referral');

      await queueImpactAdvocateSelfRegistration({ user });
      await queueImpactAdvocateSelfRegistration({ user });
      await queueImpactAdvocateSelfRegistration({ user });

      const attempts = await db.select().from(impact_advocate_registration_attempts);
      expect(attempts).toHaveLength(1);
    });

    it('marks a self-registration participant failed when configuration is missing', async () => {
      delete process.env.IMPACT_ADVOCATE_KILO_PASS_PROGRAM_ID;
      delete process.env.IMPACT_ADVOCATE_KILO_PASS_WIDGET_ID;

      const fetchMock = jest.fn<typeof fetch>();
      global.fetch = fetchMock;

      const user = await insertTestUser({
        google_user_email: 'unconfigured-advocate@example.com',
        normalized_email: 'unconfigured-advocate@example.com',
      });

      const {
        dispatchQueuedImpactAdvocateRegistrationAttempts,
        queueImpactAdvocateSelfRegistration,
      } = await import('@/lib/impact/referral');

      await queueImpactAdvocateSelfRegistration({ user });

      const [participant] = await db.select().from(impact_advocate_participants);
      expect(participant?.registration_state).toBe('failed');
      expect(participant?.last_error_code).toBe('missing_configuration');
      expect(participant?.last_error_message).toBe('Impact Advocate configuration is incomplete');
      expect(participant?.last_registration_attempt_at).toBeTruthy();

      const [attempt] = await db.select().from(impact_advocate_registration_attempts);
      expect(attempt?.delivery_state).toBe('failed');
      expect(attempt?.response_status_code).toBe(503);
      expect(attempt?.opaque_cookie_value).toBeNull();
      expect(attempt?.cookie_value_length).toBe(0);

      const summary = await dispatchQueuedImpactAdvocateRegistrationAttempts();
      expect(summary).toEqual({ claimed: 0, delivered: 0, retried: 0, failed: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('prepares referral sharing idempotently with header locale and country', async () => {
      const user = await insertTestUser({
        google_user_email: 'sharing@example.com',
        normalized_email: 'sharing@example.com',
      });

      const { prepareImpactAdvocateReferralSharing } = await import('@/lib/impact/referral');

      const headers = new Headers({
        'accept-language': 'fr-FR,fr;q=0.9',
        'x-vercel-ip-country': 'FR',
      });

      await prepareImpactAdvocateReferralSharing({
        programKey: 'kilo_pass',
        user,
        headers,
      });
      const [firstCode] = await db
        .select()
        .from(referral_codes)
        .where(eq(referral_codes.kilo_user_id, user.id));
      expect(firstCode?.code).toBeTruthy();

      await prepareImpactAdvocateReferralSharing({
        programKey: 'kilo_pass',
        user,
        headers,
      });

      const codes = await db
        .select()
        .from(referral_codes)
        .where(eq(referral_codes.kilo_user_id, user.id));
      expect(codes).toHaveLength(1);
      expect(codes[0]?.code).toBe(firstCode?.code);

      const attempts = await db.select().from(impact_advocate_registration_attempts);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.request_payload).toMatchObject({
        locale: 'fr_FR',
        countryCode: 'FR',
      });

      const [participant] = await db.select().from(impact_advocate_participants);
      expect(participant?.opaque_referral_identifier).toBeNull();
    });

    it('skips queueing once the participant is already registered with a code', async () => {
      const fetchMock = jest.fn<typeof fetch>();
      global.fetch = fetchMock;

      const user = await insertTestUser({
        google_user_email: 'advocate@example.com',
        normalized_email: 'advocate@example.com',
      });
      // Pretend SaaSquatch has already registered them and we have the code.
      await db.insert(impact_advocate_participants).values({
        program_key: 'kilo_pass',
        user_id: user.id,
        advocate_id: user.google_user_email,
        advocate_account_id: user.google_user_email,
        opaque_referral_identifier: 'ADVOCATE7777',
        registration_state: 'registered',
        registered_at: new Date('2026-04-01T00:00:00.000Z').toISOString(),
      });

      const { queueImpactAdvocateSelfRegistration } = await import('@/lib/impact/referral');
      await queueImpactAdvocateSelfRegistration({ user });

      const attempts = await db.select().from(impact_advocate_registration_attempts);
      expect(attempts).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('retention cleanup', () => {
    const NOW = new Date('2026-12-31T00:00:00.000Z');
    const OLD = new Date(NOW.getTime() - 91 * 24 * 60 * 60 * 1000).toISOString();
    const RECENT = new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString();

    async function insertParticipant(
      user: Awaited<ReturnType<typeof insertTestUser>>,
      registrationState: 'pending' | 'registered' | 'retrying' | 'failed'
    ) {
      const [participant] = await db
        .insert(impact_advocate_participants)
        .values({
          program_key: 'kilo_pass',
          user_id: user.id,
          advocate_id: user.google_user_email,
          advocate_account_id: user.google_user_email,
          registration_state: registrationState,
        })
        .returning({ id: impact_advocate_participants.id });
      return participant.id;
    }

    async function insertAttempt(input: {
      participantId: string;
      deliveryState: 'queued' | 'sending' | 'succeeded' | 'failed';
      updatedAt: string;
      opaqueCookieValue?: string | null;
      requestPayload?: Record<string, unknown> | null;
    }) {
      await db.insert(impact_advocate_registration_attempts).values({
        program_key: 'kilo_pass',
        participant_id: input.participantId,
        dedupe_key: crypto.randomUUID(),
        cookie_value_length: input.opaqueCookieValue?.length ?? 0,
        opaque_cookie_value: input.opaqueCookieValue ?? null,
        delivery_state: input.deliveryState,
        request_payload: input.requestPayload ?? null,
        updated_at: input.updatedAt,
      });
    }

    it('deletes only expired succeeded and non-retrying failed attempts', async () => {
      const registeredId = await insertParticipant(await insertTestUser(), 'registered');
      const failedId = await insertParticipant(await insertTestUser(), 'failed');
      const retryingId = await insertParticipant(await insertTestUser(), 'retrying');

      await insertAttempt({
        participantId: registeredId,
        deliveryState: 'succeeded',
        updatedAt: OLD,
        opaqueCookieValue: 'expired-success-cookie',
      });
      await insertAttempt({
        participantId: failedId,
        deliveryState: 'failed',
        updatedAt: OLD,
        opaqueCookieValue: 'expired-failure-cookie',
      });
      await insertAttempt({
        participantId: registeredId,
        deliveryState: 'succeeded',
        updatedAt: RECENT,
        opaqueCookieValue: 'recent-success-cookie',
      });
      await insertAttempt({
        participantId: registeredId,
        deliveryState: 'queued',
        updatedAt: OLD,
        opaqueCookieValue: 'old-queued-cookie',
      });
      await insertAttempt({
        participantId: registeredId,
        deliveryState: 'sending',
        updatedAt: OLD,
        opaqueCookieValue: 'old-sending-cookie',
      });
      await insertAttempt({
        participantId: retryingId,
        deliveryState: 'failed',
        updatedAt: OLD,
        opaqueCookieValue: 'retrying-failure-cookie',
      });

      const { cleanupExpiredImpactAdvocateRegistrationAttempts } =
        await import('@/lib/impact/referral');
      const outcome = await cleanupExpiredImpactAdvocateRegistrationAttempts({ now: NOW });

      expect(outcome).toEqual({
        deletedCount: 2,
        batchesRun: 1,
        hasMore: false,
        timedOut: false,
      });
      const remaining = await db.select().from(impact_advocate_registration_attempts);
      expect(remaining.map(row => row.opaque_cookie_value).sort()).toEqual([
        'old-queued-cookie',
        'old-sending-cookie',
        'recent-success-cookie',
        'retrying-failure-cookie',
      ]);
    });

    it('does not emit registration attempt payloads or cookies to debug logs', async () => {
      const previousDebugFlag = process.env.IMPACT_REFERRAL_DEBUG;
      process.env.IMPACT_REFERRAL_DEBUG = 'true';
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const fetchMock = jest
          .fn<typeof fetch>()
          .mockResolvedValue(new Response('{"error":"canary"}', { status: 400 }));
        global.fetch = fetchMock;

        const canaryEmail = 'canary-registration@example.test';
        const canaryCookie = 'canary-tracking-cookie-value';
        const user = await insertTestUser({
          google_user_email: canaryEmail,
          normalized_email: canaryEmail,
        });

        const {
          dispatchQueuedImpactAdvocateRegistrationAttempts,
          queueImpactAdvocateParticipantRegistration,
        } = await import('@/lib/impact/referral');
        await queueImpactAdvocateParticipantRegistration({
          user,
          referralTouch: buildReferralTouch(canaryCookie),
          locale: 'en-US',
          countryCode: 'US',
        });
        await dispatchQueuedImpactAdvocateRegistrationAttempts();

        expect(logSpy.mock.calls.some(call => call[0] === '[impact-referral-debug]')).toBe(true);
        const emitted = JSON.stringify([...logSpy.mock.calls, ...errorSpy.mock.calls]);
        expect(emitted).not.toContain(canaryEmail);
        expect(emitted).not.toContain(canaryCookie);
      } finally {
        logSpy.mockRestore();
        errorSpy.mockRestore();
        if (previousDebugFlag === undefined) {
          delete process.env.IMPACT_REFERRAL_DEBUG;
        } else {
          process.env.IMPACT_REFERRAL_DEBUG = previousDebugFlag;
        }
      }
    });
  });
});
