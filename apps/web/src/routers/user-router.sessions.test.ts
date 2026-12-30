import '@/tests/setup/mock-device-session-realtime';
import {
  createBearerCallerForRouter,
  createCallerForRouter,
  createNativeCallerForRouter,
  createSessionCallerForRouter,
  type RouterCaller,
} from '@/routers/router-test-caller';
import { userRouter } from '@/routers/user-router';
import { SELF_CLEANUP_PROCEDURES } from '@kilocode/app-shared/auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  auto_top_up_configs,
  cli_sessions_v2,
  credit_transactions,
  device_sessions,
  kiloclaw_instances,
  kiloclaw_subscriptions,
  kilocode_users,
  magic_link_tokens,
  microdollar_usage,
  organization_memberships,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  session_step_up_proofs,
  user_activity_tokens,
  user_avatars,
  user_push_tokens,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { endUtsBrowserSessionsOf } from '@/lib/auth/uts-sign-out-everywhere';
import { createSignInCode } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type { User } from '@kilocode/db/schema';
import type Stripe from 'stripe';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { invalidatePaymentMethodInfoCache } from '@/lib/stripePaymentMethodInfo';
import {
  AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS,
  DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import { createAutoTopUpSetupCheckoutSession } from '@/lib/stripe';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { reportChargeAttempted } from '@kilocode/web-shared/lib/bouncer/credit-events';
import {
  sendAccountDeletionConfirmationEmail,
  sendAccountDeletionSupportNotification,
  sendSignInCodeEmail,
} from '@kilocode/web-shared/lib/email';
import { performGdprRemoval } from '@/lib/user/gdpr-removal';
import { assertUserCanBeSoftDeleted, SoftDeletePreconditionError } from '@/lib/user';
import { mintPasskeyManagementAuthorization } from '@/lib/auth/passkey-management';
import {
  dispatchAccountSecurityPush,
  refreshGlanceableScope,
} from '@kilocode/web-shared/lib/notifications-worker-client';
import type * as FindUserByIdModule from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as OrganizationsModule from '@kilocode/web-shared/lib/organizations/organizations';
import { isAvatarUploadRateLimited } from '@/lib/user/avatar-rate-limit';
import { extractManagedAvatarId } from '@/lib/user/avatar';
import { Client } from 'pg';
import { insertNoticeRecipient, securityPushesSentBy } from './user-router-test-helpers';

jest.mock('@kilocode/web-shared/lib/email', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/email');
  return {
    ...actual,
    sendSignInCodeEmail: jest.fn(),
    sendAccountDeletionConfirmationEmail: jest.fn(),
    sendAccountDeletionSupportNotification: jest.fn(),
    sendApiKeyResetEmail: jest.fn(async () => ({ sent: true })),
    sendBrowserSessionsRevokedEmail: jest.fn(async () => ({ sent: true })),
    sendDeviceSessionRevokedEmail: jest.fn(async () => ({ sent: true })),
    sendPasskeyRemovedEmail: jest.fn(async () => ({ sent: true })),
  };
});

jest.mock('@/lib/user/gdpr-removal', () => ({
  performGdprRemoval: jest.fn(),
}));

jest.mock('@/lib/user/avatar-rate-limit', () => ({
  isAvatarUploadRateLimited: jest.fn(async () => false),
}));

jest.mock('@/lib/auth/uts-sign-out-everywhere', () => ({
  endUtsBrowserSessionsOf: jest.fn(async () => true),
  requiresUtsSignOutConfirmation: jest.fn(() => true),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionServingEnvironment: jest.fn(() => 'development'),
}));

jest.mock('@/lib/user', () => {
  const actual = jest.requireActual('@/lib/user');
  return {
    ...actual,
    assertUserCanBeSoftDeleted: jest.fn(),
  };
});

// Registering a replacement iOS activity token retires the previous live row;
// the router asks the notifications worker for a scope refresh so the retired
// card is ended at registration. Never let that best-effort call reach the
// network here.
jest.mock('@kilocode/web-shared/lib/notifications-worker-client', () => ({
  refreshGlanceableScope: jest.fn(),
  dispatchAccountSecurityPush: jest.fn(async () => true),
}));

// Passes through to the real lookup unless a test makes it fail.
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => {
  const actual = jest.requireActual<typeof FindUserByIdModule>(
    '@kilocode/web-shared/lib/user/find-user-by-id'
  );
  return { ...actual, findUserById: jest.fn(actual.findUserById) };
});

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => {
  const actual = jest.requireActual<typeof OrganizationsModule>(
    '@kilocode/web-shared/lib/organizations/organizations'
  );
  return {
    ...actual,
    getUserOrganizationsWithSeats: jest.fn(actual.getUserOrganizationsWithSeats),
  };
});

jest.mock('@/lib/stripe', () => {
  const actual = jest.requireActual('@/lib/stripe');
  return {
    ...actual,
    createAutoTopUpSetupCheckoutSession: jest.fn(),
  };
});

jest.mock('@kilocode/web-shared/lib/bouncer/charge-gate', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/charge-gate'),
  assertChargeAllowed: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/bouncer/credit-events', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/credit-events'),
  reportChargeAttempted: jest.fn(),
}));

const testRouter = createTRPCRouter({ user: userRouter });
type UserRouterTestCaller = RouterCaller<typeof testRouter>;

const mockSendSignInCodeEmail = jest.mocked(sendSignInCodeEmail);
const mockSendDeletionConfirmation = jest.mocked(sendAccountDeletionConfirmationEmail);
const mockSendDeletionSupportNotification = jest.mocked(sendAccountDeletionSupportNotification);
const mockPerformGdprRemoval = jest.mocked(performGdprRemoval);
const mockAssertUserCanBeSoftDeleted = jest.mocked(assertUserCanBeSoftDeleted);
const mockRefreshGlanceableScope = jest.mocked(refreshGlanceableScope);
const mockDispatchSecurityPush = jest.mocked(dispatchAccountSecurityPush);

/** The security-notice pushes sent since the last clear, as (recipient, event, origin). */
function securityPushes() {
  return securityPushesSentBy(mockDispatchSecurityPush);
}

