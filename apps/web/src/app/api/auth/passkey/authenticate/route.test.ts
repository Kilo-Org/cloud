import { NextRequest } from 'next/server';
import type * as Passkey from '@/lib/auth/passkey';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as BrowserSession from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type * as BrowserSessionConfig from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

// Keep the real PasskeyVerificationError (the route uses `instanceof` on it) and
// only mock the ceremony functions.
jest.mock('@/lib/auth/passkey', () => {
  const actual = jest.requireActual<typeof Passkey>('@/lib/auth/passkey');
  const verifyAuthenticationOwner = jest.fn<
    ReturnType<typeof actual.verifyAuthenticationOwner>,
    Parameters<typeof actual.verifyAuthenticationOwner>
  >();
  return {
    ...actual,
    createAuthenticationOptions: jest.fn(),
    verifyAuthentication: jest.fn(),
    verifyAuthenticationOwner,
    verifyAuthenticationOwnerCredential: jest.fn(
      async (...args: Parameters<typeof actual.verifyAuthenticationOwnerCredential>) => {
        if (verifyAuthenticationOwner.getMockImplementation() !== undefined) {
          const userId = await verifyAuthenticationOwner(...args);
          return { userId, credentialId: 'test-passkey-credential-id' };
        }
        return await actual.verifyAuthenticationOwnerCredential(...args);
      }
    ),
  };
});
jest.mock('@vercel/firewall');
jest.mock('@sentry/nextjs');
// The real lookup, wrapped so one test can make it fail.
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => {
  const actual = jest.requireActual<typeof FindUserById>(
    '@kilocode/web-shared/lib/user/find-user-by-id'
  );
  return { ...actual, findUserById: jest.fn(actual.findUserById) };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual<typeof BrowserSessionConfig>(
    '@kilocode/web-shared/lib/uts-bff/browser-session-config'
  ),
  utsBrowserSessionEnvironment: jest.fn(() => null),
}));
// The NextAuth entry's sign-in page check answers before NextAuth itself would run.
jest.mock('@/lib/user/next-auth-options', () => ({ nextAuthHttpHandler: jest.fn() }));
jest.mock('@/lib/auth/new-sign-in-check', () => ({
  scheduleNewSignInCheck: jest.fn(async () => {}),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual<typeof BrowserSession>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  const setup = jest.fn(actual.browserSessionSetup);
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: () => setup(undefined, undefined, 'existing'),
  };
});

import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
  verifyAuthenticationOwnerCredential,
  PasskeyVerificationError,
} from '@/lib/auth/passkey';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';
import { checkRateLimit } from '@vercel/firewall';
import { captureMessage } from '@sentry/nextjs';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  auth_audit_logs,
  kilocode_users,
  passkey_credentials,
  passkey_sign_in_tickets,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  authAuditEmailHash,
  setAuthActionSinkForTest,
  type AuthActionEvent,
} from '@/lib/auth/auth-audit';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserSessionPepperBinding,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createFakeUts,
  generateKiloWebTestKey,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { PASSKEY_WEB_SIGN_IN_HEADER } from '@/lib/auth/passkey-browser-session';
import { AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE } from '@/lib/auth/after-sign-in-attribution-proof';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
  retireBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  buildAuthenticationResponse,
  createTestAuthenticator,
} from '@/tests/helpers/webauthn-test-authenticator';
import { POST } from './route';
import { GET as nextAuthGet } from '../../[...nextauth]/route';
import { __test__ as rateLimitTest } from '@/lib/auth/firewall-rate-limit';

const mockCreateAuthenticationOptions = jest.mocked(createAuthenticationOptions);
const mockVerifyAuthentication = jest.mocked(verifyAuthentication);
const mockVerifyAuthenticationOwner = jest.mocked(verifyAuthenticationOwner);
const mockVerifyAuthenticationOwnerCredential = jest.mocked(verifyAuthenticationOwnerCredential);
const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockFindUserById = jest.mocked(findUserById);
const mockCaptureMessage = jest.mocked(captureMessage);

const challengeId = '22222222-2222-4222-8222-222222222222';

/** One assertion as the browser's credential API returns it, JSON-encoded. */
const assertion = {
  id: 'credential-1',
  rawId: 'credential-1',
  type: 'public-key',
  response: {
    clientDataJSON: 'client-data',
    authenticatorData: 'authenticator-data',
    signature: 'signature',
  },
  clientExtensionResults: {},
};

