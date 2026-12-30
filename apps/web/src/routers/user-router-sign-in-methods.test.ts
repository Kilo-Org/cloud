import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';

// The procedures read the browser session from the request cookies and the
// request details from the headers, so the suite serves `next/headers` itself.
const cookieStore = new Map<
  string,
  { name: string; value: string; options?: Record<string, unknown> }
>();
const REQUEST_HEADERS = {
  'x-forwarded-for': '203.0.113.7',
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'x-vercel-ip-city': 'San%20Francisco',
  'x-vercel-ip-country': 'US',
};
jest.mock('next/headers', () => ({
  headers: async () => {
    const headers = new Headers(REQUEST_HEADERS);
    const cookie = [...cookieStore.values()]
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ');
    if (cookie) headers.set('cookie', cookie);
    return headers;
  },
  cookies: async () => ({
    get: (name: string) => cookieStore.get(name),
    set: (name: string, value: string, options?: Record<string, unknown>) =>
      cookieStore.set(name, { name, value, options }),
    delete: (name: string) => cookieStore.delete(name),
    getAll: () => [...cookieStore.values()],
  }),
}));

// Starting a link writes the linking cookie; the suite checks whether a link
// was started, not the cookie itself.
jest.mock('@/lib/account-linking-session', () => ({
  ...jest.requireActual('@/lib/account-linking-session'),
  createAccountLinkingSession: jest.fn(),
}));

jest.mock('@/lib/auth/openai/connect-oauth', () => ({
  buildOpenAiConnectAuthorization: jest.fn(),
  openAiConnectCookieName: (secure: boolean, state: string) =>
    `${secure ? '__Host-' : ''}kilo-openai-connect-${state}`,
  openAiConnectCorrelationKey: (state: string) => `openai-connect:${state}`,
  STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS: 900,
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));

// A UTS browser session starts its link on the issuer; the suite stands in for that call and
// checks what the procedure sends and answers.
const UTS_LINK_START_URL = 'https://issuer.example.test/signin/oauth/github/start?intent=link';
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  startUtsBrowserMethodAdd: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-authority-hold'),
  requiresWebAuthorityHold: jest.fn(async () => false),
}));

// Stand in for browser admission; each fixture sign-in gets a fresh session id.
type TestSessionClaims = {
  kiloUserId?: string;
  sub?: string;
  webSessionPepper?: string | null;
  webSessionId?: string;
  authenticatedAt?: number;
  ssoSourceOrganizationId?: string;
  authProvider?: string;
};
let mockCredentialSession: { user: User; claims: Partial<TestSessionClaims> } | null = null;
let mockCredentialSessionFamily: 'nextauth' | 'uts' = 'nextauth';
jest.mock('@kilocode/web-shared/lib/user/server', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/server'
  );
  return {
    ...actual,
    getUserFromSessionForCredentialIssuance: jest.fn(async () =>
      mockCredentialSession === null
        ? { user: null }
        : {
            user: mockCredentialSession.user,
            credential: mockCredentialSessionFamily === 'uts' ? 'uts_session' : 'session',
            browserSessionFamily: mockCredentialSessionFamily,
            webSessionId: mockCredentialSession.claims.webSessionId,
            webSessionPepper: mockCredentialSession.claims.webSessionPepper,
          }
    ),
  };
});

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendNewSignInMethodEmail: jest.fn(async () => ({ sent: true })),
  sendSignInMethodRemovedEmail: jest.fn(async () => ({ sent: true })),
  sendSignInMethodChangeCodeEmail: jest.fn(async () => ({ sent: true })),
}));

const mockDeliverAccountImport = jest.fn<Promise<{ result: { outcome: string } }>, [unknown]>();
jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-operator'),
  webMirrorAccountOperator: () => ({
    emailExists: jest.fn(async () => null),
    deliverAccountImport: mockDeliverAccountImport,
  }),
}));

import { and, eq, sql } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  auth_audit_logs,
  device_sessions,
  magic_link_tokens,
  organization_audit_logs,
  organization_sso_domains,
  organizations,
  user_auth_provider,
  type User,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  sendNewSignInMethodEmail,
  sendSignInMethodChangeCodeEmail,
  sendSignInMethodRemovedEmail,
} from '@kilocode/web-shared/lib/email';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createNativeCallerForRouter,
  createSessionCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { userRouter } from './user-router';
