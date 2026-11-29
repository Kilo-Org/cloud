import { NextRequest } from 'next/server';
import type { Account, NextAuthOptions } from 'next-auth';
import jwt from 'jsonwebtoken';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { NEXTAUTH_SECRET } from '@/lib/web-config.server';
import {
  OPENAI_IDENTITY_SCOPE,
  OPENAI_ISSUER,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_SHARING_SCOPE,
} from '@kilocode/web-shared/lib/auth/openai/config';
import type {
  BrowserAuthority,
  BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { GET as DirectCallback, POST as StartRoute } from '@/app/api/auth/[...nextauth]/route';
import type { GET as CallbackRoute } from '@/app/auth/openai/callback/route';
import type { createAccountLinkingSession as CreateAccountLinkingSession } from '@/lib/account-linking-session';
import type * as Browser from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as Accounts from '@/lib/user';
import type * as Sessions from '@kilocode/web-shared/lib/user/server';
import type { findUserById as FindUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type { ensureMemberOrganizationAccess as EnsureMember } from '@kilocode/web-shared/routers/organizations/utils';
import type * as Connections from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { probeOpenAiChatGptEligibility as Eligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';

const app = 'https://app.kilo.ai';
const callback = `${app}/auth/openai/callback`;
const state = 'synthetic-correlation-state';
const org = '85c52d8b-e29d-4efd-8bc5-0c7cc9be4731';
const captchaGuid = '986ba374-7851-4564-b37d-ea0e4f5a4d2a';
const ip = '203.0.113.40';
const webSessionId = 'fixture-web-session';
const user = defineTestUser({ id: 'synthetic-owner', google_user_email: 'owner@gmail.com' });
const authority = {
  binding_hash: 'fixture-binding',
  generation: 'e98e90b0-10ac-4cf9-a0b8-895f61abc6a7',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
} as BrowserAuthority;
const cookieStore = new Map<string, string>();

jest.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': ip }),
  cookies: async () => ({
    get: (name: string) => ({ value: cookieStore.get(name) }),
    set: (name: string, value: string) => cookieStore.set(name, value),
    delete: (name: string) => cookieStore.delete(name),
  }),
}));
jest.mock('next-auth', () => ({
  ...jest.requireActual('next-auth'),
  __esModule: true,
  default: (options: NextAuthOptions) => (request: NextRequest) => mockFramework(options, request),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  replaceOAuthStartWithVerification: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromSession: jest.fn(),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@/lib/user', () => ({
  createOrUpdateUser: jest.fn(),
  findAndSyncExistingUser: jest.fn(),
  findUserIdByAuthProvider: jest.fn(),
  findUserByEmail: jest.fn(),
  getUserAuthProviders: jest.fn(),
  linkAccountToExistingUser: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isBlockedTLD: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: async () => false,
}));
jest.mock('@/lib/auth/sign-in-method-change', () => ({
  isSignInMethodLinkAllowed: async () => true,
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store'),
  saveOpenAiChatGptConnection: jest.fn(),
  markOpenAiChatGptNotEligible: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility', () => ({
  probeOpenAiChatGptEligibility: jest.fn(),
}));

// The fixture hands the real application callbacks a verified OIDC profile. It never
// calls a provider or replaces a security assertion that is made by the app itself.
const mockFramework = jest.fn<Promise<Response>, [NextAuthOptions, NextRequest]>();
let startRoute: typeof StartRoute;
let directCallback: typeof DirectCallback;
let callbackRoute: typeof CallbackRoute;
let authOptions: NextAuthOptions;
let createAccountLinkingSession: typeof CreateAccountLinkingSession;
let browser: jest.Mocked<typeof Browser>;
let accounts: jest.Mocked<typeof Accounts>;
let sessions: jest.Mocked<typeof Sessions>;
let findUserById: jest.MockedFunction<typeof FindUserById>;
let ensureMember: jest.MockedFunction<typeof EnsureMember>;
let connections: jest.Mocked<typeof Connections>;
let eligibility: jest.MockedFunction<typeof Eligibility>;
let continuation: BrowserContinuation | undefined;
const originalEnv = process.env;

