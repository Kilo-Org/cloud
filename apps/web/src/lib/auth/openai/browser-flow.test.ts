import { NextRequest } from 'next/server';
import { dirname, join } from 'node:path';
import { inspect } from 'node:util';
import type { Account, LoggerInstance, NextAuthOptions } from 'next-auth';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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
import type { recordAuthEvent as RecordAuthEvent } from '@/lib/auth/auth-audit';
import type { probeOpenAiChatGptEligibility as Eligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';

const app = 'https://app.kilo.ai';
const callback = `${app}/auth/openai/callback`;
const state = 'synthetic-correlation-state';
const org = '85c52d8b-e29d-4efd-8bc5-0c7cc9be4731';
const binding = 'kilo-web-binding-fixture=fixture-cookie';
const ip = '203.0.113.40';
const webSessionId = 'fixture-web-session';
const verifiedExpiresAt = '2099-01-01T00:00:00.000Z';
const user = defineTestUser({ id: 'synthetic-owner', google_user_email: 'owner@gmail.com' });
const authority = {
  binding_hash: 'fixture-binding',
  generation: 'e98e90b0-10ac-4cf9-a0b8-895f61abc6a7',
  state: 'initial',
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
  createBrowserBinding: jest.fn(),
  createLegacyBrowserBinding: jest.fn(),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  replaceOAuthStartWithVerification: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
  consumeOpenAiConnectIntent: jest.fn(),
  readOpenAiConnectIntent: jest.fn(),
  registerOpenAiConnectIntent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => {
  const actual = jest.requireActual<typeof Sessions>('@kilocode/web-shared/lib/user/server');
  return {
    ...actual,
    sessionAuthOptions: { ...actual.sessionAuthOptions, debug: true },
    getUserFromSession: jest.fn(),
    getUserFromSessionForCredentialIssuance: jest.fn(),
  };
});
jest.mock('@/lib/user', () => ({
  createOrUpdateUser: jest.fn(),
  findAndSyncExistingUser: jest.fn(),
  findExistingUserByAuthProvider: jest.fn(),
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
  authorizeSignInMethodChange: async () => ({ refusal: null, ssoAuthority: null }),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
  effectiveMembershipRole: jest.fn(
    (rows: { role: string }[], roles?: readonly string[]) =>
      rows.find(row => !roles || roles.includes(row.role))?.role ?? null
  ),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store'),
  saveOpenAiChatGptConnection: jest.fn(),
  markOpenAiChatGptNotEligible: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility', () => ({
  probeOpenAiChatGptEligibility: jest.fn(),
}));

const mockSentryMessage = jest.fn();
const mockDebugLog = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual('@sentry/nextjs'),
  captureMessage: (...args: unknown[]) => mockSentryMessage(...args),
  captureException: (...args: unknown[]) => mockSentryMessage(...args),
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/constants'),
  IS_DEVELOPMENT: true,
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: (...args: unknown[]) => mockDebugLog(...args),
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
let recordAuthEvent: jest.MockedFunction<typeof RecordAuthEvent>;
let nextStateNumber: number;
const continuations = new Map<string, BrowserContinuation>();
const intents = new Map<string, BrowserContinuation>();
const stateByResponse = new WeakMap<Response, string>();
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
  const { readAuthOptions } = await import('@/lib/user/next-auth-options');
  authOptions = await readAuthOptions('openai');
  ({ POST: startRoute, GET: directCallback } = await import('@/app/api/auth/[...nextauth]/route'));
  ({ GET: callbackRoute } = await import('@/app/auth/openai/callback/route'));
  ({ recordAuthEvent } = jest.mocked(await import('@/lib/auth/auth-audit')));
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
    VERCEL_ENV: 'production',
    VERCEL: '1',
    VERCEL_TARGET_ENV: 'production',
  };
  cookieStore.clear();
  nextStateNumber = 0;
  continuations.clear();
  intents.clear();
  verifiedAccount = openAiAccount;
  browser.readBrowserAuthority.mockResolvedValue({ kind: 'initial', authority });
  browser.storeBrowserContinuation.mockImplementation(async (key, original, init) => {
    const continuation = {
      proof_hash: key,
      binding_hash: original.binding_hash,
      generation: original.generation,
      user_id: null,
      captcha_guid: null,
      expires_at: '2099-01-01T00:00:00Z',
      facts: null,
      ...init,
    };
    continuations.set(key, continuation);
    return true;
  });
  browser.readBrowserContinuation.mockImplementation(async (key, kind) => {
    const row = continuations.get(key);
    return row?.kind === kind ? row : undefined;
  });
  browser.replaceOAuthStartWithVerification.mockResolvedValue(true);
  browser.consumeBrowserContinuation.mockImplementation(async key => {
    const consumed = continuations.get(key);
    continuations.delete(key);
    return consumed;
  });
  browser.registerOpenAiConnectIntent.mockImplementation(async ({ intentId, userId }) => {
    intents.set(intentId, {
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'oauth_start',
      user_id: userId,
      proof_hash: intentId,
      captcha_guid: null,
      facts: null,
      expires_at: '2099-01-01T00:00:00Z',
    });
    return null;
  });
  browser.readOpenAiConnectIntent.mockImplementation(async id => intents.get(id));
  browser.consumeOpenAiConnectIntent.mockImplementation(async (key, expected, id, userId) => {
    const intent = intents.get(id);
    const start = continuations.get(key);
    if (
      !intent ||
      !start ||
      intent.user_id !== userId ||
      start.user_id !== userId ||
      intent.binding_hash !== expected.binding_hash ||
      start.binding_hash !== expected.binding_hash ||
      intent.generation !== expected.generation ||
      start.generation !== expected.generation
    )
      return false;
    intents.delete(id);
    continuations.delete(key);
    return true;
  });
  findUserById.mockResolvedValue(user);
  accounts.findAndSyncExistingUser.mockResolvedValue(user);
  accounts.findExistingUserByAuthProvider.mockResolvedValue(user);
  accounts.findUserIdByAuthProvider.mockResolvedValue(null);
  accounts.getUserAuthProviders.mockResolvedValue([]);
  accounts.linkAccountToExistingUser.mockResolvedValue({ success: true, user });
  sessions.getUserFromSessionForCredentialIssuance.mockResolvedValue({
    user,
    authFailedResponse: null,
    webSessionId,
    webSessionPepper: null,
    verifiedExpiresAt,
  });
  ensureMember.mockResolvedValue('owner');
  eligibility.mockResolvedValue(true);
  mockFramework.mockImplementation(async (options, request) => {
    if (request.nextUrl.pathname.endsWith('/signin/openai')) {
      const params = new URLSearchParams({
        state: nextStateNumber++ === 0 ? state : `${state}-${nextStateNumber}`,
      });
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

async function start(
  body: URLSearchParams,
  query = '',
  origin = app,
  headers: Record<string, string> = {}
) {
  const response = await startRoute(
    new NextRequest(`${app}/api/auth/signin/openai${query}`, {
      method: 'POST',
      headers: { origin, cookie: binding, ...headers },
      body,
    }),
    signInContext
  );
  const result = response.ok ? await response.clone().json() : null;
  const returnedState = result?.url && URL.parse(result.url)?.searchParams.get('state');
  if (typeof returnedState === 'string') stateByResponse.set(response, returnedState);
  return response;
}

function authorizationCookies(response: Response) {
  return response.headers.getSetCookie().map(value => value.split(';')[0]);
}

function finish(response: Response, extra = '', headers: Record<string, string> = {}) {
  const cookie = [binding, ...authorizationCookies(response)].join('; ');
  return callbackRoute(
    new NextRequest(
      `${callback}?code=fixture-code&state=${stateByResponse.get(response) ?? state}${extra}`,
      {
        headers: { cookie, 'x-vercel-forwarded-for': ip, ...headers },
      }
    ),
    {}
  );
}

function assertNoConnectionEffects() {
  expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
  expect(eligibility).not.toHaveBeenCalled();
  expect(connections.markOpenAiChatGptNotEligible).not.toHaveBeenCalled();
}

test('CSRF binds an anonymous browser or an independently verified legacy session', async () => {
  browser.readBrowserAuthority.mockResolvedValue({ kind: 'unbound' });
  browser.createBrowserBinding.mockResolvedValue('anonymous-test=1; Path=/');
  browser.createLegacyBrowserBinding.mockResolvedValue('legacy-test=1; Path=/');
  mockFramework.mockImplementation(async () => Response.json({ csrfToken: 'fixture-csrf' }));
  const csrf = (cookie: string | undefined) =>
    directCallback(
      new NextRequest(`${app}/api/auth/csrf`, {
        headers: { origin: app, ...(cookie === undefined ? {} : { cookie }) },
      }),
      { params: Promise.resolve({ nextauth: ['csrf'] }) }
    );

  expect((await csrf(undefined)).headers.getSetCookie()).toEqual(['anonymous-test=1; Path=/']);
  expect(sessions.getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
  const verified = await csrf('__Secure-next-auth.session-token.0=fixture-cookie-chunk');
  expect(verified.headers.getSetCookie()).toEqual(['legacy-test=1; Path=/']);
  expect(sessions.getUserFromSessionForCredentialIssuance).toHaveBeenCalledTimes(1);
  expect(browser.createLegacyBrowserBinding).toHaveBeenCalledWith(true, {
    userId: user.id,
    webSessionId,
    webSessionPepper: null,
  });
});

async function authorizeLink(intent: 'link' | 'connect', organizationId?: string) {
  await createAccountLinkingSession({
    existingUserId: user.id,
    targetProvider: 'openai',
    webSessionId,
    openAiIntent: intent,
    ...(organizationId ? { organizationId, chatGptScope: 'shared_services' } : {}),
  });
}

test.each(['', binding])(
  'a legacy OpenAI sign-in cannot start without an explicit intent (%s)',
  async cookie => {
    await authorizeLink('connect', org);
    const response = await start(
      new URLSearchParams({ callbackUrl: '/profile' }),
      '?openAiIntent=connect&scope=offline_access&force_reconsent=true',
      app,
      { cookie }
    );
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockFramework).not.toHaveBeenCalled();
    expect(browser.storeBrowserContinuation).not.toHaveBeenCalled();
    expect(accounts.createOrUpdateUser).not.toHaveBeenCalled();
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
      }),
      organizationId
        ? expect.objectContaining({
            beforeTx: expect.any(Function),
            assertAuthorized: expect.any(Function),
            afterLinkInTx: expect.any(Function),
          })
        : undefined,
      { ssoAuthority: null }
    );
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledWith(
      organizationId
        ? connections.openAiChatGptSharedServicesOwner(org)
        : { kiloUserId: user.id, organizationId: null },
      expect.objectContaining({
        access_token: openAiAccount.access_token,
        refresh_token: openAiAccount.refresh_token,
      }),
      user.id,
      organizationId
        ? expect.objectContaining({ assertAuthorized: expect.any(Function) })
        : undefined
    );
    const claimOrder = browser.consumeOpenAiConnectIntent.mock.invocationCallOrder[0];
    expect(
      sessions.getUserFromSessionForCredentialIssuance.mock.invocationCallOrder.at(-1)
    ).toBeLessThan(claimOrder);
    if (organizationId) expect(ensureMember.mock.invocationCallOrder[0]).toBeLessThan(claimOrder);
    expect(claimOrder).toBeLessThan(accounts.linkAccountToExistingUser.mock.invocationCallOrder[0]);
    expect(browser.consumeOpenAiConnectIntent.mock.invocationCallOrder[0]).toBeLessThan(
      connections.saveOpenAiChatGptConnection.mock.invocationCallOrder[0]
    );
    expect(eligibility).toHaveBeenCalledWith(openAiAccount.access_token);
    if (organizationId) expect(ensureMember).toHaveBeenCalledWith(user, org, ['owner', 'admin']);
    expect((await finish(started)).status).toBe(503);
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledTimes(1);
  }
);

