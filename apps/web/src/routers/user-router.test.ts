import '@/tests/setup/mock-device-session-realtime';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createSessionCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { userRouter } from './user-router';
import { adminRouter } from './admin-router';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  agent_configs,
  app_shell_handoff_tokens,
  credit_transactions,
  device_refresh_tokens,
  device_sessions,
  kiloclaw_instances,
  kilocode_users,
  organization_memberships,
  organizations,
  passkey_credentials,
  session_step_up_proofs,
  user_notification_preferences,
  user_push_tokens,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { endUtsBrowserSessionsOf } from '@/lib/auth/uts-sign-out-everywhere';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { insertNoticeRecipient, securityPushesSentBy } from './user-router-test-helpers';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type { User } from '@kilocode/db/schema';
import {
  sendApiKeyResetEmail,
  sendBrowserSessionsRevokedEmail,
} from '@kilocode/web-shared/lib/email';
import { consumeAppShellHandoff, createAppShellHandoff } from '@/lib/app-shell/handoff-token';
import { dispatchAccountSecurityPush } from '@kilocode/web-shared/lib/notifications-worker-client';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as FindUserByIdModule from '@kilocode/web-shared/lib/user/find-user-by-id';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import type * as OrganizationsModule from '@kilocode/web-shared/lib/organizations/organizations';

const testRouter = createTRPCRouter({ user: userRouter, admin: adminRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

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

const mockDispatchSecurityPush = jest.mocked(dispatchAccountSecurityPush);
const mockSendApiKeyReset = jest.mocked(sendApiKeyResetEmail);
const mockSendBrowserSessionsRevoked = jest.mocked(sendBrowserSessionsRevokedEmail);
const mockFindUserById = jest.mocked(findUserById);

/** The security-notice pushes sent since the last clear, as (recipient, event, origin). */
function securityPushes() {
  return securityPushesSentBy(mockDispatchSecurityPush);
}

const AVAILABLE_CAPABILITY = { available: true, unavailableReasonCode: null };
const UNAVAILABLE_BALANCE_ALERTS = {
  available: false,
  unavailableReasonCode: 'organizationRequired',
};
const UNAVAILABLE_SECURITY_FINDINGS = {
  available: false,
  unavailableReasonCode: 'securityAgentRequired',
};
const UNAVAILABLE_KILOCLAW_ACTIVITY = {
  available: false,
  unavailableReasonCode: 'kiloclawInstanceRequired',
};

/** Capabilities for a user with no org, no Security config, and no KiloClaw instance. */
const NO_GATES_CAPABILITIES = {
  chatMessages: AVAILABLE_CAPABILITY,
  agentAttention: AVAILABLE_CAPABILITY,
  agentUpdates: AVAILABLE_CAPABILITY,
  sessionStatus: AVAILABLE_CAPABILITY,
  kiloclawActivity: UNAVAILABLE_KILOCLAW_ACTIVITY,
  balanceAlerts: UNAVAILABLE_BALANCE_ALERTS,
  spendAlerts: AVAILABLE_CAPABILITY,
  securityFindings: UNAVAILABLE_SECURITY_FINDINGS,
};

let testUser: User;
let surveyTestUser: User;
let skipTestUser: User;

describe('user router - getMe', () => {
  it('getMe returns isAdmin: true for an admin user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.user.getMe()).resolves.toEqual({
      success: true,
      id: admin.id,
      email: admin.google_user_email,
      isAdmin: true,
    });
  });

  it('getMe returns isAdmin: false for a non-admin user', async () => {
    const user = await insertTestUser();
    const caller = await createCallerForUser(user.id);

    await expect(caller.user.getMe()).resolves.toEqual({
      success: true,
      id: user.id,
      email: user.google_user_email,
      isAdmin: false,
    });
  });
});

describe('user router - updateProfile', () => {
  beforeAll(async () => {
    testUser = await insertTestUser({
      google_user_email: 'update-profile-test@example.com',
      google_user_name: 'Profile Test User',
    });
  });

  afterEach(async () => {
    // Reset profile URLs between tests
    await db
      .update(kilocode_users)
      .set({ linkedin_url: null, github_url: null })
      .where(eq(kilocode_users.id, testUser.id));
  });

  it('updates linkedin_url only', async () => {
    const caller = await createCallerForUser(testUser.id);
    const result = await caller.user.updateProfile({
      linkedin_url: 'https://linkedin.com/in/testuser',
    });

    expect(result).toEqual({
      success: true,
      display_name: testUser.google_user_name,
      linkedin_url: 'https://linkedin.com/in/testuser',
      github_url: null,
    });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, testUser.id),
    });
    expect(updated?.linkedin_url).toBe('https://linkedin.com/in/testuser');
    expect(updated?.github_url).toBeNull();
  });

  it('updates github_url only', async () => {
    const caller = await createCallerForUser(testUser.id);
    const result = await caller.user.updateProfile({
      github_url: 'https://github.com/testuser',
    });

    expect(result).toEqual({
      success: true,
      display_name: testUser.google_user_name,
      linkedin_url: null,
      github_url: 'https://github.com/testuser',
    });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, testUser.id),
    });
    expect(updated?.github_url).toBe('https://github.com/testuser');
    expect(updated?.linkedin_url).toBeNull();
  });

  it('updates both fields at once', async () => {
    const caller = await createCallerForUser(testUser.id);
    const result = await caller.user.updateProfile({
      linkedin_url: 'https://linkedin.com/in/testuser',
      github_url: 'https://github.com/testuser',
    });

    expect(result).toEqual({
      success: true,
      display_name: testUser.google_user_name,
      linkedin_url: 'https://linkedin.com/in/testuser',
      github_url: 'https://github.com/testuser',
    });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, testUser.id),
    });
    expect(updated?.linkedin_url).toBe('https://linkedin.com/in/testuser');
    expect(updated?.github_url).toBe('https://github.com/testuser');
  });

  it('clears a URL by passing null', async () => {
    // First set a value
    await db
      .update(kilocode_users)
      .set({ linkedin_url: 'https://linkedin.com/in/testuser' })
      .where(eq(kilocode_users.id, testUser.id));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.user.updateProfile({
      linkedin_url: null,
    });

    expect(result).toEqual({
      success: true,
      display_name: testUser.google_user_name,
      linkedin_url: null,
      github_url: null,
    });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, testUser.id),
    });
    expect(updated?.linkedin_url).toBeNull();
  });

  it('rejects invalid URLs', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.user.updateProfile({
        linkedin_url: 'not-a-url',
      })
    ).rejects.toThrow();

    await expect(
      caller.user.updateProfile({
        github_url: 'just some text',
      })
    ).rejects.toThrow();
  });

  it('rejects javascript: protocol URLs', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.user.updateProfile({
        linkedin_url: 'javascript:alert(1)',
      })
    ).rejects.toThrow();

    await expect(
      caller.user.updateProfile({
        github_url: 'javascript:void(0)',
      })
    ).rejects.toThrow();
  });

  it('returns success with the current fields when no fields are provided', async () => {
    await db
      .update(kilocode_users)
      .set({
        linkedin_url: 'https://linkedin.com/in/current',
        github_url: 'https://github.com/current',
      })
      .where(eq(kilocode_users.id, testUser.id));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.user.updateProfile({});

    expect(result).toEqual({
      success: true,
      display_name: testUser.google_user_name,
      linkedin_url: 'https://linkedin.com/in/current',
      github_url: 'https://github.com/current',
    });
  });

  it('returns the updated display name and preserves untouched fields', async () => {
    await db
      .update(kilocode_users)
      .set({ linkedin_url: 'https://linkedin.com/in/kept' })
      .where(eq(kilocode_users.id, testUser.id));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.user.updateProfile({
      display_name: 'Renamed Profile User',
    });

    expect(result).toEqual({
      success: true,
      display_name: 'Renamed Profile User',
      linkedin_url: 'https://linkedin.com/in/kept',
      github_url: null,
    });

    await db
      .update(kilocode_users)
      .set({ google_user_name: testUser.google_user_name })
      .where(eq(kilocode_users.id, testUser.id));
  });
});

