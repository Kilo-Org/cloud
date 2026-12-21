// The cookie store is stubbed so the signed linking session can round-trip
// without a request context.
const mockCookieStore = new Map<string, string>();
jest.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    set: (name: string, value: string) => mockCookieStore.set(name, value),
    get: (name: string) =>
      mockCookieStore.has(name) ? { value: mockCookieStore.get(name) } : undefined,
    delete: (name: string) => mockCookieStore.delete(name),
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({ appOrigin: 'https://app.example.test' }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  registerOpenAiConnectIntent: jest.fn(async () => null),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: async () => ({
    user: { id: 'user-1' },
    webSessionId: 'web-session-1',
    webSessionPepper: null,
  }),
}));

import { describe, expect, it } from '@jest/globals';
import { hkdfSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { registerOpenAiConnectIntent } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { LEGACY_RAW_SECRET_MAX_IAT } from '@/lib/auth/purpose-jwt-secret';
import {
  createAccountLinkingSession,
  getAccountLinkingSession,
  isLinkingWebSession,
  peekAccountLinkingSession,
} from './account-linking-session';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const COOKIE_NAME = 'account-linking-session';
const WEB_SESSION_ID = 'web-session-1';
const WEB_SESSION_ID_HASH = hashWebSessionId(WEB_SESSION_ID);

/** A key derived from the NextAuth secret, computed here independently of the module. */
function derivedKey(info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', getEnvVariable('NEXTAUTH_SECRET'), '', info, 32));
}

/** Stores a session token signed with `key`; by default as Web signs one, with its purpose key. */
function storeCustomToken(
  claims: Record<string, unknown>,
  key: string | Buffer = derivedKey('kilo:account-linking-session:v1'),
  keyid: string | null = 'hkdf-v1'
): void {
  const token = jwt.sign(claims, key, {
    algorithm: 'HS256',
    expiresIn: 60 * 15,
    ...(keyid === null ? {} : { keyid }),
  });
  mockCookieStore.set(COOKIE_NAME, token);
}

/** Stores a token as Web signed it before the purpose keys: the shared secret and no `kid`. */
function storeLegacyToken(claims: Record<string, unknown>, iat: number): void {
  const token = jwt.sign(
    { ...claims, iat, exp: Math.floor(Date.now() / 1000) + 60 * 15 },
    getEnvVariable('NEXTAUTH_SECRET'),
    { algorithm: 'HS256' }
  );
  mockCookieStore.set(COOKIE_NAME, token);
}

/** The claims of a well-formed session, for the cases that change one of them. */
function validClaims(): Record<string, unknown> {
  return {
    existingUserId: 'user-1',
    webSessionIdHash: WEB_SESSION_ID_HASH,
    targetProvider: 'openai',
    createdAt: Date.now(),
    tokenPurpose: 'account-linking',
  };
}

function claimsWithout(name: string): Record<string, unknown> {
  const { [name]: _omitted, ...rest } = validClaims();
  return rest;
}

describe('account linking session', () => {
  it('carries the shared-services scope through the signed session', async () => {
    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
      organizationId: ORGANIZATION_ID,
      chatGptScope: 'shared_services',
    });

    await expect(getAccountLinkingSession()).resolves.toMatchObject({
      existingUserId: 'user-1',
      targetProvider: 'openai',
      organizationId: ORGANIZATION_ID,
      chatGptScope: 'shared_services',
    });
  });

  it('peeks a signed connect intent without consuming it and refuses a different linking cookie', async () => {
    const register = jest.mocked(registerOpenAiConnectIntent);
    register.mockClear();
    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
      openAiIntent: 'connect',
    });
    const original = await peekAccountLinkingSession();
    if (!original?.session.openAiIntentId) throw new Error('Expected a signed connect intent ID');
    expect(original.session.openAiIntent).toBe('connect');
    expect(register).toHaveBeenCalledWith({
      intentId: original.session.openAiIntentId,
      userId: 'user-1',
      secure: true,
      cookieHeader: null,
      lifetimeSeconds: 900,
      unboundSession: {
        family: 'nextauth',
        userId: 'user-1',
        webSessionId: WEB_SESSION_ID,
        webSessionPepper: null,
      },
    });
    expect(mockCookieStore.has(COOKIE_NAME)).toBe(true);

    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
      openAiIntent: 'link',
    });
    await expect(getAccountLinkingSession(original.fingerprint)).resolves.toBeNull();
    expect(mockCookieStore.has(COOKIE_NAME)).toBe(true);
    const current = await peekAccountLinkingSession();
    if (current === null) throw new Error('Expected the newer signed link intent');
    await expect(getAccountLinkingSession(current.fingerprint)).resolves.toMatchObject({
      openAiIntent: 'link',
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(mockCookieStore.has(COOKIE_NAME)).toBe(false);
  });

  it('carries an organization member link without the shared-services scope', async () => {
    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
      organizationId: ORGANIZATION_ID,
    });

    const session = await getAccountLinkingSession();

    expect(session?.organizationId).toBe(ORGANIZATION_ID);
    expect(session?.chatGptScope).toBeUndefined();
  });

  it('binds the session to the browser session that started it', async () => {
    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
    });

    const session = await getAccountLinkingSession();
    if (!session) throw new Error('expected a linking session');

    expect(isLinkingWebSession(session, WEB_SESSION_ID)).toBe(true);
    expect(isLinkingWebSession(session, 'web-session-2')).toBe(false);
    expect(isLinkingWebSession(session, undefined)).toBe(false);
  });

  it('keeps the browser session id itself out of the cookie', async () => {
    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
    });

    expect(mockCookieStore.get(COOKIE_NAME)).toBeDefined();
    const claims = jwt.decode(mockCookieStore.get(COOKIE_NAME) ?? '');
    expect(JSON.stringify(claims)).not.toContain(WEB_SESSION_ID);
  });

  it('keeps a linking session usable past the previous five-minute window', async () => {
    const startedAt = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(startedAt);
    try {
      await createAccountLinkingSession({
        existingUserId: 'user-1',
        webSessionId: WEB_SESSION_ID,
        targetProvider: 'openai',
      });
      nowSpy.mockReturnValue(startedAt + 9 * 60 * 1000);

      await expect(getAccountLinkingSession()).resolves.toMatchObject({
        existingUserId: 'user-1',
        targetProvider: 'openai',
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('signs the session with the account-linking key, never the shared secret', async () => {
    await createAccountLinkingSession({
      existingUserId: 'user-1',
      webSessionId: WEB_SESSION_ID,
      targetProvider: 'openai',
    });
    const token = mockCookieStore.get(COOKIE_NAME) ?? '';

    expect(jwt.decode(token, { complete: true })?.header).toMatchObject({
      alg: 'HS256',
      kid: 'hkdf-v1',
    });
    expect(() => jwt.verify(token, getEnvVariable('NEXTAUTH_SECRET'))).toThrow(
      jwt.JsonWebTokenError
    );
    expect(jwt.verify(token, derivedKey('kilo:account-linking-session:v1'))).toMatchObject({
      tokenPurpose: 'account-linking',
    });
  });

  it('accepts a pre-rollout session signed with the shared secret and issued by the cutoff', async () => {
    storeLegacyToken(validClaims(), LEGACY_RAW_SECRET_MAX_IAT);

    await expect(getAccountLinkingSession()).resolves.toMatchObject({ existingUserId: 'user-1' });
  });

  it('refuses a shared-secret session without a key id issued after the rollout cutoff', async () => {
    storeLegacyToken(validClaims(), LEGACY_RAW_SECRET_MAX_IAT + 1);

    await expect(getAccountLinkingSession()).resolves.toBeNull();
  });

  it.each([
    [
      'the shared secret under the account-linking key id',
      getEnvVariable('NEXTAUTH_SECRET'),
      'hkdf-v1',
    ],
    [
      'the Turnstile key under the account-linking key id',
      derivedKey('kilo:turnstile-jwt:v1'),
      'hkdf-v1',
    ],
    [
      'the account-linking key without its key id',
      derivedKey('kilo:account-linking-session:v1'),
      null,
    ],
    ['an unknown key id', getEnvVariable('NEXTAUTH_SECRET'), 'other'],
  ] as const)('refuses a session signed with %s', async (_label, key, keyid) => {
    storeCustomToken(validClaims(), key, keyid);

    await expect(getAccountLinkingSession()).resolves.toBeNull();
  });

  it('accepts the well-formed claims the cases below change', async () => {
    storeCustomToken(validClaims());

    await expect(getAccountLinkingSession()).resolves.toMatchObject({ existingUserId: 'user-1' });
  });

  it('refuses a token minted for another purpose', async () => {
    storeCustomToken(claimsWithout('tokenPurpose'));

    await expect(getAccountLinkingSession()).resolves.toBeNull();
  });

  it.each([
    ['a missing user', claimsWithout('existingUserId')],
    ['an empty user', { ...validClaims(), existingUserId: '' }],
    ['a missing browser session', claimsWithout('webSessionIdHash')],
    [
      'a browser session that is not a hash',
      { ...validClaims(), webSessionIdHash: WEB_SESSION_ID },
    ],
    ['a missing provider', claimsWithout('targetProvider')],
    ['a non-string provider', { ...validClaims(), targetProvider: 7 }],
    ['an organization that is not a uuid', { ...validClaims(), organizationId: 'not-a-uuid' }],
    ['an unknown shared-services scope', { ...validClaims(), chatGptScope: 'personal' }],
    ['a missing timestamp', claimsWithout('createdAt')],
    [
      'a timestamp that is not a number',
      { ...validClaims(), createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    ['an unexpected claim', { ...validClaims(), admin: true }],
  ])('refuses a session with %s', async (_label, claims) => {
    storeCustomToken(claims);

    await expect(getAccountLinkingSession()).resolves.toBeNull();
  });

  it('refuses a session older than the linking window', async () => {
    storeCustomToken({ ...validClaims(), createdAt: Date.now() - 16 * 60 * 1000 });

    await expect(getAccountLinkingSession()).resolves.toBeNull();
  });
});
