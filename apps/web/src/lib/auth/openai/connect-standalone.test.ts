import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  OPENAI_ISSUER,
  OPENAI_REDIRECT_URI,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_SHARING_SCOPE,
} from '@kilocode/web-shared/lib/auth/openai/config';
import {
  isUtsOpenAiWebConnectState,
  utsOpenAiWebConnectRedirectUri,
} from '@kilocode/uts-contracts';
import type {
  BrowserAuthority,
  BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as Browser from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as Accounts from '@/lib/user';
import type * as Sessions from '@kilocode/web-shared/lib/user/server';
import type { findUserById as FindUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type { authorizeSignInMethodChange as AuthorizeSignInMethodChange } from '@/lib/auth/sign-in-method-change';
import type { ensureMemberOrganizationAccess as EnsureMember } from '@kilocode/web-shared/routers/organizations/utils';
import type * as Connections from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { probeOpenAiChatGptEligibility as Eligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';
import type { createAccountLinkingSession as CreateAccountLinkingSession } from '@/lib/account-linking-session';

const APP_ORIGIN = 'https://app.kilo.ai';
const ORG_ID = '85c52d8b-e29d-4efd-8bc5-0c7cc9be4731';
const WEB_SESSION_ID = 'standalone-web-session';
const BINDING_COOKIE = 'kilo-web-binding-fixture=fixture-cookie';
const USER = defineTestUser({ id: 'standalone-owner', google_user_email: 'owner@gmail.com' });
const AUTHORITY = {
  binding_hash: 'standalone-binding',
  generation: 'e98e90b0-10ac-4cf9-a0b8-895f61abc6a7',
  state: 'live',
  family: 'uts',
  user_id: USER.id,
  credential_hash: 'cred-hash',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
} as unknown as BrowserAuthority;

const cookieStore = new Map<string, string>();
const continuations = new Map<string, BrowserContinuation>();
const intents = new Map<string, BrowserContinuation>();

jest.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.40' }),
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieStore.get(name);
      return value === undefined ? undefined : { value };
    },
    set: (name: string, value: string) => cookieStore.set(name, value),
    delete: (name: string) => cookieStore.delete(name),
  }),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  NEXTAUTH_URL: 'https://app.kilo.ai',
  OPENAI_CLIENT_ID: 'oaiapp_standalone_test',
}));

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/constants'),
  APP_URL: 'https://app.kilo.ai',
}));

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn(async (name: string) =>
    name === 'OPENAI_CLIENT_SECRET' ? 'openai-secret-fixture' : 'secret'
  ),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  registerOpenAiConnectIntent: jest.fn(),
  readOpenAiConnectIntent: jest.fn(),
  consumeOpenAiConnectIntent: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

jest.mock('@/lib/user', () => ({
  findUserIdByAuthProvider: jest.fn(async () => null),
  linkAccountToExistingUser: jest.fn(),
}));

const mockIsEmailBlacklisted = jest.fn<Promise<boolean>, [string]>(async () => false);
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: (email: string) => mockIsEmailBlacklisted(email),
}));

const mockIsBlockedTLD = jest.fn<Promise<boolean>, [string]>(async () => false);
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isBlockedTLD: (email: string) => mockIsBlockedTLD(email),
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@/lib/auth/sign-in-method-change', () => ({
  authorizeSignInMethodChange: jest.fn(),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store'),
  createOpenAiChatGptConnectionSealingKey: jest.fn(async () => ({ keyId: 'k1' })),
  saveOpenAiChatGptConnection: jest.fn(async () => ({ credentialKeyId: 'cred-1' })),
  markOpenAiChatGptNotEligible: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility', () => ({
  probeOpenAiChatGptEligibility: jest.fn(),
}));

jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(async () => undefined),
}));

jest.mock('@/lib/auth/uts-account-import', () => ({
  observeUtsAuthMethod: jest.fn(async () => undefined),
  recordAcceptedUtsAccountImport: jest.fn(async () => undefined),
}));

const mockAssertOrgAuthorized = jest.fn<Promise<boolean>, unknown[]>(async () => true);
jest.mock('./chatgpt-connection', () => ({
  ...jest.requireActual('./chatgpt-connection'),
  assertOpenAiOrganizationConnectAuthorized: (...args: unknown[]) =>
    mockAssertOrgAuthorized(...args),
}));