// Load the handlers after SWC/Jest registers their boundary collaborators.
beforeAll(async () => {
  browser = jest.mocked(await import('@kilocode/web-shared/lib/uts-bff/web-browser-authority'));
  accounts = jest.mocked(await import('@/lib/user'));
  sessions = jest.mocked(await import('@kilocode/web-shared/lib/user/server'));
  ({ findUserById } = jest.mocked(await import('@kilocode/web-shared/lib/user/find-user-by-id')));
  ({ ensureMemberOrganizationAccess: ensureMember } = jest.mocked(
    await import('@kilocode/web-shared/routers/organizations/utils')
  ));
  connections = jest.mocked(
    await import('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store')
  );
  ({ probeOpenAiChatGptEligibility: eligibility } = jest.mocked(
    await import('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility')
  ));
  ({ createAccountLinkingSession } = await import('@/lib/account-linking-session'));
  ({ authOptions } = await import('@/lib/user/next-auth-options'));
  ({ POST: startRoute, GET: directCallback } = await import('@/app/api/auth/[...nextauth]/route'));
  ({ GET: callbackRoute } = await import('@/app/auth/openai/callback/route'));
});

const signInContext = { params: Promise.resolve({ nextauth: ['signin', 'openai'] }) };
const callbackContext = { params: Promise.resolve({ nextauth: ['callback', 'openai'] }) };
const openAiAccount = {
  type: 'oauth' as const,
  provider: 'openai',
  providerAccountId: 'verified-subject',
  access_token: 'synthetic-shared-access',
  refresh_token: 'synthetic-shared-refresh',
  scope: OPENAI_TOKEN_SHARING_SCOPE,
};
const openAiProfile = {
  sub: 'verified-subject',
  email: user.google_user_email,
  email_verified: true,
  // Even verified provider claims cannot select the owner of a Kilo connection.
  openAiChatGptOrganizationId: org,
  openAiChatGptSharedServices: true,
};
const callbackArgs = {
  account: openAiAccount,
  user: { id: openAiProfile.sub, email: openAiProfile.email },
  profile: openAiProfile,
};

let verifiedAccount: Account;

beforeEach(() => {
  jest.resetAllMocks();
  process.env = {
    ...originalEnv,
    UTS_BROWSER_SESSIONS: 'on',
    VERCEL_ENV: 'production',
    VERCEL: '1',
    VERCEL_TARGET_ENV: 'production',
  };
  cookieStore.clear();
  continuation = undefined;
  verifiedAccount = openAiAccount;
  browser.readBrowserAuthority.mockResolvedValue({ kind: 'initial', authority });
  browser.storeBrowserContinuation.mockImplementation(async (key, original, init) => {
    continuation = {
      proof_hash: key,
      binding_hash: original.binding_hash,
      generation: original.generation,
      user_id: null,
      captcha_guid: null,
      expires_at: '2099-01-01T00:00:00Z',
      facts: null,
      ...init,
    };
  });
  browser.readBrowserContinuation.mockImplementation(async (key, kind) =>
    continuation?.kind === kind && continuation.proof_hash === key ? continuation : undefined
  );
  browser.replaceOAuthStartWithVerification.mockResolvedValue(true);
  browser.consumeBrowserContinuation.mockImplementation(async () => {
    const consumed = continuation;
    continuation = undefined;
    return consumed;
  });
  findUserById.mockResolvedValue(user);
  accounts.findAndSyncExistingUser.mockResolvedValue(user);
  accounts.linkAccountToExistingUser.mockResolvedValue({ success: true, user });
  sessions.getUserFromSessionForCredentialIssuance.mockResolvedValue({
    user,
    authFailedResponse: null,
    webSessionId,
  });
  ensureMember.mockResolvedValue('owner');
  eligibility.mockResolvedValue(true);
  mockFramework.mockImplementation(async (options, request) => {
    if (request.nextUrl.pathname.endsWith('/signin/openai')) {
      const params = new URLSearchParams({ state });
      const provider = options.providers.find(provider => provider.id === 'openai');
      if (provider?.type !== 'oauth' || typeof provider.authorization !== 'object')
        throw new Error('Expected the OpenAI provider');
      for (const [key, value] of Object.entries(provider.authorization.params ?? {})) {
        params.set(key, String(value));
      }
      const headers = new Headers();
      for (const check of [
        options.cookies?.state,
        options.cookies?.pkceCodeVerifier,
        options.cookies?.nonce,
      ]) {
        if (check)
          headers.append('set-cookie', `${check.name}=framework-fixture; Path=/; HttpOnly`);
      }
      return Response.json({ url: `${OPENAI_ISSUER}/authorize?${params}` }, { headers });
    }
    if (request.nextUrl.searchParams.has('error')) {
      return new Response(null, {
        status: 302,
        headers: { location: '/api/auth/error?error=OAuthCallback' },
      });
    }
    const result = await options.callbacks?.signIn?.({ ...callbackArgs, account: verifiedAccount });
    if (typeof result !== 'string')
      throw new Error('The verified callback must not issue a raw session');
    return new Response(null, { status: 302, headers: { location: result } });
  });
});