const apnsToken = (label: string) =>
  Array.from(label, char => char.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(32, '0');

describe('user router - register activity token', () => {
  let tokenUser: User;
  let otherUser: User;

  beforeAll(async () => {
    tokenUser = await insertTestUser({
      google_user_email: 'activity-token-register@example.com',
      google_user_name: 'Activity Token Register',
    });
    otherUser = await insertTestUser({
      google_user_email: 'activity-token-other@example.com',
      google_user_name: 'Activity Token Other',
    });
  });

  beforeEach(() => {
    // The real worker client always resolves; a bare `jest.fn()` returns
    // undefined, which the router's `.catch` would trip over.
    mockRefreshGlanceableScope.mockReset();
    mockRefreshGlanceableScope.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    mockRefreshGlanceableScope.mockClear();
    await db
      .delete(user_activity_tokens)
      .where(inArray(user_activity_tokens.user_id, [tokenUser.id, otherUser.id]));
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [tokenUser.id, otherUser.id]));
  });

  it('upserts the single row when the same token re-registers with a different kind, platform, and organizationId', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('activity-token-upsert');

    await expect(
      caller.user.registerActivityToken({
        token,
        kind: 'ios_activity',
        platform: 'ios',
        organizationId: null,
      })
    ).resolves.toMatchObject({ success: true });

    await expect(
      caller.user.registerActivityToken({
        token,
        kind: 'ios_push_to_start',
        platform: 'ios',
        organizationId: 'org-1',
      })
    ).resolves.toMatchObject({ success: true });

    const rows = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.token, token));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe(tokenUser.id);
    expect(rows[0]?.kind).toBe('ios_push_to_start');
    expect(rows[0]?.platform).toBe('ios');
    expect(rows[0]?.organization_id).toBe('org-1');
  });

  it.each(['ios_push_to_start', 'ios_activity', 'ios_session_activity'])(
    'rejects a non-hex APNs token for %s',
    async kind => {
      const caller = await createCallerForRouter(testRouter, tokenUser.id);
      await expect(
        caller.user.registerActivityToken({
          token: `../device/${apnsToken('other-token')}`,
          kind: kind as 'ios_push_to_start' | 'ios_activity' | 'ios_session_activity',
          platform: 'ios',
          organizationId: null,
          ...(kind === 'ios_session_activity' ? { sessionId: 'ses_invalid_apns' } : {}),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      const rows = await db
        .select()
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, tokenUser.id));
      expect(rows).toHaveLength(0);
    }
  );

  it.each([
    { label: 'short', token: 'a'.repeat(31) },
    { label: 'long', token: 'b'.repeat(513) },
  ])('rejects a $label APNs token outside the allowed length', async ({ token }) => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    await expect(
      caller.user.registerActivityToken({
        token,
        kind: 'ios_activity',
        platform: 'ios',
        organizationId: null,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const rows = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(rows).toHaveLength(0);
  });

  it('keeps only the newest activity registrations and never removes widget rows', async () => {
    const seeded = Array.from({ length: 200 }, (_, index) => ({
      user_id: tokenUser.id,
      token: apnsToken(`cap-${index}`),
      kind: 'ios_push_to_start' as const,
      platform: 'ios' as const,
      updated_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    const widgetToken = apnsToken('cap-widget');
    await db.insert(user_activity_tokens).values([
      ...seeded,
      {
        user_id: tokenUser.id,
        token: widgetToken,
        kind: 'ios_widget',
        platform: 'ios',
        updated_at: '2025-01-01T00:00:00.000Z',
      },
    ]);
    const newest = apnsToken('cap-newest');
    await (
      await createCallerForRouter(testRouter, tokenUser.id)
    ).user.registerActivityToken({
      token: newest,
      kind: 'ios_push_to_start',
      platform: 'ios',
      organizationId: null,
    });

    const tokens = (
      await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, tokenUser.id))
    ).map(row => row.token);
    expect(tokens).toHaveLength(201);
    expect(tokens).toEqual(expect.arrayContaining([newest, widgetToken]));
    expect(tokens).not.toContain(seeded[0]?.token);
  });

  it('accepts APNs tokens at both allowed length boundaries', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const shortest = 'c'.repeat(32);
    const longest = 'd'.repeat(512);

    for (const token of [shortest, longest]) {
      await caller.user.registerActivityToken({
        token,
        kind: 'ios_push_to_start',
        platform: 'ios',
        organizationId: null,
      });
    }

    const stored = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(stored.map(row => row.token).sort()).toEqual([shortest, longest].sort());
  });

  it('canonicalizes uppercase APNs tokens for registration, lookup, and unregistration', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('canonical-token');

    await caller.user.registerActivityToken({
      token: token.toUpperCase(),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    const stored = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(stored).toEqual([{ token }]);

    const lookup = await caller.user.lookupDeliveryRegistrations({
      activityTokens: [token.toUpperCase()],
    });
    expect(lookup.activity.map(row => row.token)).toEqual([token]);

    await caller.user.unregisterActivityToken({ token: token.toUpperCase() });
    const remaining = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(remaining).toEqual([]);
  });

  it('matches legacy uppercase rows during lookup, registration, and unregistration', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('legacy-uppercase-token');
    await db.insert(user_activity_tokens).values({
      user_id: tokenUser.id,
      token: token.toUpperCase(),
      kind: 'ios_activity',
      platform: 'ios',
      organization_id: null,
    });

    const lookup = await caller.user.lookupDeliveryRegistrations({ activityTokens: [token] });
    expect(lookup.activity.map(row => row.token)).toEqual([token.toUpperCase()]);

    await caller.user.registerActivityToken({
      token,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });
    const stored = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(stored).toEqual([{ token }]);

    await db
      .update(user_activity_tokens)
      .set({ token: token.toUpperCase() })
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    await caller.user.unregisterActivityToken({ token });
    const remaining = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(remaining).toEqual([]);
  });

  it('folds a legacy spelling on registration without losing a grant-bound row', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('grant-owned-legacy-token');
    await db.insert(user_activity_tokens).values([
      {
        user_id: tokenUser.id,
        token: token.toUpperCase(),
        kind: 'ios_push_to_start',
        platform: 'ios',
        organization_id: null,
        grant_id: 'grant-legacy-owner',
        grant_revision: 5,
        operation_sequence: 4,
        updated_at: '2026-11-28T00:00:01.000Z',
      },
      {
        user_id: tokenUser.id,
        token,
        kind: 'ios_push_to_start',
        platform: 'ios',
        organization_id: null,
        operation_sequence: 99,
        updated_at: '2026-11-28T00:00:02.000Z',
      },
    ]);

    await caller.user.registerActivityToken({
      token,
      kind: 'ios_push_to_start',
      platform: 'ios',
      organizationId: null,
    });

    const rows = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      token,
      grant_id: 'grant-legacy-owner',
      grant_revision: 5,
      operation_sequence: 4,
    });
  });

  it('canonicalizes non-iOS hexadecimal tokens consistently', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('android-hex-token');

    await caller.user.registerActivityToken({
      token: token.toUpperCase(),
      kind: 'android_ongoing',
      platform: 'android',
      organizationId: null,
    });

    const stored = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(stored).toEqual([{ token }]);

    const lookup = await caller.user.lookupDeliveryRegistrations({
      activityTokens: [token.toUpperCase()],
    });
    expect(lookup.activity.map(row => row.token)).toEqual([token]);

    await caller.user.unregisterActivityToken({ token: token.toUpperCase() });
    const remaining = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(remaining).toEqual([]);
  });

  it('leaves non-hex activity tokens unchanged across registration, lookup, and unregistration', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = `Legacy-Android-${crypto.randomUUID()}`;

    await caller.user.registerActivityToken({
      token,
      kind: 'android_ongoing',
      platform: 'android',
      organizationId: null,
    });

    const stored = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(stored).toEqual([{ token }]);

    const lookup = await caller.user.lookupDeliveryRegistrations({
      activityTokens: [token],
    });
    expect(lookup.activity.map(row => row.token)).toEqual([token]);

    await caller.user.unregisterActivityToken({ token });
    const remaining = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(remaining).toEqual([]);
  });

  it('matches non-hex activity tokens only by their exact spelling', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = `Legacy-Android-${crypto.randomUUID()}`;
    const differentlyCased = token.toLowerCase();

    await caller.user.registerActivityToken({
      token,
      kind: 'android_ongoing',
      platform: 'android',
      organizationId: null,
    });

    const lookup = await caller.user.lookupDeliveryRegistrations({
      activityTokens: [differentlyCased],
    });
    expect(lookup.activity).toEqual([]);

    await caller.user.unregisterActivityToken({ token: differentlyCased });
    const remaining = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(remaining).toEqual([{ token }]);
  });

  it('looks up hex and non-hex activity tokens together', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const hexToken = apnsToken('mixed-lookup-hex');
    const otherToken = `Legacy-Android-${crypto.randomUUID()}`;

    for (const token of [hexToken, otherToken]) {
      await caller.user.registerActivityToken({
        token,
        kind: 'android_ongoing',
        platform: 'android',
        organizationId: null,
      });
    }

    const lookup = await caller.user.lookupDeliveryRegistrations({
      activityTokens: [hexToken.toUpperCase(), otherToken],
    });
    expect(lookup.activity.map(row => row.token).sort()).toEqual([hexToken, otherToken].sort());
  });

  it('replaces the previous live ios_activity row for the same scope', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const tokenA = apnsToken('activity-token-replace-a');
    const tokenB = apnsToken('activity-token-replace-b');

    await caller.user.registerActivityToken({
      token: tokenA,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });
    await caller.user.registerActivityToken({
      token: tokenB,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    // Exactly one live card target: B replaced A in the same transaction.
    const liveAfterB = await db
      .select()
      .from(user_activity_tokens)
      .where(
        and(
          eq(user_activity_tokens.user_id, tokenUser.id),
          eq(user_activity_tokens.kind, 'ios_activity'),
          isNull(user_activity_tokens.superseded_at)
        )
      );
    expect(liveAfterB.map(row => row.token)).toEqual([tokenB]);

    const [rowA] = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.token, tokenA));
    expect(rowA?.superseded_at).not.toBeNull();

    // Re-adopting A un-supersedes it and retires B: the app's own card is live
    // again, and the scope still has exactly one live row.
    await caller.user.registerActivityToken({
      token: tokenA,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    const liveAfterA = await db
      .select()
      .from(user_activity_tokens)
      .where(
        and(
          eq(user_activity_tokens.user_id, tokenUser.id),
          eq(user_activity_tokens.kind, 'ios_activity'),
          isNull(user_activity_tokens.superseded_at)
        )
      );
    expect(liveAfterA.map(row => row.token)).toEqual([tokenA]);

    const [rowAAgain] = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.token, tokenA));
    expect(rowAAgain?.superseded_at).toBeNull();

    const [rowB] = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.token, tokenB));
    expect(rowB?.superseded_at).not.toBeNull();
  });

  it('converges when concurrent registrations race for one scope', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);

    // A live card already exists, so both concurrent registrations take the
    // replace path: retire the live row, then insert. Both retire the same row
    // and the second blocks on its row lock; once the first transaction
    // commits, the second's insert collides with the first's live row on
    // `UQ_user_activity_tokens_live_ios_activity` and the whole transaction
    // rolls back. Registration must converge instead of rejecting.
    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-race-seed'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    const racers = ['a', 'b', 'c', 'd', 'e'].map(suffix =>
      caller.user.registerActivityToken({
        token: apnsToken(`activity-token-race-${suffix}`),
        kind: 'ios_activity',
        platform: 'ios',
        organizationId: null,
      })
    );
    const results = await Promise.allSettled(racers);

    expect(results.map(result => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);

    // Exactly one live card target survived the race.
    const live = await db
      .select()
      .from(user_activity_tokens)
      .where(
        and(
          eq(user_activity_tokens.user_id, tokenUser.id),
          eq(user_activity_tokens.kind, 'ios_activity'),
          isNull(user_activity_tokens.superseded_at)
        )
      );
    expect(live).toHaveLength(1);
    expect(live[0]?.token.startsWith(apnsToken('activity-token-race-'))).toBe(true);
  });

  it('asks the notifications worker to end the replaced card at registration', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);

    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-refresh-a'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });
    // The first card has no predecessor to retire, so registration must not
    // spend a device wake.
    expect(mockRefreshGlanceableScope).not.toHaveBeenCalled();

    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-refresh-b'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    // The replacement retired A's row; the refresh is what sends the retired
    // token its `end` instead of waiting for the next session transition.
    expect(mockRefreshGlanceableScope).toHaveBeenCalledTimes(1);
    expect(mockRefreshGlanceableScope).toHaveBeenCalledWith({
      userId: tokenUser.id,
      organizationId: null,
    });
  });

  it('asks for the scope refresh for each replaced card in its own scope', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);

    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-refresh-scope-org-1'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: 'org-refresh-1',
    });
    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-refresh-scope-org-2'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: 'org-refresh-1',
    });

    expect(mockRefreshGlanceableScope).toHaveBeenCalledTimes(1);
    expect(mockRefreshGlanceableScope).toHaveBeenCalledWith({
      userId: tokenUser.id,
      organizationId: 'org-refresh-1',
    });
  });

  it('does not refresh when the same token re-registers its own card', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('activity-token-refresh-same');

    await caller.user.registerActivityToken({
      token,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });
    mockRefreshGlanceableScope.mockClear();

    await caller.user.registerActivityToken({
      token,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    // Re-adopting the same card retires nothing, so there is no card to end.
    expect(mockRefreshGlanceableScope).not.toHaveBeenCalled();
  });

  it('still registers the replacement when the notifications worker call fails', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    mockRefreshGlanceableScope.mockRejectedValueOnce(new Error('notifications worker down'));

    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-refresh-fail-a'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });
    await expect(
      caller.user.registerActivityToken({
        token: apnsToken('activity-token-refresh-fail-b'),
        kind: 'ios_activity',
        platform: 'ios',
        organizationId: null,
      })
    ).resolves.toMatchObject({ success: true });

    // The DB invariant stands on its own: exactly one live card target.
    const live = await db
      .select()
      .from(user_activity_tokens)
      .where(
        and(
          eq(user_activity_tokens.user_id, tokenUser.id),
          eq(user_activity_tokens.kind, 'ios_activity'),
          isNull(user_activity_tokens.superseded_at)
        )
      );
    expect(live.map(row => row.token)).toEqual([apnsToken('activity-token-refresh-fail-b')]);
  });

  it('keeps other scopes live when a scoped ios_activity token replaces its scope', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);

    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-scope-org-a'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: 'org-scope-1',
    });
    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-scope-org-b'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: 'org-scope-1',
    });
    // The personal scope is a different scope, so its live row survives.
    await caller.user.registerActivityToken({
      token: apnsToken('activity-token-scope-personal'),
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    const live = await db
      .select()
      .from(user_activity_tokens)
      .where(
        and(
          eq(user_activity_tokens.user_id, tokenUser.id),
          eq(user_activity_tokens.kind, 'ios_activity'),
          isNull(user_activity_tokens.superseded_at)
        )
      );
    expect(live.map(row => row.token).sort()).toEqual(
      [apnsToken('activity-token-scope-org-b'), apnsToken('activity-token-scope-personal')].sort()
    );
  });

  it('unregisterActivityToken deletes only the authenticated user matching token', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
    const ownToken = apnsToken('activity-token-own');
    const otherToken = apnsToken('activity-token-other');

    await caller.user.registerActivityToken({
      token: ownToken,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });
    await otherCaller.user.registerActivityToken({
      token: otherToken,
      kind: 'ios_activity',
      platform: 'ios',
      organizationId: null,
    });

    // The authenticated user cannot delete another user's token.
    await caller.user.unregisterActivityToken({ token: otherToken });

    const otherRows = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, otherUser.id));
    expect(otherRows).toHaveLength(1);
    expect(otherRows[0]?.token).toBe(otherToken);

    // The user's own token is untouched by the cross-user delete attempt.
    const ownRows = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(ownRows).toHaveLength(1);

    // Deleting the own token removes only that row.
    await caller.user.unregisterActivityToken({ token: ownToken });
    const afterOwn = await db
      .select()
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, tokenUser.id));
    expect(afterOwn).toHaveLength(0);
  });

  it('keeps the recovered activity registration when the reconnect delete arrives late', async () => {
    const caller = await createCallerForRouter(testRouter, tokenUser.id);
    const token = apnsToken('reconnect-activity');
    const activity = {
      token,
      platform: 'ios',
      kind: 'ios_push_to_start',
      organizationId: null,
    } as const;
    await caller.user.registerActivityToken(activity);
    const other = await createCallerForRouter(testRouter, otherUser.id);
    await expect(
      other.user.lookupDeliveryRegistrations({ activityTokens: [token] })
    ).resolves.toEqual({
      expo: null,
      activity: [],
    });
    const {
      activity: [initial],
    } = await caller.user.lookupDeliveryRegistrations({ activityTokens: [token] });
    if (!initial) {
      throw new Error('Expected an activity registration version');
    }
    const { id, updatedAt } = initial;

    await caller.user.registerActivityToken(activity);
    await expect(
      caller.user.unregisterActivityToken({ registrations: [{ id, updatedAt }] })
    ).resolves.toEqual({
      success: false,
      pendingRegistrationIds: [id],
    });
    expect(
      await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(
          and(eq(user_activity_tokens.user_id, tokenUser.id), eq(user_activity_tokens.token, token))
        )
    ).toEqual([{ token }]);
    await caller.user.unregisterActivityToken({ token });
    await expect(
      caller.user.unregisterActivityToken({ registrations: [{ id, updatedAt }] })
    ).resolves.toEqual({
      success: true,
      pendingRegistrationIds: [],
    });
  });

  describe('session cards', () => {
    const ownSessionId = `ses_card_own_${crypto.randomUUID()}`;
    const secondSessionId = `ses_card_second_${crypto.randomUUID()}`;
    const otherSessionId = `ses_card_other_${crypto.randomUUID()}`;
    const orgSessionId = `ses_card_org_${crypto.randomUUID()}`;

    beforeAll(async () => {
      const org = await createTestOrganization('session-card-org', tokenUser.id, 0);
      await db.insert(cli_sessions_v2).values([
        { session_id: ownSessionId, kilo_user_id: tokenUser.id },
        { session_id: secondSessionId, kilo_user_id: tokenUser.id },
        { session_id: otherSessionId, kilo_user_id: otherUser.id },
        { session_id: orgSessionId, kilo_user_id: tokenUser.id, organization_id: org.id },
      ]);
    });

    afterAll(async () => {
      await db
        .delete(cli_sessions_v2)
        .where(
          inArray(cli_sessions_v2.session_id, [
            ownSessionId,
            secondSessionId,
            otherSessionId,
            orgSessionId,
          ])
        );
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, tokenUser.id));
      await db.delete(organizations).where(eq(organizations.created_by_kilo_user_id, tokenUser.id));
    });

    it('requires sessionId for a session card and rejects it for every other kind', async () => {
      const caller = await createCallerForRouter(testRouter, tokenUser.id);
      await expect(
        caller.user.registerActivityToken({
          token: apnsToken('session-card-missing-id'),
          kind: 'ios_session_activity',
          platform: 'ios',
          organizationId: null,
        })
      ).rejects.toThrow();
      await expect(
        caller.user.registerActivityToken({
          token: apnsToken('session-card-extra-id'),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: ownSessionId,
        })
      ).rejects.toThrow();
      const rows = await db
        .select()
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, tokenUser.id));
      expect(rows).toHaveLength(0);
    });

    it('rejects a session the caller does not own in the given scope', async () => {
      const caller = await createCallerForRouter(testRouter, tokenUser.id);
      await expect(
        caller.user.registerActivityToken({
          token: apnsToken('session-card-foreign'),
          kind: 'ios_session_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: otherSessionId,
        })
      ).rejects.toThrow('Session not found');
      // An organization session is not in the personal scope.
      await expect(
        caller.user.registerActivityToken({
          token: apnsToken('session-card-wrong-scope'),
          kind: 'ios_session_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: orgSessionId,
        })
      ).rejects.toThrow('Session not found');
      const rows = await db
        .select()
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, tokenUser.id));
      expect(rows).toHaveLength(0);
      expect(mockRefreshGlanceableScope).not.toHaveBeenCalled();
    });

    it('keeps many live session cards beside the aggregate card and refreshes the scope', async () => {
      const caller = await createCallerForRouter(testRouter, tokenUser.id);
      await caller.user.registerActivityToken({
        token: apnsToken('session-card-aggregate'),
        kind: 'ios_activity',
        platform: 'ios',
        organizationId: null,
      });
      mockRefreshGlanceableScope.mockClear();

      await caller.user.registerActivityToken({
        token: apnsToken('session-card-a'),
        kind: 'ios_session_activity',
        platform: 'ios',
        organizationId: null,
        sessionId: ownSessionId,
      });
      await caller.user.registerActivityToken({
        token: apnsToken('session-card-b'),
        kind: 'ios_session_activity',
        platform: 'ios',
        organizationId: null,
        sessionId: secondSessionId,
      });

      const rows = await db
        .select({
          token: user_activity_tokens.token,
          kind: user_activity_tokens.kind,
          sessionId: user_activity_tokens.session_id,
        })
        .from(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, tokenUser.id),
            isNull(user_activity_tokens.superseded_at)
          )
        );
      expect(rows.sort((a, b) => a.token.localeCompare(b.token))).toEqual([
        {
          token: apnsToken('session-card-a'),
          kind: 'ios_session_activity',
          sessionId: ownSessionId,
        },
        { token: apnsToken('session-card-aggregate'), kind: 'ios_activity', sessionId: null },
        {
          token: apnsToken('session-card-b'),
          kind: 'ios_session_activity',
          sessionId: secondSessionId,
        },
      ]);
      expect(mockRefreshGlanceableScope).toHaveBeenCalledTimes(2);
      expect(mockRefreshGlanceableScope).toHaveBeenCalledWith({
        userId: tokenUser.id,
        organizationId: null,
      });
    });

    it('refreshes the scope when a session card is unregistered', async () => {
      const caller = await createCallerForRouter(testRouter, tokenUser.id);
      await caller.user.registerActivityToken({
        token: apnsToken('session-card-unfollow'),
        kind: 'ios_session_activity',
        platform: 'ios',
        organizationId: null,
        sessionId: ownSessionId,
      });
      mockRefreshGlanceableScope.mockClear();

      await caller.user.unregisterActivityToken({ token: apnsToken('session-card-unfollow') });

      expect(mockRefreshGlanceableScope).toHaveBeenCalledWith({
        userId: tokenUser.id,
        organizationId: null,
      });
      const rows = await db
        .select()
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, tokenUser.id));
      expect(rows).toHaveLength(0);
    });
  });
});