import { createAccountLinkingSession } from '@/lib/account-linking-session';
import { buildOpenAiConnectAuthorization } from '@/lib/auth/openai/connect-oauth';
import { requiresWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  readBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { startUtsBrowserMethodAdd } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { AccountLinkingProviders } from '@/lib/auth/provider-metadata';
import { linkAccountToExistingUser } from '@/lib/user';
import { enqueueUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { SIGN_IN_METHOD_CHANGE_REFUSAL_CODES } from '@/lib/auth/sign-in-method-change-codes';
import { SIGN_IN_METHOD_REFUSAL_CODES } from '@kilocode/app-shared/auth';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import {
  setAdminActionSinkForTest,
  type AdminActionEvent,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  setAdminAccessSinkForTest,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import { authAuditEmailHash } from '@/lib/auth/auth-audit';

const testRouter = createTRPCRouter({ user: userRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);
const createNativeCallerForUser = (userId: string, deviceSessionId: string) =>
  createNativeCallerForRouter(testRouter, userId, deviceSessionId);

const CONNECT_STATE = 'connect-state-fixture';
const CONNECT_AUTH_URL = `https://auth.openai.com/api/accounts/authorize?state=${CONNECT_STATE}`;
const CONNECT_REDIRECT_URI = 'https://app.example.test/api/auth/openai/connect/callback';
const CONNECT_LINKING_FINGERPRINT = 'linking-fingerprint-fixture';
const CONNECT_INTENT_ID = '00000000-0000-4000-8000-000000000123';
const CONNECT_AUTHORITY = {
  binding_hash: 'connect-binding-fixture',
  generation: '00000000-0000-4000-8000-000000000002',
  state: 'initial',
  family: null,
  user_id: null,
  credential_hash: null,
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
  binding_expires_at: '2099-01-01T00:00:00.000Z',
  expires_at: '2099-01-01T00:00:00.000Z',
} as unknown as BrowserAuthority;

const mockCreateLinkingSession = jest.mocked(createAccountLinkingSession);
const mockBuildOpenAiConnectAuthorization = jest.mocked(buildOpenAiConnectAuthorization);
const mockReadBrowserAuthority = jest.mocked(readBrowserAuthority);
const mockStoreBrowserContinuation = jest.mocked(storeBrowserContinuation);
const mockStartUtsLink = jest.mocked(startUtsBrowserMethodAdd);
const mockSendCode = jest.mocked(sendSignInMethodChangeCodeEmail);
const mockSendRemoved = jest.mocked(sendSignInMethodRemovedEmail);
const mockSendAdded = jest.mocked(sendNewSignInMethodEmail);

const EXPECTED_DETAILS = {
  actor: 'owner' as const,
  occurredAt: expect.any(Date),
  ip: '203.0.113.7',
  location: 'San Francisco, US',
  device: 'Chrome on macOS',
};

type SessionCaller = Awaited<ReturnType<typeof createSessionCallerForUser>>;

async function setSessionCookie(user: User, claims: Partial<TestSessionClaims> = {}) {
  const token = {
    kiloUserId: user.id,
    sub: randomUUID(),
    webSessionPepper: user.web_session_pepper,
    webSessionId: `web-session-${randomUUID()}`,
    authenticatedAt: Math.floor(Date.now() / 1000),
    ...claims,
  };
  mockCredentialSession = { user, claims: token };
}

const createdUserIds: string[] = [];

async function insertUser(fields: Partial<User> = {}) {
  const user = await insertTestUser({ web_session_pepper: randomUUID(), ...fields });
  createdUserIds.push(user.id);
  return user;
}

// The notices this suite sends leave outbox rows that reference its users; a
// later suite in the same worker that deletes every user would hit them. The
// rows go after each test, while the database connection is still open.
afterEach(async () => {
  await deleteTransactionalEmailLogForUsers(createdUserIds.splice(0));
});

/** A user whose email domain an organization claims for SSO. */
async function insertSsoMember(fields: Partial<User> = {}) {
  const domain = `sso-${randomUUID().slice(0, 8)}.example.com`;
  const creator = await insertUser();
  const organization = await createTestOrganization('SSO org', creator.id, 0);
  await db.insert(organization_sso_domains).values({ organization_id: organization.id, domain });
  const member = await insertUser({ google_user_email: `member@${domain}`, ...fields });
  return { member, organization };
}

async function allowNonSsoSignInMethods(organizationId: string) {
  const organization = await db.query.organizations.findFirst({
    where: eq(organizations.id, organizationId),
  });
  await db
    .update(organizations)
    .set({ settings: { ...organization?.settings, allow_non_sso_sign_in_methods: true } })
    .where(eq(organizations.id, organizationId));
}

async function addProvider(userId: string, provider: 'github' | 'google' | 'openai') {
  await db.insert(user_auth_provider).values({
    kilo_user_id: userId,
    provider,
    provider_account_id: `${provider}-${randomUUID()}`,
    email: `${provider}-${randomUUID()}@example.net`,
    avatar_url: '',
  });
}

async function providersOf(userId: string) {
  const rows = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, userId));
  return rows.map(row => row.provider).sort();
}

function refusedWith(code: string) {
  return expect.objectContaining({
    cause: expect.objectContaining({ upstreamCode: code }),
  });
}

/** Requests a code and returns the code that the email would carry. */
async function requestCode(
  caller: SessionCaller,
  change: 'link' | 'unlink',
  provider: AuthProviderId
) {
  mockSendCode.mockClear();
  const { challengeId } = await caller.user.requestSignInMethodChangeCode({ change, provider });
  const [[, props]] = mockSendCode.mock.calls;
  return { code: props.code, challengeId };
}

function wrongCode(code: string) {
  return code === '000000' ? '000001' : '000000';
}

/** Moves the account's codes back in time, as if `seconds` had passed. */
async function passTime(user: User, seconds: number) {
  const shift = sql`make_interval(secs => ${seconds}::double precision)`;
  await db
    .update(magic_link_tokens)
    .set({
      created_at: sql`${magic_link_tokens.created_at} - ${shift}`,
      expires_at: sql`${magic_link_tokens.expires_at} - ${shift}`,
    })
    .where(eq(magic_link_tokens.email, normalizeEmail(user.google_user_email)));
}

beforeEach(() => {
  cookieStore.clear();
  mockCredentialSession = null;
  mockCredentialSessionFamily = 'nextauth';
  jest.mocked(requiresWebAuthorityHold).mockResolvedValue(false);
  mockCreateLinkingSession.mockReset();
  mockCreateLinkingSession.mockResolvedValue({
    fingerprint: CONNECT_LINKING_FINGERPRINT,
    openAiIntentId: CONNECT_INTENT_ID,
  });
  mockBuildOpenAiConnectAuthorization.mockReset();
  mockBuildOpenAiConnectAuthorization.mockResolvedValue({
    url: CONNECT_AUTH_URL,
    state: CONNECT_STATE,
    nonce: 'connect-nonce-fixture',
    codeVerifier: 'connect-code-verifier-fixture',
    redirectUri: CONNECT_REDIRECT_URI,
  });
  mockReadBrowserAuthority.mockReset();
  mockReadBrowserAuthority.mockResolvedValue({
    kind: 'initial',
    authority: CONNECT_AUTHORITY,
  });
  mockStoreBrowserContinuation.mockReset();
  mockStoreBrowserContinuation.mockResolvedValue(true);
  mockStartUtsLink.mockReset();
  mockStartUtsLink.mockResolvedValue({
    kind: 'started',
    linkStartUrl: UTS_LINK_START_URL,
    expiresAt: Math.floor(Date.now() / 1000) + 120,
  });
  mockSendCode.mockReset();
  mockSendCode.mockResolvedValue({ sent: true });
  mockSendRemoved.mockReset();
  mockSendRemoved.mockResolvedValue({ sent: true });
  mockSendAdded.mockReset();
  mockSendAdded.mockResolvedValue({ sent: true });
});

describe('user.requestSignInMethodChangeCode', () => {
  it('refuses an API token, even when the request also carries a browser session', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createCallerForUser(user.id);

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired));
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  it('sends the code to the primary email address and enforces the resend cooldown', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    const { challengeId } = await caller.user.requestSignInMethodChangeCode({
      change: 'link',
      provider: 'github',
    });
    expect(challengeId).toEqual(expect.any(String));
    expect(mockSendCode).toHaveBeenCalledWith(
      user.google_user_email,
      expect.objectContaining({ change: 'link', providerName: 'GitHub', expiresInMinutes: 10 })
    );

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeCooldown));
  });

  it('reports a send failure and lets the person try again at once', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    mockSendCode.mockResolvedValueOnce({ sent: false, reason: 'provider_not_configured' });
    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeSendFailed));

    mockSendCode.mockRejectedValueOnce(new Error('mail API down'));
    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeSendFailed));

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).resolves.toEqual(expect.objectContaining({ expiresInMinutes: 10 }));
  });
});