describe('user router - submitCustomerSource', () => {
  beforeAll(async () => {
    surveyTestUser = await insertTestUser({
      google_user_email: 'survey-test@example.com',
      google_user_name: 'Survey Test User',
    });
  });

  afterEach(async () => {
    await db
      .update(kilocode_users)
      .set({ customer_source: null })
      .where(eq(kilocode_users.id, surveyTestUser.id));
  });

  it('saves the customer source to the database', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);
    const result = await caller.user.submitCustomerSource({ source: 'A YouTube video' });

    expect(result).toEqual({ success: true });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, surveyTestUser.id),
    });
    expect(updated?.customer_source).toBe('A YouTube video');
  });

  it('overwrites a previous response', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);

    await caller.user.submitCustomerSource({ source: 'First answer' });
    await caller.user.submitCustomerSource({ source: 'Updated answer' });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, surveyTestUser.id),
    });
    expect(updated?.customer_source).toBe('Updated answer');
  });

  it('rejects empty strings', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);

    await expect(caller.user.submitCustomerSource({ source: '' })).rejects.toThrow();
  });

  it('rejects strings over 1000 characters', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);

    const longString = 'a'.repeat(1001);
    await expect(caller.user.submitCustomerSource({ source: longString })).rejects.toThrow();
  });

  it('accepts a string at the max length of 1000', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);
    const maxString = 'a'.repeat(1000);

    const result = await caller.user.submitCustomerSource({ source: maxString });
    expect(result).toEqual({ success: true });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, surveyTestUser.id),
    });
    expect(updated?.customer_source).toBe(maxString);
  });

  it('accepts a single-character string', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);
    const result = await caller.user.submitCustomerSource({ source: 'X' });

    expect(result).toEqual({ success: true });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, surveyTestUser.id),
    });
    expect(updated?.customer_source).toBe('X');
  });

  it('accepts 1000 chars of content with leading/trailing spaces (validates post-trim)', async () => {
    const caller = await createCallerForUser(surveyTestUser.id);
    const content = 'a'.repeat(1000);
    const result = await caller.user.submitCustomerSource({ source: `  ${content}  ` });

    expect(result).toEqual({ success: true });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, surveyTestUser.id),
    });
    expect(updated?.customer_source).toBe(content);
  });

  describe('whitespace-only input rejection', () => {
    it('rejects spaces-only input', async () => {
      const caller = await createCallerForUser(surveyTestUser.id);

      await expect(caller.user.submitCustomerSource({ source: '   ' })).rejects.toThrow();
    });

    it('rejects tab-only input', async () => {
      const caller = await createCallerForUser(surveyTestUser.id);

      await expect(caller.user.submitCustomerSource({ source: '\t\t' })).rejects.toThrow();
    });

    it('rejects newline-only input', async () => {
      const caller = await createCallerForUser(surveyTestUser.id);

      await expect(caller.user.submitCustomerSource({ source: '\n\n' })).rejects.toThrow();
    });

    it('rejects mixed whitespace input', async () => {
      const caller = await createCallerForUser(surveyTestUser.id);

      await expect(caller.user.submitCustomerSource({ source: ' \t\n ' })).rejects.toThrow();
    });
  });

  describe('whitespace trimming on valid input', () => {
    it('trims leading and trailing whitespace before storing', async () => {
      const caller = await createCallerForUser(surveyTestUser.id);
      const result = await caller.user.submitCustomerSource({ source: '  hello  ' });

      expect(result).toEqual({ success: true });

      const updated = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, surveyTestUser.id),
      });
      expect(updated?.customer_source).toBe('hello');
    });

    it('preserves internal whitespace in stored value', async () => {
      const caller = await createCallerForUser(surveyTestUser.id);
      const result = await caller.user.submitCustomerSource({ source: 'a YouTube video' });

      expect(result).toEqual({ success: true });

      const updated = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, surveyTestUser.id),
      });
      expect(updated?.customer_source).toBe('a YouTube video');
    });
  });
});

describe('user router - skipCustomerSource', () => {
  beforeAll(async () => {
    skipTestUser = await insertTestUser({
      google_user_email: 'skip-survey-test@example.com',
      google_user_name: 'Skip Survey Test User',
    });
  });

  afterEach(async () => {
    await db
      .update(kilocode_users)
      .set({ customer_source: null })
      .where(eq(kilocode_users.id, skipTestUser.id));
  });

  it('skipCustomerSource mutation exists and returns success', async () => {
    const caller = await createCallerForUser(skipTestUser.id);
    const result = await caller.user.skipCustomerSource();

    expect(result).toEqual({ success: true });
  });

  it('sets customer_source to empty string after skipping', async () => {
    const caller = await createCallerForUser(skipTestUser.id);
    await caller.user.skipCustomerSource();

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, skipTestUser.id),
    });
    expect(updated?.customer_source).toBe('');
  });

  it('is idempotent - calling skipCustomerSource twice still returns success', async () => {
    const caller = await createCallerForUser(skipTestUser.id);

    const result1 = await caller.user.skipCustomerSource();
    expect(result1).toEqual({ success: true });

    const result2 = await caller.user.skipCustomerSource();
    expect(result2).toEqual({ success: true });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, skipTestUser.id),
    });
    expect(updated?.customer_source).toBe('');
  });

  it('does NOT overwrite a real answer when skipCustomerSource is called after submitCustomerSource', async () => {
    const caller = await createCallerForUser(skipTestUser.id);

    await caller.user.submitCustomerSource({ source: 'Found it on Hacker News' });
    await caller.user.skipCustomerSource();

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, skipTestUser.id),
    });
    expect(updated?.customer_source).toBe('Found it on Hacker News');
  });

  it('allows a real answer to overwrite a previous skip', async () => {
    const caller = await createCallerForUser(skipTestUser.id);
    await caller.user.skipCustomerSource();
    await caller.user.submitCustomerSource({ source: 'Changed my mind — Reddit' });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, skipTestUser.id),
    });
    expect(updated?.customer_source).toBe('Changed my mind — Reddit');
  });
});

