import {
  JSONL,
  installRouteUtsLifecycle,
  mockBrowserSessionSetup,
  mockFailingAccountReads,
  mockGrantLiveness,
  mockHeaders,
  mockReadBrowserSession,
  mockSetTag,
  mockSsoDecision,
  mockVerifierState,
  mockWidgetPrincipal,
  setFeed,
  setMockDeadlineMs,
  trpcBatch,
  trpcPostBatch,
  useRegisteredPolicy,
} from './route.uts.helpers';
import type { BatchItem } from './route.uts.helpers';
import { fixture, policyFixture } from './route.uts.helpers';
import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET as notificationsGet } from '@/app/api/users/notifications/route';
import { POST as widgetPushToken } from '@/app/api/mobile/widgets/push-token/route';
import { lockActivityToken } from '@/lib/activity-token-lock';
import { widgetRetirementSession } from '@/lib/activity-token-store';
import { GRANT_LIVENESS_DEADLINE_MS, lockPushToken } from '@/lib/delivery-registration-owners';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { emptyRevocationList } from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2, user_activity_tokens, user_push_tokens } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type { User } from '@kilocode/db/schema';
import jwt from 'jsonwebtoken';

installRouteUtsLifecycle();

describe('/api/trpc delivery registrations under a mobile UTS grant', () => {
  const SID = 'synthetic-mobile-sid';

  function mobileToken(sub: string, overrides: Record<string, unknown> = {}): Promise<string> {
    return policyFixture.token({
      sub,
      scope: KILO_API_UTS_SCOPES.deliveryManage,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: SID,
      ...overrides,
    });
  }

  async function data(response: Response): Promise<unknown> {
    expect(response.status).toBe(200);
    const [item] = (await response.json()) as BatchItem[];
    return item?.result?.data;
  }

  const mutate = (path: string, input: unknown, token: string) =>
    trpcPostBatch([path], [input], token);
  const query = (path: string, input: unknown, token: string) =>
    trpcBatch([path], token, {}, { 0: input });

  const pushOwners = (token: string) =>
    db
      .select({ userId: user_push_tokens.user_id })
      .from(user_push_tokens)
      .where(eq(user_push_tokens.token, token));
  const activityOwners = (token: string) =>
    db
      .select({ userId: user_activity_tokens.user_id })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.token, token));

  type Lookup = {
    expo: { id: string; updatedAt: string } | null;
    activity: { id: string; updatedAt: string; token: string }[];
  };

  async function registerBoth(token: string, push: string, activity: string): Promise<void> {
    await data(await mutate('user.registerPushToken', { token: push, platform: 'ios' }, token));
    await data(
      await mutate(
        'user.registerActivityToken',
        { token: activity, kind: 'ios_push_to_start', platform: 'ios', organizationId: null },
        token
      )
    );
  }

  beforeEach(() => {
    useRegisteredPolicy();
    mockGrantLiveness.mockReset();
    mockGrantLiveness.mockResolvedValue(null);
  });

  test('a live mobile session looks up, registers and retires its own registrations', async () => {
    const user = await insertTestUser();
    const token = await mobileToken(user.id);
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');

    await registerBoth(token, push, activity);
    expect(await data(await query('user.getMyPushTokens', undefined, token))).toEqual([
      expect.objectContaining({ token: push }),
    ]);
    const lookup = (await data(
      await query(
        'user.lookupDeliveryRegistrations',
        { expoToken: push, activityTokens: [activity] },
        token
      )
    )) as Lookup;
    expect(lookup.expo).not.toBeNull();
    expect(lookup.activity.map(row => row.token)).toEqual([activity]);

    expect(
      await data(
        await mutate(
          'user.unregisterActivityToken',
          { registrations: lookup.activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
          token
        )
      )
    ).toEqual({ success: true, pendingRegistrationIds: [] });
    expect(
      await data(await mutate('user.unregisterPushToken', { registration: lookup.expo }, token))
    ).toEqual({ success: true, pendingRegistrationIds: [] });
    expect(await pushOwners(push)).toEqual([]);
    expect(await activityOwners(activity)).toEqual([]);
  });

  test('a retirement keeps a registration renewed after the lookup', async () => {
    const user = await insertTestUser();
    const token = await mobileToken(user.id);
    const push = `push-${crypto.randomUUID()}`;
    await data(await mutate('user.registerPushToken', { token: push, platform: 'ios' }, token));
    const { expo } = (await data(
      await query('user.lookupDeliveryRegistrations', { expoToken: push }, token)
    )) as Lookup;
    await data(await mutate('user.registerPushToken', { token: push, platform: 'ios' }, token));

    expect(
      await data(await mutate('user.unregisterPushToken', { registration: expo }, token))
    ).toEqual({ success: false, pendingRegistrationIds: [expo?.id] });
    expect(await pushOwners(push)).toEqual([{ userId: user.id }]);
  });

  test("another account can neither see nor retire nor claim a user's registrations", async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const ownerToken = await mobileToken(owner.id);
    const otherToken = await mobileToken(other.id);
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');
    await registerBoth(ownerToken, push, activity);
    const owned = (await data(
      await query(
        'user.lookupDeliveryRegistrations',
        { expoToken: push, activityTokens: [activity] },
        ownerToken
      )
    )) as Lookup;

    expect(
      await data(
        await query(
          'user.lookupDeliveryRegistrations',
          { expoToken: push, activityTokens: [activity] },
          otherToken
        )
      )
    ).toEqual({ expo: null, activity: [] });
    expect(await data(await query('user.getMyPushTokens', undefined, otherToken))).toEqual([]);
    await data(
      await mutate(
        'user.unregisterActivityToken',
        { registrations: owned.activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
        otherToken
      )
    );
    await data(await mutate('user.unregisterPushToken', { registration: owned.expo }, otherToken));
    expect((await mutate('user.unregisterPushToken', { token: push }, otherToken)).status).toBe(
      400
    );
    expect(
      (await mutate('user.unregisterActivityToken', { token: activity }, otherToken)).status
    ).toBe(400);
    const claim = await mutate(
      'user.registerPushToken',
      { token: push, platform: 'ios' },
      otherToken
    );
    const [claimItem] = (await claim.json()) as BatchItem[];
    expect(claimItem?.error?.data?.code).toBe('CONFLICT');
    const activityClaim = await mutate(
      'user.registerActivityToken',
      { token: activity, kind: 'ios_push_to_start', platform: 'ios', organizationId: null },
      otherToken
    );
    const [activityClaimItem] = (await activityClaim.json()) as BatchItem[];
    expect(activityClaimItem?.error?.data?.code).toBe('CONFLICT');

    expect(await pushOwners(push)).toEqual([{ userId: owner.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: owner.id }]);
  });

  test('a re-registration keeps one row and an account switch moves the token after release', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    const firstToken = await mobileToken(first.id);
    const secondToken = await mobileToken(second.id);
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');

    await registerBoth(firstToken, push, activity);
    await registerBoth(firstToken, push, activity);
    expect(await pushOwners(push)).toEqual([{ userId: first.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: first.id }]);

    expect((await mutate('user.unregisterPushToken', { token: push }, firstToken)).status).toBe(
      400
    );
    expect(
      (await mutate('user.unregisterActivityToken', { token: activity }, firstToken)).status
    ).toBe(400);
    expect(await pushOwners(push)).toEqual([{ userId: first.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: first.id }]);
    const owned = (await data(
      await query(
        'user.lookupDeliveryRegistrations',
        { expoToken: push, activityTokens: [activity] },
        firstToken
      )
    )) as Lookup;
    await data(await mutate('user.unregisterPushToken', { registration: owned.expo }, firstToken));
    await data(
      await mutate(
        'user.unregisterActivityToken',
        { registrations: owned.activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
        firstToken
      )
    );
    await registerBoth(secondToken, push, activity);

    expect(await pushOwners(push)).toEqual([{ userId: second.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: second.id }]);
  });

  test.each([
    ['another client', { client_id: 'kilo-cli' }, 403],
    ['no session', { sid: undefined }, 401],
    ['another scope', { scope: KILO_API_UTS_SCOPES.profileRead }, 403],
    ['an organization binding', { org: 'org-synthetic' }, 403],
  ])('refuses a token with %s and registers nothing', async (_label, overrides, status) => {
    const user = await insertTestUser();
    const push = `push-${crypto.randomUUID()}`;

    const response = await mutate(
      'user.registerPushToken',
      { token: push, platform: 'ios' },
      await mobileToken(user.id, overrides)
    );

    expect(response.status).toBe(status);
    expect(await pushOwners(push)).toEqual([]);
  });

  test('refuses an unknown signer, an unsigned token and a revoked session without effect', async () => {
    const user = await insertTestUser();
    const push = `push-${crypto.randomUUID()}`;
    const valid = await mobileToken(user.id);
    const [, payload] = valid.split('.');
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).toString('base64url')}.${payload}.`;
    const foreign = await policyFixture.foreignToken({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.deliveryManage,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: SID,
    });
    const input = { token: push, platform: 'ios' };

    expect((await mutate('user.registerPushToken', input, foreign)).status).toBe(401);
    expect((await mutate('user.registerPushToken', input, unsigned)).status).toBe(401);
    setFeed({ list: { ...emptyRevocationList(), revoked_sids: [SID] }, available: true });
    useRegisteredPolicy();
    expect((await mutate('user.registerPushToken', input, valid)).status).toBe(401);
    expect(await pushOwners(push)).toEqual([]);
  });

  async function ownSession(userId: string): Promise<string> {
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({ session_id: sessionId, kilo_user_id: userId });
    return sessionId;
  }
  const sessionCard = (activity: string, sessionId: string) => ({
    token: activity,
    kind: 'android_session_ongoing',
    platform: 'android',
    organizationId: null,
    sessionId,
  });
  const deviceCard = (activity: string) => ({
    token: activity,
    kind: 'android_ongoing',
    platform: 'android',
    organizationId: null,
  });
  const ownerIds = async (activity: string) =>
    [...new Set((await activityOwners(activity)).map(row => row.userId))].sort();

  test('refuses a token another account holds in a different session', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const activity = crypto.randomUUID().replaceAll('-', '');
    await data(
      await mutate('user.registerActivityToken', deviceCard(activity), await mobileToken(owner.id))
    );

    const response = await mutate(
      'user.registerActivityToken',
      sessionCard(activity, await ownSession(other.id)),
      await mobileToken(other.id)
    );

    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.code).toBe('CONFLICT');
    expect(await activityOwners(activity)).toEqual([{ userId: owner.id }]);
  });

  test('refuses a token another account holds under a legacy spelling', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const activity = crypto.randomUUID().replaceAll('-', '');
    await db.insert(user_activity_tokens).values({
      user_id: owner.id,
      token: activity.toUpperCase(),
      kind: 'android_ongoing',
      platform: 'android',
      organization_id: null,
    });

    const response = await mutate(
      'user.registerActivityToken',
      sessionCard(activity, await ownSession(other.id)),
      await mobileToken(other.id)
    );

    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.code).toBe('CONFLICT');
    expect(await activityOwners(activity)).toEqual([]);
    expect(await activityOwners(activity.toUpperCase())).toEqual([{ userId: owner.id }]);
  });

  test('one account registers its token for the device and several sessions', async () => {
    const owner = await insertTestUser();
    const token = await mobileToken(owner.id);
    const activity = crypto.randomUUID().replaceAll('-', '');

    await data(await mutate('user.registerActivityToken', deviceCard(activity), token));
    for (const sessionId of [await ownSession(owner.id), await ownSession(owner.id)]) {
      await data(
        await mutate('user.registerActivityToken', sessionCard(activity, sessionId), token)
      );
    }

    expect(await activityOwners(activity)).toEqual([
      { userId: owner.id },
      { userId: owner.id },
      { userId: owner.id },
    ]);
  });

  test('a legacy bearer still registers a token another account holds in a different session', async () => {
    const first = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const second = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const activity = crypto.randomUUID().replaceAll('-', '');
    const legacy = (user: typeof first) =>
      generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    await data(
      await mutate('user.registerActivityToken', deviceCard(activity), await legacy(first))
    );
    await data(
      await mutate(
        'user.registerActivityToken',
        sessionCard(activity, await ownSession(second.id)),
        await legacy(second)
      )
    );

    expect(await ownerIds(activity)).toEqual([first.id, second.id].sort());
  });

  test('two accounts racing a first registration in different sessions never both succeed', async () => {
    for (let round = 0; round < 8; round += 1) {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const activity = crypto.randomUUID().replaceAll('-', '');
      const firstInput = deviceCard(activity);
      const secondInput = sessionCard(activity, await ownSession(second.id));
      const [firstToken, secondToken] = [await mobileToken(first.id), await mobileToken(second.id)];

      const outcomes = await Promise.all(
        [
          mutate('user.registerActivityToken', firstInput, firstToken),
          mutate('user.registerActivityToken', secondInput, secondToken),
        ].map(async request => {
          const [item] = (await (await request).json()) as BatchItem[];
          return item?.error?.data?.code ?? 'OK';
        })
      );

      expect(outcomes.sort()).toEqual(['CONFLICT', 'OK']);
      expect(await ownerIds(activity)).toHaveLength(1);
    }
  });

  describe('beside the home widget registration', () => {
    const widgetRegister = (
      userId: string,
      widgetToken: string,
      overrides: Record<string, unknown> = {},
      principalOverrides: {
        grantId?: string | null;
        grantRevision?: number | null;
        grantExpiresAt?: number | null;
      } = {}
    ): Promise<Response> => {
      mockWidgetPrincipal.mockResolvedValue({
        userId,
        organizationId: null,
        grantId: null,
        grantRevision: null,
        grantExpiresAt: null,
        ...principalOverrides,
      });
      return widgetPushToken(
        new NextRequest('http://localhost:3000/api/mobile/widgets/push-token', {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-widget-credential' },
          body: JSON.stringify({ token: widgetToken, enabled: true, ...overrides }),
        })
      );
    };
    const hexToken = () => crypto.randomUUID().replaceAll('-', '');
    const rowState = (token: string) =>
      db
        .select({
          userId: user_activity_tokens.user_id,
          token: user_activity_tokens.token,
          kind: user_activity_tokens.kind,
          platform: user_activity_tokens.platform,
          organizationId: user_activity_tokens.organization_id,
          sessionId: user_activity_tokens.session_id,
          utsSid: user_activity_tokens.uts_sid,
          grantId: user_activity_tokens.grant_id,
          grantRevision: user_activity_tokens.grant_revision,
          grantExpiresAt: user_activity_tokens.grant_expires_at,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
          supersededAt: user_activity_tokens.superseded_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.token, token));

    test("a widget write refuses a token another account follows a session with, and the owner's renewal still succeeds", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const ownerToken = await mobileToken(owner.id);
      const card = sessionCard(activity, await ownSession(owner.id));
      await data(await mutate('user.registerActivityToken', card, ownerToken));

      expect((await widgetRegister(other.id, activity)).status).toBe(409);

      expect(await ownerIds(activity)).toEqual([owner.id]);
      expect(await rowState(activity)).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'android_session_ongoing',
          platform: 'android',
          organizationId: null,
          sessionId: card.sessionId,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: SID,
          supersededAt: null,
        },
      ]);
      await data(await mutate('user.registerActivityToken', card, ownerToken));
    });

    test('a widget write refuses a token another account holds under a legacy spelling', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity.toUpperCase(),
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect((await widgetRegister(other.id, activity)).status).toBe(409);
      expect((await widgetRegister(other.id, activity, { sequence: 1 })).status).toBe(409);
      expect(await ownerIds(activity.toUpperCase())).toEqual([owner.id]);
      expect(await ownerIds(activity)).toEqual([]);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a widget write stores a legacy uppercase spelling in canonical form', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();

      expect((await widgetRegister(owner.id, activity.toUpperCase())).status).toBe(200);
      expect(await ownerIds(activity)).toEqual([owner.id]);
      expect(await ownerIds(activity.toUpperCase())).toEqual([]);
    });

    test('a widget disable removes a row stored under a legacy spelling', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity.toUpperCase(),
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
      });

      expect((await widgetRegister(owner.id, activity, { enabled: false })).status).toBe(200);
      expect(await ownerIds(activity.toUpperCase())).toEqual([]);
      expect(await ownerIds(activity)).toEqual([]);
    });

    test('a widget write folds duplicate legacy spellings for one installation', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect((await widgetRegister(owner.id, activity)).status).toBe(200);
      const rows = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([{ token: activity }]);
    });

    test('a sequenced widget write folds duplicate legacy spellings for one installation', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect((await widgetRegister(owner.id, activity, { sequence: 1 })).status).toBe(200);
      const rows = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([{ token: activity }]);
    });

    test('a sequenced widget disable folds duplicate legacy spellings into one tombstone', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (await widgetRegister(owner.id, activity, { enabled: false, sequence: 1 })).status
      ).toBe(200);
      const rows = await db
        .select({
          token: user_activity_tokens.token,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([{ token: activity, retiredAt: expect.any(String) }]);
    });

    test('a grant-bound widget still retires when a legacy duplicate holds a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          operation_sequence: 50,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: grantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      const rows = await db
        .select({
          token: user_activity_tokens.token,
          grantId: user_activity_tokens.grant_id,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([
        {
          token: activity,
          grantId,
          operationSequence: 2,
          retiredAt: expect.any(String),
        },
      ]);
    });

    test('a newer widget grant still claims when an older grant duplicate holds a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const olderGrantId = crypto.randomUUID();
      const newerGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: olderGrantId,
          grant_revision: 1,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 50,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: newerGrantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { enabled: true, sequence: 2 },
            { grantId: newerGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      const rows = await db
        .select({
          token: user_activity_tokens.token,
          grantId: user_activity_tokens.grant_id,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([
        {
          token: activity,
          grantId: newerGrantId,
          operationSequence: 2,
          retiredAt: null,
        },
      ]);
    });

    test('a legacy widget claim refuses a retired row owned by a grant even with a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
        session_id: widgetRetirementSession(owner.id),
        grant_id: grantId,
        grant_revision: 3,
        grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
        operation_sequence: 1,
        retired_at: '2026-11-28T00:00:01.000Z',
      });

      expect((await widgetRegister(owner.id, activity, { sequence: 5 })).status).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 1,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a stale widget grant claim refuses a retired row owned by another grant with a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const staleGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
        session_id: widgetRetirementSession(owner.id),
        grant_id: grantId,
        grant_revision: 3,
        grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
        operation_sequence: 1,
        retired_at: '2026-11-28T00:00:01.000Z',
      });

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { sequence: 5 },
            { grantId: staleGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 1,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a widget claim refuses a retired row from the same grant at the same sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
        session_id: widgetRetirementSession(owner.id),
        grant_id: grantId,
        grant_revision: 3,
        grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
        operation_sequence: 2,
        retired_at: '2026-11-28T00:00:01.000Z',
      });

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(409);
      const [row] = await rowState(activity);
      expect(row).toMatchObject({
        grantId,
        operationSequence: 2,
        retiredAt: expect.any(String),
      });
    });

    test("a sequenced widget disable leaves another account's session activity untouched and records its retirement", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const sessionId = await ownSession(owner.id);
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity.toUpperCase(),
        kind: 'ios_session_activity',
        platform: 'ios',
        organization_id: null,
        session_id: sessionId,
        uts_sid: SID,
      });

      expect(
        (await widgetRegister(other.id, activity, { enabled: false, sequence: 1 })).status
      ).toBe(200);
      expect(await ownerIds(activity.toUpperCase())).toEqual([owner.id]);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_session_activity',
          platform: 'ios',
          organizationId: null,
          sessionId,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: SID,
          supersededAt: null,
        },
      ]);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: widgetRetirementSession(other.id),
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 1,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test("a widget disable beside another account's session keeps its ordering through another account's write and cleanup", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const later = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_session_activity',
        platform: 'ios',
        organization_id: null,
        session_id: await ownSession(owner.id),
      });

      expect(
        (await widgetRegister(other.id, activity, { enabled: false, sequence: 5 })).status
      ).toBe(200);
      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      const laterGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      expect(
        (
          await widgetRegister(
            later.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId: laterGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);

      const before = await rowState(activity);
      expect(before).toHaveLength(2);
      expect(before).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: other.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: widgetRetirementSession(other.id),
            grantId: null,
            grantRevision: null,
            grantExpiresAt: null,
            operationSequence: 5,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          }),
          expect.objectContaining({
            userId: later.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: null,
            grantId: laterGrantId,
            grantRevision: 3,
            grantExpiresAt: expect.any(String),
            operationSequence: 2,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          }),
        ])
      );

      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, later.id));
      expect(
        (await widgetRegister(other.id, activity, { enabled: true, sequence: 4 })).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 5,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test("a sequenced widget disable retires only its own widget row beside another account's Live Activity", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const otherGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organization_id: null,
          uts_sid: SID,
        },
        {
          user_id: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: otherGrantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
        },
      ]);

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId: otherGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await ownerIds(activity.toUpperCase())).toEqual([owner.id]);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: SID,
          supersededAt: null,
        },
      ]);
      const otherRows = await db
        .select({
          token: user_activity_tokens.token,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, other.id));
      expect(otherRows).toEqual([
        { token: activity, operationSequence: 2, retiredAt: expect.any(String) },
      ]);
    });

    test('a grant-bound widget disable folds a legacy duplicate beside another account activity', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_session_activity',
          platform: 'ios',
          organization_id: null,
          session_id: await ownSession(owner.id),
        },
        {
          user_id: other.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          operation_sequence: 50,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: grantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await rowState(activity.toUpperCase())).toEqual([]);
      const rows = await rowState(activity);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            userId: owner.id,
            token: activity,
            kind: 'ios_session_activity',
            platform: 'ios',
            organizationId: null,
            sessionId: expect.any(String),
            grantId: null,
            grantRevision: null,
            grantExpiresAt: null,
            operationSequence: 0,
            retiredAt: null,
            utsSid: null,
            supersededAt: null,
          },
          {
            userId: other.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: null,
            grantId,
            grantRevision: 3,
            grantExpiresAt: expect.any(String),
            operationSequence: 2,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          },
        ])
      );
    });

    test('a sequenced widget disable keeps its retirement ordering when another account holds the token', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      const rows = await rowState(activity);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            userId: owner.id,
            token: activity,
            kind: 'ios_activity',
            platform: 'ios',
            organizationId: null,
            sessionId: null,
            grantId: null,
            grantRevision: null,
            grantExpiresAt: null,
            operationSequence: 0,
            retiredAt: null,
            utsSid: null,
            supersededAt: null,
          },
          {
            userId: other.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: expect.any(String),
            grantId,
            grantRevision: 3,
            grantExpiresAt: expect.any(String),
            operationSequence: 2,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          },
        ])
      );

      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: true, sequence: 1 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 2,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('two accounts disabling the same token beside a session-null row both record their retirements', async () => {
      const owner = await insertTestUser();
      const first = await insertTestUser();
      const second = await insertTestUser();
      const activity = hexToken();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      const firstGrantId = crypto.randomUUID();
      const secondGrantId = crypto.randomUUID();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      const principal = (grantId: string) => ({
        grantId,
        grantRevision: 3,
        grantExpiresAt,
      });
      expect(
        (
          await widgetRegister(
            first.id,
            activity,
            { enabled: false, sequence: 2 },
            principal(firstGrantId)
          )
        ).status
      ).toBe(200);
      expect(
        (
          await widgetRegister(
            second.id,
            activity,
            { enabled: false, sequence: 2 },
            principal(secondGrantId)
          )
        ).status
      ).toBe(200);

      const rows = await rowState(activity);
      expect(rows.filter(row => row.kind !== 'ios_widget')).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: null,
          supersededAt: null,
        },
      ]);
      const widgets = rows.filter(row => row.kind === 'ios_widget');
      expect(widgets).toHaveLength(2);
      expect(widgets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: first.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: expect.any(String),
            grantId: firstGrantId,
            grantRevision: 3,
            operationSequence: 2,
            retiredAt: expect.any(String),
          }),
          expect.objectContaining({
            userId: second.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: expect.any(String),
            grantId: secondGrantId,
            grantRevision: 3,
            operationSequence: 2,
            retiredAt: expect.any(String),
          }),
        ])
      );
      expect(new Set(widgets.map(row => row.sessionId)).size).toBe(2);
    });

    test("another account's widget retirement session stays intact when a widget enables", async () => {
      const owner = await insertTestUser();
      const retired = await insertTestUser();
      const enabled = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect(
        (await widgetRegister(retired.id, activity, { enabled: false, sequence: 5 })).status
      ).toBe(200);
      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      expect((await widgetRegister(enabled.id, activity)).status).toBe(200);

      expect(await rowState(activity)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: retired.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: widgetRetirementSession(retired.id),
            operationSequence: 5,
            retiredAt: expect.any(String),
          }),
          expect.objectContaining({
            userId: enabled.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: null,
            operationSequence: 0,
            retiredAt: null,
          }),
        ])
      );
      expect(await rowState(activity)).toHaveLength(2);
    });

    test("a widget operation keeps another account's active widget row and its own retirement ordering", async () => {
      const owner = await insertTestUser();
      const retiring = await insertTestUser();
      const active = await insertTestUser();
      const activity = hexToken();
      const activeGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect(
        (await widgetRegister(retiring.id, activity, { enabled: false, sequence: 2 })).status
      ).toBe(200);
      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      expect(
        (
          await widgetRegister(
            active.id,
            activity,
            { enabled: true, sequence: 1 },
            { grantId: activeGrantId, grantRevision: 5, grantExpiresAt }
          )
        ).status
      ).toBe(200);

      const before = await rowState(activity);
      expect(before).toHaveLength(2);
      const activeBefore = before.find(row => row.userId === active.id);
      expect(activeBefore).toMatchObject({
        token: activity,
        kind: 'ios_widget',
        sessionId: null,
        grantId: activeGrantId,
        grantRevision: 5,
        operationSequence: 1,
        retiredAt: null,
      });
      expect(before.find(row => row.userId === retiring.id)).toMatchObject({
        token: activity,
        kind: 'ios_widget',
        sessionId: widgetRetirementSession(retiring.id),
        grantId: null,
        grantRevision: null,
        operationSequence: 2,
        retiredAt: expect.any(String),
      });

      expect(
        (await widgetRegister(retiring.id, activity, { enabled: true, sequence: 3 })).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual(before);

      expect(
        (await widgetRegister(retiring.id, activity, { enabled: false, sequence: 4 })).status
      ).toBe(200);
      const after = await rowState(activity);
      expect(after).toHaveLength(2);
      expect(after.find(row => row.userId === active.id)).toEqual(activeBefore);
      expect(after.find(row => row.userId === retiring.id)).toMatchObject({
        token: activity,
        kind: 'ios_widget',
        sessionId: widgetRetirementSession(retiring.id),
        grantId: null,
        grantRevision: null,
        operationSequence: 4,
        retiredAt: expect.any(String),
      });
    });

    test('a grant-bound widget disable retires a legacy widget row beside another account activity', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organization_id: null,
        },
        {
          user_id: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
        },
      ]);

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: null,
          supersededAt: null,
        },
      ]);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 2,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a newer grant disable supersedes its legacy retirement row and the active installation row', async () => {
      const retiring = await insertTestUser();
      const active = await insertTestUser();
      const activity = hexToken();
      const activeGrantId = crypto.randomUUID();
      const retiringGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: retiring.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          session_id: widgetRetirementSession(retiring.id),
          operation_sequence: 1,
          retired_at: '2026-11-28T00:00:01.000Z',
        },
        {
          user_id: active.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: activeGrantId,
          grant_revision: 2,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
        },
      ]);

      expect(
        (
          await widgetRegister(
            retiring.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId: retiringGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await rowState(activity.toUpperCase())).toEqual([]);
      expect(await rowState(activity)).toEqual([
        {
          userId: retiring.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: retiringGrantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 2,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test("a scoped Live Activity registration refuses a token another account's widget holds", async () => {
      const widgetOwner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      expect((await widgetRegister(widgetOwner.id, activity)).status).toBe(200);

      const response = await mutate(
        'user.registerActivityToken',
        sessionCard(activity, await ownSession(other.id)),
        await mobileToken(other.id)
      );

      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.code).toBe('CONFLICT');
      expect(await ownerIds(activity)).toEqual([widgetOwner.id]);
      expect((await widgetRegister(widgetOwner.id, activity)).status).toBe(200);
    });

    test('a widget write that outlasts its deadline waiting for the token rebinds nothing', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const widgetToken = hexToken();
      expect((await widgetRegister(first.id, widgetToken)).status).toBe(200);

      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>(resolve => {
        locked = resolve;
      });
      const holder = db.transaction(async tx => {
        await lockActivityToken(tx, widgetToken);
        locked();
        await released;
      });
      await holding;
      setMockDeadlineMs(300);
      try {
        expect((await widgetRegister(second.id, widgetToken)).status).toBe(504);
      } finally {
        setMockDeadlineMs(undefined);
        release();
      }
      await holder;
      // Queued behind the abandoned write, so it runs once that write has finished.
      await db.transaction(tx => lockActivityToken(tx, widgetToken));

      expect(await ownerIds(widgetToken)).toEqual([first.id]);
    });

    test('a widget token still moves to the account that now holds the widget', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const widgetToken = hexToken();

      expect((await widgetRegister(first.id, widgetToken)).status).toBe(200);
      expect((await widgetRegister(second.id, widgetToken)).status).toBe(200);

      expect(await ownerIds(widgetToken)).toEqual([second.id]);
    });
  });

  describe('stamped with the verified grant', () => {
    const SID_A = 'a1a1a1a1-0000-4000-8000-000000000001';
    const SID_A2 = 'a1a1a1a1-0000-4000-8000-000000000002';
    const SID_B = 'b2b2b2b2-0000-4000-8000-000000000001';

    type Registration = { id: string; updatedAt: string };
    const pushRow = (token: string) =>
      db
        .select({ userId: user_push_tokens.user_id, utsSid: user_push_tokens.uts_sid })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.token, token));
    const activityRowsOf = (token: string) =>
      db
        .select({
          userId: user_activity_tokens.user_id,
          utsSid: user_activity_tokens.uts_sid,
          sessionId: user_activity_tokens.session_id,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.token, token));
    const pushInput = (token: string) => ({ token, platform: 'android' });
    async function registration(response: Response): Promise<Registration> {
      const body = (await data(response)) as { success: boolean; registration: Registration };
      expect(body.success).toBe(true);
      return body.registration;
    }
    async function errorCode(response: Response): Promise<string | undefined> {
      const [item] = (await response.json()) as BatchItem[];
      return item?.error?.data?.code;
    }

    test('a scoped write records its own sid and returns the version a guarded retire takes', async () => {
      const user = await insertTestUser();
      const token = await mobileToken(user.id, { sid: SID_A });
      const push = `push-${crypto.randomUUID()}`;
      const activity = crypto.randomUUID().replaceAll('-', '');

      const pushVersion = await registration(
        await mutate('user.registerPushToken', pushInput(push), token)
      );
      const activityVersion = await registration(
        await mutate('user.registerActivityToken', deviceCard(activity), token)
      );

      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A }]);
      expect(await activityRowsOf(activity)).toEqual([
        { userId: user.id, utsSid: SID_A, sessionId: null },
      ]);
      expect(
        await data(
          await mutate('user.unregisterActivityToken', { registrations: [activityVersion] }, token)
        )
      ).toEqual({ success: true, pendingRegistrationIds: [] });
      expect(
        await data(await mutate('user.unregisterPushToken', { registration: pushVersion }, token))
      ).toEqual({ success: true, pendingRegistrationIds: [] });
      expect(await pushRow(push)).toEqual([]);
      expect(await activityRowsOf(activity)).toEqual([]);
      expect(mockGrantLiveness).not.toHaveBeenCalled();
    });

    test('records the sid lowercased, as UTS answers it', async () => {
      const user = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;

      await registration(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(user.id, { sid: SID_A.toUpperCase() })
        )
      );

      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A }]);
    });

    test('a legacy write records no sid, and a newer grant of the same account replaces the sid', async () => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const legacy = await generateApiToken(user, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const push = `push-${crypto.randomUUID()}`;

      await data(await mutate('user.registerPushToken', pushInput(push), legacy));
      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: null }]);
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(user.id, { sid: SID_A })
        )
      );
      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A }]);
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(user.id, { sid: SID_A2 })
        )
      );
      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A2 }]);
      expect(mockGrantLiveness).not.toHaveBeenCalled();
    });

    test('after the old account signs out, a new account takes over exactly its own registrations', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const firstToken = await mobileToken(first.id, { sid: SID_A });
      const secondToken = await mobileToken(second.id, { sid: SID_B });
      const push = `push-${crypto.randomUUID()}`;
      const activity = crypto.randomUUID().replaceAll('-', '');
      const firstSession = await ownSession(first.id);
      await data(await mutate('user.registerPushToken', pushInput(push), firstToken));
      await data(await mutate('user.registerActivityToken', deviceCard(activity), firstToken));
      await data(
        await mutate('user.registerActivityToken', sessionCard(activity, firstSession), firstToken)
      );
      // The first account's grant ended: UTS answers none of its pairs live.
      mockGrantLiveness.mockResolvedValue(new Set());

      await registration(await mutate('user.registerPushToken', pushInput(push), secondToken));
      await registration(
        await mutate('user.registerActivityToken', deviceCard(activity), secondToken)
      );

      expect(mockGrantLiveness).toHaveBeenCalledWith(
        [{ user_id: first.id, sid: SID_A }],
        expect.any(AbortSignal)
      );
      expect(await pushRow(push)).toEqual([{ userId: second.id, utsSid: SID_B }]);
      const rows = await activityRowsOf(activity);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          { userId: second.id, utsSid: SID_B, sessionId: null },
          // The old account's followed session stays its own: never handed to the new account.
          { userId: first.id, utsSid: SID_A, sessionId: firstSession },
        ])
      );
    });

    test.each([
      ['while the old grant is live', 'live', 'CONFLICT'],
      ['while UTS cannot answer', 'outage', 'SERVICE_UNAVAILABLE'],
    ] as const)('refuses a takeover %s and changes nothing', async (_label, answer, code) => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;
      const activity = crypto.randomUUID().replaceAll('-', '');
      const firstToken = await mobileToken(first.id, { sid: SID_A });
      await data(await mutate('user.registerPushToken', pushInput(push), firstToken));
      await data(await mutate('user.registerActivityToken', deviceCard(activity), firstToken));
      mockGrantLiveness.mockResolvedValue(
        answer === 'live' ? new Set([`${first.id}\u0000${SID_A}`]) : null
      );
      const secondToken = await mobileToken(second.id, { sid: SID_B });

      expect(
        await errorCode(await mutate('user.registerPushToken', pushInput(push), secondToken))
      ).toBe(code);
      expect(
        await errorCode(
          await mutate('user.registerActivityToken', deviceCard(activity), secondToken)
        )
      ).toBe(code);

      expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A }]);
      expect(await activityRowsOf(activity)).toEqual([
        { userId: first.id, utsSid: SID_A, sessionId: null },
      ]);
    });

    test('refuses a takeover of a legacy or widget row without asking UTS', async () => {
      const legacyOwner = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const widgetOwner = await insertTestUser();
      const second = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;
      const widgetToken = crypto.randomUUID().replaceAll('-', '');
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await generateApiToken(legacyOwner, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })
        )
      );
      mockWidgetPrincipal.mockResolvedValue({
        userId: widgetOwner.id,
        organizationId: null,
        grantId: null,
        grantRevision: null,
        grantExpiresAt: null,
      });
      const widget = await widgetPushToken(
        new NextRequest('http://localhost:3000/api/mobile/widgets/push-token', {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-widget-credential' },
          body: JSON.stringify({ token: widgetToken, enabled: true }),
        })
      );
      expect(widget.status).toBe(200);
      const secondToken = await mobileToken(second.id, { sid: SID_B });

      expect(
        await errorCode(await mutate('user.registerPushToken', pushInput(push), secondToken))
      ).toBe('CONFLICT');
      expect(
        await errorCode(
          await mutate(
            'user.registerActivityToken',
            sessionCard(widgetToken, await ownSession(second.id)),
            secondToken
          )
        )
      ).toBe('CONFLICT');
      expect(mockGrantLiveness).not.toHaveBeenCalled();
      expect(await pushRow(push)).toEqual([{ userId: legacyOwner.id, utsSid: null }]);
    });

    test('a grant-bound widget row keeps its widget grant, never takes a delivery SID, and is never taken over', async () => {
      const widgetOwner = await insertTestUser();
      const second = await insertTestUser();
      const widgetToken = crypto.randomUUID().replaceAll('-', '');
      const widgetGrant = crypto.randomUUID();
      const widgetExpiry = Math.floor(Date.now() / 1000) + 3600;
      mockWidgetPrincipal.mockResolvedValue({
        userId: widgetOwner.id,
        organizationId: null,
        grantId: widgetGrant,
        grantRevision: 3,
        grantExpiresAt: widgetExpiry,
      });
      const widget = await widgetPushToken(
        new NextRequest('http://localhost:3000/api/mobile/widgets/push-token', {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-widget-credential' },
          body: JSON.stringify({ token: widgetToken, enabled: true, sequence: 1 }),
        })
      );
      expect(widget.status).toBe(200);
      const widgetRow = () =>
        db
          .select({
            userId: user_activity_tokens.user_id,
            kind: user_activity_tokens.kind,
            grantId: user_activity_tokens.grant_id,
            grantRevision: user_activity_tokens.grant_revision,
            grantExpiresAt: user_activity_tokens.grant_expires_at,
            utsSid: user_activity_tokens.uts_sid,
          })
          .from(user_activity_tokens)
          .where(eq(user_activity_tokens.token, widgetToken));
      const bound = [
        {
          userId: widgetOwner.id,
          kind: 'ios_widget',
          grantId: widgetGrant,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          utsSid: null,
        },
      ];
      expect(await widgetRow()).toEqual(bound);

      expect(
        await errorCode(
          await mutate(
            'user.registerActivityToken',
            sessionCard(widgetToken, await ownSession(second.id)),
            await mobileToken(second.id, { sid: SID_B })
          )
        )
      ).toBe('CONFLICT');
      expect(mockGrantLiveness).not.toHaveBeenCalled();
      expect(await widgetRow()).toEqual(bound);
    });

    test('refuses a takeover when the old row changed after UTS was asked', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(first.id, { sid: SID_A })
        )
      );
      // The old owner renews its row between the check and the write.
      mockGrantLiveness.mockImplementation(async () => {
        await db
          .update(user_push_tokens)
          .set({ updated_at: sql`now() + interval '1 second'` })
          .where(eq(user_push_tokens.token, push));
        return new Set();
      });

      const response = await mutate(
        'user.registerPushToken',
        pushInput(push),
        await mobileToken(second.id, { sid: SID_B })
      );

      expect(await errorCode(response)).toBe('CONFLICT');
      expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A }]);
    });

    describe('decided inside the token lock', () => {
      const lockKey = (kind: 'push' | 'activity', token: string) =>
        `${kind === 'push' ? 'user-push-token' : 'user-activity-token'}:${token}`;
      const lockToken = (
        kind: 'push' | 'activity',
        tx: Parameters<typeof lockPushToken>[0],
        token: string
      ) => (kind === 'push' ? lockPushToken(tx, token) : lockActivityToken(tx, token));
      /** Whether a transaction other than the caller's holds the token lock right now. */
      async function tokenLockHeld(kind: 'push' | 'activity', token: string): Promise<boolean> {
        const { rows } = await db.transaction(tx =>
          tx.execute<{ free: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey(kind, token)}, 0)) AS free`
          )
        );
        return rows[0]?.free === false;
      }
      /** Whether a request is queued behind the token lock. */
      async function tokenLockAwaited(kind: 'push' | 'activity', token: string): Promise<boolean> {
        const { rows } = await db.execute<{ waiting: boolean }>(
          sql`SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${lockKey(kind, token)}, 0)
          ) AS waiting`
        );
        return rows[0]?.waiting === true;
      }
      /**
       * Holds the token lock in another transaction, runs `during(tx)` inside it, starts `request`,
       * waits until that request is queued behind the lock (or already answered without it), runs
       * `whileQueued`, then releases the lock.
       */
      async function behindHeldLock(
        kind: 'push' | 'activity',
        token: string,
        request: () => Promise<Response>,
        whileQueued: () => void,
        during?: (tx: Parameters<typeof lockPushToken>[0]) => Promise<unknown>
      ): Promise<Response> {
        const release = Promise.withResolvers<void>();
        const holding = Promise.withResolvers<void>();
        const holder = db.transaction(async tx => {
          await lockToken(kind, tx, token);
          await during?.(tx);
          holding.resolve();
          await release.promise;
        });
        await holding.promise;
        let answered = false;
        const pending = request().finally(() => {
          answered = true;
        });
        while (!answered && !(await tokenLockAwaited(kind, token))) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        whileQueued();
        release.resolve();
        await holder;
        return pending;
      }

      test.each(['push', 'activity'] as const)(
        'a %s takeover reads the rows under the lock before asking UTS, so a sign-out that lands while it waits is honored',
        async kind => {
          const first = await insertTestUser();
          const second = await insertTestUser();
          const token = `${kind}-${crypto.randomUUID()}`;
          const input = kind === 'push' ? pushInput(token) : deviceCard(token);
          const procedure =
            kind === 'push' ? 'user.registerPushToken' : 'user.registerActivityToken';
          await data(await mutate(procedure, input, await mobileToken(first.id, { sid: SID_A })));
          const secondToken = await mobileToken(second.id, { sid: SID_B });
          // The old grant is live until the old account signs out.
          let signedOut = false;
          const lockHeldWhenAsked: boolean[] = [];
          mockGrantLiveness.mockImplementation(async () => {
            lockHeldWhenAsked.push(await tokenLockHeld(kind, token));
            return signedOut ? new Set() : new Set([`${first.id}\u0000${SID_A}`]);
          });

          const response = await behindHeldLock(
            kind,
            token,
            () => mutate(procedure, input, secondToken),
            () => {
              // The sign-out lands after any read made before the lock, and before the lock.
              signedOut = true;
            }
          );

          await registration(response);
          expect(lockHeldWhenAsked).toEqual([false]);
          const owners =
            kind === 'push'
              ? await pushRow(token)
              : (await activityRowsOf(token)).map(({ userId, utsSid }) => ({ userId, utsSid }));
          expect(owners).toEqual([{ userId: second.id, utsSid: SID_B }]);
        }
      );

      test('a takeover never applies a not-live answer about a grant the row no longer holds', async () => {
        const first = await insertTestUser();
        const second = await insertTestUser();
        const push = `push-${crypto.randomUUID()}`;
        await data(
          await mutate(
            'user.registerPushToken',
            pushInput(push),
            await mobileToken(first.id, { sid: SID_A })
          )
        );
        // SID_A has ended; the old account's newer grant SID_A2 is live.
        mockGrantLiveness.mockImplementation(
          async (pairs: { user_id: string; sid: string }[]) =>
            new Set(
              pairs
                .filter(pair => pair.sid === SID_A2)
                .map(pair => `${pair.user_id}\u0000${pair.sid}`)
            )
        );

        const response = await behindHeldLock(
          'push',
          push,
          async () =>
            mutate(
              'user.registerPushToken',
              pushInput(push),
              await mobileToken(second.id, { sid: SID_B })
            ),
          () => {},
          // The old account re-registers under its newer grant while the takeover waits.
          tx =>
            tx
              .update(user_push_tokens)
              .set({ uts_sid: SID_A2, updated_at: sql`now()` })
              .where(eq(user_push_tokens.token, push))
        );

        expect(await errorCode(response)).toBe('CONFLICT');
        expect(mockGrantLiveness.mock.calls.map(([pairs]) => pairs)).toEqual([
          [{ user_id: first.id, sid: SID_A2 }],
        ]);
        expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A2 }]);
      });

      test(
        'a takeover UTS does not answer within the deadline is refused, changes nothing and frees the lock',
        async () => {
          const first = await insertTestUser();
          const second = await insertTestUser();
          const push = `push-${crypto.randomUUID()}`;
          await data(
            await mutate(
              'user.registerPushToken',
              pushInput(push),
              await mobileToken(first.id, { sid: SID_A })
            )
          );
          let aborted = false;
          mockGrantLiveness.mockImplementation(
            (_pairs: unknown, signal: AbortSignal) =>
              new Promise(resolve =>
                signal.addEventListener('abort', () => {
                  aborted = true;
                  // An answer after the deadline is never applied.
                  resolve(new Set());
                })
              )
          );

          const response = await mutate(
            'user.registerPushToken',
            pushInput(push),
            await mobileToken(second.id, { sid: SID_B })
          );

          expect(await errorCode(response)).toBe('SERVICE_UNAVAILABLE');
          expect(aborted).toBe(true);
          expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A }]);
          expect(await tokenLockHeld('push', push)).toBe(false);
        },
        GRANT_LIVENESS_DEADLINE_MS + 10_000
      );
    });
  });

  test("a legacy bearer still takes over another account's activity token", async () => {
    const first = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const second = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const activity = crypto.randomUUID().replaceAll('-', '');
    const input = {
      token: activity,
      kind: 'android_ongoing',
      platform: 'android',
      organizationId: null,
    };
    const legacy = (user: typeof first) =>
      generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    await data(await mutate('user.registerActivityToken', input, await legacy(first)));
    await data(await mutate('user.registerActivityToken', input, await legacy(second)));

    expect(await activityOwners(activity)).toEqual([{ userId: second.id }]);
    const scoped = await mutate('user.registerActivityToken', input, await mobileToken(first.id));
    const [item] = (await scoped.json()) as BatchItem[];
    expect(item?.error?.data?.code).toBe('CONFLICT');
    expect(await activityOwners(activity)).toEqual([{ userId: second.id }]);
  });

  test('a legacy bearer keeps registering and retiring as before', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');

    await registerBoth(token, push, activity);
    expect(await pushOwners(push)).toEqual([{ userId: user.id }]);
    await data(await mutate('user.unregisterPushToken', { token: push }, token));
    await data(await mutate('user.unregisterActivityToken', { token: activity }, token));

    expect(await pushOwners(push)).toEqual([]);
    expect(await activityOwners(activity)).toEqual([]);
  });
});