describe('user.linkAuthProvider', () => {
  it('refuses an API token', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createCallerForUser(user.id);

    await expect(caller.user.linkAuthProvider({ provider: 'openai' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired)
    );
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('refuses a native app session', async () => {
    const user = await insertUser();
    const [deviceSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    const caller = await createNativeCallerForUser(user.id, deviceSession.id);

    await expect(caller.user.linkAuthProvider({ provider: 'github' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired)
    );
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('refuses a browser session whose cookie names another account', async () => {
    const user = await insertUser();
    const other = await insertUser();
    await setSessionCookie(other);
    const caller = await createSessionCallerForUser(user.id);

    await expect(caller.user.linkAuthProvider({ provider: 'openai' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired)
    );
  });

  it('asks a browser session that signed in before session ids to sign in again', async () => {
    const user = await insertUser();
    await setSessionCookie(user, { webSessionId: undefined });
    const caller = await createSessionCallerForUser(user.id);

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired));
    await expect(caller.user.linkAuthProvider({ provider: 'github' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired)
    );
    expect(mockSendCode).not.toHaveBeenCalled();
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('refuses a fresh browser session that sends no code', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    await expect(caller.user.linkAuthProvider({ provider: 'github' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid)
    );
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('refuses a wrong code, then accepts the right code once only', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'github');

    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code: wrongCode(code), challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();

    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(mockCreateLinkingSession).toHaveBeenCalledTimes(1);

    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    expect(mockCreateLinkingSession).toHaveBeenCalledTimes(1);
  });

  it('refuses an expired code', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'github');
    await db
      .update(magic_link_tokens)
      .set({
        created_at: new Date(Date.now() - 60 * 60_000).toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(magic_link_tokens.challenge_id, challengeId));

    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('refuses a code made for another change, provider, browser session or user', async () => {
    const user = await insertUser();
    // The unlink code needs a method that can be unlinked.
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    const unlinkCode = await requestCode(caller, 'unlink', 'github');
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', ...unlinkCode })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));

    await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, user.google_user_email));
    const gitlabCode = await requestCode(caller, 'link', 'gitlab');
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', ...gitlabCode })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));

    await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, user.google_user_email));
    const sessionCode = await requestCode(caller, 'link', 'github');
    // The same account signs in again in another browser session.
    await setSessionCookie(user);
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', ...sessionCode })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));

    const other = await insertUser();
    await setSessionCookie(other);
    const otherCaller = await createSessionCallerForUser(other.id);
    const otherCode = await requestCode(otherCaller, 'link', 'github');
    await setSessionCookie(user);
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', ...otherCode })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));

    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('locks the code after too many wrong codes and sends no new code', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'github');

    for (let attempt = 1; attempt < 5; attempt++) {
      await expect(
        caller.user.linkAuthProvider({ provider: 'github', code: wrongCode(code), challengeId })
      ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    }
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code: wrongCode(code), challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked));
    // The right code does not work after the lock.
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked));

    mockSendCode.mockClear();
    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked));
    expect(mockSendCode).not.toHaveBeenCalled();
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('counts wrong codes across new codes, so a new code does not reset the limit', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const first = await requestCode(caller, 'link', 'github');

    for (let attempt = 1; attempt < 5; attempt++) {
      await expect(
        caller.user.linkAuthProvider({
          provider: 'github',
          code: wrongCode(first.code),
          challengeId: first.challengeId,
        })
      ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    }

    // Past the resend cooldown, a new code still carries the four wrong codes.
    await passTime(user, 61);
    const second = await requestCode(caller, 'link', 'github');
    await expect(
      caller.user.linkAuthProvider({
        provider: 'github',
        code: wrongCode(second.code),
        challengeId: second.challengeId,
      })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked));
    await expect(caller.user.linkAuthProvider({ provider: 'github', ...second })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked)
    );
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('keeps the lock for 15 minutes from the fifth wrong code, not from when the code was sent', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'github');
    // The code was sent 9 minutes ago and still works.
    await passTime(user, 9 * 60);

    for (let attempt = 1; attempt < 5; attempt++) {
      await expect(
        caller.user.linkAuthProvider({ provider: 'github', code: wrongCode(code), challengeId })
      ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    }
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code: wrongCode(code), challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked));

    // 14 minutes after the fifth wrong code, 23 after the code was sent.
    await passTime(user, 14 * 60);
    mockSendCode.mockClear();
    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked));
    expect(mockSendCode).not.toHaveBeenCalled();

    await passTime(user, 61);
    const fresh = await requestCode(caller, 'link', 'github');
    await expect(caller.user.linkAuthProvider({ provider: 'github', ...fresh })).resolves.toEqual({
      success: true,
    });
  });

  it('starts a link for every offered provider with its code, bound to this browser session', async () => {
    const user = await insertUser();
    await setSessionCookie(user, { webSessionId: 'web-session-link-start' });
    const caller = await createSessionCallerForUser(user.id);

    for (const { id } of AccountLinkingProviders) {
      mockCreateLinkingSession.mockClear();
      // Each code send counts against the per-account hourly mailbox cap
      // (5/hour), so backdate prior sends past the window between providers;
      // the cap itself stays enforced for real bursts.
      await passTime(user, 60 * 60 + 1);
      const { code, challengeId } = await requestCode(caller, 'link', id);
      await expect(
        caller.user.linkAuthProvider({ provider: id, code, challengeId })
      ).resolves.toEqual({ success: true });
      expect(mockCreateLinkingSession).toHaveBeenCalledWith({
        existingUserId: user.id,
        webSessionId: 'web-session-link-start',
        targetProvider: id,
        organizationId: undefined,
        chatGptScope: undefined,
        ...(id === 'openai' ? { openAiIntent: 'link' } : {}),
      });
    }

    // A method the card does not offer must not get a code or a linking session.
    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'workos' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it.each([
    { flag: 'on', choice: undefined, expected: 'link' },
    { flag: 'on', choice: 'connect', expected: 'connect' },
    { flag: 'off', choice: undefined, expected: undefined },
    { flag: 'off', choice: 'connect', expected: 'connect' },
  ] as const)(
    'ChatGPT link start signs only the selected intent ($flag, $choice)',
    async ({ flag, choice, expected }) => {
      const prior = process.env;
      process.env = {
        ...prior,
        VERCEL_ENV: 'development',
        VERCEL_TARGET_ENV: flag === 'on' ? 'development' : 'preview',
      };
      delete process.env.VERCEL;
      try {
        const user = await insertUser();
        await setSessionCookie(user, { webSessionId: 'web-session-chatgpt-link-start' });
        const caller = await createSessionCallerForUser(user.id);
        const { code, challengeId } = await requestCode(caller, 'link', 'openai');
        await expect(
          caller.user.linkAuthProvider({
            provider: 'openai',
            openAiIntent: choice,
            code,
            challengeId,
          })
        ).resolves.toEqual(
          choice === 'connect'
            ? { success: true, redirectUrl: CONNECT_AUTH_URL }
            : { success: true }
        );
        expect(mockCreateLinkingSession).toHaveBeenCalledWith({
          existingUserId: user.id,
          webSessionId: 'web-session-chatgpt-link-start',
          targetProvider: 'openai',
          organizationId: undefined,
          chatGptScope: undefined,
          ...(expected === undefined ? {} : { openAiIntent: expected }),
        });
      } finally {
        process.env = prior;
      }
    }
  );

  it('refuses a link for an SSO domain whose organization does not allow other methods', async () => {
    const { member, organization } = await insertSsoMember();
    await setSessionCookie(member, {
      authProvider: 'workos',
      ssoSourceOrganizationId: organization.id,
    });
    const caller = await createSessionCallerForUser(member.id);

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.ssoLinkNotAllowed));
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  it('allows a ChatGPT link for an SSO domain whose organization does not allow other methods', async () => {
    const { member, organization } = await insertSsoMember();
    await setSessionCookie(member, {
      authProvider: 'workos',
      ssoSourceOrganizationId: organization.id,
    });
    const caller = await createSessionCallerForUser(member.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'openai');

    await expect(
      caller.user.linkAuthProvider({ provider: 'openai', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(mockCreateLinkingSession).toHaveBeenCalledWith(
      expect.objectContaining({ existingUserId: member.id, targetProvider: 'openai' })
    );
  });

  it('allows the link for an SSO domain once the organization allows it', async () => {
    const { member, organization } = await insertSsoMember();
    await allowNonSsoSignInMethods(organization.id);
    await setSessionCookie(member, {
      authProvider: 'workos',
      ssoSourceOrganizationId: organization.id,
    });
    const caller = await createSessionCallerForUser(member.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'openai');

    await expect(
      caller.user.linkAuthProvider({ provider: 'openai', code, challengeId })
    ).resolves.toEqual({ success: true });
  });

  it('authorizes an organization ChatGPT link by real membership, never the platform-admin flag', async () => {
    const owner = await insertUser();
    const organization = await createTestOrganization('ChatGPT link org', owner.id, 0);

    // Each scope uses its own platform admin, so neither attempt meets the
    // resend cooldown of the other's code.
    for (const chatGptScope of [undefined, 'shared_services'] as const) {
      const admin = await insertUser({ is_admin: true });
      await setSessionCookie(admin, { webSessionId: `web-session-staff-link-${randomUUID()}` });
      const staffCaller = await createSessionCallerForUser(admin.id);
      const { code, challengeId } = await requestCode(staffCaller, 'link', 'openai');
      mockCreateLinkingSession.mockClear();
      const events: AdminAccessEvent[] = [];
      setAdminAccessSinkForTest(event => events.push(event));
      try {
        await expect(
          staffCaller.user.linkAuthProvider({
            provider: 'openai',
            code,
            challengeId,
            organizationId: organization.id,
            chatGptScope,
            openAiIntent: 'connect',
          })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You do not have access to this organization',
        });
      } finally {
        setAdminAccessSinkForTest(null);
      }
      // The refusal starts no linking session, records no staff access and
      // leaves the code unspent.
      expect(mockCreateLinkingSession).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      await expect(
        staffCaller.user.linkAuthProvider({ provider: 'openai', code, challengeId })
      ).resolves.toEqual({ success: true });
      expect(mockCreateLinkingSession).toHaveBeenCalledWith(
        expect.objectContaining({ existingUserId: admin.id, organizationId: undefined })
      );
    }

    await setSessionCookie(owner, { webSessionId: 'web-session-owner-link' });
    const ownerCaller = await createSessionCallerForUser(owner.id);
    const { code, challengeId } = await requestCode(ownerCaller, 'link', 'openai');
    mockCreateLinkingSession.mockClear();
    await expect(
      ownerCaller.user.linkAuthProvider({
        provider: 'openai',
        code,
        challengeId,
        organizationId: organization.id,
        chatGptScope: 'shared_services',
        openAiIntent: 'connect',
      })
    ).resolves.toEqual({ success: true, redirectUrl: CONNECT_AUTH_URL });
    expect(mockCreateLinkingSession).toHaveBeenCalledWith({
      existingUserId: owner.id,
      webSessionId: 'web-session-owner-link',
      targetProvider: 'openai',
      organizationId: organization.id,
      chatGptScope: 'shared_services',
      openAiIntent: 'connect',
    });
    expect(cookieStore.get(`kilo-openai-connect-${CONNECT_STATE}`)).toEqual({
      name: `kilo-openai-connect-${CONNECT_STATE}`,
      value: CONNECT_STATE,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: false,
        maxAge: 900,
      },
    });
    expect(mockStoreBrowserContinuation).toHaveBeenCalledWith(
      `openai-connect:${CONNECT_STATE}`,
      expect.objectContaining({
        binding_hash: CONNECT_AUTHORITY.binding_hash,
        generation: CONNECT_AUTHORITY.generation,
      }),
      {
        kind: 'oauth_start',
        user_id: owner.id,
        facts: {
          standaloneConnect: true,
          codeVerifier: 'connect-code-verifier-fixture',
          nonce: 'connect-nonce-fixture',
          redirectUri: CONNECT_REDIRECT_URI,
          returnPath: `/organizations/${organization.id}/byok`,
          openAiLink: {
            kind: 'connect',
            fingerprint: CONNECT_LINKING_FINGERPRINT,
            intentId: CONNECT_INTENT_ID,
          },
        },
      },
      900
    );
  });

  it('starts ChatGPT OAuth in the link call and reuses a newly bootstrapped browser binding', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'openai');
    const expires = new Date('2099-01-01T00:00:00.000Z');
    mockCreateLinkingSession.mockResolvedValueOnce({
      fingerprint: CONNECT_LINKING_FINGERPRINT,
      openAiIntentId: CONNECT_INTENT_ID,
      bindingCookie: {
        name: '__Host-kilo-web-binding-fixture',
        value: 'binding-value-fixture',
        expires,
      },
    });
    mockReadBrowserAuthority.mockResolvedValueOnce({
      kind: 'current',
      authority: {
        ...CONNECT_AUTHORITY,
        state: 'live',
        family: 'nextauth',
        user_id: user.id,
        credential_hash: 'credential-hash-fixture',
      } as BrowserAuthority,
      credential: 'credential-fixture',
    });

    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).resolves.toEqual({ success: true, redirectUrl: CONNECT_AUTH_URL });
    expect(mockReadBrowserAuthority).toHaveBeenCalledWith(
      expect.stringContaining('__Host-kilo-web-binding-fixture=binding-value-fixture'),
      false
    );
    expect(mockStoreBrowserContinuation).toHaveBeenCalledWith(
      `openai-connect:${CONNECT_STATE}`,
      expect.objectContaining({ user_id: user.id }),
      expect.objectContaining({
        user_id: user.id,
        facts: expect.objectContaining({ returnPath: '/byok' }),
      }),
      900
    );
    expect(cookieStore.has(`kilo-openai-connect-${CONNECT_STATE}`)).toBe(true);
  });

  it('refuses ChatGPT OAuth while a browser authority reservation is live', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'openai');
    mockReadBrowserAuthority.mockResolvedValueOnce({
      kind: 'current',
      authority: {
        ...CONNECT_AUTHORITY,
        state: 'live',
        family: 'nextauth',
        user_id: user.id,
        credential_hash: 'credential-hash-fixture',
        reservation_hash: 'reservation-hash-fixture',
        reservation_action: 'issue',
        reservation_expires_at: new Date(Date.now() + 60_000).toISOString(),
      } as BrowserAuthority,
      credential: 'credential-fixture',
    });

    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockBuildOpenAiConnectAuthorization).not.toHaveBeenCalled();
    expect(mockStoreBrowserContinuation).not.toHaveBeenCalled();
    expect(cookieStore.has(`kilo-openai-connect-${CONNECT_STATE}`)).toBe(false);
  });

  it('refuses to return a redirect when the OAuth continuation cannot be stored', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'link', 'openai');
    mockStoreBrowserContinuation.mockResolvedValueOnce(false);

    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(cookieStore.has(`kilo-openai-connect-${CONNECT_STATE}`)).toBe(false);
  });
});