describe('user router - device sessions', () => {
  let owner: User;
  let otherUser: User;
  let currentSessionId: string;
  let productionShapeSessionId: string;
  let alreadyRevokedSessionId: string;
  let revokeByIdSessionId: string;
  let revokeCurrentSessionId: string;
  let otherOwnedSessionId: string;

  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: `device-sessions-owner-${crypto.randomUUID()}@example.com`,
    });
    otherUser = await insertTestUser({
      google_user_email: `device-sessions-other-${crypto.randomUUID()}@example.com`,
    });

    const [current, productionShape, alreadyRevoked, revokeById, revokeCurrent, otherOwned] =
      await db
        .insert(device_sessions)
        .values([
          {
            kilo_user_id: owner.id,
            user_agent: 'Kilo-Code/1.2.3 (ios)',
            last_seen_at: '2026-04-30 10:00:00+00',
          },
          {
            kilo_user_id: owner.id,
            user_agent: 'Kilo-Code/1.2.3 (android)',
            created_at: '2026-04-29 01:16:12.945+00',
            last_seen_at: '2026-04-29 01:16:12.945+00',
          },
          {
            kilo_user_id: owner.id,
            user_agent: 'Kilo-Code/1.4.0',
            revoked_at: '2026-04-27 10:00:00+00',
            revoked_reason: 'user_revoked',
          },
          {
            kilo_user_id: owner.id,
            user_agent: 'okhttp/4.9.2',
            last_seen_at: '2026-04-26 10:00:00+00',
          },
          {
            kilo_user_id: owner.id,
            user_agent: 'Kilo-Code/1.4.0',
            last_seen_at: '2026-04-28 10:00:00+00',
          },
          {
            kilo_user_id: otherUser.id,
            user_agent: "Other user's session",
          },
        ])
        .returning();

    currentSessionId = current.id;
    productionShapeSessionId = productionShape.id;
    alreadyRevokedSessionId = alreadyRevoked.id;
    revokeByIdSessionId = revokeById.id;
    revokeCurrentSessionId = revokeCurrent.id;
    otherOwnedSessionId = otherOwned.id;
  });

  afterAll(async () => {
    await db
      .delete(device_sessions)
      .where(inArray(device_sessions.kilo_user_id, [owner.id, otherUser.id]));
    // Revoking a session sends the owner a notice, whose outbox row
    // references the user.
    await deleteTransactionalEmailLogForUsers([owner.id, otherUser.id]);
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [owner.id, otherUser.id]));
  });

  it('lists active owned sessions ordered by last seen with normalized timestamps and isCurrent', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id, {
      deviceSessionId: currentSessionId,
    });

    const result = await caller.user.listDeviceSessions();

    expect(result).toHaveLength(4);
    expect(result[0]).toEqual({
      id: currentSessionId,
      // `Kilo-Code/<version> (ios)` is the header the mobile app sends.
      kind: 'app',
      platform: 'ios',
      clientName: null,
      created_at: expect.any(String),
      last_seen_at: '2026-04-30T10:00:00.000Z',
      isCurrent: true,
    });
    // The row inserted with production-shaped PostgreSQL timestamp text is
    // normalized to strict UTC ISO before it crosses the JSON boundary.
    expect(result[1]).toEqual({
      id: productionShapeSessionId,
      kind: 'app',
      platform: 'android',
      clientName: null,
      created_at: '2026-04-29T01:16:12.945Z',
      last_seen_at: '2026-04-29T01:16:12.945Z',
      isCurrent: false,
    });
    expect(result[2]).toEqual({
      id: revokeCurrentSessionId,
      // A `Kilo-Code` product token with no app platform word is the CLI.
      kind: 'cli',
      platform: null,
      clientName: null,
      created_at: expect.any(String),
      last_seen_at: '2026-04-28T10:00:00.000Z',
      isCurrent: false,
    });
    expect(result[3]).toEqual({
      id: revokeByIdSessionId,
      // OkHttp's default header, recorded by app builds that predate the
      // client metadata header.
      kind: 'app',
      platform: 'android',
      clientName: null,
      created_at: expect.any(String),
      last_seen_at: '2026-04-26T10:00:00.000Z',
      isCurrent: false,
    });
    // Revoked sessions and other users' sessions never appear.
    expect(result.some(row => row.id === alreadyRevokedSessionId)).toBe(false);
    expect(result.some(row => row.id === otherOwnedSessionId)).toBe(false);
  });

  it('lists sessions only for the expected signed-in account', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.user.listDeviceSessions({ expectedUserId: owner.id })).resolves.toEqual(
      await caller.user.listDeviceSessions()
    );
    await expect(
      caller.user.listDeviceSessions({ expectedUserId: otherUser.id })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('does not revoke a device when the expected account differs from the signed-in account', async () => {
    mockDispatchSecurityPush.mockClear();
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.user.revokeDeviceSessionById({
        expectedUserId: otherUser.id,
        sessionId: currentSessionId,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await expect(caller.user.listDeviceSessions()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: currentSessionId })])
    );
    expect(securityPushes()).toEqual([]);
  });

  it('marks no session as current when the request carries no deviceSessionId claim', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    const result = await caller.user.listDeviceSessions();

    expect(result).toHaveLength(4);
    expect(result.every(row => row.isCurrent === false)).toBe(true);
  });

  it('deletes legacy delivery tokens when revoking a live owned session', async () => {
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: owner.id, user_agent: 'LegacyCleanupTest/1.0' })
      .returning({ id: device_sessions.id });
    const legacyPush = `router-legacy-push-${crypto.randomUUID()}`;
    const utsPush = `router-uts-push-${crypto.randomUUID()}`;
    const legacyActivity = `router-legacy-activity-${crypto.randomUUID()}`;
    const utsActivity = `router-uts-activity-${crypto.randomUUID()}`;
    const grantWidget = `router-grant-widget-${crypto.randomUUID()}`;
    const retiredWidget = `router-retired-widget-${crypto.randomUUID()}`;
    const bystanderLegacyPush = `router-bystander-push-${crypto.randomUUID()}`;

    await db.insert(user_push_tokens).values([
      { user_id: owner.id, token: legacyPush, platform: 'ios' },
      { user_id: owner.id, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
      { user_id: otherUser.id, token: bystanderLegacyPush, platform: 'ios' },
    ]);
    await db.insert(user_activity_tokens).values([
      { user_id: owner.id, token: legacyActivity, kind: 'ios_activity', platform: 'ios' },
      {
        user_id: owner.id,
        token: utsActivity,
        kind: 'ios_session_activity',
        platform: 'ios',
        uts_sid: 'uts-session',
      },
      {
        user_id: owner.id,
        token: grantWidget,
        kind: 'ios_widget',
        platform: 'ios',
        grant_id: 'grant',
      },
      {
        user_id: owner.id,
        token: retiredWidget,
        kind: 'ios_widget',
        platform: 'ios',
        retired_at: new Date().toISOString(),
        operation_sequence: 2,
      },
    ]);

    const caller = await createCallerForRouter(testRouter, owner.id);
    await expect(caller.user.revokeDeviceSessionById({ sessionId: session!.id })).resolves.toEqual({
      success: true,
      revoked: true,
    });

    const pushes = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(inArray(user_push_tokens.user_id, [owner.id, otherUser.id]));
    expect(pushes.map(row => row.token)).toEqual(
      expect.arrayContaining([utsPush, bystanderLegacyPush])
    );
    expect(pushes).toHaveLength(2);

    const activities = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, owner.id));
    expect(activities.map(row => row.token).sort()).toEqual(
      [utsActivity, grantWidget, retiredWidget].sort()
    );

    // A repeated revoke is not a live-to-revoked transition, so it leaves a
    // newly registered legacy token untouched.
    const lateLegacyPush = `router-late-legacy-push-${crypto.randomUUID()}`;
    await db
      .insert(user_push_tokens)
      .values({ user_id: owner.id, token: lateLegacyPush, platform: 'ios' });
    await expect(caller.user.revokeDeviceSessionById({ sessionId: session!.id })).resolves.toEqual({
      success: true,
      revoked: false,
    });
    const remaining = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(eq(user_push_tokens.token, lateLegacyPush));
    expect(remaining).toEqual([{ token: lateLegacyPush }]);
  });

  it('revokes an owned active session with the user_revoked reason and notifies the owner once', async () => {
    mockDispatchSecurityPush.mockClear();
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.user.revokeDeviceSessionById({
        sessionId: revokeByIdSessionId,
        expectedUserId: owner.id,
      })
    ).resolves.toEqual({ success: true, revoked: true });

    const [row] = await db
      .select()
      .from(device_sessions)
      .where(eq(device_sessions.id, revokeByIdSessionId));
    expect(row?.revoked_at).not.toBeNull();
    expect(row?.revoked_reason).toBe('user_revoked');
    expect(securityPushes()).toEqual([
      {
        recipientUserId: owner.id,
        event: 'device_session_revoked',
        origin: { actor: 'owner', device: null, location: null },
      },
    ]);

    // Revoking the same session again changes nothing and sends nothing.
    await expect(
      caller.user.revokeDeviceSessionById({ sessionId: revokeByIdSessionId })
    ).resolves.toEqual({ success: true, revoked: false });
    expect(securityPushes()).toHaveLength(1);
  });

  it('refuses to revoke a session owned by another user, and sends no notice', async () => {
    mockDispatchSecurityPush.mockClear();
    const caller = await createCallerForRouter(testRouter, otherUser.id);

    await expect(
      caller.user.revokeDeviceSessionById({ sessionId: currentSessionId })
    ).resolves.toEqual({
      success: true,
      revoked: false,
    });

    // The owner's session stays active.
    const [row] = await db
      .select()
      .from(device_sessions)
      .where(eq(device_sessions.id, currentSessionId));
    expect(row?.revoked_at).toBeNull();
    expect(securityPushes()).toEqual([]);
  });

  it('rejects a non-UUID session id', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.user.revokeDeviceSessionById({ sessionId: 'not-a-uuid' })
    ).rejects.toThrow();
  });

  it('lists and revokes a session whose id is not a versioned UUID', async () => {
    // A `uuid` column accepts any 8-4-4-4-12 hex value; this one carries a
    // version-0 nibble, so the version-strict RFC validator would refuse it.
    const versionlessSessionId = '1f0d3a52-6a0b-0c4e-0a51-0d1e2b3c4a05';
    await db.insert(device_sessions).values({
      id: versionlessSessionId,
      kilo_user_id: owner.id,
      user_agent: 'Kilo-Code/1.2.3 (ios)',
      last_seen_at: '2026-04-25 10:00:00+00',
    });

    const caller = await createCallerForRouter(testRouter, owner.id);

    const listed = await caller.user.listDeviceSessions();
    expect(listed.some(row => row.id === versionlessSessionId)).toBe(true);

    await expect(
      caller.user.revokeDeviceSessionById({ sessionId: versionlessSessionId })
    ).resolves.toBeDefined();

    const [row] = await db
      .select()
      .from(device_sessions)
      .where(eq(device_sessions.id, versionlessSessionId));
    expect(row?.revoked_at).not.toBeNull();
    expect(row?.revoked_reason).toBe('user_revoked');
  });

  it('revokes the current device session with the logout reason', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id, {
      deviceSessionId: revokeCurrentSessionId,
    });

    await caller.user.revokeCurrentDeviceSession();

    const [row] = await db
      .select()
      .from(device_sessions)
      .where(eq(device_sessions.id, revokeCurrentSessionId));
    expect(row?.revoked_at).not.toBeNull();
    expect(row?.revoked_reason).toBe('logout');
  });

  it('is a no-op when the request carries no deviceSessionId claim', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.user.revokeCurrentDeviceSession()).resolves.toBeDefined();
  });

  it('refuses to revoke the current session when the claim names a session owned by another user', async () => {
    const caller = await createCallerForRouter(testRouter, otherUser.id, {
      deviceSessionId: currentSessionId,
    });

    await caller.user.revokeCurrentDeviceSession();

    const [row] = await db
      .select()
      .from(device_sessions)
      .where(eq(device_sessions.id, currentSessionId));
    expect(row?.revoked_at).toBeNull();
  });
});