test('two distinct OAuth states under one signed intent permit only one account link and connection', async () => {
  await authorizeLink('connect');
  const originalCookie = cookieStore.get('account-linking-session');
  const connect = () => start(new URLSearchParams({ openAiIntent: 'connect' }));
  const first = await connect();
  const second = await connect();
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(stateByResponse.get(first)).not.toBe(stateByResponse.get(second));
  expect(browser.registerOpenAiConnectIntent).toHaveBeenCalledTimes(1);
  connections.saveOpenAiChatGptConnection.mockResolvedValue({ credentialKeyId: 'fixture-key' });

  const replies = await Promise.all([finish(first), finish(second)]);
  expect(replies.map(reply => reply.headers.get('location')).sort()).toEqual([
    '/byok',
    '/byok?openai_error=LINKING-FAILED',
  ]);
  const [one, two] = browser.consumeOpenAiConnectIntent.mock.calls;
  expect(one[0]).not.toBe(two[0]);
  expect(one.slice(1)).toEqual(two.slice(1));
  expect(accounts.linkAccountToExistingUser).toHaveBeenCalledTimes(1);
  expect(accounts.createOrUpdateUser).not.toHaveBeenCalled();
  expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledTimes(1);
  expect(eligibility).toHaveBeenCalledTimes(1);
  expect(cookieStore.get('account-linking-session')).toBe(originalCookie);
  expect(recordAuthEvent).toHaveBeenCalledTimes(1);
  expect(recordAuthEvent).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      action: 'auth.sign_in_method.link',
      outcome: 'failure',
      failureReason: 'linking_failed',
      userId: user.id,
      method: 'openai',
    })
  );
  expect(mockSentryMessage).not.toHaveBeenCalled();
  expect((await connect()).status).toBe(503);
  expect(browser.registerOpenAiConnectIntent).toHaveBeenCalledTimes(1);
  expect(browser.storeBrowserContinuation).toHaveBeenCalledTimes(2);
});