describe('user.unlinkAuthProvider', () => {
  it('refuses an API token and keeps the method', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    const caller = await createCallerForUser(user.id);

    await expect(caller.user.unlinkAuthProvider({ provider: 'github' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired)
    );
    expect(await providersOf(user.id)).toEqual(['github', 'google']);
  });

  it('refuses a fresh browser session without a code and keeps the method', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    await expect(caller.user.unlinkAuthProvider({ provider: 'github' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid)
    );
    expect(await providersOf(user.id)).toEqual(['github', 'google']);
    expect(mockSendRemoved).not.toHaveBeenCalled();
  });

  it('sends no code for an unlink that would remove the last method or a method not linked', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'unlink', provider: 'google' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_REFUSAL_CODES.lastMethod));

    await addProvider(user.id, 'github');
    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'unlink', provider: 'gitlab' })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_REFUSAL_CODES.notLinked));
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  it('does not spend the code when the unlink is refused', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');

    await db
      .delete(user_auth_provider)
      .where(
        and(eq(user_auth_provider.kilo_user_id, user.id), eq(user_auth_provider.provider, 'google'))
      );
    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_REFUSAL_CODES.lastMethod));
    expect(await providersOf(user.id)).toEqual(['github']);
    expect(mockSendRemoved).not.toHaveBeenCalled();

    await addProvider(user.id, 'google');
    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(await providersOf(user.id)).toEqual(['google']);
    expect(mockSendRemoved).toHaveBeenCalledTimes(1);
  });

  it('unlinks with the code, writes the admin audit row and sends the notice', async () => {
    const admin = await insertUser({ is_admin: true });
    await addProvider(admin.id, 'google');
    await addProvider(admin.id, 'github');
    await setSessionCookie(admin);
    const caller = await createSessionCallerForUser(admin.id);
    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');

    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });

    expect(await providersOf(admin.id)).toEqual(['google']);
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, admin.id),
          eq(admin_action_audit_logs.action, 'admin.sign_in_method.unlink')
        )
      );
    expect(rows).toEqual([
      expect.objectContaining({
        target_type: 'user',
        target_id: admin.id,
        metadata: { provider: 'github' },
      }),
    ]);
    expect(mockSendRemoved).toHaveBeenCalledWith(
      admin.google_user_email,
      'GitHub',
      EXPECTED_DETAILS
    );
  });

  it('keeps the unlink when the notice email fails', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');
    mockSendRemoved.mockRejectedValueOnce(new Error('mail API down'));

    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(await providersOf(user.id)).toEqual(['google']);
  });

  it('writes the organization audit row for an SSO member', async () => {
    const { member, organization } = await insertSsoMember();
    await addProvider(member.id, 'google');
    await addProvider(member.id, 'github');
    await setSessionCookie(member, {
      authProvider: 'workos',
      ssoSourceOrganizationId: organization.id,
    });
    const caller = await createSessionCallerForUser(member.id);
    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');

    await caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId });

    const rows = await db
      .select()
      .from(organization_audit_logs)
      .where(
        and(
          eq(organization_audit_logs.organization_id, organization.id),
          eq(organization_audit_logs.actor_id, member.id)
        )
      );
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'organization.user.unlink_sign_in_method',
        message: 'User unlinked a GitHub sign-in method',
      }),
    ]);
  });

  it('keeps the one-time code when the account copy must retry', async () => {
    const user = await insertUser({
      google_user_email: `copy-code-${randomUUID()}@gmail.com`,
    });
    // A Google row whose address is the account's own proves the mirror's primary.
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'google',
      provider_account_id: `google-${user.id}`,
      email: user.google_user_email,
      avatar_url: '',
    });
    await addProvider(user.id, 'github');
    await enqueueUtsAccountImport(user.id);
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');

    mockDeliverAccountImport
      .mockResolvedValue({ result: { outcome: 'imported' } })
      .mockResolvedValueOnce({ result: { outcome: 'unavailable' } });

    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.copyPending));
    expect(await providersOf(user.id)).toEqual(['github', 'google']);

    // The retry settles the copy and succeeds with the same code: it was never spent.
    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(await providersOf(user.id)).toEqual(['google']);
  });
});