function createRequest(
  body: unknown,
  headers: Record<string, string> = {},
  origin = 'http://localhost:3000'
): NextRequest {
  return new NextRequest(`${origin}/api/auth/passkey/authenticate`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      'x-vercel-forwarded-for': '203.0.113.7, 70.41.3.18',
      'x-forwarded-for': '198.51.100.9',
      ...headers,
    },
  });
}

describe('POST /api/auth/passkey/authenticate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rateLimitTest.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
  });

  it('returns usernameless authentication options without a session', async () => {
    const options = { challenge: 'stored-challenge', allowCredentials: [] };
    mockCreateAuthenticationOptions.mockResolvedValue({ challengeId, options } as never);

    const response = await POST(createRequest({ action: 'options' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challengeId, options });
    expect(mockCreateAuthenticationOptions).toHaveBeenCalledWith();
  });

  it('rate limits the unauthenticated options action', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    const response = await POST(createRequest({ action: 'options' }));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockCheckRateLimit).toHaveBeenCalledWith('passkey-authentication-options', {
      headers: {
        host: 'localhost:3000',
        'x-forwarded-for': '198.51.100.9',
        'x-real-ip': '',
      },
      rateLimitKey: 'passkey-options:203.0.113.7',
    });
    expect(mockCreateAuthenticationOptions).not.toHaveBeenCalled();
  });

  it.each([
    ['not-found', 'is not configured'],
    ['blocked', 'could not be evaluated'],
  ] as const)('refuses minting when the options limiter reports %s', async (error, message) => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error });

    const response = await POST(createRequest({ action: 'options' }));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    expect(mockCreateAuthenticationOptions).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      `Firewall rate limit 'passkey-authentication-options' ${message}`,
      { level: 'error', tags: { source: 'passkey_authenticate_options' } }
    );
  });

  it('rate limits the unauthenticated verify action', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    const response = await POST(
      createRequest({ action: 'verify', challengeId, response: assertion })
    );

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockCheckRateLimit).toHaveBeenCalledWith('passkey-authentication-verify', {
      headers: {
        host: 'localhost:3000',
        'x-forwarded-for': '198.51.100.9',
        'x-real-ip': '',
      },
      rateLimitKey: 'passkey-verify:203.0.113.7',
    });
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
  });

  it('keeps one options bucket for the platform-observed address', async () => {
    mockCreateAuthenticationOptions.mockResolvedValue({
      challengeId,
      options: { challenge: 'stored-challenge', allowCredentials: [] },
    } as never);

    await POST(createRequest({ action: 'options' }));
    await POST(
      createRequest(
        { action: 'options' },
        { 'x-forwarded-for': '192.0.2.44, 10.0.0.1', 'x-real-ip': '198.51.100.4' }
      )
    );

    const keys = mockCheckRateLimit.mock.calls.map(call => call[1]?.rateLimitKey);
    expect(keys).toEqual(['passkey-options:203.0.113.7', 'passkey-options:203.0.113.7']);
  });

  it('refuses verification when the verify limiter reports not-found', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    const response = await POST(
      createRequest({ action: 'verify', challengeId, response: assertion })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'passkey-authentication-verify' is not configured",
      { level: 'error', tags: { source: 'passkey_authenticate_verify' } }
    );
  });

  it('reports a not-found options rule only once per interval', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });
    const params = { level: 'error', tags: { source: 'passkey_authenticate_options' } };

    await POST(createRequest({ action: 'options' }));
    await POST(createRequest({ action: 'options' }));

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'passkey-authentication-options' is not configured",
      params
    );
    expect(mockCreateAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('returns a sign-in ticket for a verified assertion', async () => {
    mockVerifyAuthentication.mockResolvedValue({ ticket: 'one-time-ticket' });

    const response = await POST(
      createRequest({ action: 'verify', challengeId, response: assertion })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticket: 'one-time-ticket' });
    expect(mockVerifyAuthentication).toHaveBeenCalledWith(
      challengeId,
      assertion,
      expect.any(Function)
    );
  });

  it('returns 400 for an invalid request', async () => {
    expect((await POST(createRequest(undefined))).status).toBe(400);
    expect((await POST(createRequest({ action: 'verify' }))).status).toBe(400);
    expect(mockCreateAuthenticationOptions).not.toHaveBeenCalled();
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
  });

  it('returns 400 without verifying a body that is not a WebAuthn assertion', async () => {
    const bodies = [
      // Only the inner response object: no credential id or type.
      { action: 'verify', challengeId, response: assertion.response },
      // A credential id but no raw id to compare it with.
      {
        action: 'verify',
        challengeId,
        response: { ...assertion, rawId: undefined },
      },
      // Anything other than a public-key credential is not an assertion.
      { action: 'verify', challengeId, response: { ...assertion, type: 'password' } },
      // The credential API members must be strings, not objects or numbers.
      {
        action: 'verify',
        challengeId,
        response: {
          ...assertion,
          response: { ...assertion.response, signature: 42 },
        },
      },
    ];

    for (const body of bodies) {
      expect((await POST(createRequest(body))).status).toBe(400);
    }
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
  });

  it('accepts an assertion from a native authenticator that omits client extension results', async () => {
    mockVerifyAuthentication.mockResolvedValue({ ticket: 'one-time-ticket' });
    const { clientExtensionResults: _omitted, ...nativeAssertion } = assertion;

    const response = await POST(
      createRequest({ action: 'verify', challengeId, response: nativeAssertion })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticket: 'one-time-ticket' });
    expect(mockVerifyAuthenticationOwner).not.toHaveBeenCalled();
    // The verifier never reads extension outputs, so absence is normalized to
    // the empty set rather than handed on as undefined.
    expect(mockVerifyAuthentication).toHaveBeenCalledWith(
      challengeId,
      assertion,
      expect.any(Function)
    );
  });

  it('returns 401 with the stable code when the assertion is refused', async () => {
    mockVerifyAuthentication.mockRejectedValue(new PasskeyVerificationError('UNKNOWN_CREDENTIAL'));

    const response = await POST(
      createRequest({ action: 'verify', challengeId, response: assertion })
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'UNKNOWN_CREDENTIAL' });
  });
});