afterEach(() => {
  process.env = originalEnv;
});

function start(body: URLSearchParams, query = '', origin = app) {
  return startRoute(
    new NextRequest(`${app}/api/auth/signin/openai${query}`, {
      method: 'POST',
      headers: { origin },
      body,
    }),
    signInContext
  );
}

function authorizationCookies(response: Response) {
  return response.headers.getSetCookie().map(value => value.split(';')[0]);
}

function finish(response: Response, extra = '', headers: Record<string, string> = {}) {
  const cookie = authorizationCookies(response).join('; ');
  return callbackRoute(
    new NextRequest(`${callback}?code=fixture-code&state=${state}${extra}`, {
      headers: { cookie, 'x-vercel-forwarded-for': ip, ...headers },
    }),
    {}
  );
}

function assertNoConnectionEffects() {
  expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
  expect(eligibility).not.toHaveBeenCalled();
  expect(connections.markOpenAiChatGptNotEligible).not.toHaveBeenCalled();
}

async function authorizeLink(intent: 'link' | 'connect', organizationId?: string) {
  await createAccountLinkingSession({
    existingUserId: user.id,
    targetProvider: 'openai',
    webSessionId,
    openAiIntent: intent,
    ...(organizationId ? { organizationId, chatGptScope: 'shared_services' } : {}),
  });
}

test.each([null, user.id])(
  'auth-only defers identity for account %s even if offered a delegated grant',
  async existingId => {
    accounts.findUserIdByAuthProvider.mockResolvedValue(existingId);
    await authorizeLink('connect', org);
    cookieStore.set(
      'turnstile_jwt',
      jwt.sign({ guid: captchaGuid, ip }, NEXTAUTH_SECRET, { algorithm: 'HS256', expiresIn: '5m' })
    );
    const started = await start(
      new URLSearchParams({ callbackUrl: '/users/after-sign-in?callbackPath=%2Fprofile' }),
      '?openAiIntent=connect&scope=offline_access&force_reconsent=true&redirect_uri=https://other.test/receive&state=other-state'
    );
    expect(started.status).toBe(200);
    const target = new URL((await started.json()).url);
    expect(target.searchParams.get('scope')).toBe(OPENAI_IDENTITY_SCOPE);
    expect(target.searchParams.get('resource')).toBe(OPENAI_RESOURCE);
    expect(target.searchParams.has('force_reconsent')).toBe(false);
    expect(mockFramework.mock.calls[0][1].nextUrl.search).toBe('');
    expect(continuation?.facts).not.toHaveProperty('openAiLink');

    const response = await finish(
      started,
      '&scope=offline_access&openAiIntent=connect&callbackUrl=https://other.test'
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringContaining('kilo-web-sign-in-proof-'),
    ]);
    expect(mockFramework.mock.calls[1][1].nextUrl.searchParams.has('callbackUrl')).toBe(false);
    expect(
      mockFramework.mock.calls[1][0].providers.find(provider => provider.id === 'openai')
    ).toMatchObject({
      issuer: OPENAI_ISSUER,
      checks: ['pkce', 'state', 'nonce'],
      idToken: true,
    });
    const [, , , facts, captcha, owner] = browser.replaceOAuthStartWithVerification.mock.calls[0];
    expect(facts).toEqual({
      account: expect.objectContaining({
        provider: 'openai',
        provider_account_id: `${OPENAI_ISSUER}#verified-subject`,
      }),
      verifiedEmail: true,
      githubMailboxProof: null,
      returnPath: '/users/after-sign-in?callbackPath=%2Fprofile',
    });
    expect(JSON.stringify(facts)).not.toContain('synthetic-shared');
    expect(captcha).toBe(captchaGuid);
    expect(owner).toBe(existingId ?? null);
    expect(cookieStore.has('account-linking-session')).toBe(true);
    expect(sessions.getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
    expect(accounts.createOrUpdateUser).not.toHaveBeenCalled();
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    assertNoConnectionEffects();
  }
);