describe('UTS browser sessions', () => {
  const testUtsSession = {
    handle: 'test-uts-handle',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    generation: '00000000-0000-4000-8000-000000000001',
    reservationLive: false,
    sso: null,
  } as const;

  it('forwards the ChatGPT connect intent from a UTS browser session', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, { browserSessionFamily: 'uts' });

    const { code, challengeId } = await requestCode(caller, 'link', 'openai');
    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).resolves.toEqual({ success: true, redirectUrl: CONNECT_AUTH_URL });
    expect(mockCreateLinkingSession).toHaveBeenCalledWith(
      expect.objectContaining({
        existingUserId: user.id,
        targetProvider: 'openai',
        openAiIntent: 'connect',
      })
    );
  });

  it('starts a non-OpenAI link on the issuer while UTS serves sign-in', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: testUtsSession,
    });

    const { code, challengeId } = await requestCode(caller, 'link', 'github');
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true, redirectUrl: UTS_LINK_START_URL });
    expect(mockStartUtsLink).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'github', returnPath: '/connected-accounts' })
    );
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
    // The code is spent: the same code cannot start a second link.
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid));
    expect(mockStartUtsLink).toHaveBeenCalledTimes(1);
  });

  it('names Claude by its UTS provider and returns to the page the card names', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: testUtsSession,
    });

    const { code, challengeId } = await requestCode(caller, 'link', 'claude');
    await caller.user.linkAuthProvider({
      provider: 'claude',
      code,
      challengeId,
      callbackPath: '/app-shell/connected-accounts',
    });
    expect(mockStartUtsLink).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'anthropic',
        returnPath: '/app-shell/connected-accounts',
      })
    );
  });

  it.each(['//evil.example', 'https://evil.example/x', '/api/trpc', '/a/../b', 'relative'])(
    'refuses the callback path %s before the code is spent',
    async callbackPath => {
      const user = await insertUser();
      await setSessionCookie(user);
      mockCredentialSessionFamily = 'uts';
      const caller = await createSessionCallerForUser(user.id, {
        browserSessionFamily: 'uts',
        utsBrowserSession: testUtsSession,
      });
      const { code, challengeId } = await requestCode(caller, 'link', 'github');

      await expect(
        caller.user.linkAuthProvider({ provider: 'github', code, challengeId, callbackPath })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockStartUtsLink).not.toHaveBeenCalled();
      await expect(
        caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
      ).resolves.toEqual({ success: true, redirectUrl: UTS_LINK_START_URL });
    }
  );

  it('asks a UTS session that UTS no longer knows to sign in again', async () => {
    mockStartUtsLink.mockResolvedValue({ kind: 'invalid_session' });
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: testUtsSession,
    });

    const { code, challengeId } = await requestCode(caller, 'link', 'github');
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired));
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('answers a retryable refusal when UTS cannot start the link', async () => {
    mockStartUtsLink.mockResolvedValue({ kind: 'retryable', retryAfterSeconds: 2 });
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: testUtsSession,
    });

    const { code, challengeId } = await requestCode(caller, 'link', 'github');
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();
  });

  it('keeps the NextAuth linking session for a NextAuth browser session', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    const { code, challengeId } = await requestCode(caller, 'link', 'github');
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(mockStartUtsLink).not.toHaveBeenCalled();
    expect(mockCreateLinkingSession).toHaveBeenCalledWith(
      expect.objectContaining({ existingUserId: user.id, targetProvider: 'github' })
    );
  });

  it('refuses an unscoped or in-flight UTS session without spending the code', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const validCaller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: testUtsSession,
    });
    const unscopedCaller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: { ...testUtsSession, generation: null },
    });
    const inFlightCaller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: { ...testUtsSession, reservationLive: true },
    });

    const { code, challengeId } = await requestCode(validCaller, 'link', 'github');
    await expect(
      unscopedCaller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired));
    await expect(
      inFlightCaller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired));
    expect(mockStartUtsLink).not.toHaveBeenCalled();

    // The code was not spent, so a valid session can still use it.
    await expect(
      validCaller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true, redirectUrl: UTS_LINK_START_URL });
  });

  it('refuses a non-OpenAI link after the UTS rollback without spending the code', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, {
      browserSessionFamily: 'uts',
      utsBrowserSession: testUtsSession,
    });
    const { code, challengeId } = await requestCode(caller, 'link', 'github');

    const prior = process.env;
    process.env = { ...prior, VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'preview' };
    delete process.env.VERCEL;
    try {
      mockSendCode.mockClear();
      await expect(
        caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'github' })
      ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired));
      expect(mockSendCode).not.toHaveBeenCalled();
      await expect(
        caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
      ).rejects.toEqual(refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired));
      expect(mockCreateLinkingSession).not.toHaveBeenCalled();
    } finally {
      process.env = prior;
    }

    // The refused attempt spent nothing, so the same code still works once the
    // deployment serves UTS again.
    await expect(
      caller.user.linkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true, redirectUrl: UTS_LINK_START_URL });
  });

  it('refuses a link code for a held account without that provider', async () => {
    jest.mocked(requiresWebAuthorityHold).mockResolvedValue(true);
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, { browserSessionFamily: 'uts' });

    await expect(
      caller.user.requestSignInMethodChangeCode({ change: 'link', provider: 'openai' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  it('refuses a link for a held account whose code predates the hold, then accepts it once clear', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, { browserSessionFamily: 'uts' });
    const { code, challengeId } = await requestCode(caller, 'link', 'openai');

    jest.mocked(requiresWebAuthorityHold).mockResolvedValue(true);
    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockCreateLinkingSession).not.toHaveBeenCalled();

    jest.mocked(requiresWebAuthorityHold).mockResolvedValue(false);
    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).resolves.toEqual({ success: true, redirectUrl: CONNECT_AUTH_URL });
  });

  it('lets a held account reconnect an already-linked ChatGPT provider', async () => {
    jest.mocked(requiresWebAuthorityHold).mockResolvedValue(true);
    const user = await insertUser();
    await addProvider(user.id, 'openai');
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, { browserSessionFamily: 'uts' });

    const { code, challengeId } = await requestCode(caller, 'link', 'openai');
    await expect(
      caller.user.linkAuthProvider({
        provider: 'openai',
        openAiIntent: 'connect',
        code,
        challengeId,
      })
    ).resolves.toEqual({ success: true, redirectUrl: CONNECT_AUTH_URL });
    expect(mockCreateLinkingSession).toHaveBeenCalledWith(
      expect.objectContaining({
        existingUserId: user.id,
        targetProvider: 'openai',
        openAiIntent: 'connect',
      })
    );
  });

  it('requests a code and unlinks a sign-in method from a UTS browser session', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    await setSessionCookie(user);
    mockCredentialSessionFamily = 'uts';
    const caller = await createSessionCallerForUser(user.id, { browserSessionFamily: 'uts' });

    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');
    await expect(
      caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId })
    ).resolves.toEqual({ success: true });
    expect(await providersOf(user.id)).toEqual(['google']);
  });
});