let startRoute: (request: NextRequest) => Promise<Response>;
let callbackRoute: (request: NextRequest, context: unknown) => Promise<Response>;
let createAccountLinkingSession: typeof CreateAccountLinkingSession;
let resetDiscoveryCache: () => void;
let browser: jest.Mocked<typeof Browser>;
let accounts: jest.Mocked<typeof Accounts>;
let sessions: jest.Mocked<typeof Sessions>;
let findUserById: jest.MockedFunction<typeof FindUserById>;
let authorizeSignInMethodChange: jest.MockedFunction<typeof AuthorizeSignInMethodChange>;
let ensureMember: jest.MockedFunction<typeof EnsureMember>;
let connections: jest.Mocked<typeof Connections>;
let eligibility: jest.MockedFunction<typeof Eligibility>;

let rsaPrivateKey: CryptoKey;
let jwksPayload: { keys: Record<string, unknown>[] };
let nextIdTokenNonceOverride: string | undefined;
let lastTokenRequestBody: URLSearchParams | undefined;

const originalFetch = global.fetch;
const originalAppUrlOverride = process.env.APP_URL_OVERRIDE;
const originalVercel = process.env.VERCEL;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  rsaPrivateKey = privateKey;
  const publicJwk = await exportJWK(publicKey);
  jwksPayload = { keys: [{ ...publicJwk, kid: 'openai-test-kid', use: 'sig', alg: 'RS256' }] };

  browser = jest.mocked(await import('@kilocode/web-shared/lib/uts-bff/web-browser-authority'));
  accounts = jest.mocked(await import('@/lib/user'));
  sessions = jest.mocked(await import('@kilocode/web-shared/lib/user/server'));
  ({ findUserById } = jest.mocked(await import('@kilocode/web-shared/lib/user/find-user-by-id')));
  ({ authorizeSignInMethodChange } = jest.mocked(await import('@/lib/auth/sign-in-method-change')));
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
  ({ resetOpenAiOidcDiscoveryCacheForTest: resetDiscoveryCache } =
    await import('@/lib/auth/openai/connect-oauth'));
  ({ POST: startRoute } = await import('@/app/api/auth/openai/connect/start/route'));
  ({ GET: callbackRoute } = await import('@/app/auth/openai/callback/route'));
});

