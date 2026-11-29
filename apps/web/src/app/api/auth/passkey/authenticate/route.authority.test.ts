import { NextRequest } from 'next/server';
import { POST } from './route';
import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
} from '@/lib/auth/passkey';
import { auditAuthRoute, recordAuthEvent } from '@/lib/auth/auth-audit';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBoundBrowserSubject } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { PASSKEY_WEB_SIGN_IN_HEADER } from '@/lib/auth/passkey-browser-session';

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
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'http://localhost:3000',
    environment: 'development',
    cookies: { session: 'kilo-web-session' },
  }),
  readBoundBrowserSubject: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  consumeBrowserContinuation: jest.fn(),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
}));
jest.mock('@/lib/auth/web-sign-in-device', () => ({ readWebSignInDeviceCookie: () => null }));
jest.mock('@/lib/auth/new-sign-in-check', () => ({ scheduleNewSignInCheck: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: async () => false,
}));

const origin = 'http://localhost:3000';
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
const user = defineTestUser({ id: 'viewer', google_user_email: 'viewer@gmail.com' });

function submit(body: unknown, cookie: string, browserOrigin = origin, web = true) {
  return POST(
    new NextRequest(`${origin}/api/auth/passkey/authenticate`, {
      method: 'POST',
      headers: {
        origin: browserOrigin,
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
  jest.mocked(auditAuthRoute).mockImplementation(async (_request, _attempt, run) => run());
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(scheduleNewSignInCheck).mockResolvedValue(undefined);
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

test('enabled passkey publication requires one original-generation proof and records outcome only', async () => {
  const initial = { ...authority, state: 'initial', family: null, user_id: null } as const;
  const jar = 'binding-marker=fixture';
  const cookies = [
    'kilo-web-authority-fixture=synthetic; Path=/; HttpOnly',
    'kilo-web-binding-fixture=synthetic; Path=/; HttpOnly',
  ];
  const proofs = new Map<string, BrowserContinuation>();
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority: initial });
  jest
    .mocked(createAuthenticationOptions)
    .mockResolvedValue({ challengeId, options: { challenge: 'fixture-options' } });
  jest.mocked(verifyAuthenticationOwner).mockResolvedValue(user.id);
  jest.mocked(findUserById).mockResolvedValue(user);
  jest.mocked(storeBrowserContinuation).mockImplementation(async (key, browser, init) => {
    proofs.set(key, {
      ...browser,
      proof_hash: 'fixture',
      user_id: null,
      captcha_guid: null,
      facts: null,
      expires_at: '2099-01-01T00:00:00Z',
      ...init,
    });
  });
  jest.mocked(readBrowserContinuation).mockImplementation(async key => proofs.get(key));
  jest.mocked(consumeBrowserContinuation).mockImplementation(async (key, browser, kind) => {
    const proof = proofs.get(key);
    if (
      proof?.kind !== kind ||
      proof.generation !== browser.generation ||
      proof.binding_hash !== browser.binding_hash
    )
      return undefined;
    proofs.delete(key);
    return proof;
  });
  jest.mocked(publishBrowserAuthority).mockResolvedValue(cookies);
  expect((await submit({ action: 'options' }, jar)).status).toBe(200);
  const verified = await submit(verify, jar);
  expect(verified.headers.getSetCookie()).toEqual([]);
  const reply = await verified.json();
  expect(reply).toEqual({ outcome: 'browser_session_ready', receipt: expect.any(String) });
  expect(JSON.stringify(reply)).not.toContain(user.id);
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
  expect(verifyAuthentication).not.toHaveBeenCalled();

  const input = { action: 'continue', receipt: reply.receipt };
  const published = await submit(input, jar);
  expect(published.status).toBe(200);
  expect(await published.json()).toEqual({ outcome: 'browser_session_signed_in' });
  expect(published.headers.getSetCookie()).toEqual(cookies);
  expect(publishBrowserAuthority).toHaveBeenCalledWith(
    initial,
    reply.receipt,
    expect.objectContaining({ family: 'nextauth', userId: user.id }),
    false,
    jar
  );
  expect(recordAuthEvent).toHaveBeenCalledWith(
    { route: '/api/auth/passkey/authenticate', ip: null },
    { action: 'auth.sign_in', outcome: 'success', method: 'passkey' }
  );
  expect((await submit(input, jar)).status).toBe(409);
  expect(publishBrowserAuthority).toHaveBeenCalledTimes(1);
});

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

test('native and untagged flag-off callers keep the original ticket path without a scoped read', async () => {
  jest.mocked(verifyAuthentication).mockResolvedValue({ ticket: 'fixture-native-ticket' });
  expect(await (await submit(verify, '', origin, false)).json()).toEqual({
    ticket: 'fixture-native-ticket',
  });
  jest.mocked(utsBrowserSessionEnvironment).mockReturnValue(null);
  expect(await (await submit(verify, '')).json()).toEqual({ ticket: 'fixture-native-ticket' });
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});