const FORMATS: [string, Record<string, string>][] = [
  ['JSON', {}],
  ['JSONL', JSONL],
];

/**
 * A request-level context refusal: one error per call in a plain batch, and the single standard
 * error body for a JSONL request (what `httpBatchStreamLink` reads on a non-2xx answer). The raw
 * text is returned too, for leak checks.
 */
async function contextRefusal(
  response: Response,
  format: Record<string, string>
): Promise<{ text: string; errors: BatchItem['error'][] }> {
  const text = await response.text();
  const body: unknown = JSON.parse(text);
  expect(Array.isArray(body)).toBe(format !== JSONL);
  const items = (Array.isArray(body) ? body : [body]) as BatchItem[];
  return { text, errors: items.map(item => item.error) };
}

const UTS_SESSION_COOKIE = `${browserSessionCookieNames('development').session}=fixture-handle`;

/** A UTS browser session read that reached `active` for `subject`. */
function activeBrowserSession(subject: string, binding = 'fixture-binding') {
  return {
    status: 'active',
    handle: 'fixture-handle',
    binding,
    session: {
      subject,
      session_id: 'fixture-session',
      auth_time: 0,
      amr: ['pwd'],
      idle_expires_at: 0,
      expires_at: 0,
    },
  };
}

describe('a selected UTS browser session beside a valid NextAuth session', () => {
  let user: User;

  beforeEach(async () => {
    process.env.UTS_BROWSER_SESSIONS = 'on';
    user = await insertTestUser();
    mockBrowserSessionSetup.mockReturnValue({});
  });

  function cookieBatch(format: Record<string, string>, cookie = UTS_SESSION_COOKIE) {
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    return trpcBatch(['user.getMe'], null, { cookie, ...format });
  }

  test('an unscoped browser cookie cannot authenticate the request', async () => {
    const response = await cookieBatch({}, 'theme=dark; next-auth.session-token=test-session');

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(user.id);
    expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
  });

  test.each(FORMATS)(
    '%s: an unchecked session keeps its 503, Retry-After and no-store',
    async (_label, format) => {
      mockReadBrowserSession.mockResolvedValue({
        status: 'unavailable',
        reason: 'fixture',
        retryAfterSeconds: 7,
      });

      const response = await cookieBatch(format);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('7');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['SERVICE_UNAVAILABLE']);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(errors[0]?.data?.bearerRefusal).toBeUndefined();
      expect(text).not.toContain(user.id);
      // One read and no second context creation.
      expect(mockReadBrowserSession).toHaveBeenCalledTimes(1);
      expect(mockVerifierState).not.toHaveBeenCalled();
    }
  );

  test.each(FORMATS)(
    '%s: an authorization denial keeps its 403 and no-store, never a sign-out',
    async (_label, format) => {
      mockReadBrowserSession.mockResolvedValue(
        activeBrowserSession(user.id, browserSessionPepperBinding(user.web_session_pepper ?? null))
      );
      mockSsoDecision.mockResolvedValue({ decision: 'refuse', reason: 'fixture' });

      const response = await cookieBatch(format);

      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBeNull();
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['FORBIDDEN']);
      expect(errors[0]?.data?.httpStatus).toBe(403);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(errors[0]?.data?.accountBlocked).toBeUndefined();
      expect(text).not.toContain(user.id);
      expect(mockSsoDecision).toHaveBeenCalledTimes(1);
    }
  );

  test.each(FORMATS)(
    '%s: a deployment without its setup answers 503 with Retry-After',
    async (_label, format) => {
      mockBrowserSessionSetup.mockReturnValue(null);

      const response = await cookieBatch(format);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['SERVICE_UNAVAILABLE']);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(mockReadBrowserSession).not.toHaveBeenCalled();
    }
  );

  test.each(FORMATS)(
    '%s: a failed account read answers 503 without SQL, parameters or the raw error',
    async (_label, format) => {
      const subject = crypto.randomUUID();
      mockFailingAccountReads.add(subject);
      mockReadBrowserSession.mockResolvedValue(activeBrowserSession(subject));

      const response = await cookieBatch(format);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['SERVICE_UNAVAILABLE']);
      for (const leaked of ['Failed query', 'no_such_column', 'kilocode_users', subject]) {
        expect(text).not.toContain(leaked);
      }
    }
  );

  test.each(FORMATS)(
    '%s: an ended session keeps its 401 and no-store, a sign-out, never the NextAuth user',
    async (_label, format) => {
      mockReadBrowserSession.mockResolvedValue({ status: 'ended' });

      const response = await cookieBatch(format);

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBeNull();
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['UNAUTHORIZED']);
      // The cause is unchanged: an ended cookie asks to sign in, as it did before.
      expect(errors[0]?.data?.authRequired).toBe(true);
      expect(text).not.toContain(user.id);
      expect(mockReadBrowserSession).toHaveBeenCalledTimes(1);
    }
  );

  describe('GET /api/users/notifications', () => {
    function cookieRequest() {
      const request = new NextRequest('http://localhost:3000/api/users/notifications', {
        headers: { cookie: UTS_SESSION_COOKIE },
      });
      mockHeaders.mockResolvedValue(request.headers);
      return request;
    }

    test('a rejected session cookie keeps its 401, not a re-sign-in notice', async () => {
      mockReadBrowserSession.mockResolvedValue({ status: 'ended' });

      const response = await notificationsGet(cookieRequest());

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body: unknown = await response.json();
      expect(body).not.toHaveProperty('notifications');
    });

    test('an unchecked session keeps its 503 and Retry-After', async () => {
      mockReadBrowserSession.mockResolvedValue({
        status: 'unavailable',
        reason: 'fixture',
        retryAfterSeconds: 7,
      });

      const response = await notificationsGet(cookieRequest());

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('7');
      expect(response.headers.get('cache-control')).toBe('no-store');
    });
  });
});