describe('user router - account deletion', () => {
  let deletionUser: User;

  beforeEach(async () => {
    deletionUser = await insertTestUser({
      google_user_email: `deletion-${crypto.randomUUID()}@example.com`,
      google_user_name: 'Deletion Test User',
    });

    mockSendSignInCodeEmail.mockReset();
    mockSendDeletionConfirmation.mockReset();
    mockSendDeletionSupportNotification.mockReset();
    mockPerformGdprRemoval.mockReset();
    mockAssertUserCanBeSoftDeleted.mockReset();

    mockAssertUserCanBeSoftDeleted.mockResolvedValue(undefined);
    mockPerformGdprRemoval.mockResolvedValue({ warnings: [] });
    mockSendSignInCodeEmail.mockResolvedValue({ sent: false, reason: 'provider_not_configured' });
    mockSendDeletionConfirmation.mockResolvedValue({ sent: true });
    mockSendDeletionSupportNotification.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await db
      .delete(magic_link_tokens)
      .where(eq(magic_link_tokens.email, deletionUser.google_user_email));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, deletionUser.id));
  });

  it('challenge sends the sign-in code email to the authenticated email', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);

    const result = await caller.user.requestAccountDeletionChallenge();

    expect(mockSendSignInCodeEmail).toHaveBeenCalledTimes(1);
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith(
      deletionUser.google_user_email,
      expect.any(String)
    );
    expect(result.challengeId).toEqual(expect.any(String));
    expect(result.devCode).toEqual(expect.any(String));
  });

  it('challenge does not accept a client-supplied email', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);

    await caller.user.requestAccountDeletionChallenge();

    // The mutation takes no input; the only email used is the authenticated
    // user's own address, never a client-provided value.
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith(
      deletionUser.google_user_email,
      expect.any(String)
    );
  });

  it('rejects self-service deletion for organization-managed users before any side effect', async () => {
    await db
      .update(kilocode_users)
      .set({ personal_account_disabled: true })
      .where(eq(kilocode_users.id, deletionUser.id));
    const caller = await createCallerForRouter(testRouter, deletionUser.id);

    await expect(caller.user.requestAccountDeletionChallenge()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.user.requestAccountDeletion({ challengeId: crypto.randomUUID(), code: '123456' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.user.requestAccountDeletion()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
    expect(mockSendDeletionConfirmation).not.toHaveBeenCalled();
    expect(mockSendDeletionSupportNotification).not.toHaveBeenCalled();
    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();

    const codeRows = await db
      .select()
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.email, deletionUser.google_user_email));
    expect(codeRows).toHaveLength(0);

    const [user] = await db
      .select({ requestedAt: kilocode_users.account_deletion_requested_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, deletionUser.id));
    expect(user?.requestedAt).toBeNull();
  });

  it('uses the primary eligibility flag when the authenticated user is stale', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    await db
      .update(kilocode_users)
      .set({ personal_account_disabled: true })
      .where(eq(kilocode_users.id, deletionUser.id));

    await expect(caller.user.requestAccountDeletionChallenge()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.user.requestAccountDeletion({ challengeId: crypto.randomUUID(), code: '123456' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();
  });

  it('challenge returns devCode when the email sends in non-production', async () => {
    mockSendSignInCodeEmail.mockResolvedValue({ sent: true });
    const caller = await createCallerForRouter(testRouter, deletionUser.id);

    const result = await caller.user.requestAccountDeletionChallenge();

    expect(result.challengeId).toEqual(expect.any(String));
    expect(result.devCode).toEqual(expect.any(String));
  });

  it('challenge omits devCode in production', async () => {
    mockSendSignInCodeEmail.mockResolvedValue({ sent: true });
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const restoreNodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'production');
    try {
      const result = await caller.user.requestAccountDeletionChallenge();

      expect(result.challengeId).toEqual(expect.any(String));
      expect(result.devCode).toBeUndefined();
    } finally {
      restoreNodeEnv.restore();
    }
  });

  it('wrong code does not delete the account', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();
    const wrongCode = devCode === '000000' ? '111111' : '000000';

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: wrongCode })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();
  });

  it('no input keeps the legacy request flow: emails only, no removal', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);

    const result = await caller.user.requestAccountDeletion();

    expect(result).toEqual({ success: true });
    expect(mockSendDeletionConfirmation).toHaveBeenCalledWith(deletionUser.google_user_email);
    expect(mockSendDeletionSupportNotification).toHaveBeenCalledWith(
      deletionUser.google_user_email,
      deletionUser.id
    );
    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();

    const [stored] = await db
      .select({ requestedAt: kilocode_users.account_deletion_requested_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, deletionUser.id));
    expect(stored?.requestedAt).not.toBeNull();
  });

  it('valid code calls performGdprRemoval once', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();

    const result = await caller.user.requestAccountDeletion({
      challengeId,
      code: devCode as string,
    });

    expect(result).toEqual({ status: 'deleted' });
    expect(mockPerformGdprRemoval).toHaveBeenCalledTimes(1);
    expect(mockPerformGdprRemoval).toHaveBeenCalledWith(deletionUser.id, {
      destroyReason: 'admin_request',
      actor: {
        id: deletionUser.id,
        email: deletionUser.google_user_email,
        name: deletionUser.google_user_name,
      },
    });
  });

  it('keeps the code usable when performGdprRemoval fails, so a retry succeeds', async () => {
    mockPerformGdprRemoval.mockRejectedValueOnce(new Error('kiloclaw destroy failed'));
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: devCode as string })
    ).rejects.toThrow();

    const [afterFailure] = await db
      .select()
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.challenge_id, challengeId));
    expect(afterFailure?.consumed_at).toBeNull();
    expect(afterFailure?.reserved_until).toBeNull();

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: devCode as string })
    ).resolves.toEqual({ status: 'deleted' });

    expect(mockPerformGdprRemoval).toHaveBeenCalledTimes(2);

    const [afterRetry] = await db
      .select()
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.challenge_id, challengeId));
    expect(afterRetry?.consumed_at).not.toBeNull();
  });

  it('rejects a replay of the code after a successful deletion', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();

    await caller.user.requestAccountDeletion({ challengeId, code: devCode as string });

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: devCode as string })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockPerformGdprRemoval).toHaveBeenCalledTimes(1);
  });

  it('rejects an expired code without deleting', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();

    await db
      .update(magic_link_tokens)
      .set({
        // Shift both timestamps into the past so the code is expired while
        // still satisfying the `expires_at > created_at` check constraint.
        created_at: new Date(Date.now() - 2 * 60_000).toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(magic_link_tokens.challenge_id, challengeId));

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: devCode as string })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();
  });

  it('wrong code increments attempts and does not delete', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();
    const wrongCode = devCode === '000000' ? '111111' : '000000';

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: wrongCode })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();

    const [row] = await db
      .select()
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.challenge_id, challengeId));
    expect(row?.attempts).toBe(1);
  });

  it('maps too_many_attempts to TOO_MANY_REQUESTS', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();

    await db
      .update(magic_link_tokens)
      .set({ attempts: 5 })
      .where(eq(magic_link_tokens.challenge_id, challengeId));

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: devCode as string })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();
  });

  it('production provider_not_configured does not stamp and throws INTERNAL_SERVER_ERROR', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const restoreNodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'production');
    try {
      await expect(caller.user.requestAccountDeletionChallenge()).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      });

      const [user] = await db
        .select()
        .from(kilocode_users)
        .where(eq(kilocode_users.id, deletionUser.id));
      expect(user?.account_deletion_requested_at).toBeNull();
    } finally {
      restoreNodeEnv.restore();
    }
  });

  it('precondition error maps to PRECONDITION_FAILED without deleting', async () => {
    mockAssertUserCanBeSoftDeleted.mockRejectedValue(
      new SoftDeletePreconditionError('active subscription')
    );
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const { challengeId, devCode } = await caller.user.requestAccountDeletionChallenge();

    await expect(
      caller.user.requestAccountDeletion({ challengeId, code: devCode as string })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();
  });

  it('rejects codes issued for unrelated purposes while tolerating in-flight sign_in_code during expand', async () => {
    const caller = await createCallerForRouter(testRouter, deletionUser.id);
    const linkCode = await createSignInCode(deletionUser.google_user_email, {
      purpose: 'account_link',
    });
    const passkeyCode = await createSignInCode(deletionUser.google_user_email, {
      purpose: 'passkey_management',
    });

    await expect(
      caller.user.requestAccountDeletion({
        challengeId: linkCode.challengeId,
        code: linkCode.code,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller.user.requestAccountDeletion({
        challengeId: passkeyCode.challengeId,
        code: passkeyCode.code,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockPerformGdprRemoval).not.toHaveBeenCalled();

    // Rolling-release expand compatibility: an in-flight sign_in_code from the
    // prior release still settles without stranding behind the 1-hour cooldown.
    const inFlight = await createSignInCode(deletionUser.google_user_email);
    await expect(
      caller.user.requestAccountDeletion({
        challengeId: inFlight.challengeId,
        code: inFlight.code,
      })
    ).resolves.toEqual({ status: 'deleted' });
    expect(mockPerformGdprRemoval).toHaveBeenCalledTimes(1);
  });
});

describe('user router - hasGatewayUsage', () => {
  let freshUser: User;
  let usedUser: User;
  let orgUser: User;
  let otherUser: User;

  beforeAll(async () => {
    freshUser = await insertTestUser({
      google_user_email: 'has-gateway-usage-fresh@example.com',
      google_user_name: 'Gateway Usage Fresh',
    });
    usedUser = await insertTestUser({
      google_user_email: 'has-gateway-usage-used@example.com',
      google_user_name: 'Gateway Usage Used',
    });
    orgUser = await insertTestUser({
      google_user_email: 'has-gateway-usage-org@example.com',
      google_user_name: 'Gateway Usage Org',
    });
    otherUser = await insertTestUser({
      google_user_email: 'has-gateway-usage-other@example.com',
      google_user_name: 'Gateway Usage Other',
    });

    // A personal, non-zero-cost gateway row.
    await db.insert(microdollar_usage).values({
      kilo_user_id: usedUser.id,
      cost: 1000,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 1,
      cache_hit_tokens: 1,
    });

    // An org-scoped, zero-cost free-model row still counts as "used Kilo".
    const org = await createTestOrganization('has-gateway-usage-org', orgUser.id, 0);
    await db.insert(microdollar_usage).values({
      kilo_user_id: orgUser.id,
      organization_id: org.id,
      cost: 0,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 1,
      cache_hit_tokens: 1,
    });

    // Another user's row must never make this caller report usage.
    await db.insert(microdollar_usage).values({
      kilo_user_id: otherUser.id,
      cost: 1000,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 1,
      cache_hit_tokens: 1,
    });
  });

  afterAll(async () => {
    await db
      .delete(microdollar_usage)
      .where(
        inArray(microdollar_usage.kilo_user_id, [
          freshUser.id,
          usedUser.id,
          orgUser.id,
          otherUser.id,
        ])
      );
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, orgUser.id));
    await db.delete(organizations).where(eq(organizations.created_by_kilo_user_id, orgUser.id));
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [freshUser.id, usedUser.id, orgUser.id, otherUser.id]));
  });

  it('reports no usage for a fresh user', async () => {
    const caller = await createCallerForRouter(testRouter, freshUser.id);

    await expect(caller.user.hasGatewayUsage()).resolves.toEqual({ hasUsage: false });
  });

  it('reports usage after a personal gateway row', async () => {
    const caller = await createCallerForRouter(testRouter, usedUser.id);

    await expect(caller.user.hasGatewayUsage()).resolves.toEqual({ hasUsage: true });
  });

  it('reports usage for an org-scoped row', async () => {
    const caller = await createCallerForRouter(testRouter, orgUser.id);

    await expect(caller.user.hasGatewayUsage()).resolves.toEqual({ hasUsage: true });
  });

  it("ignores another user's gateway rows", async () => {
    const isolatedUser = await insertTestUser({
      google_user_email: `has-gateway-usage-isolated-${crypto.randomUUID()}@example.com`,
    });

    try {
      const caller = await createCallerForRouter(testRouter, isolatedUser.id);

      await expect(caller.user.hasGatewayUsage()).resolves.toEqual({ hasUsage: false });
    } finally {
      await db.delete(microdollar_usage).where(eq(microdollar_usage.kilo_user_id, isolatedUser.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, isolatedUser.id));
    }
  });
});