describe('Web passkey browser-session check', () => {
  const environment = jest.mocked(utsBrowserSessionEnvironment);
  const configured = jest.mocked(browserSessionSetup);
  const origin = 'http://localhost:3000';
  let verifyBody: { action: 'verify'; challengeId: string; response: typeof assertion };
  const optIn = { [PASSKEY_WEB_SIGN_IN_HEADER]: '1' };
  const cookie = 'kilo-web-session=malformed';
  let selectedEvents: AuthActionEvent[];

  beforeEach(() => {
    jest.clearAllMocks();
    configured.mockReset().mockReturnValue(null);
    verifyBody = { action: 'verify', challengeId: randomUUID(), response: assertion };
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    environment.mockReturnValue('development');
    mockVerifyAuthentication.mockResolvedValue({ ticket: 'one-time-ticket' });
    mockVerifyAuthenticationOwner.mockResolvedValue('missing-passkey-owner');
    selectedEvents = [];
    setAuthActionSinkForTest(event => selectedEvents.push(event));
  });

  afterEach(() => {
    environment.mockReturnValue(null);
    setAuthActionSinkForTest(null);
  });

  async function installIssuer(subject = 'missing-browser-user', pepper: string | null = null) {
    const key = await generateKiloWebTestKey();
    const issuer = createFakeUts(key);
    // Invoke the same setup that the route will use, with only the in-process issuer substituted.
    const actual = jest.requireActual<typeof BrowserSession>(
      '@kilocode/web-shared/lib/uts-bff/browser-session'
    );
    const setup = actual.browserSessionSetup(
      { UTS_KILO_WEB_CLIENT_KEY: key.privateJwk },
      issuer.fetch
    );
    if (setup === null) throw new Error('Missing fixture setup');
    configured.mockReturnValue(setup);
    const handle = 'a'.repeat(43);
    const authorityUser =
      subject === 'missing-browser-user' ? (await insertTestUser()).id : subject;
    const now = Math.floor(Date.now() / 1000);
    issuer.sessions.set(handle, {
      session_id: randomUUID(),
      subject,
      amr: ['email'],
      auth_time: now - 3600,
      issued_at: now - 3600,
      idle_expires_at: now + 86400,
      expires_at: now + 86400 * 20,
      ended: false,
    });
    const bindingCookie = (await createBrowserBinding(false)).split(';')[0];
    const initial = await readBrowserAuthority(bindingCookie, false);
    if (initial.kind !== 'initial') throw new Error('Missing fixture binding');
    const operation = randomUUID();
    const generation = randomUUID();
    expect(
      await reserveBrowserAuthority(
        initial.authority.binding_hash,
        initial.authority.generation,
        operation,
        'issue'
      )
    ).toBe(true);
    const session = await publishBrowserAuthority(
      initial.authority,
      operation,
      {
        generation,
        family: 'uts',
        userId: authorityUser,
        credential: `${handle}.${browserSessionPepperBinding(pepper)}`,
        expiresAt: new Date((now + 86400 * 20) * 1000).toISOString(),
      },
      false,
      bindingCookie
    );
    if (session === null) throw new Error('Missing fixture authority');
    const cookie = session.map(header => header.split(';')[0]).join('; ');
    const storeChallenge = (id: string) =>
      storeBrowserContinuation(
        id,
        {
          binding_hash: initial.authority.binding_hash,
          generation,
        },
        { kind: 'passkey_start', user_id: authorityUser }
      );
    await storeChallenge(verifyBody.challengeId);
    return { issuer, cookie, storeChallenge };
  }

  async function checkReply(response: Response, status: number, error: string) {
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('location')).toBeNull();
  }

  it('an unmarked request keeps the native ticket contract, but an opted-in browser does not', async () => {
    const native = await POST(createRequest(verifyBody, { origin, cookie }));
    expect(native.status).toBe(200);
    expect(await native.json()).toEqual({ ticket: 'one-time-ticket' });
    const browser = await POST(createRequest(verifyBody, { origin, ...optIn, cookie }));
    await checkReply(browser, 503, 'browser_session_unavailable');
    expect(mockVerifyAuthenticationOwner).not.toHaveBeenCalled();
    expect(mockVerifyAuthentication).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no origin signal', {}, origin],
    ['foreign origin', { origin: 'https://wrong.example' }, origin],
    ['null origin', { origin: 'null' }, origin],
    ['contradictory Fetch Metadata', { origin, 'sec-fetch-site': 'same-site' }, origin],
    [
      'noncanonical target',
      { origin, 'x-forwarded-host': 'localhost:3000' },
      'http://wrong.example',
    ],
  ] as const)('never reads UTS from %s', async (_reason, headers, target) => {
    const { issuer, cookie } = await installIssuer();
    const response = await POST(
      createRequest(verifyBody, { ...optIn, ...headers, cookie }, target)
    );
    await checkReply(response, 403, 'INVALID_REQUEST');
    expect(mockVerifyAuthenticationOwner).not.toHaveBeenCalled();
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
    expect(issuer.calls).toEqual([]);
  });

  it('records a refused selected assertion without an owner or address', async () => {
    const { issuer, cookie } = await installIssuer();
    mockVerifyAuthenticationOwner.mockImplementationOnce(async (_id, _answer, _origin, onOwner) => {
      onOwner?.('reported-owner');
      throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    });
    const response = await POST(createRequest(verifyBody, { ...optIn, cookie, origin }));
    await checkReply(response, 401, 'VERIFICATION_FAILED');
    expect(issuer.calls).toEqual([]);
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
    expect(mockVerifyAuthenticationOwner).toHaveBeenCalledWith(
      verifyBody.challengeId,
      assertion,
      origin
    );
    expect(selectedEvents).toEqual([
      expect.objectContaining({
        method: 'passkey',
        outcome: 'failure',
        failureReason: 'verification_failed',
        userId: null,
        ipHash: null,
      }),
    ]);
    expect(JSON.stringify(selectedEvents)).not.toContain('reported-owner');
  });

  it('uses the verified result and the bound existing UTS subject, with only one read', async () => {
    const current = await insertTestUser({ google_user_email: `uts-${randomUUID()}@gmail.com` });
    const incoming = await insertTestUser({
      google_user_email: `passkey-${randomUUID()}@gmail.com`,
    });
    const { issuer, cookie } = await installIssuer(current.id);
    mockVerifyAuthenticationOwner.mockImplementationOnce(async (_id, _answer, _origin, onOwner) => {
      // The audit field is deliberately different: it must never be used as identity proof.
      onOwner?.(current.id);
      return incoming.id;
    });
    const response = await POST(createRequest(verifyBody, { ...optIn, cookie, origin }));
    await checkReply(response, 409, 'different_browser_account');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
    expect(issuer.calls).toEqual([{ path: '/account/browser-sessions/read', status: 200 }]);
    expect(selectedEvents).toEqual([
      expect.objectContaining({
        failureReason: 'different_browser_account',
        userId: null,
        ipHash: null,
      }),
    ]);
    const serialized = JSON.stringify(selectedEvents);
    expect(serialized).not.toContain(incoming.id);
    expect(serialized).not.toContain(current.id);
  });

  it.each([
    ['canonical Web origin', origin, 200, 2],
    [
      'Android assertion origin',
      'android:apk-key-hash:OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec',
      401,
      1,
    ],
  ] as const)(
    'does not mint a ticket for a signed assertion from %s',
    async (_reason, assertionOrigin, status, counter) => {
      const current = await insertTestUser({ google_user_email: `uts-${randomUUID()}@gmail.com` });
      const { issuer, cookie, storeChallenge } = await installIssuer(current.id);
      const actual = jest.requireActual<typeof Passkey>('@/lib/auth/passkey');
      const authenticator = createTestAuthenticator();
      await db.insert(passkey_credentials).values({
        kilo_user_id: current.id,
        credential_id: authenticator.credentialId,
        public_key: Buffer.from(authenticator.cosePublicKey).toString('base64url'),
        sign_count: 1,
      });
      const { challengeId, options } = await actual.createAuthenticationOptions();
      await storeChallenge(challengeId);
      const assertion = buildAuthenticationResponse(authenticator, {
        challenge: options.challenge,
        counter: 2,
        origin: assertionOrigin,
      });
      mockVerifyAuthenticationOwner.mockImplementationOnce(actual.verifyAuthenticationOwner);

      const response = await POST(
        createRequest(
          { action: 'verify', challengeId, response: assertion },
          { ...optIn, cookie, origin }
        )
      );

      if (status === 200) {
        expect(response.status).toBe(200);
        const reply = await response.json();
        expect(reply).toEqual({
          outcome: 'browser_session_current',
          receipt: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        });
        const continued = await POST(
          createRequest(
            { action: 'continue', receipt: reply.receipt },
            { ...optIn, cookie, origin }
          )
        );
        expect(continued.status).toBe(200);
        expect(await continued.json()).toEqual({ outcome: 'browser_session_current' });
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(response.headers.get('location')).toBeNull();
        expect(issuer.calls).toEqual([
          { path: '/account/browser-sessions/read', status: 200 },
          { path: '/account/browser-sessions/read', status: 200 },
        ]);
      } else {
        await checkReply(response, 401, 'VERIFICATION_FAILED');
        expect(issuer.calls).toEqual([]);
      }
      expect(mockVerifyAuthentication).not.toHaveBeenCalled();
      expect(
        await db
          .select({ signCount: passkey_credentials.sign_count })
          .from(passkey_credentials)
          .where(eq(passkey_credentials.credential_id, authenticator.credentialId))
      ).toEqual([{ signCount: counter }]);
      expect(
        await db
          .select({ id: passkey_sign_in_tickets.id })
          .from(passkey_sign_in_tickets)
          .where(eq(passkey_sign_in_tickets.kilo_user_id, current.id))
      ).toEqual([]);
    }
  );

  it('with the switch off, a passkey-only user signs back in on a browser a UTS sign-out ended', async () => {
    const user = await insertTestUser({ google_user_email: `passkey-${randomUUID()}@gmail.com` });
    const { cookie: signedIn } = await installIssuer(user.id);
    const name = (pair: string) => pair.slice(0, pair.indexOf('='));
    /** The browser's cookie jar after a response's `Set-Cookie` headers. */
    const receive = (jar: string, setCookies: readonly string[]) => {
      const pairs = setCookies.map(value => value.split(';')[0]);
      const replaced = new Set(pairs.map(name));
      return [
        ...jar.split('; ').filter(pair => !replaced.has(name(pair))),
        ...pairs.filter(pair => !pair.endsWith('=')),
      ].join('; ');
    };
    // A normal sign-out: the binding stays, ended, and its session cookie expires.
    const current = await readBrowserAuthority(signedIn, false);
    if (current.kind !== 'current') throw new Error('Expected the UTS browser session');
    const { binding_hash, generation } = current.authority;
    const end = randomUUID();
    expect(await reserveBrowserAuthority(binding_hash, generation, end, 'end')).toBe(true);
    const expired = await retireBrowserAuthority(
      current.authority,
      end,
      false,
      signedIn,
      'confirmed'
    );
    if (expired === null) throw new Error('Expected the sign-out to settle');
    const cookie = receive(signedIn, expired);
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });

    environment.mockReturnValue(null);
    // The sign-in page learns the browser is scoped, so its passkey button asks for reauth.
    const advertised = await nextAuthGet(
      new NextRequest(`${origin}/api/auth/session`, { headers: { cookie } }),
      { params: Promise.resolve({ nextauth: ['session'] }) }
    );
    expect(await advertised.json()).toEqual({ browserAuthority: 'scoped' });

    const actual = jest.requireActual<typeof Passkey>('@/lib/auth/passkey');
    const authenticator = createTestAuthenticator();
    await db.insert(passkey_credentials).values({
      kilo_user_id: user.id,
      credential_id: authenticator.credentialId,
      public_key: Buffer.from(authenticator.cosePublicKey).toString('base64url'),
      sign_count: 1,
    });
    mockCreateAuthenticationOptions.mockImplementationOnce(actual.createAuthenticationOptions);
    mockVerifyAuthenticationOwnerCredential.mockImplementationOnce(
      actual.verifyAuthenticationOwnerCredential
    );
    const browser = { ...optIn, cookie, origin };
    const started = await POST(createRequest({ action: 'options' }, browser));
    expect(started.status).toBe(200);
    const { challengeId, options } = await started.json();
    const response = buildAuthenticationResponse(authenticator, {
      challenge: options.challenge,
      counter: 2,
      origin,
    });
    const verified = await POST(
      createRequest({ action: 'verify', challengeId, response }, browser)
    );
    expect(verified.status).toBe(200);
    const reply = await verified.json();
    expect(reply).toEqual({
      outcome: 'browser_session_ready',
      receipt: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const published = await POST(
      createRequest(
        {
          action: 'continue',
          receipt: reply.receipt,
          callbackUrl: '/users/after-sign-in?im_ref=passkey',
        },
        browser
      )
    );
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ outcome: 'browser_session_signed_in' });
    expect(
      published.headers
        .getSetCookie()
        .some(value => value.startsWith(`${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=`))
    ).toBe(true);
    expect(
      await readBrowserAuthority(receive(cookie, published.headers.getSetCookie()), false)
    ).toMatchObject({ kind: 'current', authority: { family: 'nextauth', user_id: user.id } });
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
  });

  it('refuses the reauth finish when the pepper rotated after verification, releasing the authority', async () => {
    const user = await insertTestUser({ google_user_email: `passkey-${randomUUID()}@gmail.com` });
    const { cookie: signedIn } = await installIssuer(user.id);
    const name = (pair: string) => pair.slice(0, pair.indexOf('='));
    const receive = (jar: string, setCookies: readonly string[]) => {
      const pairs = setCookies.map(value => value.split(';')[0]);
      const replaced = new Set(pairs.map(name));
      return [
        ...jar.split('; ').filter(pair => !replaced.has(name(pair))),
        ...pairs.filter(pair => !pair.endsWith('=')),
      ].join('; ');
    };
    const current = await readBrowserAuthority(signedIn, false);
    if (current.kind !== 'current') throw new Error('Expected the UTS browser session');
    const { binding_hash, generation } = current.authority;
    const end = randomUUID();
    expect(await reserveBrowserAuthority(binding_hash, generation, end, 'end')).toBe(true);
    const expired = await retireBrowserAuthority(
      current.authority,
      end,
      false,
      signedIn,
      'confirmed'
    );
    if (expired === null) throw new Error('Expected the sign-out to settle');
    const cookie = receive(signedIn, expired);
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });

    environment.mockReturnValue(null);
    const actual = jest.requireActual<typeof Passkey>('@/lib/auth/passkey');
    const authenticator = createTestAuthenticator();
    await db.insert(passkey_credentials).values({
      kilo_user_id: user.id,
      credential_id: authenticator.credentialId,
      public_key: Buffer.from(authenticator.cosePublicKey).toString('base64url'),
      sign_count: 1,
    });
    mockCreateAuthenticationOptions.mockImplementationOnce(actual.createAuthenticationOptions);
    mockVerifyAuthenticationOwnerCredential.mockImplementationOnce(
      actual.verifyAuthenticationOwnerCredential
    );
    const browser = { ...optIn, cookie, origin };
    const started = await POST(createRequest({ action: 'options' }, browser));
    expect(started.status).toBe(200);
    const { challengeId, options } = await started.json();
    const response = buildAuthenticationResponse(authenticator, {
      challenge: options.challenge,
      counter: 2,
      origin,
    });
    const verified = await POST(
      createRequest({ action: 'verify', challengeId, response }, browser)
    );
    expect(verified.status).toBe(200);
    const reply = await verified.json();
    expect(reply).toEqual({
      outcome: 'browser_session_ready',
      receipt: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    // The generation rotates between verify and continue: the receipt's captured
    // binding no longer matches a fresh primary read.
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: 'rotated-after-verify' })
      .where(eq(kilocode_users.id, user.id));
    const refusedFinish = await POST(
      createRequest({ action: 'continue', receipt: reply.receipt }, browser)
    );
    expect(refusedFinish.status).toBe(403);
    expect(await refusedFinish.json()).toEqual({ error: 'browser_session_refused' });
    // Nothing published, and the authority was released (still ended, no live claim).
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });
    expect(mockVerifyAuthentication).not.toHaveBeenCalled();
  });

  it('refuses the reauth finish when the verified passkey was deleted after verification', async () => {
    const user = await insertTestUser({ google_user_email: `passkey-${randomUUID()}@gmail.com` });
    const { cookie: signedIn } = await installIssuer(user.id);
    const name = (pair: string) => pair.slice(0, pair.indexOf('='));
    const receive = (jar: string, setCookies: readonly string[]) => {
      const pairs = setCookies.map(value => value.split(';')[0]);
      const replaced = new Set(pairs.map(name));
      return [
        ...jar.split('; ').filter(pair => !replaced.has(name(pair))),
        ...pairs.filter(pair => !pair.endsWith('=')),
      ].join('; ');
    };
    const current = await readBrowserAuthority(signedIn, false);
    if (current.kind !== 'current') throw new Error('Expected the UTS browser session');
    const { binding_hash, generation } = current.authority;
    const end = randomUUID();
    expect(await reserveBrowserAuthority(binding_hash, generation, end, 'end')).toBe(true);
    const expired = await retireBrowserAuthority(
      current.authority,
      end,
      false,
      signedIn,
      'confirmed'
    );
    if (expired === null) throw new Error('Expected the sign-out to settle');
    const cookie = receive(signedIn, expired);
    environment.mockReturnValue(null);

    const actual = jest.requireActual<typeof Passkey>('@/lib/auth/passkey');
    const authenticator = createTestAuthenticator();
    await db.insert(passkey_credentials).values({
      kilo_user_id: user.id,
      credential_id: authenticator.credentialId,
      public_key: Buffer.from(authenticator.cosePublicKey).toString('base64url'),
      sign_count: 1,
    });
    mockCreateAuthenticationOptions.mockImplementationOnce(actual.createAuthenticationOptions);
    mockVerifyAuthenticationOwnerCredential.mockImplementationOnce(
      actual.verifyAuthenticationOwnerCredential
    );
    const browser = { ...optIn, cookie, origin };
    const started = await POST(createRequest({ action: 'options' }, browser));
    expect(started.status).toBe(200);
    const { challengeId, options } = await started.json();
    const response = buildAuthenticationResponse(authenticator, {
      challenge: options.challenge,
      counter: 2,
      origin,
    });
    const verified = await POST(
      createRequest({ action: 'verify', challengeId, response }, browser)
    );
    expect(verified.status).toBe(200);
    const reply = await verified.json();

    // The passkey is removed (or the account recovered) after it verified:
    // the parked receipt must not finish the sign-in.
    await db
      .delete(passkey_credentials)
      .where(eq(passkey_credentials.credential_id, authenticator.credentialId));

    const published = await POST(
      createRequest({ action: 'continue', receipt: reply.receipt }, browser)
    );
    expect(published.status).toBe(403);
    expect(await published.json()).toEqual({ error: 'browser_session_refused' });
    expect(await readBrowserAuthority(cookie, false)).toMatchObject({ kind: 'ended' });
  });

  it.each([
    ['missing incoming', 403, 'browser_session_refused'],
    ['missing current', 409, 'browser_session_ended'],
    ['both missing', 403, 'browser_session_refused'],
    ['blocked current', 403, 'browser_session_refused'],
  ] as const)(
    'does not claim a difference when the subject proof is %s',
    async (arm, status, error) => {
      const user = await insertTestUser({
        google_user_email: `uts-${randomUUID()}@gmail.com`,
        ...(arm === 'blocked current' ? { blocked_reason: 'test refusal' } : {}),
      });
      const { issuer, cookie } = await installIssuer(
        arm === 'missing current' || arm === 'both missing' ? 'missing-browser-user' : user.id
      );
      if (arm === 'missing current' || arm === 'blocked current') {
        mockVerifyAuthenticationOwner.mockResolvedValue(user.id);
      }
      const response = await POST(createRequest(verifyBody, { ...optIn, cookie, origin }));
      await checkReply(response, status, error);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockVerifyAuthentication).not.toHaveBeenCalled();
      expect(issuer.calls).toEqual([{ path: '/account/browser-sessions/read', status: 200 }]);
    }
  );

  it.each(['malformed', 'issuer-ended', 'old pepper'])(
    'offers a neutral reset for a %s session without issuing a ticket',
    async arm => {
      const user = await insertTestUser({ google_user_email: `uts-${randomUUID()}@gmail.com` });
      const { issuer, cookie: boundCookie } = await installIssuer(
        user.id,
        arm === 'old pepper' ? 'rotated-pepper' : null
      );
      if (arm === 'issuer-ended') {
        issuer.failNext('/account/browser-sessions/read', 401, { error: 'invalid_session' });
      }
      const response = await POST(
        createRequest(verifyBody, {
          ...optIn,
          cookie: arm === 'malformed' ? cookie : boundCookie,
          origin,
        })
      );
      await checkReply(response, 409, 'browser_session_ended');
      expect(mockVerifyAuthentication).not.toHaveBeenCalled();
      expect(issuer.calls).toEqual(
        arm === 'malformed'
          ? []
          : [{ path: '/account/browser-sessions/read', status: arm === 'issuer-ended' ? 401 : 200 }]
      );
    }
  );

  it('returns an unavailable check as retryable without ending anything', async () => {
    const { issuer, cookie } = await installIssuer();
    issuer.failNext(
      '/account/browser-sessions/read',
      503,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '7' }
    );
    const response = await POST(createRequest(verifyBody, { ...optIn, cookie, origin }));
    await checkReply(response, 503, 'browser_session_unavailable');
    expect(response.headers.get('retry-after')).toBe('7');
    expect(issuer.calls).toEqual([{ path: '/account/browser-sessions/read', status: 503 }]);
  });

  it('returns a browser account lookup outage without an account claim or ticket', async () => {
    const { issuer, cookie } = await installIssuer();
    mockFindUserById.mockRejectedValueOnce(new Error('synthetic lookup outage'));
    const response = await POST(createRequest(verifyBody, { ...optIn, cookie, origin }));
    await checkReply(response, 503, 'browser_session_unavailable');
    expect(issuer.calls).toEqual([{ path: '/account/browser-sessions/read', status: 200 }]);
  });
});

