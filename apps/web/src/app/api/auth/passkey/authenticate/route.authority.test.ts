import { NextRequest } from 'next/server';
import { POST } from './route';
import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
  PasskeyVerificationError,
} from '@/lib/auth/passkey';
import { auditAuthRoute } from '@/lib/auth/auth-audit';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserSessionSetup,
  readBoundBrowserSubject,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { PASSKEY_WEB_SIGN_IN_HEADER } from '@/lib/auth/passkey-browser-session';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';

jest.mock('@/lib/auth/firewall-rate-limit', () => ({
  checkFirewallRateLimit: async () => ({ rateLimited: false }),
  firewallRateLimitRefusal: () => null,
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  auditAuthRoute: jest.fn(),
  authAuditRequestFromHeaders: () => ({ route: '/api/auth/passkey/authenticate', ip: '192.0.2.1' }),
  recordAuthEvent: jest.fn(),
}));
jest.mock('@/lib/auth/passkey', () => ({
  ...jest.requireActual('@/lib/auth/passkey'),
  createAuthenticationOptions: jest.fn(),
  verifyAuthentication: jest.fn(),
  verifyAuthenticationOwner: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionEnvironment: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session');
  const setup = jest.fn();
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: () => setup(undefined, undefined, 'existing'),
    readBoundBrowserSubject: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  createBrowserBinding: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
  readBrowserAuthority: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
}));

const origin = 'http://localhost:3000';
const setup = {
  appOrigin: origin,
  environment: 'development',
  cookies: { session: 'kilo-web-session' },
} as BrowserSessionSetup;
const challengeId = '22222222-2222-4222-8222-222222222222';
const verify = {
  action: 'verify',
  challengeId,
  response: {
    id: 'synthetic',
    rawId: 'synthetic',
    type: 'public-key',
    response: { clientDataJSON: 'fixture', authenticatorData: 'fixture', signature: 'fixture' },
    clientExtensionResults: {},
  },
};
const authority = {
  binding_hash: 'synthetic',
  generation: 'original',
  family: 'uts',
  user_id: 'viewer',
  state: 'live',
} as BrowserAuthority;

function primeVerifiedBrowser() {
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority,
    credential: 'synthetic',
  });
  jest.mocked(consumeBrowserContinuation).mockResolvedValue({
    binding_hash: authority.binding_hash,
    generation: authority.generation,
    user_id: authority.user_id,
    kind: 'passkey_start',
    proof_hash: 'synthetic',
    captcha_guid: null,
    facts: null,
    expires_at: '2099-01-01T00:00:00Z',
  });
}

function submit(body: unknown, cookie: string, browserOrigin: string | null = origin, web = true) {
  return POST(
    new NextRequest(`${origin}/api/auth/passkey/authenticate`, {
      method: 'POST',
      headers: {
        ...(browserOrigin === null ? {} : { origin: browserOrigin }),
        cookie,
        'content-type': 'application/json',
        ...(web ? { [PASSKEY_WEB_SIGN_IN_HEADER]: '1' } : {}),
      },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(utsBrowserSessionEnvironment).mockReturnValue('development');
  jest.mocked(browserSessionSetup).mockReturnValue(setup);
  jest.mocked(auditAuthRoute).mockImplementation(async (_request, _attempt, run) => run());
});

test.each([{ action: 'options' }, verify, { action: 'continue', receipt: 'x'.repeat(43) }])(
  'a fixed, unbound UTS credential never supplies current authority: $action',
  async body => {
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
    const result = await submit(body, 'kilo-web-session=synthetic');
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: 'browser_session_ended' });
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(createAuthenticationOptions).not.toHaveBeenCalled();
    expect(verifyAuthentication).not.toHaveBeenCalled();
    expect(verifyAuthenticationOwner).not.toHaveBeenCalled();
    expect(readBoundBrowserSubject).not.toHaveBeenCalled();
  }
);