describe('user router - passkeys', () => {
  let owner: User;
  let other: User;

  beforeAll(async () => {
    owner = await insertNoticeRecipient({ google_user_email: 'passkey-owner@example.com' });
    other = await insertNoticeRecipient({ google_user_email: 'passkey-other@example.com' });
  });

  beforeEach(() => {
    mockDispatchSecurityPush.mockClear();
  });

  afterEach(async () => {
    await db
      .delete(passkey_credentials)
      .where(inArray(passkey_credentials.kilo_user_id, [owner.id, other.id]));
  });

  async function insertPasskey(kiloUserId: string, name: string | null = null) {
    const [row] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: kiloUserId,
        credential_id: `credential-${crypto.randomUUID()}`,
        public_key: 'cose-public-key-bytes',
        name,
      })
      .returning();
    return row;
  }

  it('lists the caller passkeys without the public key or the credential id', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    const result = await caller.user.getPasskeys();

    expect(result.success).toBe(true);
    expect(result.passkeys).toHaveLength(1);
    expect(result.passkeys[0]).toMatchObject({
      id: row.id,
      name: 'Work laptop',
      backed_up: false,
    });
    // The response is the list the UI renders and nothing else: no credential
    // material can leak through it.
    expect(Object.keys(result.passkeys[0]).sort()).toEqual([
      'authenticator_name',
      'backed_up',
      'created_at',
      'device_type',
      'id',
      'last_used_at',
      'name',
      'storage_kind',
    ]);
  });

  it('names each passkey authenticator and storage beside the name the user chose', async () => {
    const rows = [
      // A chosen name stays as it is: the authenticator name only sits beside it.
      {
        name: 'Work laptop',
        aaguid: 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd',
        device_type: 'multiDevice',
        backed_up: true,
      },
      {
        name: null,
        aaguid: 'CB69481E-8FF7-4039-93EC-0A2729A154A8',
        device_type: 'singleDevice',
        backed_up: false,
      },
      {
        name: null,
        aaguid: '00000000-0000-0000-0000-000000000000',
        device_type: null,
        backed_up: false,
      },
    ];
    for (const [index, row] of rows.entries()) {
      await db.insert(passkey_credentials).values({
        kilo_user_id: owner.id,
        credential_id: `credential-${crypto.randomUUID()}`,
        public_key: 'cose-public-key-bytes',
        // Oldest first, so the newest-first list reverses this order.
        created_at: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
        ...row,
      });
    }
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    const result = await caller.user.getPasskeys();

    expect(
      result.passkeys.map(passkey => [
        passkey.name,
        passkey.authenticator_name,
        passkey.storage_kind,
      ])
    ).toEqual([
      [null, null, 'unknown'],
      [null, 'YubiKey 5 Series', 'device_bound'],
      ['Work laptop', 'Apple Passwords', 'synced'],
    ]);
  });

  it('lists only the caller passkeys', async () => {
    await insertPasskey(owner.id, 'Owner passkey');
    await insertPasskey(other.id, 'Other passkey');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    const result = await caller.user.getPasskeys();

    expect(result.passkeys.map(passkey => passkey.name)).toEqual(['Owner passkey']);
  });

  it('renames an owned passkey', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    const result = await caller.user.renamePasskey({ id: row.id, name: 'Home desktop' });

    expect(result).toEqual({ success: true });
    const [stored] = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe('Home desktop');
  });

  it('refuses to rename another user passkey', async () => {
    const row = await insertPasskey(other.id, 'Other passkey');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await expect(caller.user.renamePasskey({ id: row.id, name: 'Hijacked' })).rejects.toMatchObject(
      { code: 'NOT_FOUND' }
    );

    const [stored] = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe('Other passkey');
  });

  it('deletes an owned passkey', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    const result = await caller.user.deletePasskey({ id: row!.id });

    expect(result).toEqual({ success: true });
    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(0);
    expect(securityPushes()).toEqual([
      {
        recipientUserId: owner.id,
        event: 'passkey_removed',
        origin: { actor: 'owner', device: null, location: null },
      },
    ]);
  });

  it('renames an owned passkey from a UTS browser session', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const caller = await createSessionCallerForRouter(testRouter, owner.id, {
      browserSessionFamily: 'uts',
    });

    await expect(caller.user.renamePasskey({ id: row.id, name: 'Home desktop' })).resolves.toEqual({
      success: true,
    });
    const [stored] = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe('Home desktop');
  });

  it('deletes an owned passkey from a UTS browser session', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const caller = await createSessionCallerForRouter(testRouter, owner.id, {
      browserSessionFamily: 'uts',
    });

    await expect(caller.user.deletePasskey({ id: row.id })).resolves.toEqual({ success: true });
    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(0);
  });

  it('refuses to delete another user passkey and leaves it in place', async () => {
    const row = await insertPasskey(other.id, 'Other passkey');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await expect(caller.user.deletePasskey({ id: row.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);
    expect(securityPushes()).toEqual([]);
  });

  it('refuses an unknown passkey id', async () => {
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await expect(
      caller.user.deletePasskey({ id: '11111111-1111-4111-8111-111111111111' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses an empty passkey name', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await expect(caller.user.renamePasskey({ id: row.id, name: '   ' })).rejects.toThrow();

    const [stored] = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe('Work laptop');
  });

  it.each([
    [
      'rename',
      (caller: UserRouterTestCaller, id: string) =>
        caller.user.renamePasskey({ id, name: 'Bearer rename' }),
    ],
    ['delete', (caller: UserRouterTestCaller, id: string) => caller.user.deletePasskey({ id })],
  ])('refuses %s through an API key bearer', async (_label, invoke) => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const bearerCaller = await createBearerCallerForRouter(testRouter, owner.id);

    await expect(invoke(bearerCaller, row.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);
  });

  async function insertNativeSession(
    kiloUserId: string,
    options: { browserSignIn?: boolean } = {}
  ): Promise<string> {
    const [session] = await db
      .insert(device_sessions)
      .values({
        kilo_user_id: kiloUserId,
        // The app's SSO and OAuth sign-ins run in the browser and record the
        // device-auth request that minted the session.
        ...(options.browserSignIn ? { device_auth_request_id: crypto.randomUUID() } : {}),
      })
      .returning({ id: device_sessions.id });
    return session!.id;
  }

  async function mintGrant(
    deviceSessionId: string,
    operation: 'enroll' | 'rename' | 'remove',
    kiloUserId = owner.id
  ): Promise<string> {
    const minted = await mintPasskeyManagementAuthorization({
      userId: kiloUserId,
      binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
      operation,
    });
    return minted.token;
  }

  it.each([
    [
      'rename',
      (caller: UserRouterTestCaller, id: string) =>
        caller.user.renamePasskey({ id, name: 'Native rename' }),
    ],
    ['delete', (caller: UserRouterTestCaller, id: string) => caller.user.deletePasskey({ id })],
  ])('requires a management grant to %s from a native session', async (_label, invoke) => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const deviceSessionId = await insertNativeSession(owner.id);
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);

    await expect(invoke(caller, row.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_REQUIRED',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);
  });

  it('renames with a rename grant and spends it', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const deviceSessionId = await insertNativeSession(owner.id);
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
    const grant = await mintGrant(deviceSessionId, 'rename');

    await expect(
      caller.user.renamePasskey({
        id: row.id,
        name: 'Home desktop',
        managementAuthorization: grant,
      })
    ).resolves.toEqual({ success: true });

    const [stored] = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe('Home desktop');

    // The grant is single-use: the same token cannot remove the credential.
    await expect(
      caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
    });
    const stillStored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stillStored).toHaveLength(1);
  });

  it('spends a rename grant exactly once when two renames race', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const deviceSessionId = await insertNativeSession(owner.id);
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
    const grant = await mintGrant(deviceSessionId, 'rename');

    const outcomes = await Promise.allSettled([
      caller.user.renamePasskey({ id: row.id, name: 'First', managementAuthorization: grant }),
      caller.user.renamePasskey({ id: row.id, name: 'Second', managementAuthorization: grant }),
    ]);

    const fulfilled = outcomes.filter(outcome => outcome.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(outcomes.find(outcome => outcome.status === 'rejected')).toMatchObject({
      reason: { code: 'FORBIDDEN', message: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID' },
    });

    // The stored name is the winning caller's, so the losing mutation wrote
    // nothing at all.
    const winningName = outcomes[0]?.status === 'fulfilled' ? 'First' : 'Second';
    const [stored] = await db
      .select({ name: passkey_credentials.name })
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe(winningName);
  });

  it('renames through the session the app signed in with the browser', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const deviceSessionId = await insertNativeSession(owner.id, { browserSignIn: true });
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
    const grant = await mintGrant(deviceSessionId, 'rename');

    await expect(
      caller.user.renamePasskey({
        id: row.id,
        name: 'SSO account',
        managementAuthorization: grant,
      })
    ).resolves.toEqual({ success: true });

    const [stored] = await db
      .select({ name: passkey_credentials.name })
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored?.name).toBe('SSO account');
  });

  it('does not let a rename grant authorize a removal', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const deviceSessionId = await insertNativeSession(owner.id);
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
    const grant = await mintGrant(deviceSessionId, 'rename');

    await expect(
      caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);
  });

  it('removes the only passkey with a removal grant', async () => {
    const row = await insertPasskey(owner.id, 'Only passkey');
    const deviceSessionId = await insertNativeSession(owner.id);
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
    const grant = await mintGrant(deviceSessionId, 'remove');

    await expect(
      caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
    ).resolves.toEqual({ success: true });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(0);
  });

  it('removes a passkey with a removal grant while authority writers are fenced', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
    });
    try {
      const row = await insertPasskey(owner.id, 'Native removal');
      const deviceSessionId = await insertNativeSession(owner.id);
      const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
      const grant = await mintGrant(deviceSessionId, 'remove');

      await expect(
        caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
      ).resolves.toEqual({ success: true });

      const stored = await db
        .select()
        .from(passkey_credentials)
        .where(eq(passkey_credentials.id, row.id));
      expect(stored).toHaveLength(0);
      const effects = await db
        .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, owner.id));
      expect(effects).toContainEqual({
        kind: 'credential-removal',
        body: expect.objectContaining({
          credential: { kind: 'passkey', credential_id: row.credential_id },
        }),
      });
    } finally {
      env.restore();
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, owner.id));
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, owner.id));
    }
  });

  it('refuses a grant replayed from another session of the same account', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const mintingSession = await insertNativeSession(owner.id);
    const otherSession = await insertNativeSession(owner.id);
    const grant = await mintGrant(mintingSession, 'remove');
    const caller = await createNativeCallerForRouter(testRouter, owner.id, otherSession);

    await expect(
      caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
    });
  });

  it('refuses a grant minted for another account', async () => {
    const row = await insertPasskey(other.id, 'Work laptop');
    const ownerSession = await insertNativeSession(owner.id);
    const otherSession = await insertNativeSession(other.id);
    const grant = await mintGrant(ownerSession, 'remove', owner.id);
    const caller = await createNativeCallerForRouter(testRouter, other.id, otherSession);

    await expect(
      caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);
  });

  it('refuses a grant once its session is revoked', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    const deviceSessionId = await insertNativeSession(owner.id);
    const grant = await mintGrant(deviceSessionId, 'remove');
    const caller = await createNativeCallerForRouter(testRouter, owner.id, deviceSessionId);
    await db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(device_sessions.id, deviceSessionId));

    await expect(
      caller.user.deletePasskey({ id: row.id, managementAuthorization: grant })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);
  });

  it('refuses a stolen admin bearer deleting the step-up passkey without a grant', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const row = await insertPasskey(admin.id, 'Admin MFA key');
    const deviceSessionId = await insertNativeSession(admin.id);
    const caller = await createNativeCallerForRouter(testRouter, admin.id, deviceSessionId);

    await expect(caller.user.deletePasskey({ id: row.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'PASSKEY_MANAGEMENT_REQUIRED',
    });

    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.id, row.id));
    expect(stored).toHaveLength(1);

    await db.delete(passkey_credentials).where(eq(passkey_credentials.kilo_user_id, admin.id));
  });

  it('deleting a passkey removes its step-up proofs', async () => {
    const row = await insertPasskey(owner.id, 'Work laptop');
    await db.insert(session_step_up_proofs).values({
      kilo_user_id: owner.id,
      session_id_hash: hashWebSessionId('passkey-delete-session'),
      method: 'webauthn_uv',
      passkey_credential_id: row!.id,
      purpose: 'session',
      verified_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await caller.user.deletePasskey({ id: row!.id });

    const proofs = await db
      .select()
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.passkey_credential_id, row!.id));
    expect(proofs).toHaveLength(0);
  });
});