describe('linkAccountToExistingUser', () => {
  const identity = (email: string) => ({
    google_user_email: email,
    google_user_name: 'Linked',
    google_user_image_url: '',
    hosted_domain: '@@github@@',
    provider: 'github' as const,
    provider_account_id: `github-${randomUUID()}`,
    display_name: null,
  });

  it('writes the admin audit row with the request IP address when a method is linked to an admin', async () => {
    const admin = await insertUser({ is_admin: true });
    const events: AdminActionEvent[] = [];
    setAdminActionSinkForTest(event => events.push(event));

    try {
      const result = await linkAccountToExistingUser(admin.id, identity('linked@example.net'));
      expect(result.success).toBe(true);
    } finally {
      setAdminActionSinkForTest(null);
    }

    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, admin.id),
          eq(admin_action_audit_logs.action, 'admin.sign_in_method.link')
        )
      );
    expect(rows).toEqual([expect.objectContaining({ metadata: { provider: 'github' } })]);
    expect(events).toEqual([
      expect.objectContaining({ action: 'admin.sign_in_method.link', ip: '203.0.113.7' }),
    ]);
    // The provider account address is not recorded.
    expect(JSON.stringify(rows)).not.toContain('linked@example.net');
  });

  it('writes the organization audit row when a method is linked to an SSO member', async () => {
    const { member, organization } = await insertSsoMember();

    await linkAccountToExistingUser(member.id, identity('member-linked@example.net'));

    const rows = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'organization.user.link_sign_in_method',
        actor_id: member.id,
        message: 'User linked a GitHub sign-in method',
      }),
    ]);
  });

  it('sends the notice with the request IP address, location and browser', async () => {
    const user = await insertUser();

    await linkAccountToExistingUser(user.id, identity('notice@example.net'));

    expect(mockSendAdded).toHaveBeenCalledWith(
      user.google_user_email,
      'GitHub',
      { email: 'notice@example.net', displayName: null },
      { kind: 'added' },
      EXPECTED_DETAILS
    );
  });

  it('keeps the link when the notice email fails', async () => {
    const user = await insertUser();
    mockSendAdded.mockRejectedValueOnce(new Error('mail API down'));

    const result = await linkAccountToExistingUser(user.id, identity('fails@example.net'));

    expect(result.success).toBe(true);
    expect(await providersOf(user.id)).toContain('github');
  });
});