test.each([undefined, org])(
  'an explicitly authorized connection uses the signed owner %s and claims the callback once',
  async organizationId => {
    await authorizeLink('connect', organizationId);
    const started = await start(
      new URLSearchParams({ openAiIntent: 'connect', callbackUrl: 'https://other.test' }),
      '?scope=openid'
    );
    expect(started.status).toBe(200);
    const target = new URL((await started.json()).url);
    expect(target.searchParams.get('scope')).toBe(OPENAI_TOKEN_SHARING_SCOPE);
    expect(target.searchParams.get('force_reconsent')).toBe('true');
    connections.saveOpenAiChatGptConnection.mockResolvedValue({ credentialKeyId: 'fixture-key' });
    const response = await finish(started);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      organizationId ? `/organizations/${org}/byok` : '/byok'
    );
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(accounts.linkAccountToExistingUser).toHaveBeenCalledWith(
      user.id,
      expect.objectContaining({
        provider: 'openai',
        provider_account_id: `${OPENAI_ISSUER}#verified-subject`,
      })
    );
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledWith(
      organizationId
        ? connections.openAiChatGptSharedServicesOwner(org)
        : { kiloUserId: user.id, organizationId: null },
      expect.objectContaining({
        access_token: openAiAccount.access_token,
        refresh_token: openAiAccount.refresh_token,
      }),
      user.id
    );
    expect(browser.consumeBrowserContinuation.mock.invocationCallOrder[0]).toBeLessThan(
      connections.saveOpenAiChatGptConnection.mock.invocationCallOrder[0]
    );
    expect(eligibility).toHaveBeenCalledWith(openAiAccount.access_token);
    if (organizationId) expect(ensureMember).toHaveBeenCalledWith(user, org, ['owner', 'admin']);
    expect((await finish(started)).status).toBe(503);
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledTimes(1);
  }
);

test('an ordinary identity link retains the session and cannot turn a returned grant into BYOK', async () => {
  await authorizeLink('link');
  const started = await start(
    new URLSearchParams({ openAiIntent: 'link', callbackUrl: '/connected-accounts?linked=openai' }),
    '?scope=offline_access'
  );
  expect(new URL((await started.json()).url).searchParams.get('scope')).toBe(OPENAI_IDENTITY_SCOPE);
  const response = await finish(started);
  expect(response.headers.get('location')).toBe('/connected-accounts?linked=openai');
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(accounts.linkAccountToExistingUser).toHaveBeenCalledTimes(1);
  assertNoConnectionEffects();
});

test.each(['missing', 'identity link', 'other web session', 'foreign origin', 'duplicate intent'])(
  'connect cannot start with %s',
  async fault => {
    if (fault !== 'missing') await authorizeLink(fault === 'identity link' ? 'link' : 'connect');
    if (fault === 'other web session')
      sessions.getUserFromSessionForCredentialIssuance.mockResolvedValue({
        user,
        authFailedResponse: null,
        webSessionId: 'other-session',
      });
    const body = new URLSearchParams({ openAiIntent: 'connect' });
    if (fault === 'duplicate intent') body.append('openAiIntent', 'link');
    const response = await start(body, '', fault === 'foreign origin' ? 'https://other.test' : app);
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockFramework).not.toHaveBeenCalled();
    expect(browser.storeBrowserContinuation).not.toHaveBeenCalled();
    assertNoConnectionEffects();
  }
);

test.each([
  'changed linking cookie',
  'expired or absent linking cookie',
  'other web session',
  'membership lost',
  'proof claim lost',
  'subject already linked',
])('connect cannot persist with %s', async fault => {
  await authorizeLink('connect', org);
  const started = await start(new URLSearchParams({ openAiIntent: 'connect' }));
  expect(started.status).toBe(200);
  if (fault === 'changed linking cookie') await authorizeLink('connect');
  if (fault === 'expired or absent linking cookie') cookieStore.delete('account-linking-session');
  if (fault === 'membership lost')
    ensureMember.mockRejectedValue(new Error('fixture membership denied'));
  if (fault === 'proof claim lost') browser.consumeBrowserContinuation.mockResolvedValue(undefined);
  if (fault === 'subject already linked')
    accounts.linkAccountToExistingUser.mockResolvedValue({
      success: false,
      error: 'ACCOUNT-ALREADY-LINKED',
    });
  if (fault === 'other web session')
    sessions.getUserFromSessionForCredentialIssuance.mockResolvedValue({
      user,
      authFailedResponse: null,
      webSessionId: 'other-session',
    });
  const response = await finish(started);
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toMatch(
    new RegExp(`^/organizations/${org}/byok\\?openai_error=`)
  );
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(accounts.createOrUpdateUser).not.toHaveBeenCalled();
  if (fault !== 'subject already linked')
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
  if (fault === 'changed linking cookie')
    expect(cookieStore.has('account-linking-session')).toBe(true);
  assertNoConnectionEffects();
});