// The blocked-account exemption admits a refused account for these procedures
// only because they are self-scoped writes. If one were ever declared a query,
// the shared list would claim a mutation the router does not have and the
// admission would keep the exemption while the route changed kind, so the
// mismatch has to fail here.
describe('user router - self-cleanup procedures', () => {
  it('declares every shared self-cleanup path a mutation of this router', () => {
    const procedures = userRouter._def.procedures as Record<
      string,
      { _def?: { type?: string } } | undefined
    >;
    const problems: string[] = [];

    for (const entry of SELF_CLEANUP_PROCEDURES) {
      const name = entry.path.replace(/^user\./, '');
      const procedure = procedures[name];
      if (!procedure) {
        problems.push(`${entry.path} (no procedure)`);
        continue;
      }
      const actualType = procedure._def?.type ?? 'query';
      if (actualType !== entry.type) {
        problems.push(`${entry.path}: ${actualType}, expected ${entry.type}`);
      }
    }

    expect(problems).toEqual([]);
  });
});

describe('user router - auto-top-up payment method cache', () => {
  it('invalidates cached payment method info when removing the payment method', async () => {
    const user = await insertTestUser();
    const caller = await createCallerForRouter(testRouter, user.id);
    const paymentMethodId = `pm_user_remove_${Math.random()}`;
    const client = await getStripeClient();
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      id: paymentMethodId,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);

    try {
      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: user.id,
        stripe_payment_method_id: paymentMethodId,
        amount_cents: 5000,
      });

      await caller.user.getAutoTopUpPaymentMethod();
      retrieveSpy.mockClear();
      await caller.user.getAutoTopUpPaymentMethod();
      expect(retrieveSpy).not.toHaveBeenCalled();

      await caller.user.removeAutoTopUpPaymentMethod();

      await db.insert(auto_top_up_configs).values({
        owned_by_user_id: user.id,
        stripe_payment_method_id: paymentMethodId,
        amount_cents: 5000,
      });
      await caller.user.getAutoTopUpPaymentMethod();

      expect(retrieveSpy).toHaveBeenCalledTimes(1);
      expect(retrieveSpy).toHaveBeenCalledWith(paymentMethodId);
    } finally {
      retrieveSpy.mockRestore();
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
  });
});