describe('session and API token reset mutations', () => {
  async function findRequiredUser(userId: string): Promise<User> {
    const user = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, userId),
    });
    if (!user) throw new Error(`Expected test user to exist: ${userId}`);
    return user;
  }

  beforeEach(() => {
    mockDispatchSecurityPush.mockClear();
    mockSendApiKeyReset.mockClear();
    mockSendBrowserSessionsRevoked.mockClear();
  });

  it('resets the current user API key and signs out browser and device sessions', async () => {
    const user = await insertNoticeRecipient({
      api_token_pepper: 'api-pepper-before',
      web_session_pepper: 'web-session-pepper-before',
    });
    const [deviceSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'Kilo-Code/1.5.0 (ios)' })
      .returning({ id: device_sessions.id });
    await db.insert(device_refresh_tokens).values({
      token_hash: crypto.randomUUID(),
      device_session_id: deviceSession.id,
      expires_at: '2099-01-01 00:00:00+00',
    });
    await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/github-app',
      utsSessionId: 'uts-session-1',
    });
    const caller = await createCallerForUser(user.id);

    await caller.user.resetAPIKey();

    const updated = await findRequiredUser(user.id);
    expect(updated.api_token_pepper).toEqual(expect.any(String));
    expect(updated.api_token_pepper).not.toBe('api-pepper-before');
    expect(updated.web_session_pepper).toEqual(expect.any(String));
    expect(updated.web_session_pepper).not.toBe('web-session-pepper-before');

    const revokedSession = await db.query.device_sessions.findFirst({
      where: eq(device_sessions.id, deviceSession.id),
    });
    expect(revokedSession?.revoked_at).not.toBeNull();
    expect(revokedSession?.revoked_reason).toBe('api_key_reset');

    const refreshTokens = await db
      .select({ token_hash: device_refresh_tokens.token_hash })
      .from(device_refresh_tokens)
      .where(eq(device_refresh_tokens.device_session_id, deviceSession.id));
    expect(refreshTokens).toEqual([]);

    const handoffTokens = await db
      .select({ id: app_shell_handoff_tokens.id })
      .from(app_shell_handoff_tokens)
      .where(eq(app_shell_handoff_tokens.kilo_user_id, user.id));
    expect(handoffTokens).toEqual([]);

    // One notice to the owner, describing the owner's own request.
    expect(securityPushes()).toEqual([
      {
        recipientUserId: user.id,
        event: 'api_key_reset',
        origin: { actor: 'owner', device: null, location: null },
      },
    ]);
    expect(mockSendApiKeyReset).toHaveBeenCalledWith(
      user.google_user_email,
      expect.objectContaining({ actor: 'owner' })
    );
  });

  it('signs out current user browser sessions without resetting the API key', async () => {
    const user = await insertNoticeRecipient({
      api_token_pepper: 'api-pepper-before',
      web_session_pepper: 'web-session-pepper-before',
    });
    const handoff = await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/github-app',
      utsSessionId: 'uts-session-1',
    });
    const caller = await createCallerForUser(user.id);

    await caller.user.signOutBrowserSessions();

    const updated = await findRequiredUser(user.id);
    expect(updated.web_session_pepper).toEqual(expect.any(String));
    expect(updated.web_session_pepper).not.toBe('web-session-pepper-before');
    expect(updated.api_token_pepper).toBe('api-pepper-before');
    // A hand-off minted before the sign-out cannot open a shell after it.
    await expect(
      consumeAppShellHandoff(handoff, async () => ({ userId: user.id, sessionId: 'uts-session-1' }))
    ).resolves.toBeNull();
    expect(securityPushes()).toEqual([
      {
        recipientUserId: user.id,
        event: 'browser_sessions_revoked',
        origin: { actor: 'owner', device: null, location: null },
      },
    ]);
  });

  it('keys each mobile browser sign-out by the pepper that sign-out ended', async () => {
    jest.mocked(endUtsBrowserSessionsOf).mockClear();
    const user = await insertNoticeRecipient();
    const first = await createCallerForUser(user.id);
    await first.user.signOutBrowserSessions();
    const second = await createCallerForUser(user.id);
    await second.user.signOutBrowserSessions();

    const endedSessions = jest.mocked(endUtsBrowserSessionsOf).mock.calls.map(call => call[2]);
    expect(endedSessions).toHaveLength(2);
    // A later sign-out must end its own batch instead of replaying the one an earlier sign-out
    // already ended.
    expect(endedSessions[0]).not.toBe(endedSessions[1]);
  });

  it('keys a mobile sign-out by the primary pepper even when its caller holds a lagging replica value', async () => {
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const user = await insertNoticeRecipient({ web_session_pepper: 'pepper-before-sign-out' });
    const first = await createCallerForUser(user.id);
    // This request's user row was read before the rotation, like a replica that has not caught up.
    const lagging = await createCallerForUser(user.id);

    await first.user.signOutBrowserSessions();
    const rotated = await findRequiredUser(user.id);
    expect(rotated.web_session_pepper).not.toBe('pepper-before-sign-out');

    await lagging.user.signOutBrowserSessions();
    expect(endSessions.mock.calls.map(call => call[2])).toEqual([
      'mobile:pepper:pepper-before-sign-out',
      `mobile:pepper:${rotated.web_session_pepper}`,
    ]);

    // An unconfirmed end leaves the pepper untouched, so its retry repeats the exact same batch
    // instead of replaying the one an earlier sign-out already ended.
    const pepper = (await findRequiredUser(user.id)).web_session_pepper ?? '';
    endSessions.mockResolvedValueOnce(false);
    await expect(lagging.user.signOutBrowserSessions()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect((await findRequiredUser(user.id)).web_session_pepper).toBe(pepper);

    await lagging.user.signOutBrowserSessions();
    const endedSessions = endSessions.mock.calls.map(call => call[2]);
    expect(endedSessions).toHaveLength(4);
    expect(endedSessions[3]).toBe(`mobile:pepper:${pepper}`);
    expect(endedSessions[2]).toBe(endedSessions[3]);
  });

  it('reuses one attempt id for a retry and gives a separate confirmation its own batch', async () => {
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const user = await insertNoticeRecipient({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createCallerForUser(user.id);
    const attemptA = '00000000-0000-4000-8000-00000000000a';
    const attemptB = '00000000-0000-4000-8000-00000000000b';

    // Two confirmations fail to publish while the pepper stays unchanged.
    endSessions.mockResolvedValueOnce(false);
    await expect(caller.user.signOutBrowserSessions({ attemptId: attemptA })).rejects.toMatchObject(
      { code: 'SERVICE_UNAVAILABLE' }
    );
    endSessions.mockResolvedValueOnce(false);
    await expect(caller.user.signOutBrowserSessions({ attemptId: attemptB })).rejects.toMatchObject(
      { code: 'SERVICE_UNAVAILABLE' }
    );
    expect((await findRequiredUser(user.id)).web_session_pepper).toBe('pepper-before-sign-out');

    // The retry of the first confirmation republishes that exact batch; the second confirmation
    // named its own, so a session that appeared between the two is not replayed away.
    await caller.user.signOutBrowserSessions({ attemptId: attemptA });
    const endedSessions = endSessions.mock.calls.map(call => call[2]);
    expect(endedSessions).toEqual([
      `mobile:attempt:${attemptA}`,
      `mobile:attempt:${attemptB}`,
      `mobile:attempt:${attemptA}`,
    ]);
    expect(endedSessions[2]).toBe(endedSessions[0]);
    expect(endedSessions[1]).not.toBe(endedSessions[0]);
  });

  it('replays an attempt id without rotating the pepper again or sending a second notice', async () => {
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const user = await insertNoticeRecipient({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createCallerForUser(user.id);
    const attemptA = '00000000-0000-4000-8000-00000000000a';
    const attemptB = '00000000-0000-4000-8000-00000000000b';

    await caller.user.signOutBrowserSessions({ attemptId: attemptA });
    const rotated = await findRequiredUser(user.id);
    expect(rotated.web_session_pepper).not.toBe('pepper-before-sign-out');
    expect(securityPushes()).toHaveLength(1);

    // The response was lost, so the app retries the same confirmation: the durable Web receipt
    // short-circuits before calling UTS (even if UTS is unavailable), keeps the pepper, and sends
    // no second notice.
    endSessions.mockResolvedValue(false);
    await caller.user.signOutBrowserSessions({ attemptId: attemptA });
    expect(endSessions).toHaveBeenCalledTimes(1);
    expect((await findRequiredUser(user.id)).web_session_pepper).toBe(rotated.web_session_pepper);
    expect(mockSendBrowserSessionsRevoked).toHaveBeenCalledTimes(1);
    expect(securityPushes()).toHaveLength(1);

    // A second, independent confirmation calls UTS, rotates, and notices again.
    endSessions.mockResolvedValue(true);
    await caller.user.signOutBrowserSessions({ attemptId: attemptB });
    expect(endSessions).toHaveBeenCalledTimes(2);
    expect((await findRequiredUser(user.id)).web_session_pepper).not.toBe(
      rotated.web_session_pepper
    );
    expect(mockSendBrowserSessionsRevoked).toHaveBeenCalledTimes(2);
    expect(securityPushes()).toHaveLength(2);
  });

  it('leaves a session created after a later attempt alive when an earlier attempt retries', async () => {
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const user = await insertNoticeRecipient({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createCallerForUser(user.id);
    const attemptA = '00000000-0000-4000-8000-00000000000a';
    const attemptB = '00000000-0000-4000-8000-00000000000b';

    await caller.user.signOutBrowserSessions({ attemptId: attemptA });
    await caller.user.signOutBrowserSessions({ attemptId: attemptB });
    const pepperAfterB = (await findRequiredUser(user.id)).web_session_pepper;
    expect(pepperAfterB).not.toBe('pepper-before-sign-out');
    expect(securityPushes()).toHaveLength(2);

    // A fresh sign-in after B owns a new step-up proof bound to the pepper B installed.
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: user.id,
        credential_id: `attempt-retry-${crypto.randomUUID()}`,
        public_key: 'unused',
      })
      .returning({ id: passkey_credentials.id });
    if (!credential) throw new Error('Failed to insert test passkey credential');
    const [proof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('attempt-retry-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credential.id,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      .returning({ id: session_step_up_proofs.id });
    if (!proof) throw new Error('Failed to insert test step-up proof');

    // A's response was lost; the delayed retry must not rotate B's pepper, revoke the new proof,
    // or send the owner a third notice.
    await caller.user.signOutBrowserSessions({ attemptId: attemptA });
    expect((await findRequiredUser(user.id)).web_session_pepper).toBe(pepperAfterB);
    const [storedProof] = await db
      .select({ revokedAt: session_step_up_proofs.revoked_at })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof.id));
    expect(storedProof?.revokedAt).toBeNull();
    expect(mockSendBrowserSessionsRevoked).toHaveBeenCalledTimes(2);
    expect(securityPushes()).toHaveLength(2);
  });

  it('keeps the pepper when UTS does not confirm the mobile browser sign-out', async () => {
    const user = await insertNoticeRecipient({ web_session_pepper: 'web-session-pepper-before' });
    const caller = await createCallerForUser(user.id);
    jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

    await expect(caller.user.signOutBrowserSessions()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });

    // UTS never confirmed the end, so the local pepper stays as it was for the retry.
    const updated = await findRequiredUser(user.id);
    expect(updated.web_session_pepper).toBe('web-session-pepper-before');
    expect(mockSendBrowserSessionsRevoked).not.toHaveBeenCalled();
  });

  it('lets admins reset a user API key without signing out browser sessions', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertNoticeRecipient({
      api_token_pepper: 'api-pepper-before',
      web_session_pepper: 'web-session-pepper-before',
    });
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.users.resetAPIKey({ userId: target.id });

    const updated = await findRequiredUser(target.id);
    expect(updated.api_token_pepper).toEqual(expect.any(String));
    expect(updated.api_token_pepper).not.toBe('api-pepper-before');
    expect(updated.web_session_pepper).toBe('web-session-pepper-before');

    // Exactly one notice, to the account owner, naming Kilo support and the
    // time only: nothing about the admin's request.
    expect(securityPushes()).toEqual([
      { recipientUserId: target.id, event: 'api_key_reset', origin: { actor: 'support' } },
    ]);
    expect(mockSendApiKeyReset).toHaveBeenCalledTimes(1);
    expect(mockSendApiKeyReset).toHaveBeenCalledWith(target.google_user_email, {
      actor: 'support',
      occurredAt: expect.any(Date),
    });
  });

  it('sends no notice when the admin resets the API key of a user that does not exist', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.users.resetAPIKey({ userId: `missing-${crypto.randomUUID()}` });

    expect(securityPushes()).toEqual([]);
    expect(mockSendApiKeyReset).not.toHaveBeenCalled();
  });

  it('lets admins sign out user browser sessions without resetting the API key', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertNoticeRecipient({
      api_token_pepper: 'api-pepper-before',
      web_session_pepper: 'web-session-pepper-before',
    });
    const handoff = await createAppShellHandoff({
      userId: target.id,
      targetPath: '/app-shell/connected-accounts',
      utsSessionId: 'uts-session-1',
    });
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.users.signOutBrowserSessions({ userId: target.id });

    const updated = await findRequiredUser(target.id);
    expect(updated.web_session_pepper).toEqual(expect.any(String));
    expect(updated.web_session_pepper).not.toBe('web-session-pepper-before');
    expect(updated.api_token_pepper).toBe('api-pepper-before');
    await expect(
      consumeAppShellHandoff(handoff, async () => ({
        userId: target.id,
        sessionId: 'uts-session-1',
      }))
    ).resolves.toBeNull();
    expect(securityPushes()).toEqual([
      {
        recipientUserId: target.id,
        event: 'browser_sessions_revoked',
        origin: { actor: 'support' },
      },
    ]);
    expect(mockSendBrowserSessionsRevoked).toHaveBeenCalledWith(target.google_user_email, {
      actor: 'support',
      occurredAt: expect.any(Date),
    });
  });

  it('sends one notice per admin API token reset, even two in a row from one session', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertNoticeRecipient();
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.users.resetAPIKey({ userId: target.id });
    await caller.admin.users.resetAPIKey({ userId: target.id });

    expect(mockSendApiKeyReset).toHaveBeenCalledTimes(2);
    expect(securityPushes()).toEqual([
      { recipientUserId: target.id, event: 'api_key_reset', origin: { actor: 'support' } },
      { recipientUserId: target.id, event: 'api_key_reset', origin: { actor: 'support' } },
    ]);
  });

  it('sends one notice per browser sign-out, even two in a row from one session', async () => {
    const user = await insertNoticeRecipient();
    const caller = await createCallerForUser(user.id);

    await caller.user.signOutBrowserSessions();
    await caller.user.signOutBrowserSessions();

    expect(mockSendBrowserSessionsRevoked).toHaveBeenCalledTimes(2);
    expect(securityPushes()).toHaveLength(2);
  });

  it('keeps an admin browser sign-out successful, noticed and audited when a lookup of the user would fail', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertNoticeRecipient();
    const caller = await createSessionCallerForUser(admin.id);
    const actual = jest.requireActual<typeof FindUserByIdModule>(
      '@kilocode/web-shared/lib/user/find-user-by-id'
    );
    mockFindUserById.mockImplementation(async (userId, fromDb) => {
      if (userId === target.id) throw new Error('lookup failed');
      return actual.findUserById(userId, fromDb);
    });

    try {
      await expect(
        caller.admin.users.signOutBrowserSessions({ userId: target.id })
      ).resolves.toEqual({ success: true });
    } finally {
      mockFindUserById.mockImplementation(actual.findUserById);
    }

    const audits = await db
      .select({ action: admin_action_audit_logs.action, target: admin_action_audit_logs.target_id })
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(audits).toEqual([{ action: 'user.browser_sessions.revoke', target: target.id }]);
    expect(securityPushes()).toEqual([
      {
        recipientUserId: target.id,
        event: 'browser_sessions_revoked',
        origin: { actor: 'support' },
      },
    ]);
  });
});