describe('POST /api/auth/passkey/authenticate audit', () => {
  let events: AuthActionEvent[];

  beforeEach(() => {
    jest.clearAllMocks();
    rateLimitTest.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    events = [];
    setAuthActionSinkForTest(event => events.push(event));
  });

  afterEach(() => {
    setAuthActionSinkForTest(null);
  });

  function verify() {
    return POST(createRequest({ action: 'verify', challengeId, response: assertion }));
  }

  it("stores a refused assertion of a known credential under its account and the account's email hash", async () => {
    const owner = await insertTestUser({ google_user_email: `owner-${randomUUID()}@example.com` });
    const userId = owner.id;
    mockVerifyAuthentication.mockImplementation(async (_challengeId, _response, onOwner) => {
      onOwner?.(userId);
      throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    });

    expect((await verify()).status).toBe(401);

    const rows = await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'passkey',
        failure_reason: 'verification_failed',
        subject_email_hash: await authAuditEmailHash(owner.google_user_email),
        metadata: { step: 'verify' },
      }),
    ]);
    const recorded = JSON.stringify({ rows, events });
    expect(recorded).not.toContain(assertion.id);
    expect(recorded).not.toContain(challengeId);
    expect(recorded).not.toContain(owner.google_user_email);
  });

  it('answers the refusal unchanged and stores it without a hash when the owner read fails', async () => {
    const userId = randomUUID();
    mockFindUserById.mockRejectedValueOnce(new Error('database unavailable'));
    mockVerifyAuthentication.mockImplementation(async (_challengeId, _response, onOwner) => {
      onOwner?.(userId);
      throw new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    });

    const response = await verify();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'VERIFICATION_FAILED' });
    const rows = await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
    expect(rows).toEqual([
      expect.objectContaining({ failure_reason: 'verification_failed', subject_email_hash: null }),
    ]);
  });

  it('logs an unknown credential without a row', async () => {
    mockVerifyAuthentication.mockRejectedValue(new PasskeyVerificationError('UNKNOWN_CREDENTIAL'));

    expect((await verify()).status).toBe(401);

    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in',
        outcome: 'failure',
        userId: null,
        failureReason: 'unknown_credential',
        stored: false,
        route: '/api/auth/passkey/authenticate',
      }),
    ]);
  });

  it('logs a rate-limited verify without a row', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    expect((await verify()).status).toBe(429);

    expect(events).toEqual([
      expect.objectContaining({ failureReason: 'rate_limited', stored: false }),
    ]);
  });

  it('records nothing for a verified assertion, whose ticket redemption records the sign-in', async () => {
    mockVerifyAuthentication.mockImplementation(async (_challengeId, _response, onOwner) => {
      onOwner?.(randomUUID());
      return { ticket: 'one-time-ticket' };
    });

    expect((await verify()).status).toBe(200);

    expect(events).toEqual([]);
  });
});