describe('user router - credit blocks', () => {
  it('resolves mixed personal hosting deductions in one enrichment read', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 10_000_000,
    });
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization(
      `credit-blocks-${crypto.randomUUID()}`,
      user.id,
      0
    );
    const alphaId = crypto.randomUUID();
    const betaId = crypto.randomUUID();
    const unnamedId = crypto.randomUUID();
    const foreignId = crypto.randomUUID();
    const orgOwnedId = crypto.randomUUID();
    const stripeSubId = `sub_${crypto.randomUUID()}`;
    const deduction = (
      id: string,
      creditCategory: string,
      description: string,
      createdAt: string
    ): typeof credit_transactions.$inferInsert => ({
      id,
      kilo_user_id: user.id,
      amount_microdollars: -1_000_000,
      is_free: false,
      description,
      credit_category: creditCategory,
      created_at: createdAt,
    });
    const directAlphaId = crypto.randomUUID();
    const directAlphaAgainId = crypto.randomUUID();
    const settlementBetaId = crypto.randomUUID();
    const directUnnamedId = crypto.randomUUID();
    const directForeignId = crypto.randomUUID();
    const directOrgOwnedId = crypto.randomUUID();
    try {
      await db.insert(kiloclaw_instances).values([
        {
          id: alphaId,
          user_id: user.id,
          sandbox_id: `alpha-${crypto.randomUUID()}`,
          name: 'Alpha Instance',
          destroyed_at: '2026-06-01T00:00:00.000Z',
        },
        {
          id: betaId,
          user_id: user.id,
          sandbox_id: `beta-${crypto.randomUUID()}`,
          name: 'Beta Instance',
        },
        {
          id: unnamedId,
          user_id: user.id,
          sandbox_id: `unnamed-${crypto.randomUUID()}`,
          name: null,
        },
        {
          id: foreignId,
          user_id: otherUser.id,
          sandbox_id: `foreign-${crypto.randomUUID()}`,
          name: 'Foreign Sentinel',
        },
        {
          id: orgOwnedId,
          user_id: user.id,
          organization_id: organization.id,
          sandbox_id: `org-${crypto.randomUUID()}`,
          name: 'Org Sentinel',
        },
      ]);
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        stripe_subscription_id: stripeSubId,
        instance_id: betaId,
        kiloclaw_price_version: '2026-05-10',
        plan: 'standard',
        status: 'active',
      });
      await db.insert(credit_transactions).values([
        {
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          amount_microdollars: 10_000_000,
          is_free: false,
          description: 'Top-up via stripe',
          created_at: '2026-05-01T10:00:00.000Z',
        },
        deduction(
          directOrgOwnedId,
          `kiloclaw-subscription:${orgOwnedId}:2026-06`,
          'KiloClaw standard enrollment',
          '2026-06-01T10:00:00.000Z'
        ),
        deduction(
          directForeignId,
          `kiloclaw-subscription:${foreignId}:2026-06`,
          'KiloClaw standard enrollment',
          '2026-06-02T10:00:00.000Z'
        ),
        deduction(
          directUnnamedId,
          `kiloclaw-subscription:${unnamedId}:2026-06`,
          'KiloClaw standard enrollment',
          '2026-06-03T10:00:00.000Z'
        ),
        deduction(
          settlementBetaId,
          `kiloclaw-settlement:${stripeSubId}:payment:pi_beta`,
          'KiloClaw standard settlement',
          '2026-06-04T10:00:00.000Z'
        ),
        deduction(
          directAlphaAgainId,
          `kiloclaw-subscription:${alphaId}:2026-07`,
          'KiloClaw standard period deduction',
          '2026-06-05T10:00:00.000Z'
        ),
        deduction(
          directAlphaId,
          `kiloclaw-subscription:${alphaId}:2026-06`,
          'KiloClaw standard enrollment',
          '2026-06-06T10:00:00.000Z'
        ),
      ]);

      const caller = await createCallerForRouter(testRouter, user.id);
      const queries: string[] = [];
      const original = Client.prototype.query as unknown as (
        this: InstanceType<typeof Client>,
        ...args: unknown[]
      ) => unknown;
      const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: InstanceType<typeof Client>,
        ...args: unknown[]
      ) {
        const [config] = args;
        if (typeof config === 'string') queries.push(config);
        else if (config && typeof config === 'object' && 'text' in config) {
          if (typeof config.text === 'string') queries.push(config.text);
        }
        return original.apply(this, args);
      } as unknown as typeof Client.prototype.query);
      let result;
      try {
        result = await caller.user.getCreditBlocks({});
      } finally {
        spy.mockRestore();
      }

      const billingQueries = queries.filter(text =>
        /credit_transactions|kiloclaw_instances|kiloclaw_subscriptions/.test(text)
      );
      expect(billingQueries).toHaveLength(2);
      expect(
        result.deductions.map(({ id, description, kind }) => ({ id, description, kind }))
      ).toEqual([
        {
          id: directAlphaId,
          description: 'KiloClaw Hosting - Standard: Enrollment (Alpha Instance)',
          kind: 'deduction',
        },
        {
          id: directAlphaAgainId,
          description: 'KiloClaw Hosting - Standard: Period deduction (Alpha Instance)',
          kind: 'deduction',
        },
        {
          id: settlementBetaId,
          description: 'KiloClaw Hosting - Standard: Settlement (Beta Instance)',
          kind: 'balance_neutral',
        },
        {
          id: directUnnamedId,
          description: 'KiloClaw Hosting - Standard: Enrollment',
          kind: 'deduction',
        },
        {
          id: directForeignId,
          description: 'KiloClaw Hosting - Standard: Enrollment',
          kind: 'deduction',
        },
        {
          id: directOrgOwnedId,
          description: 'KiloClaw Hosting - Standard: Enrollment',
          kind: 'deduction',
        },
      ]);
      expect(JSON.stringify(result)).not.toContain('Foreign Sentinel');
      expect(JSON.stringify(result)).not.toContain('Org Sentinel');
    } finally {
      await db.delete(credit_transactions).where(eq(credit_transactions.kilo_user_id, user.id));
      await db
        .delete(kiloclaw_subscriptions)
        .where(eq(kiloclaw_subscriptions.stripe_subscription_id, stripeSubId));
      await db
        .delete(kiloclaw_instances)
        .where(inArray(kiloclaw_instances.id, [alphaId, betaId, unnamedId, foreignId, orgOwnedId]));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organization.id));
      await db.delete(organizations).where(eq(organizations.id, organization.id));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, [user.id, otherUser.id]));
    }
  });
});

