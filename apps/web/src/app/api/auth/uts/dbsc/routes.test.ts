import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import { z } from 'zod';
import {
  existingBrowserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  dbscRefreshScope,
  dbscRegistrationScope,
  mintDbscChallenge,
  mintDbscSessionIdentifier,
  openDbscSessionIdentifier,
  verifyDbscChallenge,
} from '@kilocode/web-shared/lib/uts-bff/dbsc';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { checkScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
import { POST as register } from './register/route';
import { POST as refresh } from './refresh/route';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  existingBrowserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  checkScopedUtsBrowserSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const SECRET = 'test-only-dbsc-secret';
const APP = 'https://app.example.test';
const REGISTER_URL = `${APP}/api/auth/uts/dbsc/register`;
const REFRESH_URL = `${APP}/api/auth/uts/dbsc/refresh`;
const GENERATION = '0f6d0a6e-1c1d-4a3b-9b6e-8f0e4c2a1b11';
const SESSION_COOKIE = '__Host-kilo-web-authority-synthetic=synthetic-credential';
const setup = {
  appOrigin: APP,
  environment: 'production',
  cookies: browserSessionCookieNames('production'),
} as BrowserSessionSetup;

const deviceKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function segment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** A Chrome-shaped DBSC proof (`typ: dbsc+jwt`, ES256, raw r||s signature). */
function signProof(
  privateKey: KeyObject,
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): string {
  const input = `${segment({ alg: 'ES256', typ: 'dbsc+jwt', ...header })}.${segment(payload)}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${signature.toString('base64url')}`;
}

function post(
  handler: (request: Request) => Promise<Response>,
  url: string,
  headers: Record<string, string>,
  cookie: string | null = SESSION_COOKIE
) {
  return handler(
    new Request(url, {
      method: 'POST',
      headers: { ...(cookie === null ? {} : { cookie }), ...headers },
    })
  );
}

function expectOnlyBoundCookie(response: Response): void {
  expect(response.headers.getSetCookie()).toEqual([
    expect.stringMatching(
      /^__Host-kilo-web-dbsc=\d+\.[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/
    ),
  ]);
}

const checkSession = jest.mocked(checkScopedUtsBrowserSession);

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.mocked(existingBrowserSessionSetup).mockReset().mockReturnValue(setup);
  jest.mocked(readNextAuthSecret).mockReset().mockResolvedValue(SECRET);
  jest.mocked(captureException).mockReset();
  checkSession.mockReset().mockResolvedValue({ status: 'active', generation: GENERATION });
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
});

function registerErrorEvents(): Array<Record<string, unknown>> {
  return errorSpy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'uts.dbsc.register.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function refreshErrorEvents(): Array<Record<string, unknown>> {
  return errorSpy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'uts.dbsc.refresh.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function capturedRefreshError(expectedName: string, operation: string): Error {
  const calls = jest.mocked(captureException).mock.calls;
  expect(calls).toHaveLength(1);
  const [captured, options] = calls[0]!;
  expect(captured).toBeInstanceOf(Error);
  const error = captured as Error;
  const header = `${expectedName}: DBSC refresh failed`;
  expect(error.name).toBe(expectedName);
  expect(error.message).toBe('DBSC refresh failed');
  expect(error.cause).toBeUndefined();
  expect(error.stack === header || error.stack?.startsWith(`${header}\n`)).toBe(true);
  expect(options).toEqual({
    tags: { route: '/api/auth/uts/dbsc/refresh', operation },
  });
  expect(Object.keys(error).filter(key => !['name', 'message', 'stack'].includes(key))).toEqual([]);
  return error;
}