describe('user router - credit purchase history', () => {
  let purchaser: User;
  let otherUser: User;
  const manualPurchaseId = crypto.randomUUID();
  const automaticPurchaseId = crypto.randomUUID();

  const organizationPurchaseId = crypto.randomUUID();
  let purchaseOrganizationId: string;
  beforeAll(async () => {
    purchaser = await insertTestUser({
      total_microdollars_acquired: 35_000_000,
      microdollars_used: 35_000_000,
    });
    otherUser = await insertTestUser();
    const organization = await createTestOrganization('purchase-history-org', purchaser.id, 0);
    purchaseOrganizationId = organization.id;

    await db.insert(credit_transactions).values([
      {
        id: organizationPurchaseId,
        kilo_user_id: purchaser.id,
        organization_id: purchaseOrganizationId,
        amount_microdollars: 50_000_000,
        is_free: false,
        description: 'Organization top-up via stripe',
        stripe_payment_id: `ch_${crypto.randomUUID()}`,
        created_at: '2026-06-24T10:00:00.000Z',
        expiry_date: '2027-06-24T10:00:00.000Z',
      },
      {
        id: manualPurchaseId,
        kilo_user_id: purchaser.id,
        amount_microdollars: 20_000_000,
        is_free: false,
        description: 'Top-up via stripe',
        stripe_payment_id: `ch_${crypto.randomUUID()}`,
        created_at: '2026-06-20T10:00:00.000Z',
        expiry_date: '2027-06-20T10:00:00.000Z',
      },
      {
        id: automaticPurchaseId,
        kilo_user_id: purchaser.id,
        amount_microdollars: 15_000_000,
        is_free: false,
        description: 'Auto top-up via stripe',
        stripe_payment_id: `in_${crypto.randomUUID()}`,
        created_at: '2026-06-21T10:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        kilo_user_id: purchaser.id,
        amount_microdollars: 9_000_000,
        is_free: false,
        description: 'KiloClaw standard settlement',
        stripe_payment_id: `in_${crypto.randomUUID()}`,
        created_at: '2026-06-22T10:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        kilo_user_id: purchaser.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        description: 'Promotional credits',
        created_at: '2026-06-23T10:00:00.000Z',
      },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.kilo_user_id, [purchaser.id, otherUser.id]));
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, purchaseOrganizationId));
    await db.delete(organizations).where(eq(organizations.id, purchaseOrganizationId));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [purchaser.id, otherUser.id]));
  });

  it('returns spent personal top-ups without subscription deposits or free grants', async () => {
    const caller = await createCallerForUser(purchaser.id);

    const result = await caller.user.getCreditPurchaseHistory({ cursor: 0 });

    expect(result.entries).toEqual([
      expect.objectContaining({
        id: automaticPurchaseId,
        kind: 'auto_top_up',
        amount_mUsd: 15_000_000,
        expiryDate: null,
      }),
      expect.objectContaining({
        id: manualPurchaseId,
        kind: 'purchase',
        amount_mUsd: 20_000_000,
        expiryDate: '2027-06-20T10:00:00.000Z',
      }),
    ]);
    expect(result.nextCursor).toBeNull();
    expect(result.previousCursor).toBeNull();
  });

  it('returns confirmation only to the purchaser', async () => {
    const purchaserCaller = await createCallerForUser(purchaser.id);
    const otherCaller = await createCallerForUser(otherUser.id);

    await expect(
      purchaserCaller.user.getCreditPurchaseConfirmation({ transactionId: manualPurchaseId })
    ).resolves.toEqual({
      transactionId: manualPurchaseId,
      amount_mUsd: 20_000_000,
      purchasedAt: '2026-06-20T10:00:00.000Z',
      expiryDate: '2027-06-20T10:00:00.000Z',
    });
    await expect(
      otherCaller.user.getCreditPurchaseConfirmation({ transactionId: manualPurchaseId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns organization purchase deadlines only to authorized billing users', async () => {
    const purchaserCaller = await createCallerForUser(purchaser.id);
    const otherCaller = await createCallerForUser(otherUser.id);
    const result = await purchaserCaller.user.getCreditPurchaseHistory({
      cursor: 0,
      organizationId: purchaseOrganizationId,
    });
    expect(result.entries).toEqual([
      expect.objectContaining({
        id: organizationPurchaseId,
        amount_mUsd: 50_000_000,
        expiryDate: '2027-06-24T10:00:00.000Z',
      }),
    ]);
    await expect(
      purchaserCaller.user.getCreditPurchaseConfirmation({
        transactionId: organizationPurchaseId,
        organizationId: purchaseOrganizationId,
      })
    ).resolves.toMatchObject({ expiryDate: '2027-06-24T10:00:00.000Z' });
    await expect(
      otherCaller.user.getCreditPurchaseHistory({
        cursor: 0,
        organizationId: purchaseOrganizationId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      otherCaller.user.getCreditPurchaseReceipt({
        transactionId: organizationPurchaseId,
        organizationId: purchaseOrganizationId,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('authorizes receipt lookup by purchase ownership', async () => {
    const purchaserCaller = await createCallerForUser(purchaser.id);
    const otherCaller = await createCallerForUser(otherUser.id);

    await expect(
      purchaserCaller.user.getCreditPurchaseReceipt({ transactionId: manualPurchaseId })
    ).resolves.toEqual({ url: null });
    await expect(
      otherCaller.user.getCreditPurchaseReceipt({ transactionId: manualPurchaseId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('user router - credit grant history', () => {
  let viewer: User;
  let pageUser: User;
  let overflowUser: User;
  let stranger: User;
  let grantOrganizationId: string;

  const welcomeGrantId = crypto.randomUUID();
  const referralGrantId = crypto.randomUUID();
  const organizationGrantId = crypto.randomUUID();
  const paidGrantId = crypto.randomUUID();
  const negativeGrantId = crypto.randomUUID();
  const restoredGrantId = crypto.randomUUID();
  const strangerGrantId = crypto.randomUUID();

  // `pageGrantIds[i]` is created `i` seconds after `pageStartMs`, so the last
  // id is the newest row the procedure must return first.
  const pageGrantIds = Array.from({ length: 100 }, () => crypto.randomUUID());
  const overflowGrantIds = Array.from({ length: 101 }, () => crypto.randomUUID());
  const pageStartMs = Date.UTC(2026, 7, 1);
  const overflowStartMs = Date.UTC(2026, 8, 1);

  const grantRow = (
    id: string,
    kiloUserId: string,
    createdAtMs: number,
    overrides: Partial<typeof credit_transactions.$inferInsert> = {}
  ): typeof credit_transactions.$inferInsert => ({
    id,
    kilo_user_id: kiloUserId,
    amount_microdollars: 1_000_000,
    is_free: true,
    created_at: new Date(createdAtMs).toISOString(),
    ...overrides,
  });

  beforeAll(async () => {
    viewer = await insertTestUser();
    pageUser = await insertTestUser();
    overflowUser = await insertTestUser();
    stranger = await insertTestUser();
    const organization = await createTestOrganization('credit-grant-history-org', viewer.id, 0);
    grantOrganizationId = organization.id;

    await db.insert(credit_transactions).values([
      // The welcome category carries a 30-day term
      // (`WELCOME_CREDIT_EXPIRY_HRS`), so its row holds a real expiry date; the
      // referral category never expires and holds none.
      grantRow(welcomeGrantId, viewer.id, Date.UTC(2026, 6, 1, 10), {
        amount_microdollars: 15_000_000,
        credit_category: 'automatic-welcome-credits',
        expiry_date: '2026-07-31T10:00:00.000Z',
      }),
      grantRow(referralGrantId, viewer.id, Date.UTC(2026, 6, 2, 10), {
        amount_microdollars: 2_000_000,
        credit_category: 'referral-redeeming-bonus',
      }),
      // Identically shaped to the referral row, but organization-scoped.
      grantRow(organizationGrantId, viewer.id, Date.UTC(2026, 6, 3, 10), {
        organization_id: organization.id,
      }),
      grantRow(paidGrantId, viewer.id, Date.UTC(2026, 6, 4, 10), {
        is_free: false,
        description: 'Top-up via stripe',
        stripe_payment_id: `ch_${crypto.randomUUID()}`,
      }),
      grantRow(negativeGrantId, viewer.id, Date.UTC(2026, 6, 5, 10), {
        amount_microdollars: -3_000_000,
        credit_category: 'refund_debt_restored:probe',
      }),
      grantRow(restoredGrantId, viewer.id, Date.UTC(2026, 6, 6, 10), {
        credit_category: 'refund_debt_restored:probe',
        source_transaction_id: crypto.randomUUID(),
      }),
      grantRow(strangerGrantId, stranger.id, Date.UTC(2026, 6, 7, 10)),
      ...pageGrantIds.map((id, index) => grantRow(id, pageUser.id, pageStartMs + index * 1000)),
      ...overflowGrantIds.map((id, index) =>
        grantRow(id, overflowUser.id, overflowStartMs + index * 1000)
      ),
    ]);
  });

  afterAll(async () => {
    await db
      .delete(credit_transactions)
      .where(
        inArray(credit_transactions.kilo_user_id, [
          viewer.id,
          pageUser.id,
          overflowUser.id,
          stranger.id,
        ])
      );
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, grantOrganizationId));
    await db.delete(organizations).where(eq(organizations.id, grantOrganizationId));
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [viewer.id, pageUser.id, overflowUser.id, stranger.id]));
  });

  it('returns personal free grants newest first and maps their category to a kind', async () => {
    const caller = await createCallerForUser(viewer.id);

    const result = await caller.user.getCreditGrantHistory({});

    expect(result.grants).toEqual([
      {
        id: referralGrantId,
        date: '2026-07-02T10:00:00.000Z',
        amount_mUsd: 2_000_000,
        kind: 'referral',
        expiryDate: null,
      },
      {
        id: welcomeGrantId,
        date: '2026-07-01T10:00:00.000Z',
        amount_mUsd: 15_000_000,
        kind: 'welcome',
        expiryDate: '2026-07-31T10:00:00.000Z',
      },
    ]);
    expect(result.hasMore).toBe(false);
  });

  it('shows unknown grants as adjustments when the promo key is denied', async () => {
    const staticGrantId = crypto.randomUUID();
    const unknownGrantId = crypto.randomUUID();
    const otherUnknownGrantId = crypto.randomUUID();
    const caller = await createCallerForUser(viewer.id);
    await db.insert(credit_transactions).values([
      grantRow(staticGrantId, viewer.id, Date.UTC(2026, 6, 8, 10), {
        credit_category: 'github-promo-2025-07-03',
      }),
      grantRow(unknownGrantId, viewer.id, Date.UTC(2026, 6, 9, 10), {
        credit_category: 'unknown-grant-history-credit',
      }),
      grantRow(otherUnknownGrantId, viewer.id, Date.UTC(2026, 6, 10, 10), {
        credit_category: 'another-unknown-grant-history-credit',
      }),
    ]);

    const activeKeyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
    const read = jest.fn(async (name: string, envValue: string) => {
      if (name === activeKeyName) throw new Error('denied');
      return envValue;
    });
    const originalRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === activeKeyName })
    );
    try {
      const result = await caller.user.getCreditGrantHistory({});
      expect(result.grants.map(({ id, kind }) => [id, kind])).toEqual([
        [otherUnknownGrantId, 'adjustment'],
        [unknownGrantId, 'adjustment'],
        [staticGrantId, 'promotional'],
        [referralGrantId, 'referral'],
        [welcomeGrantId, 'welcome'],
      ]);
      expect(read.mock.calls.filter(([name]) => name === activeKeyName)).toEqual([
        [activeKeyName, ''],
      ]);
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
      await db
        .delete(credit_transactions)
        .where(
          inArray(credit_transactions.id, [staticGrantId, unknownGrantId, otherUnknownGrantId])
        );
    }
  });

  it('returns a grant expiry as the ISO instant the column stores, and null for none', async () => {
    const caller = await createCallerForUser(viewer.id);

    const result = await caller.user.getCreditGrantHistory({});

    const welcome = result.grants.find(grant => grant.id === welcomeGrantId);
    const referral = result.grants.find(grant => grant.id === referralGrantId);
    // The column is a timestamp the driver hands back as a string, so the row
    // has to carry one instant both clients can parse; a category without a
    // term must say null instead of an empty string.
    expect(welcome?.expiryDate).toBe('2026-07-31T10:00:00.000Z');
    expect(referral?.expiryDate).toBeNull();
  });

  it('excludes an organization-scoped row that is otherwise identical', async () => {
    const caller = await createCallerForUser(viewer.id);

    const result = await caller.user.getCreditGrantHistory({});

    expect(result.grants.map(grant => grant.id)).not.toContain(organizationGrantId);
    expect(result.grants.map(grant => grant.id)).toEqual([referralGrantId, welcomeGrantId]);
  });

  it('excludes paid rows and negative rows', async () => {
    const caller = await createCallerForUser(viewer.id);

    const result = await caller.user.getCreditGrantHistory({});

    const ids = result.grants.map(grant => grant.id);
    expect(ids).not.toContain(paidGrantId);
    expect(ids).not.toContain(negativeGrantId);
    expect(ids).toEqual([referralGrantId, welcomeGrantId]);
  });

  it('excludes restored refund rows linked to a source transaction', async () => {
    const caller = await createCallerForUser(viewer.id);

    const result = await caller.user.getCreditGrantHistory({});

    expect(result.grants.map(grant => grant.id)).not.toContain(restoredGrantId);
    expect(result.grants.map(grant => grant.id)).toEqual([referralGrantId, welcomeGrantId]);
  });

  it("never returns another user's grant", async () => {
    const viewerCaller = await createCallerForUser(viewer.id);
    const strangerCaller = await createCallerForUser(stranger.id);

    const viewerResult = await viewerCaller.user.getCreditGrantHistory({});
    expect(viewerResult.grants.map(grant => grant.id)).not.toContain(strangerGrantId);

    const strangerResult = await strangerCaller.user.getCreditGrantHistory({});
    expect(strangerResult.grants.map(grant => grant.id)).toEqual([strangerGrantId]);
  });

  it('returns one 100-row page and reports hasMore only past the boundary', async () => {
    const pageCaller = await createCallerForUser(pageUser.id);
    const page = await pageCaller.user.getCreditGrantHistory({});

    expect(page.grants).toHaveLength(100);
    expect(page.hasMore).toBe(false);
    expect(page.grants[0].id).toBe(pageGrantIds[99]);
    expect(page.grants[99].id).toBe(pageGrantIds[0]);

    const overflowCaller = await createCallerForUser(overflowUser.id);
    const overflow = await overflowCaller.user.getCreditGrantHistory({});

    expect(overflow.grants).toHaveLength(100);
    expect(overflow.hasMore).toBe(true);
    expect(overflow.grants[0].id).toBe(overflowGrantIds[100]);
    expect(overflow.grants[99].id).toBe(overflowGrantIds[1]);
  });
});

describe('user router - notification preferences', () => {
  let firstUser: User;
  let secondUser: User;

  beforeAll(async () => {
    firstUser = await insertTestUser({
      google_user_email: 'notif-prefs-first@example.com',
      google_user_name: 'Notif Prefs First',
    });
    secondUser = await insertTestUser({
      google_user_email: 'notif-prefs-second@example.com',
      google_user_name: 'Notif Prefs Second',
    });
  });

  afterEach(async () => {
    // Reset notification preferences between tests so order does not matter
    // and per-test assertions about the "no row" default and column-level
    // writes are deterministic.
    await db
      .delete(user_notification_preferences)
      .where(inArray(user_notification_preferences.user_id, [firstUser.id, secondUser.id]));
  });

  afterAll(async () => {
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [firstUser.id, secondUser.id]));
  });

  it('returns the default-on preferences for a user with no row', async () => {
    const caller = await createCallerForUser(firstUser.id);

    const result = await caller.user.getNotificationPreferences();

    expect(result).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: true,
      capabilities: NO_GATES_CAPABILITIES,
    });
    // Legacy compat: agentUpdates and agentPushEnabled always share the same value.
    expect(result.agentUpdates).toBe(result.agentPushEnabled);
    // Spend alerts are default-ON with no row, exactly like the spend view's
    // push channel reads the same column.
    expect(result.spendAlerts).toBe(true);
  });

  it('returns the stored preferences when a row exists', async () => {
    await db.insert(user_notification_preferences).values({
      user_id: firstUser.id,
      agent_push_enabled: false,
      chat_messages_enabled: true,
      agent_attention_enabled: false,
      session_status_enabled: true,
      kiloclaw_activity_enabled: false,
      balance_alerts_enabled: false,
      spend_alerts_enabled: false,
      security_findings_enabled: true,
    });

    const caller = await createCallerForUser(firstUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result).toEqual({
      chatMessages: true,
      agentAttention: false,
      agentUpdates: false,
      sessionStatus: true,
      kiloclawActivity: false,
      balanceAlerts: false,
      spendAlerts: false,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: false,
      capabilities: NO_GATES_CAPABILITIES,
    });
    expect(result.agentUpdates).toBe(result.agentPushEnabled);
  });

  it('upserts the preference for the authenticated user only (legacy key)', async () => {
    const caller = await createCallerForUser(firstUser.id);

    const result = await caller.user.setNotificationPreferences({ agentPushEnabled: false });
    expect(result).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: false,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: false,
    });

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(row?.agent_push_enabled).toBe(false);
    // Other columns kept their default (true) since the legacy key only writes agent_push_enabled.
    expect(row?.chat_messages_enabled).toBe(true);
    expect(row?.agent_attention_enabled).toBe(true);
    expect(row?.session_status_enabled).toBe(true);
    expect(row?.kiloclaw_activity_enabled).toBe(true);
    expect(row?.balance_alerts_enabled).toBe(true);
    expect(row?.spend_alerts_enabled).toBe(true);
    expect(row?.security_findings_enabled).toBe(true);

    // Calling again with true must update, not insert
    await caller.user.setNotificationPreferences({ agentPushEnabled: true });
    const rows = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.agent_push_enabled).toBe(true);
  });

  it('isolates preferences per user', async () => {
    const firstCaller = await createCallerForUser(firstUser.id);
    const secondCaller = await createCallerForUser(secondUser.id);

    await firstCaller.user.setNotificationPreferences({ agentPushEnabled: false });
    // Second user has no row; default-on must be returned and the first user's
    // row must not leak.
    const secondPrefs = await secondCaller.user.getNotificationPreferences();
    expect(secondPrefs).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: true,
      capabilities: NO_GATES_CAPABILITIES,
    });

    const firstPrefs = await firstCaller.user.getNotificationPreferences();
    expect(firstPrefs).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: false,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: false,
      capabilities: NO_GATES_CAPABILITIES,
    });

    // Setting second user's preference must not affect first user's row.
    await secondCaller.user.setNotificationPreferences({ agentPushEnabled: false });

    const [firstRow] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    const [secondRow] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, secondUser.id));
    expect(firstRow?.agent_push_enabled).toBe(false);
    expect(secondRow?.agent_push_enabled).toBe(false);
  });

  it('writes only the provided column and leaves the others at their prior/default value', async () => {
    const caller = await createCallerForUser(firstUser.id);

    // Set two columns up front, then update only one of them with a new key.
    await caller.user.setNotificationPreferences({
      chatMessages: false,
      sessionStatus: false,
    });

    const result = await caller.user.setNotificationPreferences({ agentAttention: false });
    expect(result).toEqual({
      chatMessages: false,
      agentAttention: false,
      agentUpdates: true,
      sessionStatus: false,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: true,
    });

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    // chatMessages and sessionStatus preserved from the prior write.
    expect(row?.chat_messages_enabled).toBe(false);
    expect(row?.session_status_enabled).toBe(false);
    // agentAttention updated.
    expect(row?.agent_attention_enabled).toBe(false);
    // kiloclawActivity and agent_push_enabled still at DB default.
    expect(row?.kiloclaw_activity_enabled).toBe(true);
    expect(row?.agent_push_enabled).toBe(true);
    expect(row?.balance_alerts_enabled).toBe(true);
    expect(row?.spend_alerts_enabled).toBe(true);
    expect(row?.security_findings_enabled).toBe(true);
  });

  it('writes only notificationPreviews and leaves the category columns untouched', async () => {
    const caller = await createCallerForUser(firstUser.id);

    const result = await caller.user.setNotificationPreferences({
      notificationPreviews: 'full',
    });

    expect(result.notificationPreviews).toBe('full');
    // All category columns stay at their DB default (true) because only the
    // notificationPreviews key was supplied.
    expect(result.chatMessages).toBe(true);
    expect(result.agentAttention).toBe(true);
    expect(result.agentUpdates).toBe(true);
    expect(result.sessionStatus).toBe(true);
    expect(result.kiloclawActivity).toBe(true);
    expect(result.balanceAlerts).toBe(true);
    expect(result.spendAlerts).toBe(true);
    expect(result.securityFindings).toBe(true);
    expect(result.agentPushEnabled).toBe(true);

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(row?.notification_previews).toBe('full');
    expect(row?.chat_messages_enabled).toBe(true);
    expect(row?.agent_attention_enabled).toBe(true);
    expect(row?.session_status_enabled).toBe(true);
    expect(row?.kiloclaw_activity_enabled).toBe(true);
    expect(row?.balance_alerts_enabled).toBe(true);
    expect(row?.spend_alerts_enabled).toBe(true);
    expect(row?.security_findings_enabled).toBe(true);
    expect(row?.agent_push_enabled).toBe(true);
  });

  it('persists spendAlerts and echoes it, without touching the other columns', async () => {
    const caller = await createCallerForUser(firstUser.id);

    const result = await caller.user.setNotificationPreferences({ spendAlerts: false });
    expect(result).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: true,
      spendAlerts: false,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: true,
    });

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(row?.spend_alerts_enabled).toBe(false);
    // Unrelated category columns remain at their defaults: the partial upsert
    // writes only the provided column, which is what keeps this screen and the
    // spend view's push channel writing the same value.
    expect(row?.balance_alerts_enabled).toBe(true);
    expect(row?.security_findings_enabled).toBe(true);
    expect(row?.agent_push_enabled).toBe(true);

    const got = await caller.user.getNotificationPreferences();
    expect(got.spendAlerts).toBe(false);
  });

  it('persists balanceAlerts and securityFindings independently via provided-only upsert', async () => {
    const caller = await createCallerForUser(firstUser.id);

    const afterBalance = await caller.user.setNotificationPreferences({ balanceAlerts: false });
    expect(afterBalance).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: false,
      spendAlerts: true,
      securityFindings: true,
      notificationPreviews: 'generic',
      agentPushEnabled: true,
    });

    const [afterBalanceRow] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(afterBalanceRow?.balance_alerts_enabled).toBe(false);
    expect(afterBalanceRow?.security_findings_enabled).toBe(true);

    const afterSecurity = await caller.user.setNotificationPreferences({
      securityFindings: false,
    });
    expect(afterSecurity).toEqual({
      chatMessages: true,
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      kiloclawActivity: true,
      balanceAlerts: false,
      spendAlerts: true,
      securityFindings: false,
      notificationPreviews: 'generic',
      agentPushEnabled: true,
    });

    const got = await caller.user.getNotificationPreferences();
    expect(got.balanceAlerts).toBe(false);
    expect(got.spendAlerts).toBe(true);
    expect(got.securityFindings).toBe(false);

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(row?.balance_alerts_enabled).toBe(false);
    expect(row?.security_findings_enabled).toBe(false);
    // Unrelated columns remain at default.
    expect(row?.chat_messages_enabled).toBe(true);
    expect(row?.agent_push_enabled).toBe(true);
  });

  it('accepts the legacy { agentPushEnabled: false } input and reflects agentUpdates === agentPushEnabled === false', async () => {
    // Shipped-client compat path: the legacy key is the only thing the shipped
    // mobile app knows how to send.
    const caller = await createCallerForUser(firstUser.id);

    const result = await caller.user.setNotificationPreferences({ agentPushEnabled: false });
    expect(result.agentUpdates).toBe(false);
    expect(result.agentPushEnabled).toBe(false);
    expect(result.agentUpdates).toBe(result.agentPushEnabled);

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));
    expect(row?.agent_push_enabled).toBe(false);
    // Other categories remain at DB default (true) because only the legacy
    // key was supplied.
    expect(row?.chat_messages_enabled).toBe(true);
    expect(row?.agent_attention_enabled).toBe(true);
    expect(row?.session_status_enabled).toBe(true);
    expect(row?.kiloclaw_activity_enabled).toBe(true);
    expect(row?.balance_alerts_enabled).toBe(true);
    expect(row?.spend_alerts_enabled).toBe(true);
    expect(row?.security_findings_enabled).toBe(true);
  });

  it('one category toggle cannot delete unrelated subscriptions (seven other categories + agent_push_enabled preserved)', async () => {
    const caller = await createCallerForUser(firstUser.id);

    // Seed every category OFF and the master gate OFF. A full-row overwrite
    // would flip an unrelated subscription back ON, so this pins the
    // provided-only partial upsert contract.
    await db.insert(user_notification_preferences).values({
      user_id: firstUser.id,
      agent_push_enabled: false,
      chat_messages_enabled: false,
      agent_attention_enabled: false,
      session_status_enabled: false,
      kiloclaw_activity_enabled: false,
      balance_alerts_enabled: false,
      spend_alerts_enabled: false,
      security_findings_enabled: false,
    });

    // Flip exactly one category ON.
    const result = await caller.user.setNotificationPreferences({ balanceAlerts: true });
    expect(result.balanceAlerts).toBe(true);
    expect(result.spendAlerts).toBe(false);

    const [row] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, firstUser.id));

    // The single flipped column changed; every other column is untouched.
    expect(row?.balance_alerts_enabled).toBe(true);
    expect(row?.spend_alerts_enabled).toBe(false);
    expect(row?.agent_push_enabled).toBe(false);
    expect(row?.chat_messages_enabled).toBe(false);
    expect(row?.agent_attention_enabled).toBe(false);
    expect(row?.session_status_enabled).toBe(false);
    expect(row?.kiloclaw_activity_enabled).toBe(false);
    expect(row?.spend_alerts_enabled).toBe(false);
    expect(row?.security_findings_enabled).toBe(false);
  });
});