test('malformed/direct callbacks and unavailable authority never reach NextAuth', async () => {
  const started = await start(new URLSearchParams({ callbackUrl: '/profile' }));
  expect(started.status).toBe(200);
  mockFramework.mockClear();
  expect((await finish(started, '&code=duplicate')).status).toBe(503);
  expect((await finish(started, '', { 'x-forwarded-host': 'other.test' })).status).toBe(503);
  expect(
    (await finish(started, '', { cookie: 'next-auth.state=raw; next-auth.session-token=raw' }))
      .status
  ).toBe(503);
  const missingNonce = authorizationCookies(started)
    .filter(value => !value.includes('-nonce='))
    .join('; ');
  expect((await finish(started, '', { cookie: missingNonce })).status).toBe(503);
  expect(
    (
      await directCallback(
        new NextRequest(`${app}/api/auth/callback/openai?code=fixture-code&state=${state}`),
        callbackContext
      )
    ).status
  ).toBe(503);
  browser.readBrowserContinuation.mockRejectedValue(new Error('fixture unavailable'));
  expect((await finish(started)).status).toBe(503);
  expect(mockFramework).not.toHaveBeenCalled();
  expect(browser.replaceOAuthStartWithVerification).not.toHaveBeenCalled();
  assertNoConnectionEffects();
});

test.each([false, true])(
  'provider refusal only returns to BYOK for the bound connect intent: %s',
  async connect => {
    await authorizeLink('connect', org);
    const started = await start(new URLSearchParams(connect ? { openAiIntent: 'connect' } : {}));
    const response = await callbackRoute(
      new NextRequest(`${callback}?error=access_denied&state=${state}`, {
        headers: { cookie: authorizationCookies(started).join('; ') },
      }),
      {}
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      connect
        ? `/organizations/${org}/byok?openai_error=OAuthCallback`
        : '/api/auth/error?error=OAuthCallback'
    );
    expect(browser.replaceOAuthStartWithVerification).not.toHaveBeenCalled();
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    expect(cookieStore.has('account-linking-session')).toBe(true);
    assertNoConnectionEffects();
  }
);

test('declining delegated scope leaves the existing connection untouched', async () => {
  await authorizeLink('connect');
  const started = await start(new URLSearchParams({ openAiIntent: 'connect' }));
  verifiedAccount = { ...openAiAccount, scope: OPENAI_IDENTITY_SCOPE, refresh_token: undefined };
  const response = await finish(started);
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/byok');
  assertNoConnectionEffects();
});

test('an OpenAI JWT issuance is rejected outright on the scoped arm', async () => {
  await expect(
    authOptions.callbacks?.jwt?.({ ...callbackArgs, trigger: 'signIn', token: {} })
  ).rejects.toThrow('scoped browser handoff');
  expect(accounts.findAndSyncExistingUser).not.toHaveBeenCalled();
  assertNoConnectionEffects();
});

test('flag-off keeps raw NextAuth options and the combined delegated sign-in', async () => {
  process.env.UTS_BROWSER_SESSIONS = 'off';
  const request = new NextRequest(
    `${app}/api/auth/signin/openai?scope=legacy&force_reconsent=true`,
    { method: 'POST', body: new URLSearchParams({ callbackUrl: '/profile' }) }
  );
  await startRoute(request, signInContext);
  expect(mockFramework.mock.calls[0]).toEqual([authOptions, request]);
  expect(browser.storeBrowserContinuation).not.toHaveBeenCalled();
  connections.saveOpenAiChatGptConnection.mockResolvedValue({ credentialKeyId: 'fixture-key' });
  await expect(
    authOptions.callbacks?.jwt?.({ ...callbackArgs, trigger: 'signIn', token: {} })
  ).resolves.toMatchObject({ kiloUserId: user.id });
  expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledTimes(1);
  expect(eligibility).toHaveBeenCalledTimes(1);
});