test('current requires the original generation and its one-time receipt', async () => {
  const jar = 'synthetic-scoped-cookies';
  let selected = authority;
  const proofs = new Map<string, BrowserContinuation>([
    [
      challengeId,
      {
        binding_hash: authority.binding_hash,
        generation: authority.generation,
        user_id: authority.user_id,
        kind: 'passkey_start',
        proof_hash: 'synthetic',
        captcha_guid: null,
        facts: null,
        expires_at: '2099-01-01T00:00:00Z',
      },
    ],
  ]);
  jest.mocked(readBrowserAuthority).mockImplementation(async () => ({
    kind: 'current',
    authority: selected,
    credential: 'synthetic',
  }));
  jest.mocked(verifyAuthenticationOwner).mockResolvedValue('viewer');
  jest.mocked(readBoundBrowserSubject).mockResolvedValue({ status: 'admitted', userId: 'viewer' });
  jest.mocked(storeBrowserContinuation).mockImplementation(async (proof, expected, init) => {
    proofs.set(proof, {
      proof_hash: 'synthetic',
      captcha_guid: null,
      facts: null,
      user_id: null,
      expires_at: '2099-01-01T00:00:00Z',
      ...expected,
      ...init,
    });
    return true;
  });
  jest.mocked(consumeBrowserContinuation).mockImplementation(async (proof, expected, kind) => {
    const found = proofs.get(proof);
    if (
      found?.kind !== kind ||
      found.binding_hash !== expected.binding_hash ||
      found.generation !== expected.generation ||
      found.user_id !== expected.user_id
    )
      return undefined;
    proofs.delete(proof);
    return found;
  });
  const verified = await submit(verify, jar);
  expect(verified.status).toBe(200);
  const { receipt } = await verified.json();
  expect(receipt).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const continuation = { action: 'continue', receipt };
  selected = { ...authority, generation: 'newer' };
  expect((await submit(continuation, jar)).status).toBe(409);
  selected = authority;
  const admitted = await submit(continuation, jar);
  expect(admitted.status).toBe(200);
  expect(await admitted.json()).toEqual({ outcome: 'browser_session_current' });
  expect((await submit(continuation, jar)).status).toBe(409);
  expect(verifyAuthentication).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test.each(['initial', 'ended'] as const)(
  'a marked passkey request cannot establish a browser session from an %s binding',
  async kind => {
    const prior = { ...authority, state: kind, family: null, user_id: null };
    const cookie = 'kilo-web-binding-fixture=fixture; next-auth.session-token=older';
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind, authority: prior });
    for (const body of [
      { action: 'options' },
      verify,
      { action: 'continue', receipt: 'x'.repeat(43) },
    ]) {
      const response = await submit(body, cookie);
      expect(response.status).toBe(409);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(createAuthenticationOptions).not.toHaveBeenCalled();
    expect(verifyAuthenticationOwner).not.toHaveBeenCalled();
    expect(verifyAuthentication).not.toHaveBeenCalled();
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  }
);

test('an unavailable scoped browser never falls back to the native issuer and has outcome-only audit input', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unavailable' });
  const reply = await submit(verify, 'binding-marker=fixture');
  expect(reply.status).toBe(503);
  expect(reply.headers.getSetCookie()).toEqual([]);
  expect(await reply.json()).toEqual({ error: 'browser_session_unavailable' });
  expect(auditAuthRoute).toHaveBeenCalledWith(
    { route: '/api/auth/passkey/authenticate', ip: null },
    expect.not.objectContaining({ userId: expect.anything(), email: expect.anything() }),
    expect.any(Function)
  );
  expect(verifyAuthentication).not.toHaveBeenCalled();
});

test('an unbound or foreign-origin Web request never delegates to native', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  expect((await submit(verify, '')).status).toBe(409);
  expect(
    (await submit(verify, 'binding-marker=fixture', 'https://elsewhere.example.test')).status
  ).toBe(403);
  expect(verifyAuthentication).not.toHaveBeenCalled();
});

test('an unmarked native caller keeps the ticket path without a scoped read', async () => {
  jest.mocked(verifyAuthentication).mockResolvedValue({ ticket: 'fixture-native-ticket' });
  expect(await (await submit(verify, '', null, false)).json()).toEqual({
    ticket: 'fixture-native-ticket',
  });
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('an Origin-bearing request without the web header is refused, never given a native ticket', async () => {
  jest.mocked(verifyAuthentication).mockResolvedValue({ ticket: 'fixture-native-ticket' });
  const response = await submit(verify, '', origin, false);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'browser_session_refused' });
  expect(verifyAuthentication).not.toHaveBeenCalled();
});

test('a marked browser cannot opt out of the established-session check', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority,
    credential: 'synthetic',
  });
  const response = await submit(verify, 'kilo-web-binding-fixture=fixture', origin, false);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'browser_session_refused' });
  expect(verifyAuthentication).not.toHaveBeenCalled();
  expect(readBoundBrowserSubject).not.toHaveBeenCalled();
});

test('starts the browser-session lookup before assertion verification settles', async () => {
  primeVerifiedBrowser();
  jest.mocked(verifyAuthenticationOwner).mockImplementation(async () => {
    await Promise.resolve();
    expect(readBoundBrowserSubject).toHaveBeenCalled();
    return 'viewer';
  });
  jest.mocked(readBoundBrowserSubject).mockResolvedValue({ status: 'admitted', userId: 'viewer' });
  jest.mocked(storeBrowserContinuation).mockResolvedValue(true);

  const response = await submit(verify, 'synthetic-scoped-cookies');

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    outcome: 'browser_session_current',
    receipt: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
  });
});

test('an assertion refusal takes precedence over a failed browser-session read', async () => {
  primeVerifiedBrowser();
  jest
    .mocked(verifyAuthenticationOwner)
    .mockRejectedValue(
      new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed)
    );
  jest.mocked(readBoundBrowserSubject).mockRejectedValue(new Error('synthetic read failure'));

  const response = await submit(verify, 'synthetic-scoped-cookies');

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'VERIFICATION_FAILED' });
});

test('an assertion refusal takes precedence over an unavailable browser-session read', async () => {
  primeVerifiedBrowser();
  let notifyOwnerStarted: () => void = () => {};
  const ownerStarted = new Promise<void>(resolve => {
    notifyOwnerStarted = resolve;
  });
  let rejectOwner: (error: unknown) => void = () => {};
  jest.mocked(verifyAuthenticationOwner).mockImplementation(() => {
    notifyOwnerStarted();
    return new Promise((_resolve, reject) => {
      rejectOwner = reject;
    });
  });
  jest.mocked(readBoundBrowserSubject).mockResolvedValue({
    status: 'unavailable',
    reason: 'synthetic_unavailable',
    retryAfterSeconds: 7,
  });
  const pending = submit(verify, 'synthetic-scoped-cookies');
  await ownerStarted;
  rejectOwner(new PasskeyVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed));

  const response = await pending;

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'VERIFICATION_FAILED' });
});

test('a failed start continuation calls neither assertion verification nor the browser read', async () => {
  primeVerifiedBrowser();
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(undefined);

  const response = await submit(verify, 'synthetic-scoped-cookies');

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'browser_session_ended' });
  expect(verifyAuthenticationOwner).not.toHaveBeenCalled();
  expect(readBoundBrowserSubject).not.toHaveBeenCalled();
});