describe('user router - notification capabilities', () => {
  let capUser: User;

  beforeAll(async () => {
    capUser = await insertTestUser({
      google_user_email: 'notif-caps@example.com',
      google_user_name: 'Notif Caps',
    });
  });

  afterEach(async () => {
    // Remove every gate fixture so each test starts from the no-gates baseline.
    await db.delete(kiloclaw_instances).where(eq(kiloclaw_instances.user_id, capUser.id));
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, capUser.id));
    await db.delete(organizations).where(eq(organizations.created_by_kilo_user_id, capUser.id));
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, capUser.id));
    await db
      .delete(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, capUser.id));
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, capUser.id));
  });

  it('reports balanceAlerts unavailable with a reason when the user has no organization', async () => {
    const caller = await createCallerForUser(capUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result.capabilities?.balanceAlerts).toEqual(UNAVAILABLE_BALANCE_ALERTS);
    expect(result.capabilities?.kiloclawActivity).toEqual(UNAVAILABLE_KILOCLAW_ACTIVITY);
    expect(result.capabilities?.securityFindings).toEqual(UNAVAILABLE_SECURITY_FINDINGS);
    // The five always-on categories stay available for a signed-in user. Spend
    // alerts are always available: every account has a personal scope.
    expect(result.capabilities?.chatMessages).toEqual(AVAILABLE_CAPABILITY);
    expect(result.capabilities?.agentAttention).toEqual(AVAILABLE_CAPABILITY);
    expect(result.capabilities?.agentUpdates).toEqual(AVAILABLE_CAPABILITY);
    expect(result.capabilities?.sessionStatus).toEqual(AVAILABLE_CAPABILITY);
    expect(result.capabilities?.spendAlerts).toEqual(AVAILABLE_CAPABILITY);
  });

  it('reports securityFindings unavailable when Security is disabled everywhere', async () => {
    // The user has an org (so balanceAlerts is available) but no Security config.
    await createTestOrganization('cap-org', capUser.id, 0);

    const caller = await createCallerForUser(capUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result.capabilities?.balanceAlerts).toEqual(AVAILABLE_CAPABILITY);
    expect(result.capabilities?.securityFindings).toEqual(UNAVAILABLE_SECURITY_FINDINGS);
  });

  it('reports securityFindings available when the personal scope has Security enabled', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: capUser.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: true,
      created_by: capUser.id,
    });

    const caller = await createCallerForUser(capUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result.capabilities?.securityFindings).toEqual(AVAILABLE_CAPABILITY);
  });

  it('reports securityFindings unavailable when the personal scope has Security disabled', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: capUser.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: false,
      created_by: capUser.id,
    });

    const caller = await createCallerForUser(capUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result.capabilities?.securityFindings).toEqual(UNAVAILABLE_SECURITY_FINDINGS);
  });

  it('reports kiloclawActivity unavailable when the only instance is destroyed', async () => {
    await db.insert(kiloclaw_instances).values({
      user_id: capUser.id,
      sandbox_id: 'cap-sandbox-destroyed',
      destroyed_at: '2026-01-01T00:00:00.000Z',
    });

    const caller = await createCallerForUser(capUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result.capabilities?.kiloclawActivity).toEqual(UNAVAILABLE_KILOCLAW_ACTIVITY);
  });

  it('reports every capability available when all gates are satisfied', async () => {
    const org = await createTestOrganization('cap-org', capUser.id, 0);
    await db.insert(agent_configs).values({
      owned_by_organization_id: org.id,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      is_enabled: true,
      created_by: capUser.id,
    });
    await db.insert(kiloclaw_instances).values({
      user_id: capUser.id,
      sandbox_id: 'cap-sandbox',
    });

    const caller = await createCallerForUser(capUser.id);
    const result = await caller.user.getNotificationPreferences();

    expect(result.capabilities).toEqual({
      chatMessages: AVAILABLE_CAPABILITY,
      agentAttention: AVAILABLE_CAPABILITY,
      agentUpdates: AVAILABLE_CAPABILITY,
      sessionStatus: AVAILABLE_CAPABILITY,
      kiloclawActivity: AVAILABLE_CAPABILITY,
      balanceAlerts: AVAILABLE_CAPABILITY,
      spendAlerts: AVAILABLE_CAPABILITY,
      securityFindings: AVAILABLE_CAPABILITY,
    });
  });
});