describe('sign-in method audit rows', () => {
  async function authRowsFor(userId: string) {
    return db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
  }

  it('records a refused link start with its refusal code', async () => {
    const user = await insertUser();
    await setSessionCookie(user);
    const caller = await createCallerForUser(user.id);

    await expect(caller.user.linkAuthProvider({ provider: 'openai' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired)
    );

    expect(await authRowsFor(user.id)).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.link',
        outcome: 'failure',
        user_id: user.id,
        method: 'openai',
        failure_reason: SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.browserSessionRequired,
        subject_email_hash: await authAuditEmailHash(user.google_user_email),
      }),
    ]);
  });

  it('records a refused unlink of the last sign-in method', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);

    await expect(caller.user.unlinkAuthProvider({ provider: 'google' })).rejects.toEqual(
      refusedWith(SIGN_IN_METHOD_REFUSAL_CODES.lastMethod)
    );

    expect(await providersOf(user.id)).toEqual(['google']);
    expect(await authRowsFor(user.id)).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.unlink',
        outcome: 'failure',
        user_id: user.id,
        method: 'google',
        failure_reason: SIGN_IN_METHOD_REFUSAL_CODES.lastMethod,
        subject_email_hash: await authAuditEmailHash(user.google_user_email),
      }),
    ]);
  });

  it('records one success row for an unlink', async () => {
    const user = await insertUser();
    await addProvider(user.id, 'google');
    await addProvider(user.id, 'github');
    await setSessionCookie(user);
    const caller = await createSessionCallerForUser(user.id);
    const { code, challengeId } = await requestCode(caller, 'unlink', 'github');

    await caller.user.unlinkAuthProvider({ provider: 'github', code, challengeId });

    expect(await authRowsFor(user.id)).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.unlink',
        outcome: 'success',
        user_id: user.id,
        method: 'github',
        failure_reason: null,
        subject_email_hash: await authAuditEmailHash(user.google_user_email),
      }),
    ]);
  });

  it('records a link for every account, not only admins and SSO members', async () => {
    const user = await insertUser();

    await linkAccountToExistingUser(user.id, {
      google_user_email: 'linked-identity@example.net',
      google_user_name: 'Linked',
      google_user_image_url: '',
      hosted_domain: '@@github@@',
      provider: 'github',
      provider_account_id: `github-${randomUUID()}`,
      display_name: null,
    });

    const rows = await authRowsFor(user.id);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.link',
        outcome: 'success',
        user_id: user.id,
        method: 'github',
        failure_reason: null,
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain('linked-identity');
    expect(JSON.stringify(rows)).not.toContain(user.google_user_email);
  });

  it('records a relink of the identity already attached as one no-op success row', async () => {
    const user = await insertUser();
    const relinked = {
      google_user_email: 'relinked-identity@example.net',
      google_user_name: 'Linked',
      google_user_image_url: '',
      hosted_domain: '@@github@@',
      provider: 'github' as const,
      provider_account_id: `github-${randomUUID()}`,
      display_name: null,
    };
    await linkAccountToExistingUser(user.id, relinked);

    const result = await linkAccountToExistingUser(user.id, relinked);

    expect(result.success).toBe(true);
    const rows = await authRowsFor(user.id);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'auth.sign_in_method.link', metadata: null }),
        expect.objectContaining({
          action: 'auth.sign_in_method.link',
          outcome: 'success',
          method: 'github',
          subject_email_hash: await authAuditEmailHash(user.google_user_email),
          metadata: { noop: true },
        }),
      ])
    );
    expect(mockSendAdded).toHaveBeenCalledTimes(1);
  });
});