afterAll(() => {
  global.fetch = originalFetch;
  if (originalAppUrlOverride === undefined) delete process.env.APP_URL_OVERRIDE;
  else process.env.APP_URL_OVERRIDE = originalAppUrlOverride;
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.APP_URL_OVERRIDE = APP_ORIGIN;
  delete process.env.VERCEL;
  resetDiscoveryCache();
  cookieStore.clear();
  continuations.clear();
  intents.clear();
  nextIdTokenNonceOverride = undefined;
  lastTokenRequestBody = undefined;

  browser.readBrowserAuthority.mockResolvedValue({
    kind: 'current',
    authority: AUTHORITY,
    credential: 'uts-cred',
  });
  browser.storeBrowserContinuation.mockImplementation(async (key, original, init) => {
    continuations.set(key, {
      proof_hash: key,
      binding_hash: original.binding_hash,
      generation: original.generation,
      user_id: null,
      captcha_guid: null,
      expires_at: '2099-01-01T00:00:00Z',
      facts: null,
      ...init,
    });
    return true;
  });
  browser.readBrowserContinuation.mockImplementation(async (key, kind) => {
    const row = continuations.get(key);
    return row?.kind === kind ? row : undefined;
  });
  browser.registerOpenAiConnectIntent.mockImplementation(async ({ intentId, userId }) => {
    intents.set(intentId, {
      proof_hash: intentId,
      binding_hash: AUTHORITY.binding_hash,
      generation: AUTHORITY.generation,
      kind: 'oauth_start',
      user_id: userId,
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
    ) {
      return false;
    }
    intents.delete(id);
    continuations.delete(key);
    return true;
  });

  mockIsEmailBlacklisted.mockResolvedValue(false);
  mockIsBlockedTLD.mockResolvedValue(false);
  accounts.findUserIdByAuthProvider.mockResolvedValue(null);
  sessions.getUserFromSessionForCredentialIssuance.mockResolvedValue({
    user: USER,
    authFailedResponse: null,
    webSessionId: WEB_SESSION_ID,
    webSessionPepper: null,
    verifiedExpiresAt: '2099-01-01T00:00:00.000Z',
  });
  findUserById.mockResolvedValue(USER);
  authorizeSignInMethodChange.mockResolvedValue({ refusal: null, ssoAuthority: null });
  ensureMember.mockResolvedValue('owner');
  mockAssertOrgAuthorized.mockResolvedValue(true);
  eligibility.mockResolvedValue(true);
  accounts.linkAccountToExistingUser.mockImplementation(async (_userId, _info, hooks) => {
    if (hooks?.beforeTx) await hooks.beforeTx();
    if (hooks?.assertAuthorized && !(await hooks.assertAuthorized({} as never))) {
      return { success: false, error: 'LINKING-FAILED' };
    }
    if (hooks?.afterLinkInTx) await hooks.afterLinkInTx({} as never);
    return { success: true, user: USER };
  });

  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer: OPENAI_ISSUER,
          authorization_endpoint: `${OPENAI_ISSUER}/api/accounts/authorize`,
          token_endpoint: `${OPENAI_ISSUER}/oauth/token`,
          jwks_uri: `${OPENAI_ISSUER}/.well-known/jwks.json`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/.well-known/jwks.json')) {
      return new Response(JSON.stringify(jwksPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/oauth/token')) {
      lastTokenRequestBody = new URLSearchParams(String(init?.body ?? ''));
      const saved = Array.from(continuations.values())[0];
      const facts = saved?.facts as { nonce?: string } | null;
      const idToken = await new SignJWT({
        sub: 'openai-sub-123',
        email: USER.google_user_email,
        email_verified: true,
        name: 'Owner',
        nonce: nextIdTokenNonceOverride ?? facts?.nonce,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'openai-test-kid' })
        .setIssuer(OPENAI_ISSUER)
        .setAudience('oaiapp_standalone_test')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(rsaPrivateKey);

      return new Response(
        JSON.stringify({
          access_token: 'openai-access-token',
          refresh_token: 'openai-refresh-token',
          expires_in: 3600,
          scope: OPENAI_TOKEN_SHARING_SCOPE,
          token_type: 'Bearer',
          id_token: idToken,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;
});

function extractBinderCookie(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find(c => c.startsWith('__Host-kilo-openai-connect'));
  if (!cookie) throw new Error('Expected __Host-kilo-openai-connect Set-Cookie');
  return cookie.split(';')[0];
}

function binderCookieName(binderCookie: string): string {
  return binderCookie.split('=')[0];
}

async function authorizeConnect(
  options: {
    organizationId?: string;
    chatGptScope?: 'shared_services';
    openAiIntent?: 'connect' | 'link';
  } = {}
) {
  await createAccountLinkingSession({
    existingUserId: USER.id,
    targetProvider: 'openai',
    webSessionId: WEB_SESSION_ID,
    openAiIntent: options.openAiIntent ?? 'connect',
    ...(options.organizationId ? { organizationId: options.organizationId } : {}),
    ...(options.chatGptScope ? { chatGptScope: options.chatGptScope } : {}),
  });
}

describe('standalone OpenAI BYOK connect flow', () => {
  it('completes a personal BYOK connect end-to-end without NextAuth', async () => {
    await authorizeConnect();
    const authorityRead = {
      kind: 'current' as const,
      authority: AUTHORITY,
      credential: 'uts-cred',
    };
    browser.readBrowserAuthority.mockResolvedValue(authorityRead);

    const request = new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
      method: 'POST',
      headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
    });
    const startRes = await startRoute(request);
    expect(startRes.status).toBe(200);
    expect(browser.readBrowserAuthority).toHaveBeenCalledTimes(1);
    expect(sessions.getUserFromSessionForCredentialIssuance).toHaveBeenCalledWith({
      requestHeaders: request.headers,
      authorityRead,
    });
    const { url } = (await startRes.json()) as { url: string };
    const authUrl = new URL(url);
    expect(authUrl.origin).toBe(OPENAI_ISSUER);
    expect(authUrl.searchParams.get('scope')).toBe(OPENAI_TOKEN_SHARING_SCOPE);
    expect(authUrl.searchParams.get('resource')).toBe(OPENAI_RESOURCE);
    expect(authUrl.searchParams.get('force_reconsent')).toBe('true');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(OPENAI_REDIRECT_URI);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authUrl.searchParams.get('state')!;
    const codeChallenge = authUrl.searchParams.get('code_challenge')!;
    const binder = extractBinderCookie(startRes);
    const binderName = binderCookieName(binder);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=auth-code-1&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(`${APP_ORIGIN}/byok`);
    expect(callbackRes.headers.get('set-cookie')).toContain(`${binderName}=;`);
    expect(callbackRes.headers.get('set-cookie')).toContain('Max-Age=0');

    // Verify PKCE verifier sent to token endpoint matches the authorization challenge.
    const sentVerifier = lastTokenRequestBody?.get('code_verifier') ?? '';
    expect(createHash('sha256').update(sentVerifier).digest('base64url')).toBe(codeChallenge);
    expect(lastTokenRequestBody?.get('resource')).toBe(OPENAI_RESOURCE);

    expect(browser.consumeOpenAiConnectIntent).toHaveBeenCalledTimes(1);
    expect(accounts.linkAccountToExistingUser).toHaveBeenCalledTimes(1);
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledTimes(1);
    expect(eligibility).toHaveBeenCalledWith('openai-access-token');

    // A replay with the same state and cookie is refused with zero additional writes.
    const replayRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=auth-code-2&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(replayRes.status).toBe(302);
    expect(replayRes.headers.get('location')).toContain('openai_error=');
    expect(accounts.linkAccountToExistingUser).toHaveBeenCalledTimes(1);
  });

  it('isolates binder cookies across concurrent connect attempts and clears only the matching attempt', async () => {
    await authorizeConnect();
    const startA = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(startA.status).toBe(200);
    const stateA = new URL(((await startA.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binderA = extractBinderCookie(startA);
    const binderNameA = binderCookieName(binderA);
    expect(binderNameA).toMatch(/^__Host-kilo-openai-connect-[A-Za-z0-9_-]{16}$/);
    expect(binderNameA).not.toContain(stateA);

    await authorizeConnect();
    const startB = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(startB.status).toBe(200);
    const stateB = new URL(((await startB.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binderB = extractBinderCookie(startB);
    const binderNameB = binderCookieName(binderB);
    expect(binderNameB).not.toBe(binderNameA);

    // Both attempts coexist in the browser cookie jar. Each callback must match its
    // own binder cookie and clear only that cookie.
    const cookieJar = `${BINDING_COOKIE}; ${binderA}; ${binderB}`;
    const declinedA = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?error=access_denied&state=${stateA}`, {
        headers: { cookie: cookieJar },
      }),
      {}
    );
    expect(declinedA.status).toBe(302);
    expect(declinedA.headers.get('location')).toBe(`${APP_ORIGIN}/byok?openai_error=access_denied`);
    const clearedA = declinedA.headers.get('set-cookie') ?? '';
    expect(clearedA).toContain(`${binderNameA}=;`);
    expect(clearedA).toContain('Max-Age=0');
    expect(clearedA).not.toContain(binderNameB);

    const declinedB = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?error=access_denied&state=${stateB}`, {
        headers: { cookie: cookieJar },
      }),
      {}
    );
    expect(declinedB.status).toBe(302);
    expect(declinedB.headers.get('location')).toBe(`${APP_ORIGIN}/byok?openai_error=access_denied`);
    const clearedB = declinedB.headers.get('set-cookie') ?? '';
    expect(clearedB).toContain(`${binderNameB}=;`);
    expect(clearedB).not.toContain(binderNameA);
  });

  it('accepts and clears the legacy unscoped binder cookie for pre-deployment in-flight attempts', async () => {
    await authorizeConnect();
    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(startRes.status).toBe(200);
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=legacy-code&state=${state}`, {
        headers: {
          cookie: `${BINDING_COOKIE}; __Host-kilo-openai-connect=${state}`,
        },
      }),
      {}
    );
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(`${APP_ORIGIN}/byok`);
    const cleared = callbackRes.headers.get('set-cookie') ?? '';
    expect(cleared).toContain('__Host-kilo-openai-connect=;');
    expect(cleared).toContain('Max-Age=0');
  });

  it('completes an organization shared_services BYOK connect atomically', async () => {
    await authorizeConnect({ organizationId: ORG_ID, chatGptScope: 'shared_services' });

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(startRes.status).toBe(200);
    const { url } = (await startRes.json()) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    const binder = extractBinderCookie(startRes);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=org-code&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(`${APP_ORIGIN}/organizations/${ORG_ID}/byok`);
    expect(ensureMember).toHaveBeenCalledWith(USER, ORG_ID, ['owner', 'admin']);
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledWith(
      { organizationId: ORG_ID, scope: 'shared_services' },
      expect.objectContaining({ access_token: 'openai-access-token', subject: 'openai-sub-123' }),
      USER.id,
      expect.objectContaining({ executor: {}, sealingKey: { keyId: 'k1' } })
    );
  });

  it('rejects cross-origin, bearer-authenticated, or non-connect start attempts', async () => {
    await authorizeConnect();

    const crossOrigin = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(crossOrigin.status).toBe(403);

    const withAuth = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: {
          origin: APP_ORIGIN,
          host: 'app.kilo.ai',
          authorization: 'Bearer some-token',
          cookie: BINDING_COOKIE,
        },
      })
    );
    expect(withAuth.status).toBe(403);

    await authorizeConnect({ openAiIntent: 'link' });
    const linkIntent = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(linkIntent.status).toBe(403);
  });

  it('refuses mismatched state, wrong nonce, provider errors, and SSO-disallowed accounts', async () => {
    await authorizeConnect({ organizationId: ORG_ID });

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);
    const binderName = binderCookieName(binder);

    // 1. Mismatched state cookie vs query is refused without clearing another flow's binder cookie
    const badState = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=wrong-state-value`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(badState.status).toBe(302);
    expect(badState.headers.get('set-cookie') ?? '').not.toContain(`${binderName}=;`);

    // 2. Provider error returns to the organization BYOK page with the provider error code
    const declined = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?error=access_denied&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(declined.status).toBe(302);
    expect(declined.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_error=access_denied`
    );

    // 3. Wrong ID token nonce is rejected before consuming the intent or writing DB rows
    nextIdTokenNonceOverride = 'wrong-nonce-value';
    const badNonce = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(badNonce.status).toBe(302);
    expect(badNonce.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_error=OAuthCallback`
    );
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();

    // 4. SSO-disallowed account is refused cleanly
    nextIdTokenNonceOverride = undefined;
    authorizeSignInMethodChange.mockResolvedValue({
      refusal: 'ssoLinkNotAllowed',
      ssoAuthority: null,
    });
    const ssoRefused = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(ssoRefused.status).toBe(302);
    expect(ssoRefused.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_error=SIGN-IN-METHOD-SSO-REQUIRED`
    );
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
  });

  it('returns shared-services authorization failures on the shared-services error parameter', async () => {
    await authorizeConnect({ organizationId: ORG_ID, chatGptScope: 'shared_services' });

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);

    const declined = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?error=access_denied&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(declined.status).toBe(302);
    expect(declined.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_shared_services_error=access_denied`
    );
  });

  it('ignores a linking cookie overwritten by another flow when scoping failures', async () => {
    await authorizeConnect();

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);

    // Another flow overwrites the linking cookie with a shared-services session.
    await authorizeConnect({ organizationId: ORG_ID, chatGptScope: 'shared_services' });

    const declined = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?error=access_denied&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(declined.status).toBe(302);
    expect(declined.headers.get('location')).toBe(`${APP_ORIGIN}/byok?openai_error=access_denied`);

    const mismatched = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(mismatched.status).toBe(302);
    expect(mismatched.headers.get('location')).toBe(
      `${APP_ORIGIN}/byok?openai_error=LINKING-FAILED`
    );
  });

  it('persists organization credential even on no-op relink when OpenAI identity is already linked', async () => {
    await authorizeConnect({ organizationId: ORG_ID, chatGptScope: 'shared_services' });
    accounts.linkAccountToExistingUser.mockResolvedValueOnce({ success: true, user: USER });

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=relink-code&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(`${APP_ORIGIN}/organizations/${ORG_ID}/byok`);
    expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledWith(
      { organizationId: ORG_ID, scope: 'shared_services' },
      expect.objectContaining({ access_token: 'openai-access-token', subject: 'openai-sub-123' }),
      USER.id,
      expect.objectContaining({ assertAuthorized: expect.any(Function) })
    );
  });

  it('refuses blacklisted email and blocked TLD before consuming the intent, and turns unexpected throws into a cleared-cookie redirect', async () => {
    await authorizeConnect({ organizationId: ORG_ID });

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);
    const binderName = binderCookieName(binder);

    mockIsEmailBlacklisted.mockResolvedValueOnce(true);
    const blacklistedRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(blacklistedRes.status).toBe(302);
    expect(blacklistedRes.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_error=BLOCKED`
    );
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();

    mockIsBlockedTLD.mockResolvedValueOnce(true);
    const blockedTldRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(blockedTldRes.status).toBe(302);
    expect(blockedTldRes.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_error=BLOCKED`
    );
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();

    browser.consumeOpenAiConnectIntent.mockRejectedValueOnce(new Error('db transient error'));
    const errorRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(errorRes.status).toBe(302);
    expect(errorRes.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_error=OAuthCallback`
    );
    expect(errorRes.headers.get('set-cookie')).toContain(`${binderName}=;`);
  });

  it('forwards verifiedExpiresAt on an initial browser authority and refuses when no standalone binder cookie is present', async () => {
    const initialAuthority = {
      ...AUTHORITY,
      state: 'initial',
      family: null,
      user_id: null,
      credential_hash: null,
    } as unknown as BrowserAuthority;
    browser.readBrowserAuthority.mockResolvedValue({
      kind: 'initial',
      authority: initialAuthority,
    });
    await authorizeConnect();

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(startRes.status).toBe(200);
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=init-code&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(`${APP_ORIGIN}/byok`);
    expect(browser.consumeOpenAiConnectIntent).toHaveBeenCalledWith(
      expect.any(String),
      initialAuthority,
      expect.any(String),
      USER.id,
      expect.objectContaining({ verifiedExpiresAt: '2099-01-01T00:00:00.000Z' })
    );

    // Without the standalone binder cookie, the callback refuses without consuming any intent or clearing any cookie.
    browser.consumeOpenAiConnectIntent.mockClear();
    const noCookieRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=legacy-code&state=${state}`, {
        headers: { cookie: BINDING_COOKIE },
      }),
      {}
    );
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
    expect(noCookieRes.status).toBe(302);
    expect(noCookieRes.headers.get('set-cookie') ?? '').not.toContain('kilo-openai-connect');
  });

  it('returns 503 START_UNAVAILABLE when storeBrowserContinuation throws', async () => {
    await authorizeConnect();
    browser.storeBrowserContinuation.mockRejectedValueOnce(new Error('authority rotated'));
    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    expect(startRes.status).toBe(503);
    expect(await startRes.json()).toEqual({ error: 'START_UNAVAILABLE' });
  });

  it('registers connect intent even when browser sessions are off (preview/rollback)', async () => {
    const prior = process.env;
    process.env = {
      ...prior,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    };
    try {
      await authorizeConnect();
      expect(browser.registerOpenAiConnectIntent).toHaveBeenCalledTimes(1);
    } finally {
      process.env = prior;
    }
  });

  it('aborts org connect before persistence when in-transaction org role authorization fails', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    await authorizeConnect({ organizationId: orgId });
    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const { url } = (await startRes.json()) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    const binderCookie = extractBinderCookie(startRes);

    // Pre-tx check passes as 'owner'; inside the transaction the boolean role check returns false.
    mockAssertOrgAuthorized.mockResolvedValueOnce(false);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=auth-code&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binderCookie}` },
      }),
      {}
    );

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${orgId}/byok?openai_error=LINKING-FAILED`
    );
    expect(mockAssertOrgAuthorized).toHaveBeenCalledTimes(1);
    expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
    expect(eligibility).not.toHaveBeenCalled();
  });

  it('routes production standalone connect through UTS OpenAI callback and exchanges with the same redirect_uri', async () => {
    const prior = process.env;
    process.env = { ...prior, VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
    try {
      await authorizeConnect();

      const startRes = await startRoute(
        new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
          method: 'POST',
          headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
        })
      );
      expect(startRes.status).toBe(200);
      const { url } = (await startRes.json()) as { url: string };
      const authUrl = new URL(url);
      const expectedUtsCallback = utsOpenAiWebConnectRedirectUri('production');
      expect(authUrl.searchParams.get('redirect_uri')).toBe(expectedUtsCallback);
      const state = authUrl.searchParams.get('state')!;
      expect(isUtsOpenAiWebConnectState(state)).toBe(true);
      const binder = extractBinderCookie(startRes);

      // Simulate UTS 303-forwarding OpenAI's callback to Web /auth/openai/callback
      const callbackRes = await callbackRoute(
        new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=uts-relayed-code&state=${state}`, {
          headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
        }),
        {}
      );
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get('location')).toBe(`${APP_ORIGIN}/byok`);
      expect(lastTokenRequestBody?.get('redirect_uri')).toBe(expectedUtsCallback);
      expect(connections.saveOpenAiChatGptConnection).toHaveBeenCalledTimes(1);
    } finally {
      process.env = prior;
    }
  });

  it('falls back to OPENAI_REDIRECT_URI for legacy continuations without redirectUri under production env and rejects unallowlisted URIs', async () => {
    const prior = process.env;
    process.env = { ...prior, VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
    try {
      await authorizeConnect();

      const startRes = await startRoute(
        new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
          method: 'POST',
          headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
        })
      );
      const startJson: { url: string } = await startRes.json();
      const state = new URL(startJson.url).searchParams.get('state')!;
      const binder = extractBinderCookie(startRes);

      // Strip redirectUri from stored continuation to simulate an in-flight pre-rollout flow
      // while the callback runs in production (where new starts target the UTS callback URI).
      const key = Array.from(continuations.keys())[0];
      const stored = continuations.get(key)!;
      const { redirectUri: _removed, ...legacyFacts } = stored.facts as Record<string, unknown>;
      continuations.set(key, { ...stored, facts: legacyFacts });

      const legacyRes = await callbackRoute(
        new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=legacy-flight&state=${state}`, {
          headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
        }),
        {}
      );
      expect(legacyRes.status).toBe(302);
      expect(legacyRes.headers.get('location')).toBe(`${APP_ORIGIN}/byok`);
      expect(lastTokenRequestBody?.get('redirect_uri')).toBe(OPENAI_REDIRECT_URI);
    } finally {
      process.env = prior;
    }

    // Tampered/unallowlisted redirectUri in continuation facts must fail schema validation
    await authorizeConnect();
    const startRes2 = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const startJson2: { url: string } = await startRes2.json();
    const state2 = new URL(startJson2.url).searchParams.get('state')!;
    const binder2 = extractBinderCookie(startRes2);
    const key2 = Array.from(continuations.keys()).find(k => k.endsWith(state2))!;
    const stored2 = continuations.get(key2)!;
    continuations.set(key2, {
      ...stored2,
      facts: {
        ...(stored2.facts as Record<string, unknown>),
        redirectUri: 'https://evil.example/auth/openai/callback',
      },
    });
    const tamperedRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=bad&state=${state2}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder2}` },
      }),
      {}
    );
    expect(tamperedRes.status).toBe(302);
    expect(tamperedRes.headers.get('location')).toContain('openai_error=OAuthCallback');
  });

  it('rejects malformed openAiLink fingerprints before consuming the connect intent', async () => {
    await authorizeConnect();

    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const startJson: { url: string } = await startRes.json();
    const state = new URL(startJson.url).searchParams.get('state')!;
    const binder = extractBinderCookie(startRes);

    const key = Array.from(continuations.keys()).find(k => k.endsWith(state))!;
    const stored = continuations.get(key)!;
    const facts = stored.facts as Record<string, unknown>;
    continuations.set(key, {
      ...stored,
      facts: {
        ...facts,
        openAiLink: {
          ...(facts.openAiLink as Record<string, unknown>),
          fingerprint: 'not-a-sha256-hex-digest',
        },
      },
    });

    const malformedRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=c&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );
    expect(malformedRes.status).toBe(302);
    expect(malformedRes.headers.get('location')).toContain('openai_error=OAuthCallback');
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
  });

  it('forwards bounded provider error codes from non-OK token responses without leaking descriptions or side effects', async () => {
    const defaultFetch = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/oauth/token')) {
        return new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'sensitive-provider-description',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return defaultFetch(input, init);
    }) as typeof fetch;

    await authorizeConnect();
    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);
    const binderName = binderCookieName(binder);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=expired-code&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );

    expect(callbackRes.status).toBe(302);
    const location = callbackRes.headers.get('location') ?? '';
    expect(location).toBe(`${APP_ORIGIN}/byok?openai_error=invalid_grant`);
    expect(location).not.toContain('sensitive-provider-description');
    expect(callbackRes.headers.get('set-cookie')).toContain(`${binderName}=;`);
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
  });

  it('preserves the shared-services error parameter for retryable provider token failures', async () => {
    const defaultFetch = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/oauth/token')) {
        return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return defaultFetch(input, init);
    }) as typeof fetch;

    await authorizeConnect({ organizationId: ORG_ID, chatGptScope: 'shared_services' });
    const startRes = await startRoute(
      new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
      })
    );
    const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
      'state'
    )!;
    const binder = extractBinderCookie(startRes);
    const binderName = binderCookieName(binder);

    const callbackRes = await callbackRoute(
      new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=busy-code&state=${state}`, {
        headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
      }),
      {}
    );

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get('location')).toBe(
      `${APP_ORIGIN}/organizations/${ORG_ID}/byok?openai_shared_services_error=temporarily_unavailable`
    );
    expect(callbackRes.headers.get('set-cookie')).toContain(`${binderName}=;`);
    expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
    expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
    expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
  });

  it.each<[string, number, string]>([
    ['non-JSON body', 400, 'not-json'],
    ['missing error field', 400, JSON.stringify({ error_description: 'only description' })],
    ['non-string error field', 400, JSON.stringify({ error: 42 })],
    ['unsafe error code', 400, JSON.stringify({ error: 'invalid.grant/with spaces' })],
    ['oversized error code', 400, JSON.stringify({ error: 'a'.repeat(65) })],
    [
      'oversized response body',
      502,
      JSON.stringify({ error: 'invalid_grant', padding: 'x'.repeat(70 * 1024) }),
    ],
  ])(
    'falls back to OAuthCallback for %s from the token endpoint without side effects',
    async (_label, status, body) => {
      const defaultFetch = global.fetch;
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/oauth/token')) {
          return new Response(body, { status });
        }
        return defaultFetch(input, init);
      }) as typeof fetch;

      await authorizeConnect();
      const startRes = await startRoute(
        new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
          method: 'POST',
          headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
        })
      );
      const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
        'state'
      )!;
      const binder = extractBinderCookie(startRes);

      const callbackRes = await callbackRoute(
        new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=odd-code&state=${state}`, {
          headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
        }),
        {}
      );

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get('location')).toBe(
        `${APP_ORIGIN}/byok?openai_error=OAuthCallback`
      );
      expect(browser.consumeOpenAiConnectIntent).not.toHaveBeenCalled();
      expect(accounts.linkAccountToExistingUser).not.toHaveBeenCalled();
      expect(connections.saveOpenAiChatGptConnection).not.toHaveBeenCalled();
    }
  );

  it('derives OpenAI connect cookie security from isSecureBrowserAuthority rather than NEXTAUTH_URL', async () => {
    const priorOverride = process.env.APP_URL_OVERRIDE;
    const priorVercel = process.env.VERCEL;
    try {
      process.env.APP_URL_OVERRIDE = 'http://app.example.test:3000';
      delete process.env.VERCEL;

      await authorizeConnect();
      const startRes = await startRoute(
        new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
          method: 'POST',
          headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
        })
      );
      expect(startRes.status).toBe(200);
      expect(browser.readBrowserAuthority).toHaveBeenLastCalledWith(expect.any(String), false);
      const startCookie = startRes.headers
        .getSetCookie()
        .find(c => c.includes('kilo-openai-connect-'));
      expect(startCookie).toBeDefined();
      expect(startCookie).not.toMatch(/^__Host-/);
      expect(startCookie).not.toContain('Secure');
      const state = new URL(((await startRes.json()) as { url: string }).url).searchParams.get(
        'state'
      )!;
      const binder = startCookie!.split(';')[0];

      browser.readBrowserAuthority.mockResolvedValueOnce({ kind: 'unavailable' } as never);
      const callbackRes = await callbackRoute(
        new NextRequest(`${APP_ORIGIN}/auth/openai/callback?code=code-http&state=${state}`, {
          headers: { cookie: `${BINDING_COOKIE}; ${binder}` },
        }),
        {}
      );
      expect(browser.readBrowserAuthority).toHaveBeenLastCalledWith(expect.any(String), false);
      expect(callbackRes.headers.get('set-cookie')).toContain(`${binder.split('=')[0]}=;`);
      expect(callbackRes.headers.get('set-cookie')).not.toContain('__Host-');
      expect(callbackRes.headers.get('set-cookie')).not.toContain('Secure');

      process.env.APP_URL_OVERRIDE = 'http://app.example.test:3000';
      process.env.VERCEL = '1';
      await authorizeConnect();
      const vercelRes = await startRoute(
        new NextRequest(`${APP_ORIGIN}/api/auth/openai/connect/start`, {
          method: 'POST',
          headers: { origin: APP_ORIGIN, host: 'app.kilo.ai', cookie: BINDING_COOKIE },
        })
      );
      expect(vercelRes.status).toBe(200);
      expect(browser.readBrowserAuthority).toHaveBeenLastCalledWith(expect.any(String), true);
      const vercelCookie = vercelRes.headers
        .getSetCookie()
        .find(c => c.includes('kilo-openai-connect-'));
      expect(vercelCookie).toMatch(/^__Host-kilo-openai-connect-/);
      expect(vercelCookie).toContain('Secure');
    } finally {
      if (priorOverride === undefined) delete process.env.APP_URL_OVERRIDE;
      else process.env.APP_URL_OVERRIDE = priorOverride;
      if (priorVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = priorVercel;
    }
  });
});