describe('user router - register push token', () => {
  let tokenUser: User;
  let otherTokenUser: User;

  beforeAll(async () => {
    tokenUser = await insertTestUser({
      google_user_email: 'push-token-register@example.com',
      google_user_name: 'Push Token Register',
    });
    otherTokenUser = await insertTestUser({
      google_user_email: 'push-token-register-other@example.com',
      google_user_name: 'Push Token Register Other',
    });
  });

  afterEach(async () => {
    await db
      .delete(user_push_tokens)
      .where(inArray(user_push_tokens.user_id, [tokenUser.id, otherTokenUser.id]));
    await db
      .delete(user_notification_preferences)
      .where(inArray(user_notification_preferences.user_id, [tokenUser.id, otherTokenUser.id]));
  });

  afterAll(async () => {
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [tokenUser.id, otherTokenUser.id]));
  });

  it('keeps the recovered Expo registration when the reconnect delete arrives late', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const token = 'reconnect-expo';
    await caller.user.registerPushToken({ token, platform: 'ios', appVersion: '1.0.0' });
    const { expo: initial } = await caller.user.lookupDeliveryRegistrations({ expoToken: token });
    if (!initial) {
      throw new Error('Expected an Expo registration version');
    }
    const { id, updatedAt } = initial;

    await caller.user.registerPushToken({ token, platform: 'ios', appVersion: '1.0.1' });
    await expect(
      caller.user.unregisterPushToken({ registration: { id, updatedAt } })
    ).resolves.toEqual({
      success: false,
      pendingRegistrationIds: [id],
    });
    expect(await caller.user.getMyPushTokens()).toEqual([
      { token, platform: 'ios', appVersion: '1.0.1', locale: null },
    ]);
  });

  it('looks up an owned Expo token with its locale and app version', async () => {
    const owner = await createCallerForUser(tokenUser.id);
    const otherCaller = await createCallerForUser(otherTokenUser.id);
    const token = 'ExponentPushToken[lookup-fields]';
    await owner.user.registerPushToken({
      token,
      platform: 'android',
      appVersion: '1.2.3',
      locale: 'es',
    });

    const { expo } = await owner.user.lookupDeliveryRegistrations({ expoToken: token });
    expect(expo).toMatchObject({ locale: 'es', appVersion: '1.2.3' });

    await expect(
      otherCaller.user.lookupDeliveryRegistrations({ expoToken: token })
    ).resolves.toEqual({ expo: null, activity: [] });
    await expect(
      owner.user.lookupDeliveryRegistrations({ expoToken: 'ExponentPushToken[missing]' })
    ).resolves.toEqual({ expo: null, activity: [] });
  });

  it('can retire the current installation when the notification capability read fails', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const token = 'reconnect-without-capabilities';
    await caller.user.registerPushToken({ token, platform: 'ios' });
    jest
      .mocked(getUserOrganizationsWithSeats)
      .mockRejectedValueOnce(new Error('Organization lookup unavailable'));
    const snapshot = await caller.user.lookupDeliveryRegistrations({ expoToken: token });
    await expect(caller.user.getNotificationPreferences()).rejects.toThrow(
      'Organization lookup unavailable'
    );
    const registration = snapshot.expo;
    if (!registration) {
      throw new Error('Registration snapshot unavailable');
    }
    expect(snapshot).not.toHaveProperty('capabilities');
    expect(snapshot).not.toHaveProperty('notificationPreviews');
    await expect(caller.user.unregisterPushToken({ registration })).resolves.toEqual({
      success: true,
      pendingRegistrationIds: [],
    });
    await expect(caller.user.unregisterPushToken({ registration })).resolves.toEqual({
      success: true,
      pendingRegistrationIds: [],
    });
    expect(await caller.user.getMyPushTokens()).toEqual([]);
  });

  it.each([
    { unchanged: true, deletes: true },
    { unchanged: false, deletes: false },
  ])(
    'compares the Expo registration version at microsecond precision ($unchanged)',
    async ({ unchanged, deletes }) => {
      const caller = await createCallerForUser(tokenUser.id);
      const token = 'reconnect-precise-version';
      await caller.user.registerPushToken({ token, platform: 'ios' });
      await db
        .update(user_push_tokens)
        .set({ updated_at: '2000-01-01T00:00:00.000001Z' })
        .where(eq(user_push_tokens.token, token));
      const { expo: registration } = await caller.user.lookupDeliveryRegistrations({
        expoToken: token,
      });
      if (!registration) {
        throw new Error('Registration snapshot unavailable');
      }
      if (!unchanged) {
        await db
          .update(user_push_tokens)
          .set({ updated_at: '2000-01-01T00:00:00.000002Z' })
          .where(eq(user_push_tokens.token, token));
      }
      await expect(caller.user.unregisterPushToken({ registration })).resolves.toEqual({
        success: deletes,
        pendingRegistrationIds: deletes ? [] : [registration.id],
      });
      expect(await caller.user.getMyPushTokens()).toEqual(
        deletes ? [] : [{ token, platform: 'ios', locale: null, appVersion: null }]
      );
    }
  );

  it('stores the app version when provided', async () => {
    const caller = await createCallerForUser(tokenUser.id);

    await caller.user.registerPushToken({
      token: 'ExponentPushToken[token-with-version]',
      platform: 'android',
      appVersion: '1.0.4',
    });

    const [row] = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(row?.app_version).toBe('1.0.4');
    expect(row?.platform).toBe('android');
  });

  it('stores a null app version when omitted (old client)', async () => {
    const caller = await createCallerForUser(tokenUser.id);

    await caller.user.registerPushToken({
      token: 'ExponentPushToken[token-without-version]',
      platform: 'android',
    });

    const [row] = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(row?.app_version).toBeNull();
  });

  it('updates the app version on re-registration of the same token', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const token = 'ExponentPushToken[token-re-register]';

    await caller.user.registerPushToken({ token, platform: 'android' });
    await caller.user.registerPushToken({ token, platform: 'android', appVersion: '1.0.4' });

    const rows = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.app_version).toBe('1.0.4');
  });

  it('stores a null locale when omitted (old client)', async () => {
    const caller = await createCallerForUser(tokenUser.id);

    await caller.user.registerPushToken({
      token: 'ExponentPushToken[token-locale-omitted]',
      platform: 'ios',
    });

    const [row] = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(row?.locale).toBeNull();
  });

  it('stores the locale when provided', async () => {
    const caller = await createCallerForUser(tokenUser.id);

    await caller.user.registerPushToken({
      token: 'ExponentPushToken[token-locale-es]',
      platform: 'ios',
      locale: 'es',
    });

    const [row] = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(row?.locale).toBe('es');
  });

  it('clears the locale to null on re-registration without locale', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const token = 'ExponentPushToken[token-locale-reregister]';

    await caller.user.registerPushToken({ token, platform: 'ios', locale: 'es' });
    await caller.user.registerPushToken({ token, platform: 'ios' });

    const rows = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.locale).toBeNull();
  });

  it('updates platform, app version, and locale on re-registration by the same account', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const token = 'ExponentPushToken[token-same-account-update]';

    await caller.user.registerPushToken({
      token,
      platform: 'android',
      appVersion: '1.0.4',
      locale: 'es',
    });
    await expect(
      caller.user.registerPushToken({ token, platform: 'ios', appVersion: '1.0.6', locale: 'fr' })
    ).resolves.toMatchObject({ success: true });

    const [row] = await db.select().from(user_push_tokens).where(eq(user_push_tokens.token, token));
    expect(row).toMatchObject({
      user_id: tokenUser.id,
      platform: 'ios',
      app_version: '1.0.6',
      locale: 'fr',
    });
  });

  it('keeps one row when the same account registers a token twice', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const token = 'ExponentPushToken[token-idempotent]';

    await caller.user.registerPushToken({ token, platform: 'ios', appVersion: '1.0.5' });
    await expect(
      caller.user.registerPushToken({ token, platform: 'ios', appVersion: '1.0.5' })
    ).resolves.toMatchObject({ success: true });

    const rows = await db.select().from(user_push_tokens).where(eq(user_push_tokens.token, token));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe(tokenUser.id);
  });

  it('accepts simultaneous registrations of a new token by the same account', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    const input = {
      token: 'ExponentPushToken[token-simultaneous]',
      platform: 'ios' as const,
      appVersion: '1.0.5',
      locale: 'es',
    };

    await expect(
      Promise.all([caller.user.registerPushToken(input), caller.user.registerPushToken(input)])
    ).resolves.toMatchObject([{ success: true }, { success: true }]);

    const rows = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.token, input.token));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: tokenUser.id,
      platform: input.platform,
      app_version: input.appVersion,
      locale: input.locale,
    });
  });

  it('refuses an oversized token and keeps only the newest registrations of an account', async () => {
    const caller = await createCallerForUser(tokenUser.id);
    await expect(
      caller.user.registerPushToken({ token: 'x'.repeat(1025), platform: 'ios' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const seeded = Array.from({ length: 50 }, (_, index) => `${tokenUser.id}-cap-${index}`);
    await db.insert(user_push_tokens).values(
      seeded.map((token, index) => ({
        user_id: tokenUser.id,
        token,
        platform: 'ios' as const,
        updated_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      }))
    );
    const newest = `${tokenUser.id}-cap-newest`;
    await caller.user.registerPushToken({ token: newest, platform: 'ios' });

    const tokens = (await caller.user.getMyPushTokens()).map(row => row.token);
    expect(tokens).toHaveLength(50);
    expect(tokens).toContain(newest);
    expect(tokens).not.toContain(seeded[0]);
  });

  it('rejects a token registered by another account and leaves the row with its owner', async () => {
    const owner = await createCallerForUser(tokenUser.id);
    const otherCaller = await createCallerForUser(otherTokenUser.id);
    const token = 'ExponentPushToken[token-owned-elsewhere]';

    await owner.user.registerPushToken({ token, platform: 'ios', appVersion: '1.0.4' });

    await expect(
      otherCaller.user.registerPushToken({
        token,
        platform: 'android',
        appVersion: '1.0.6',
        locale: 'fr',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const rows = await db.select().from(user_push_tokens).where(eq(user_push_tokens.token, token));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: tokenUser.id,
      platform: 'ios',
      app_version: '1.0.4',
      locale: null,
    });
  });

  it('registerPushToken and unregisterPushToken never read or write user_notification_preferences', async () => {
    const caller = await createCallerForUser(tokenUser.id);

    // Seed a distinctive preferences row so any accidental write is visible.
    await db.insert(user_notification_preferences).values({
      user_id: tokenUser.id,
      agent_push_enabled: false,
      chat_messages_enabled: false,
      agent_attention_enabled: false,
      session_status_enabled: false,
      kiloclaw_activity_enabled: false,
      balance_alerts_enabled: false,
      spend_alerts_enabled: false,
      security_findings_enabled: false,
      notification_previews: 'full',
    });

    const token = 'ExponentPushToken[token-prefs-untouched]';
    await caller.user.registerPushToken({ token, platform: 'android' });

    // Token registration must not mutate any preference column.
    const [afterRegister] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, tokenUser.id));
    expect(afterRegister?.agent_push_enabled).toBe(false);
    expect(afterRegister?.chat_messages_enabled).toBe(false);
    expect(afterRegister?.agent_attention_enabled).toBe(false);
    expect(afterRegister?.session_status_enabled).toBe(false);
    expect(afterRegister?.kiloclaw_activity_enabled).toBe(false);
    expect(afterRegister?.balance_alerts_enabled).toBe(false);
    expect(afterRegister?.spend_alerts_enabled).toBe(false);
    expect(afterRegister?.security_findings_enabled).toBe(false);
    expect(afterRegister?.notification_previews).toBe('full');

    // The token row now exists, proving register ran.
    const tokensAfterRegister = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(tokensAfterRegister).toHaveLength(1);

    await caller.user.unregisterPushToken({ token });

    // Token removal must not mutate any preference column either.
    const [afterUnregister] = await db
      .select()
      .from(user_notification_preferences)
      .where(eq(user_notification_preferences.user_id, tokenUser.id));
    expect(afterUnregister?.agent_push_enabled).toBe(false);
    expect(afterUnregister?.chat_messages_enabled).toBe(false);
    expect(afterUnregister?.agent_attention_enabled).toBe(false);
    expect(afterUnregister?.session_status_enabled).toBe(false);
    expect(afterUnregister?.kiloclaw_activity_enabled).toBe(false);
    expect(afterUnregister?.balance_alerts_enabled).toBe(false);
    expect(afterUnregister?.spend_alerts_enabled).toBe(false);
    expect(afterUnregister?.security_findings_enabled).toBe(false);
    expect(afterUnregister?.notification_previews).toBe('full');

    // The token row is gone, proving unregister ran.
    const tokensAfterUnregister = await db
      .select()
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, tokenUser.id));
    expect(tokensAfterUnregister).toHaveLength(0);
  });
});