describe('user router - organization-scoped account linking', () => {
  function bearerCaller(
    user: User,
    extra: {
      signedOrganizationId?: string;
      utsInteractiveSso?: { amr: readonly string[] | undefined };
    }
  ) {
    return createCallerFactory(userRouter)({
      user,
      credential: 'uts_session',
      browserSessionFamily: 'uts' as const,
      authViaToken: false,
      headersList: new Headers(),
      userBearerFamily: 'uts' as const,
      ...extra,
    });
  }

  async function linkableOrganization(ownerId: string) {
    return createTestOrganization(`link-${crypto.randomUUID()}`, ownerId, 0);
  }

  const linkInput = (organizationId: string) => ({
    provider: 'openai' as const,
    organizationId,
    openAiIntent: 'connect' as const,
    code: 'synthetic-code',
    challengeId: crypto.randomUUID(),
  });

  it('refuses an organization the credential does not sign before any link starts', async () => {
    const user = await insertTestUser();
    const signed = await linkableOrganization(user.id);
    const other = await linkableOrganization(user.id);
    const caller = bearerCaller(user, { signedOrganizationId: signed.id });

    await expect(caller.linkAuthProvider(linkInput(other.id))).rejects.toThrow(
      'Organization does not match the credential'
    );
  });

  it('refuses an SSO-required organization before any link starts', async () => {
    const user = await insertTestUser();
    const organization = await linkableOrganization(user.id);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `link-sso-${crypto.randomUUID()}.example.test`,
    });
    try {
      const caller = bearerCaller(user, { utsInteractiveSso: { amr: undefined } });

      await expect(caller.linkAuthProvider(linkInput(organization.id))).rejects.toThrow(
        'This organization requires SSO sign-in'
      );
    } finally {
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, organization.id));
    }
  });

  it('refuses a tenant-bound credential on signOutBrowserSessions before touching UTS or pepper', async () => {
    const user = await insertTestUser({ web_session_pepper: 'pepper-stays-intact' });
    const signed = await linkableOrganization(user.id);
    const caller = bearerCaller(user, { signedOrganizationId: signed.id });
    jest.mocked(endUtsBrowserSessionsOf).mockClear();

    await expect(caller.signOutBrowserSessions()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
    const row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
      columns: { web_session_pepper: true },
    });
    expect(row?.web_session_pepper).toBe('pepper-stays-intact');
  });

  it('refuses a tenant-bound credential on resetAPIKey, listDeviceSessions, and revokeDeviceSessionById', async () => {
    const user = await insertTestUser({
      api_token_pepper: 'api-pepper-stays',
      web_session_pepper: 'web-pepper-stays',
    });
    const signed = await linkableOrganization(user.id);
    const [deviceSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'Kilo-CLI/1.0' })
      .returning({ id: device_sessions.id });
    const sessionId = deviceSession.id;
    const caller = bearerCaller(user, { signedOrganizationId: signed.id });

    await expect(caller.resetAPIKey()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(caller.listDeviceSessions()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(caller.revokeDeviceSessionById({ sessionId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });

    const row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
      columns: { api_token_pepper: true, web_session_pepper: true },
    });
    expect(row).toEqual({
      api_token_pepper: 'api-pepper-stays',
      web_session_pepper: 'web-pepper-stays',
    });
    const [device] = await db
      .select({ revoked_at: device_sessions.revoked_at })
      .from(device_sessions)
      .where(eq(device_sessions.id, sessionId));
    expect(device?.revoked_at).toBeNull();
  });
});

function makeValidAvatarPngBase64(width = 64, height = 64): string {
  const makeChunk = (type: string, data: Buffer) => {
    const chunk = Buffer.alloc(12 + data.length);
    chunk.writeUInt32BE(data.length, 0);
    chunk.write(type, 4, 'ascii');
    data.copy(chunk, 8);
    return chunk;
  };
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdrData),
    makeChunk('IDAT', Buffer.from([0x78, 0x9c])),
    makeChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

describe('user router - self-serve avatars', () => {
  beforeEach(() => {
    jest.mocked(isAvatarUploadRateLimited).mockResolvedValue(false);
  });

  it('uploads, replaces, and removes a custom avatar while keeping avatar_edited_at set', async () => {
    const user = await insertTestUser({
      google_user_image_url: 'https://lh3.googleusercontent.com/initial-avatar',
    });
    const caller = await createCallerForRouter(testRouter, user.id);

    const first = await caller.user.uploadAvatar({ data_base64: makeValidAvatarPngBase64(64, 64) });
    const firstId = extractManagedAvatarId(first.image_url);
    expect(firstId).not.toBeNull();

    const rowsAfterFirst = await db
      .select({ id: user_avatars.id, content_type: user_avatars.content_type })
      .from(user_avatars)
      .where(eq(user_avatars.user_id, user.id));
    expect(rowsAfterFirst).toEqual([{ id: firstId, content_type: 'image/png' }]);

    const second = await caller.user.uploadAvatar({
      data_base64: makeValidAvatarPngBase64(128, 128),
    });
    const secondId = extractManagedAvatarId(second.image_url);
    expect(secondId).not.toBeNull();
    expect(secondId).not.toBe(firstId);

    const rowsAfterSecond = await db
      .select({ id: user_avatars.id })
      .from(user_avatars)
      .where(eq(user_avatars.user_id, user.id));
    expect(rowsAfterSecond).toEqual([{ id: secondId }]);

    const removed = await caller.user.removeAvatar();
    expect(removed).toEqual({ success: true, image_url: null });

    const rowsAfterRemove = await db
      .select({ id: user_avatars.id })
      .from(user_avatars)
      .where(eq(user_avatars.user_id, user.id));
    expect(rowsAfterRemove).toEqual([]);

    const [updatedUser] = await db
      .select({
        google_user_image_url: kilocode_users.google_user_image_url,
        avatar_edited_at: kilocode_users.avatar_edited_at,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(updatedUser?.google_user_image_url).toBe('');
    expect(updatedUser?.avatar_edited_at).not.toBeNull();
  });

  it('rejects invalid payloads with BAD_REQUEST and rate-limited uploads with TOO_MANY_REQUESTS', async () => {
    const user = await insertTestUser();
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(
      caller.user.uploadAvatar({ data_base64: Buffer.from('<svg/>').toString('base64') })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    jest.mocked(isAvatarUploadRateLimited).mockResolvedValueOnce(true);
    await expect(
      caller.user.uploadAvatar({ data_base64: makeValidAvatarPngBase64() })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('rejects uploadAvatar and removeAvatar for blocked accounts with FORBIDDEN', async () => {
    const user = await insertTestUser();
    const caller = await createCallerForRouter(testRouter, user.id);

    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, user.id));

    await expect(
      caller.user.uploadAvatar({ data_base64: makeValidAvatarPngBase64() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.user.removeAvatar()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('user.toggleAutoTopUp attempt lock preservation', () => {
  it('preserves an active in-flight attempt_started_at lock when re-enabling personal auto-top-up', async () => {
    const user = await insertTestUser({ auto_top_up_enabled: false });
    const inFlightStartedAt = new Date().toISOString();
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      owned_by_organization_id: null,
      stripe_payment_method_id: 'pm_personal_in_flight_lock',
      amount_cents: 5000,
      disabled_reason: 'card_declined',
      attempt_started_at: inFlightStartedAt,
    });

    try {
      const caller = await createCallerForRouter(testRouter, user.id);
      const result = await caller.user.toggleAutoTopUp({ currentEnabled: false });
      expect(result).toEqual({ enabled: true });

      const [updatedUser] = await db
        .select({ auto_top_up_enabled: kilocode_users.auto_top_up_enabled })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(updatedUser?.auto_top_up_enabled).toBe(true);

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.disabled_reason).toBeNull();
      expect(config?.attempt_started_at).not.toBeNull();
      expect(new Date(config!.attempt_started_at!).getTime()).toBe(
        new Date(inFlightStartedAt).getTime()
      );
    } finally {
      await db.delete(auto_top_up_configs).where(eq(auto_top_up_configs.owned_by_user_id, user.id));
    }
  });

  it('clears an expired attempt_started_at lock when re-enabling personal auto-top-up', async () => {
    const user = await insertTestUser({ auto_top_up_enabled: false });
    const expiredStartedAt = new Date(
      Date.now() - (AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS + 60) * 1000
    ).toISOString();
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      owned_by_organization_id: null,
      stripe_payment_method_id: 'pm_personal_expired_lock',
      amount_cents: 5000,
      attempt_started_at: expiredStartedAt,
    });

    try {
      const caller = await createCallerForRouter(testRouter, user.id);
      const result = await caller.user.toggleAutoTopUp({ currentEnabled: false });
      expect(result).toEqual({ enabled: true });

      const config = await db.query.auto_top_up_configs.findFirst({
        where: eq(auto_top_up_configs.owned_by_user_id, user.id),
      });
      expect(config?.attempt_started_at).toBeNull();
    } finally {
      await db.delete(auto_top_up_configs).where(eq(auto_top_up_configs.owned_by_user_id, user.id));
    }
  });
});

describe('user.changeAutoTopUpPaymentMethod amount validation', () => {
  const mockCreateCheckout = jest.mocked(createAutoTopUpSetupCheckoutSession);
  const mockAssertChargeAllowed = jest.mocked(assertChargeAllowed);
  const mockReportChargeAttempted = jest.mocked(reportChargeAttempted);
  let autoTopUpUser: User;

  beforeAll(async () => {
    autoTopUpUser = await insertTestUser({
      google_user_email: `auto-topup-amount-${Date.now()}@example.com`,
      google_user_name: 'Auto Top Up Amount',
      stripe_customer_id: `cus_auto_topup_amount_${Date.now()}`,
    });
  });

  beforeEach(() => {
    mockCreateCheckout.mockReset();
    mockCreateCheckout.mockResolvedValue('https://checkout.stripe.com/test-session');
    mockAssertChargeAllowed.mockReset();
    mockAssertChargeAllowed.mockResolvedValue(undefined);
    mockReportChargeAttempted.mockReset();
    mockReportChargeAttempted.mockResolvedValue(undefined);
  });

  it.each([2000, 5000, 10000] as const)(
    'creates checkout with valid amountCents %i',
    async amountCents => {
      const caller = await createCallerForRouter(testRouter, autoTopUpUser.id);
      const result = await caller.user.changeAutoTopUpPaymentMethod({ amountCents });

      expect(result).toEqual({ redirectUrl: 'https://checkout.stripe.com/test-session' });
      expect(mockAssertChargeAllowed).toHaveBeenCalledTimes(1);
      expect(mockReportChargeAttempted).toHaveBeenCalledWith(
        expect.objectContaining({
          flow: 'auto_topup',
          userId: autoTopUpUser.id,
          amountCents,
        })
      );
      expect(mockCreateCheckout).toHaveBeenCalledWith(
        autoTopUpUser.id,
        autoTopUpUser.stripe_customer_id,
        amountCents
      );
    }
  );

  it('uses the default amount when input is omitted', async () => {
    const caller = await createCallerForRouter(testRouter, autoTopUpUser.id);
    const result = await caller.user.changeAutoTopUpPaymentMethod(undefined);

    expect(result).toEqual({ redirectUrl: 'https://checkout.stripe.com/test-session' });
    expect(mockReportChargeAttempted).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS })
    );
    expect(mockCreateCheckout).toHaveBeenCalledWith(
      autoTopUpUser.id,
      autoTopUpUser.stripe_customer_id,
      DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS
    );
  });

  it('uses the default amount when amountCents is omitted from input', async () => {
    const caller = await createCallerForRouter(testRouter, autoTopUpUser.id);
    const result = await caller.user.changeAutoTopUpPaymentMethod({});

    expect(result).toEqual({ redirectUrl: 'https://checkout.stripe.com/test-session' });
    expect(mockReportChargeAttempted).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS })
    );
    expect(mockCreateCheckout).toHaveBeenCalledWith(
      autoTopUpUser.id,
      autoTopUpUser.stripe_customer_id,
      DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS
    );
  });

  it.each([0, -5000, 1500, 5000.5, 99999999])(
    'rejects invalid amountCents %p before charge checks or checkout',
    async amountCents => {
      const caller = await createCallerForRouter(testRouter, autoTopUpUser.id);
      await expect(
        caller.user.changeAutoTopUpPaymentMethod({
          // @ts-expect-error testing runtime validation with an invalid amountCents value
          amountCents,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(mockAssertChargeAllowed).not.toHaveBeenCalled();
      expect(mockReportChargeAttempted).not.toHaveBeenCalled();
      expect(mockCreateCheckout).not.toHaveBeenCalled();
    }
  );
});