test('a missing or cancelled DB intent cannot be restored by a still signed cookie', async () => {
  await authorizeLink('connect');
  intents.clear();
  mockFramework.mockClear();
  const refused = await start(new URLSearchParams({ openAiIntent: 'connect' }));
  expect(refused.status).toBe(503);
  expect(mockFramework).not.toHaveBeenCalled();
  expect(browser.storeBrowserContinuation).not.toHaveBeenCalled();
  expect(browser.registerOpenAiConnectIntent).toHaveBeenCalledTimes(1);
  assertNoConnectionEffects();
});

test('scoped OpenAI framework logging drops payloads across overlapping logger registrations', async () => {
  const entry = dirname(require.resolve('next-auth'));
  const { default: logger, setLogger } = jest.requireActual<{
    default: LoggerInstance;
    setLogger: (options: Partial<LoggerInstance>, debug?: boolean) => void;
  }>(join(entry, 'utils', 'logger.js'));
  const original = { ...logger };
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
  const { promise: sharedEmitted, resolve: markSharedEmitted } = Promise.withResolvers<void>();
  const { promise: resumed, resolve: resume } = Promise.withResolvers<void>();
  const { promise: webRegistered, resolve: resumeWithWeb } = Promise.withResolvers<void>();
  let finishing: Promise<Response> | undefined;
  const secrets = [
    'synthetic-issuer-id-logger',
    'synthetic-access-logger',
    'synthetic-refresh-logger',
  ];
  const metadata = {
    error: new Error(secrets.join(' ')),
    providerId: secrets[0],
    id_token: secrets[0],
    access_token: secrets[1],
    refresh_token: secrets[2],
    account: { providerAccountId: secrets[0] },
    callbackUrl: `https://fixture.invalid/${secrets[1]}`,
  };
  function emit() {
    logger.debug('OAUTH_CALLBACK_RESPONSE', metadata);
    Reflect.apply(logger.warn, logger, ['NEXTAUTH_URL', metadata]);
    Reflect.apply(logger.warn, logger, [secrets[1], metadata]);
    logger.error('OAUTH_CALLBACK_ERROR', metadata);
    logger.error(secrets[2], metadata);
  }

  try {
    await authorizeLink('link');
    const started = await start(new URLSearchParams({ openAiIntent: 'link' }));
    expect(started.status).toBe(200);
    expect(mockFramework.mock.calls[0][0].debug).toBe(false);
    mockFramework.mockImplementationOnce(async options => {
      setLogger(options.logger ?? {}, options.debug);
      expect(options.debug).toBe(false);
      emit();
      enter();
      await resumed;
      emit();
      markSharedEmitted();
      await webRegistered;
      emit();
      return new Response(null, { status: 302, headers: { location: '/api/auth/error' } });
    });
    finishing = finish(started);
    await Promise.race([
      entered,
      finishing.then(() => {
        throw new Error('Scoped callback did not reach the framework');
      }),
    ]);

    setLogger(sessions.sessionAuthOptions.logger, true);
    const legacyControl = { error: new Error('public legacy control') };
    logger.debug('LEGACY_DEBUG_CONTROL', { public: true });
    logger.error('LEGACY_ERROR_CONTROL', legacyControl);
    expect(mockDebugLog).toHaveBeenCalledWith('LEGACY_DEBUG_CONTROL', { public: true });
    expect(mockSentryMessage).toHaveBeenCalledWith(
      'LEGACY_ERROR_CONTROL',
      expect.objectContaining({
        level: 'error',
        extra: { args: [legacyControl] },
      })
    );
    resume();
    await Promise.race([
      sharedEmitted,
      finishing.then(() => {
        throw new Error('Scoped callback did not use the shared registration');
      }),
    ]);
    setLogger(authOptions.logger ?? {}, true);
    resumeWithWeb();
    expect((await finishing).status).toBe(302);

    expect(
      mockSentryMessage.mock.calls.filter(([code]) => code === 'OAUTH_CALLBACK_ERROR')
    ).toEqual(
      Array.from({ length: 3 }, () => [
        'OAUTH_CALLBACK_ERROR',
        expect.objectContaining({
          level: 'error',
          extra: { args: [{ providerId: 'openai' }] },
        }),
      ])
    );
    expect(mockSentryMessage.mock.calls.filter(([code]) => code === 'NEXTAUTH_URL')).toHaveLength(
      3
    );
    expect(recordAuthEvent).toHaveBeenCalledTimes(1);
    expect(recordAuthEvent).toHaveBeenCalledWith(expect.anything(), {
      action: 'auth.sign_in',
      outcome: 'failure',
      method: 'openai',
      failureReason: 'oauth_callback_error',
    });
    const emitted = inspect(
      [
        mockSentryMessage.mock.calls,
        mockDebugLog.mock.calls,
        recordAuthEvent.mock.calls,
        log.mock.calls,
        warn.mock.calls,
        error.mock.calls,
      ],
      { depth: null }
    );
    for (const sentinel of secrets) expect(emitted.includes(sentinel)).toBe(false);
  } finally {
    resume();
    resumeWithWeb();
    await finishing?.catch(() => undefined);
    setLogger(original, true);
    log.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
});

test('an ordinary identity link retains the session and cannot turn a returned grant into BYOK', async () => {
  await authorizeLink('link');
  const started = await start(
    new URLSearchParams({ openAiIntent: 'link', callbackUrl: '/connected-accounts?linked=openai' }),
    '?scope=offline_access'
  );
  const target = new URL((await started.json()).url);
  expect(target.searchParams.get('scope')).toBe(OPENAI_IDENTITY_SCOPE);
  expect(target.searchParams.get('resource')).toBe(OPENAI_RESOURCE);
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
  'subject belongs to another user',
  'account already has a different subject',
  'ownership race at link write',
])('connect cannot persist with %s', async fault => {
  await authorizeLink('connect', org);
  const started = await start(new URLSearchParams({ openAiIntent: 'connect' }));
  const [intentId] = intents.keys();
  expect(started.status).toBe(200);
  if (fault === 'changed linking cookie') await authorizeLink('connect');
  if (fault === 'expired or absent linking cookie') cookieStore.delete('account-linking-session');
  if (fault === 'membership lost')
    ensureMember.mockRejectedValue(new Error('fixture membership denied'));
  if (fault === 'proof claim lost') browser.consumeOpenAiConnectIntent.mockResolvedValue(false);
  if (fault === 'subject belongs to another user')
    accounts.findUserIdByAuthProvider.mockResolvedValue('other-kilo-user');
  if (fault === 'account already has a different subject')
    accounts.getUserAuthProviders.mockResolvedValue([
      {
        kilo_user_id: user.id,
        provider: 'openai',
        provider_account_id: 'other-openai-subject',
        email: user.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
        created_at: '',
        uts_import_proof: null,
      },
    ]);
  if (fault === 'ownership race at link write')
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
  // When the linking session itself is gone or changed, its scope is unavailable
  // and the legacy personal error parameter remains the backward-compatible default.
  // Every other refusal still has the scoped linking session and reports there.
  const errorParam =
    fault === 'changed linking cookie' || fault === 'expired or absent linking cookie'
      ? 'openai_error'
      : 'openai_shared_services_error';
  expect(response.headers.get('location')).toMatch(
    new RegExp(`^/organizations/${org}/byok\\?${errorParam}=`)
  );
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(accounts.createOrUpdateUser).not.toHaveBeenCalled();
  if (fault !== 'ownership race at link write')
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
  if (fault !== 'proof claim lost' && fault !== 'ownership race at link write') {
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
    expect(intents.has(intentId)).toBe(true);
  }
  expect(accounts.findAndSyncExistingUser).not.toHaveBeenCalled();
  expect(accounts.findExistingUserByAuthProvider).not.toHaveBeenCalled();
  if (fault === 'changed linking cookie')
    expect(cookieStore.has('account-linking-session')).toBe(true);
  assertNoConnectionEffects();
});

test.each(['browser end', 'legacy session expiry'] as const)(
  '%s during the organization check defeats the connect claim',
  async refusal => {
    let persistedGeneration = authority.generation;
    let databaseNow = Date.parse(verifiedExpiresAt) - 1;
    if (refusal === 'browser end') {
      browser.readBrowserAuthority.mockResolvedValue({
        kind: 'current',
        authority: { ...authority, state: 'live', family: 'nextauth', user_id: user.id },
        credential: 'fixture-scoped-credential',
      });
    }
    await authorizeLink('connect', org);
    const started = await start(new URLSearchParams({ openAiIntent: 'connect' }));
    expect(started.status).toBe(200);
    sessions.getUserFromSessionForCredentialIssuance.mockClear();

    const membershipStarted = Promise.withResolvers<void>();
    const membershipMayFinish = Promise.withResolvers<'owner'>();
    ensureMember.mockImplementationOnce(() => {
      membershipStarted.resolve();
      return membershipMayFinish.promise;
    });
    browser.consumeOpenAiConnectIntent.mockImplementationOnce(
      async (_state, expected, _intent, _userId, session) =>
        expected.generation === persistedGeneration &&
        session.webSessionPepper === null &&
        (expected.state !== 'initial' || Date.parse(session.verifiedExpiresAt ?? '') > databaseNow)
    );
    const finishing = finish(started);
    try {
      await Promise.race([
        membershipStarted.promise,
        finishing.then(() => {
          throw new Error('Expected callback to reach the organization check');
        }),
      ]);
      expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
      if (refusal === 'browser end') persistedGeneration = crypto.randomUUID();
      else databaseNow = Date.parse(verifiedExpiresAt);
    } finally {
      membershipMayFinish.resolve('owner');
      await finishing;
    }
    expect((await finishing).headers.get('location')).toBe(
      `/organizations/${org}/byok?openai_shared_services_error=LINKING-FAILED`
    );
    expect(sessions.getUserFromSessionForCredentialIssuance.mock.calls).toEqual(
      refusal === 'legacy session expiry' ? [[{ includeVerifiedExpiry: true }]] : [[]]
    );
    expect(browser.consumeOpenAiConnectIntent).toHaveBeenCalledTimes(1);
    if (refusal === 'legacy session expiry') {
      expect(browser.consumeOpenAiConnectIntent.mock.calls[0][4]).toEqual({
        webSessionPepper: null,
        verifiedExpiresAt,
      });
    }
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    expect(accounts.findAndSyncExistingUser).not.toHaveBeenCalled();
    expect(accounts.findExistingUserByAuthProvider).not.toHaveBeenCalled();
    assertNoConnectionEffects();
  }
);

test('malformed/direct callbacks and unavailable authority never reach NextAuth', async () => {
  await authorizeLink('link');
  const started = await start(new URLSearchParams({ openAiIntent: 'link' }));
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
    const intent = connect ? 'connect' : 'link';
    await authorizeLink(intent, connect ? org : undefined);
    const started = await start(new URLSearchParams({ openAiIntent: intent }));
    const response = await callbackRoute(
      new NextRequest(`${callback}?error=access_denied&state=${state}`, {
        headers: { cookie: [binding, ...authorizationCookies(started)].join('; ') },
      }),
      {}
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      connect
        ? `/organizations/${org}/byok?openai_shared_services_error=OAuthCallback`
        : '/api/auth/error?error=OAuthCallback'
    );
    expect(browser.replaceOAuthStartWithVerification).not.toHaveBeenCalled();
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    expect(cookieStore.has('account-linking-session')).toBe(true);
    assertNoConnectionEffects();
  }
);

test('provider refusal ignores a linking cookie overwritten by another connect flow', async () => {
  await authorizeLink('connect');
  const started = await start(new URLSearchParams({ openAiIntent: 'connect' }));
  expect(started.status).toBe(200);
  // Another tab starts a shared-services connect, replacing the linking cookie.
  await authorizeLink('connect', org);
  const response = await callbackRoute(
    new NextRequest(`${callback}?error=access_denied&state=${state}`, {
      headers: { cookie: [binding, ...authorizationCookies(started)].join('; ') },
    }),
    {}
  );
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/byok?openai_error=OAuthCallback');
});

test('preview callback error redirect uses the intent-bound linking session scope', async () => {
  Object.assign(process.env, { VERCEL_TARGET_ENV: 'preview' });
  await authorizeLink('connect', org);
  sessions.getUserFromSession.mockResolvedValue(user);
  const response = await callbackRoute(
    new NextRequest(`${callback}?error=access_denied&state=${state}`, {
      headers: { cookie: binding },
    }),
    {}
  );
  expect(response.status).toBe(307);
  const location = new URL(response.headers.get('location') ?? '');
  expect(location.pathname).toBe(`/organizations/${org}/byok`);
  expect(location.searchParams.get('openai_shared_services_error')).toBe('access_denied');
  expect(location.searchParams.get('openai_error')).toBeNull();
  expect(cookieStore.has('account-linking-session')).toBe(true);
});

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
  expect(accounts.findExistingUserByAuthProvider).not.toHaveBeenCalled();
  assertNoConnectionEffects();
});

test('a deployment without a UTS browser callback keeps the raw NextAuth OpenAI sign-in', async () => {
  Object.assign(process.env, { VERCEL_TARGET_ENV: 'preview' });
  const request = new NextRequest(
    `${app}/api/auth/signin/openai?scope=legacy&force_reconsent=true`,
    { method: 'POST', body: new URLSearchParams({ callbackUrl: '/profile' }) }
  );
  await startRoute(request, signInContext);
  const [[options, forwardedRequest]] = mockFramework.mock.calls;
  expect(forwardedRequest).toBe(request);
  expect(options.providers.map(provider => provider.id)).toEqual(['openai']);
  expect(browser.storeBrowserContinuation).not.toHaveBeenCalled();
  assertNoConnectionEffects();
});