describe('/api/trpc when the account read fails after a verified UTS token', () => {
  test.each(FORMATS)(
    '%s: answers the typed 503 without SQL, parameters or the raw error',
    async (_label, format) => {
      const subject = crypto.randomUUID();
      mockFailingAccountReads.add(subject);

      const response = await trpcBatch(
        ['user.getMe'],
        await fixture.token({ sub: subject }),
        format
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.message)).toEqual(['Bearer credential refused']);
      expect(errors[0]?.data?.bearerRefusal).toEqual({ error: 'temporarily_unavailable' });
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      for (const leaked of ['Failed query', 'no_such_column', 'kilocode_users', subject]) {
        expect(text).not.toContain(leaked);
      }
    }
  );
});

describe('request telemetry', () => {
  test('a verified UTS token sets no raw userId tag, and its procedure still runs', async () => {
    const user = await insertTestUser();

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(user.id);
    expect(mockSetTag).not.toHaveBeenCalledWith('userId', expect.anything());
  });

  test('a legacy token keeps its userId tag', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await trpcBatch(['user.getMe'], token);

    expect(response.status).toBe(200);
    expect(mockSetTag).toHaveBeenCalledWith('userId', user.id);
  });
});

describe('a legacy token with an audience the route does not accept', () => {
  /** A legacy user token as `generateApiToken` issues it, with an `aud` claim. */
  function legacyTokenWithAudience(user: User, aud: string | string[]): string {
    return jwt.sign(
      {
        env: process.env.NODE_ENV,
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        version: KILO_TOKEN_VERSION,
        aud,
      },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256', expiresIn: 3600 }
    );
  }

  const legacyUser = () => insertTestUser({ api_token_pepper: crypto.randomUUID() });

  describe('a legacy audience refusal keeps the sign-in contract', () => {
    // The JSONL half of this contract is a stream-level 200 with a per-call 401, so its stock
    // client proof lives in `route.uts-jsonl-client.test.ts`; the plain batch stays a real 401.
    test('JSON: a wrong audience keeps the sign-in refusal, never a bearer refusal', async () => {
      const user = await legacyUser();

      const response = await trpcBatch(
        ['user.getMe'],
        legacyTokenWithAudience(user, 'kilo-gateway')
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBeNull();
      const { errors } = await contextRefusal(response, {});
      expect(errors.map(error => error?.data?.code)).toEqual(['UNAUTHORIZED']);
      expect(errors[0]?.data?.authRequired).toBe(true);
      expect(errors[0]?.data?.bearerRefusal).toBeUndefined();
      expect(mockVerifierState).not.toHaveBeenCalled();
    });

    test('notifications answer a wrong audience with the re-sign-in notice', async () => {
      const user = await legacyUser();
      const request = new NextRequest('http://localhost:3000/api/users/notifications', {
        headers: { authorization: `Bearer ${legacyTokenWithAudience(user, 'kilo-gateway')}` },
      });
      mockHeaders.mockResolvedValue(request.headers);

      const response = await notificationsGet(request);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        notifications: [expect.objectContaining({ id: expect.stringMatching(/^reauthenticate-/) })],
      });
    });
  });

  test.each(FORMATS)('%s: a multi-audience token keeps the legacy path', async (_label, format) => {
    const user = await legacyUser();

    const response = await trpcBatch(
      ['user.getMe'],
      legacyTokenWithAudience(user, ['kilo-api', 'kilo-gateway']),
      format
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(await response.text()).toContain(user.id);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});