describe('POST /api/auth/uts/dbsc/register', () => {
  function registrationProof(privateKey = deviceKey.privateKey, generation = GENERATION) {
    const challenge = mintDbscChallenge(SECRET, dbscRegistrationScope(APP, generation));
    return signProof(
      privateKey,
      { jwk: deviceKey.publicKey.export({ format: 'jwk' }) },
      { jti: challenge }
    );
  }

  test('binds the device key to the live UTS session and sets the bound cookie', async () => {
    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(checkSession).toHaveBeenCalledWith(SESSION_COOKIE);
    const instructions: unknown = await response.json();
    expect(instructions).toEqual({
      session_identifier: expect.any(String),
      refresh_url: '/api/auth/uts/dbsc/refresh',
      scope: { origin: APP, include_site: false, scope_specification: expect.any(Array) },
      credentials: [
        {
          type: 'cookie',
          name: '__Host-kilo-web-dbsc',
          attributes: 'Path=/; HttpOnly; Secure; SameSite=Lax',
        },
      ],
    });
    const identifier = z
      .object({ session_identifier: z.string() })
      .parse(instructions).session_identifier;
    const bound = openDbscSessionIdentifier(SECRET, APP, identifier);
    expect(bound?.generation).toBe(GENERATION);
    expect(bound?.publicKey.key.export({ format: 'jwk' })).toEqual(
      deviceKey.publicKey.export({ format: 'jwk' })
    );
    expectOnlyBoundCookie(response);
  });

  test('a request without a live UTS session is refused with 401', async () => {
    checkSession.mockResolvedValue({ status: 'inactive' });
    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a callback-initiated POST with no cookies answers 401 without reading the session', async () => {
    const response = await post(
      register,
      REGISTER_URL,
      { 'secure-session-response': registrationProof() },
      null
    );
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(checkSession).not.toHaveBeenCalled();
  });

  test('a proof not signed by its own key is refused with 400 before any session read', async () => {
    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(otherKey.privateKey),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_proof' });
    expect(checkSession).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a missing proof is refused with 400', async () => {
    const response = await post(register, REGISTER_URL, {});
    expect(response.status).toBe(400);
    expect(checkSession).not.toHaveBeenCalled();
  });

  test('a challenge issued to another generation is refused with 400', async () => {
    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(deviceKey.privateKey, 'generation-other'),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_challenge' });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a session that could not be checked answers 503 with Retry-After', async () => {
    checkSession.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 5 });
    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a deployment without browser sessions answers 404', async () => {
    jest.mocked(existingBrowserSessionSetup).mockReturnValue(null);
    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });
    expect(response.status).toBe(404);
  });

  test('an unexpected session check failure is reported with bounded error metadata', async () => {
    const failure = new Error(
      `cookie=${SESSION_COOKIE} proof=${registrationProof()} challenge=${mintDbscChallenge(
        SECRET,
        dbscRegistrationScope(APP, GENERATION)
      )} secret=${SECRET} generation=${GENERATION}`
    );
    failure.name = 'SessionError';
    checkSession.mockRejectedValue(failure);

    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(registerErrorEvents()).toEqual([
      {
        event: 'uts.dbsc.register.error',
        route: '/api/auth/uts/dbsc/register',
        operation: 'check_session',
        errorName: 'SessionError',
      },
    ]);
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('synthetic-credential');
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(GENERATION);
    expect(logged).not.toContain(failure.message);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [captured, options] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(options).toEqual({
      tags: { route: '/api/auth/uts/dbsc/register', operation: 'check_session' },
    });
    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBe(failure);
    expect(captured).toMatchObject({
      name: 'SessionError',
      message: 'DBSC register failed during check_session (SessionError)',
    });
    expect(captured).not.toHaveProperty('cause');
    expect(Object.getOwnPropertyNames(captured as object).sort()).toEqual([
      'message',
      'name',
      'stack',
    ]);
    const capturedText = JSON.stringify({
      message: (captured as Error).message,
      stack: (captured as Error).stack,
      properties: { ...(captured as object) },
    });
    expect(capturedText).not.toContain('synthetic-credential');
    expect(capturedText).not.toContain(SECRET);
    expect(capturedText).not.toContain(GENERATION);
    expect(capturedText).not.toContain(failure.message);
  });

  test('an error with a nested cause and extra properties never forwards them to error tracking', async () => {
    const causeCanary = 'cause-canary-value';
    const extraCanary = 'extra-property-canary';
    const failure = Object.assign(new Error(`proof-canary-${registrationProof()}`), {
      cause: new Error(causeCanary),
      extra: extraCanary,
      challenge: mintDbscChallenge(SECRET, dbscRegistrationScope(APP, GENERATION)),
      secret: SECRET,
      generation: GENERATION,
    });
    failure.name = 'SessionError';
    checkSession.mockRejectedValue(failure);

    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });

    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    const [captured] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBe(failure);
    expect(captured).toMatchObject({
      name: 'SessionError',
      message: 'DBSC register failed during check_session (SessionError)',
    });
    expect(captured).not.toHaveProperty('cause');
    expect(captured).not.toHaveProperty('extra');
    const capturedText = JSON.stringify({
      message: (captured as Error).message,
      stack: (captured as Error).stack,
      properties: { ...(captured as object) },
    });
    expect(capturedText).not.toContain(causeCanary);
    expect(capturedText).not.toContain(extraCanary);
    expect(capturedText).not.toContain(SECRET);
    expect(capturedText).not.toContain(GENERATION);
  });

  test('a secret read failure is attributed to read_secret', async () => {
    const failure = new Error(`secret=${SECRET}`);
    jest.mocked(readNextAuthSecret).mockRejectedValue(failure);

    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });

    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(registerErrorEvents()).toEqual([
      {
        event: 'uts.dbsc.register.error',
        route: '/api/auth/uts/dbsc/register',
        operation: 'read_secret',
        errorName: 'Error',
      },
    ]);
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain(SECRET);
    const [captured, options] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(options).toEqual({
      tags: { route: '/api/auth/uts/dbsc/register', operation: 'read_secret' },
    });
    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBe(failure);
    expect(captured).toMatchObject({
      name: 'Error',
      message: 'DBSC register failed during read_secret (Error)',
    });
    expect((captured as Error).message).not.toContain(SECRET);
    expect((captured as Error).stack).not.toContain(SECRET);
  });

  test.each([
    ['a thrown string', 'raw-sensitive-value', 'NonError'],
    [
      'a thrown object',
      { name: 'SessionError', message: 'object-sensitive-value', secret: SECRET },
      'NonError',
    ],
    [
      'a malformed error name',
      Object.assign(new Error('boom'), { name: 'bad name\u0000' }),
      'Error',
    ],
  ])('%s is bounded to a sanitized error name', async (_label, thrown, expectedName) => {
    checkSession.mockRejectedValue(thrown);

    const response = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });

    expect(response.status).toBe(503);
    expect(registerErrorEvents()).toEqual([
      {
        event: 'uts.dbsc.register.error',
        route: '/api/auth/uts/dbsc/register',
        operation: 'check_session',
        errorName: expectedName,
      },
    ]);
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('raw-sensitive-value');
    expect(logged).not.toContain('object-sensitive-value');
    expect(logged).not.toContain(SECRET);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [captured, options] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(options).toEqual({
      tags: { route: '/api/auth/uts/dbsc/register', operation: 'check_session' },
    });
    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBe(thrown);
    expect(captured).toMatchObject({
      name: expectedName,
      message: `DBSC register failed during check_session (${expectedName})`,
    });
    expect(captured).not.toHaveProperty('cause');
    const capturedText = JSON.stringify({
      message: (captured as Error).message,
      stack: (captured as Error).stack,
      properties: { ...(captured as object) },
    });
    expect(capturedText).not.toContain('raw-sensitive-value');
    expect(capturedText).not.toContain('object-sensitive-value');
    expect(capturedText).not.toContain(SECRET);
  });

  test('expected unavailable and inactive sessions emit no error report', async () => {
    checkSession.mockResolvedValueOnce({ status: 'unavailable', retryAfterSeconds: 5 });
    const unavailable = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.getSetCookie()).toEqual([]);

    checkSession.mockResolvedValueOnce({ status: 'inactive' });
    const inactive = await post(register, REGISTER_URL, {
      'secure-session-response': registrationProof(),
    });
    expect(inactive.status).toBe(401);
    expect(inactive.headers.getSetCookie()).toEqual([]);

    expect(registerErrorEvents()).toEqual([]);
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/uts/dbsc/refresh', () => {
  const identifier = mintDbscSessionIdentifier(
    SECRET,
    APP,
    { alg: 'ES256', key: deviceKey.publicKey },
    GENERATION
  );

  function refreshProof(challenge: string, privateKey = deviceKey.privateKey) {
    return signProof(privateKey, {}, { jti: challenge });
  }

  function challengeFrom(response: Response): string {
    expect(response.status).toBe(403);
    const header = response.headers.get('secure-session-challenge') ?? '';
    const match = /^"([^"]+)";id="([^"]+)"$/.exec(header);
    expect(match?.[2]).toBe(identifier);
    return match?.[1] ?? '';
  }

  test('without a proof it answers 403 with a fresh challenge and reads no session', async () => {
    const response = await post(refresh, REFRESH_URL, { 'sec-secure-session-id': identifier });
    const challenge = challengeFrom(response);
    expect(verifyDbscChallenge(SECRET, challenge, dbscRefreshScope(APP, identifier))).toBe(true);
    expect(checkSession).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('the challenge dance renews the bound cookie for the live UTS session', async () => {
    const challenge = challengeFrom(
      await post(refresh, REFRESH_URL, { 'sec-secure-session-id': identifier })
    );
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ session_identifier: identifier });
    expectOnlyBoundCookie(response);
  });

  test('the spec’s quoted sf-string header forms are accepted', async () => {
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': `"${identifier}"`,
      'secure-session-response': `"${refreshProof(challenge)}"`,
    });
    expect(response.status).toBe(200);
  });

  test('an expired challenge is answered with a new one, not a termination', async () => {
    const stale = mintDbscChallenge(
      SECRET,
      dbscRefreshScope(APP, identifier),
      Date.now() - 121_000
    );
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(stale),
    });
    const fresh = challengeFrom(response);
    expect(fresh).not.toBe(stale);
    expect(checkSession).not.toHaveBeenCalled();
  });

  test('a revoked UTS session ends the DBSC session with `continue: false`', async () => {
    checkSession.mockResolvedValue({ status: 'inactive' });
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ session_identifier: identifier, continue: false });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a session replaced by a newer sign-in ends the DBSC session', async () => {
    checkSession.mockResolvedValue({
      status: 'active',
      generation: '7e1c2b9a-4d4f-4c3e-9a51-2f7d1e6b0c22',
    });
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    });
    expect(await response.json()).toEqual({ session_identifier: identifier, continue: false });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a session that could not be checked answers 503 and keeps the DBSC session', async () => {
    checkSession.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: null });
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    });
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a proof signed by another key is refused with 400', async () => {
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge, otherKey.privateKey),
    });
    expect(response.status).toBe(400);
    expect(checkSession).not.toHaveBeenCalled();
  });

  test('a challenge issued to another DBSC session is answered with a new challenge', async () => {
    const other = mintDbscSessionIdentifier(
      SECRET,
      APP,
      { alg: 'ES256', key: otherKey.publicKey },
      GENERATION
    );
    const foreign = mintDbscChallenge(SECRET, dbscRefreshScope(APP, other));
    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(foreign),
    });
    challengeFrom(response);
  });

  test('a request without `Sec-Secure-Session-Id` is refused with 400', async () => {
    const response = await post(refresh, REFRESH_URL, {});
    expect(response.status).toBe(400);
  });

  test('an identifier this server never issued ends the DBSC session', async () => {
    const response = await post(refresh, REFRESH_URL, { 'sec-secure-session-id': 'session-id' });
    expect(await response.json()).toEqual({ session_identifier: 'session-id', continue: false });
  });

  test('an unexpected session check failure is reported with bounded error metadata', async () => {
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const proof = refreshProof(challenge);
    const fakeFrame = `    at fake (${SESSION_COOKIE})`;
    const failure = new Error(
      `cookie=${SESSION_COOKIE} proof=${proof} challenge=${challenge} secret=${SECRET} generation=${GENERATION}\n${fakeFrame}`
    );
    failure.name = 'SessionError';
    failure.cause = new Error(`nested cause ${SECRET} ${GENERATION}`);
    Object.assign(failure, {
      proof,
      challenge,
      generation: GENERATION,
      cookie: SESSION_COOKIE,
      secret: SECRET,
    });
    checkSession.mockRejectedValue(failure);

    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': proof,
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(refreshErrorEvents()).toEqual([
      {
        event: 'uts.dbsc.refresh.error',
        route: '/api/auth/uts/dbsc/refresh',
        operation: 'check_session',
        errorName: 'SessionError',
      },
    ]);
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('synthetic-credential');
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(GENERATION);
    expect(logged).not.toContain(failure.message);
    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = capturedRefreshError('SessionError', 'check_session');
    expect(captured).not.toBe(failure);
    const serialized = JSON.stringify({
      name: captured.name,
      message: captured.message,
      stack: captured.stack,
      own: captured,
      cause: captured.cause,
    });
    for (const canary of [
      SESSION_COOKIE,
      proof,
      challenge,
      SECRET,
      GENERATION,
      failure.message,
      fakeFrame,
      'nested cause',
    ]) {
      expect(serialized).not.toContain(canary);
    }
    expect(captured.stack).not.toContain('at fake');
    expect(captured.stack).toContain('    at ');
  });

  test('non-frame stack lines after the error header are stripped from reported refresh errors', async () => {
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const validFrame = `    at checkSession (${APP}/api/auth/uts/dbsc/check.js:10:5)`;
    const failure = new Error('refresh failed at session check');
    failure.name = 'SessionError';
    failure.stack = [
      `SessionError: ${failure.message}`,
      `sensitive continuation ${SECRET}`,
      `at unindented ${SESSION_COOKIE}`,
      validFrame,
      `    not-a-frame ${GENERATION}`,
    ].join('\n');
    checkSession.mockRejectedValue(failure);

    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = capturedRefreshError('SessionError', 'check_session');
    expect(captured.stack).toBe(`SessionError: DBSC refresh failed\n${validFrame}`);
    expect(captured.stack).not.toContain(SECRET);
    expect(captured.stack).not.toContain(SESSION_COOKIE);
    expect(captured.stack).not.toContain(GENERATION);
    expect(captured.stack).not.toContain('not-a-frame');
  });

  test('a secret read failure is attributed to read_secret', async () => {
    const failure = new Error(`secret=${SECRET}`);
    jest.mocked(readNextAuthSecret).mockRejectedValue(failure);

    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(refreshErrorEvents()).toEqual([
      {
        event: 'uts.dbsc.refresh.error',
        route: '/api/auth/uts/dbsc/refresh',
        operation: 'read_secret',
        errorName: 'Error',
      },
    ]);
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain(SECRET);
    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = capturedRefreshError('Error', 'read_secret');
    expect(captured).not.toBe(failure);
    expect(JSON.stringify({ stack: captured.stack, own: captured })).not.toContain(SECRET);
  });

  test.each([
    ['a thrown string', 'raw-sensitive-value', 'NonError'],
    [
      'a malformed error name',
      Object.assign(new Error('boom'), { name: 'bad name\u0000' }),
      'Error',
    ],
  ])('%s is bounded to a sanitized error name', async (_label, thrown, expectedName) => {
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    checkSession.mockRejectedValue(thrown);

    const response = await post(refresh, REFRESH_URL, {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    });

    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(refreshErrorEvents()).toEqual([
      {
        event: 'uts.dbsc.refresh.error',
        route: '/api/auth/uts/dbsc/refresh',
        operation: 'check_session',
        errorName: expectedName,
      },
    ]);
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('raw-sensitive-value');
    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = capturedRefreshError(expectedName, 'check_session');
    if (typeof thrown === 'string') {
      expect(captured.stack).toBe(`${expectedName}: DBSC refresh failed`);
    }
    expect(JSON.stringify({ stack: captured.stack, own: captured })).not.toContain('raw-sensitive');
    expect(JSON.stringify({ stack: captured.stack, own: captured })).not.toContain('bad name');
  });

  test('expected unavailable, inactive, and replaced sessions emit no error report', async () => {
    const challenge = mintDbscChallenge(SECRET, dbscRefreshScope(APP, identifier));
    const headers = {
      'sec-secure-session-id': identifier,
      'secure-session-response': refreshProof(challenge),
    };

    checkSession.mockResolvedValueOnce({ status: 'unavailable', retryAfterSeconds: null });
    const unavailable = await post(refresh, REFRESH_URL, headers);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.getSetCookie()).toEqual([]);

    checkSession.mockResolvedValueOnce({ status: 'inactive' });
    const inactive = await post(refresh, REFRESH_URL, headers);
    expect(await inactive.json()).toEqual({ session_identifier: identifier, continue: false });
    expect(inactive.headers.getSetCookie()).toEqual([]);

    checkSession.mockResolvedValueOnce({
      status: 'active',
      generation: '7e1c2b9a-4d4f-4c3e-9a51-2f7d1e6b0c22',
    });
    const replaced = await post(refresh, REFRESH_URL, headers);
    expect(await replaced.json()).toEqual({ session_identifier: identifier, continue: false });
    expect(replaced.headers.getSetCookie()).toEqual([]);

    expect(refreshErrorEvents()).toEqual([]);
    expect(captureException).not.toHaveBeenCalled();
  });
});
