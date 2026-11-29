import { NextRequest } from 'next/server';
import type {
  BrowserAuthority,
  BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { POST } from './route';
import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
} from '@/lib/auth/passkey';
import { auditAuthRoute, recordAuthEvent } from '@/lib/auth/auth-audit';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';
import {
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  storeBrowserContinuation,
  consumeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { readBoundBrowserSubject } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { PASSKEY_WEB_SIGN_IN_HEADER } from '@/lib/auth/passkey-browser-session';

jest.mock('@/lib/auth/passkey', () => ({
  ...jest.requireActual('@/lib/auth/passkey'),
  createAuthenticationOptions: jest.fn(),
  verifyAuthentication: jest.fn(),
  verifyAuthenticationOwner: jest.fn(),
}));
jest.mock('@/lib/auth/firewall-rate-limit', () => ({
  checkFirewallRateLimit: jest.fn(async () => ({ rateLimited: false })),
  firewallRateLimitRefusal: () => null,
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  authAuditRequestFromHeaders: () => ({ ip: '192.0.2.1', route: null }),
  auditAuthRoute: jest.fn(
    async (_request: unknown, _attempt: unknown, handle: () => Promise<Response>) => handle()
  ),
  recordAuthEvent: jest.fn(),
}));
jest.mock('@/lib/auth/web-sign-in-device', () => ({ readWebSignInDeviceCookie: () => null }));
jest.mock('@/lib/auth/new-sign-in-check', () => ({
  scheduleNewSignInCheck: jest.fn(async () => {}),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(async () => false),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionEnvironment: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    environment: 'staging',
    cookies: { session: '__Host-kilo-web-session' },
  }),
  readBoundBrowserSubject: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  hasBrowserBinding: (raw: string | null) => raw?.includes('binding-marker=') ?? false,
  hasScopedBrowserAuthority: (raw: string | null) => raw?.includes('scoped-marker=') ?? false,
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
}));

const origin = 'https://app.example.test';
const account = defineTestUser({
  id: 'account-fixture',
  google_user_email: 'fixture@gmail.com',
  google_user_name: 'Fixture',
  web_session_pepper: null,
  is_admin: false,
  blocked_at: null,
  blocked_reason: null,
});
const challengeId = 'fc3f7d41-7a71-4d3b-bebc-2bb8a50b792f';
const assertion = {
  id: 'fixture-credential',
  rawId: 'fixture-credential',
  type: 'public-key',
  response: { clientDataJSON: 'fixture', authenticatorData: 'fixture', signature: 'fixture' },
  clientExtensionResults: {},
};
const bodyOptions = { action: 'options' };
const bodyVerify = { action: 'verify', challengeId, response: assertion };
const issuedCookies = [
  '__Host-kilo-web-authority-fixture=fixture; Path=/; HttpOnly; Secure',
  '__Host-kilo-web-binding-fixture=fixture; Path=/; HttpOnly; Secure',
];

function call(
  body: unknown,
  options: { web?: boolean; cookie?: string; originHeader?: string } = {}
) {
  const { web = true, cookie = 'binding-marker=fixture', originHeader = origin } = options;
  return POST(
    new NextRequest(`${origin}/api/auth/passkey/authenticate`, {
      method: 'POST',
      headers: {
        origin: originHeader,
        cookie,
        'content-type': 'application/json',
        'x-forwarded-for': '192.0.2.1',
        ...(web ? { [PASSKEY_WEB_SIGN_IN_HEADER]: '1' } : {}),
      },
      body: JSON.stringify(body),
    })
  );
}

let proofs: Map<string, BrowserContinuation>;
let authority: BrowserAuthority;

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(scheduleNewSignInCheck).mockResolvedValue(undefined);
  jest.mocked(auditAuthRoute).mockImplementation(async (_request, _attempt, handle) => handle());
  proofs = new Map();
  authority = {
    binding_hash: 'binding-fixture',
    generation: 'generation-one',
    state: 'initial',
    user_id: null,
  } as BrowserAuthority;
  jest.mocked(utsBrowserSessionEnvironment).mockReturnValue('staging');
  jest
    .mocked(readBrowserAuthority)
    .mockImplementation(async raw =>
      raw?.includes('binding-marker=')
        ? authority.state === 'initial'
          ? { kind: 'initial', authority }
          : { kind: 'current', authority, credential: 'fixture-opaque' }
        : { kind: 'unbound' }
    );
  jest.mocked(storeBrowserContinuation).mockImplementation(async (key, browser, init) => {
    proofs.set(key, {
      binding_hash: browser.binding_hash,
      generation: browser.generation,
      proof_hash: 'fixture',
      user_id: null,
      captcha_guid: null,
      facts: null,
      expires_at: '2026-12-31T00:00:00.000Z',
      ...init,
    });
  });
  jest.mocked(readBrowserContinuation).mockImplementation(async key => proofs.get(key));
  jest.mocked(consumeBrowserContinuation).mockImplementation(async (key, expected, kind) => {
    const row = proofs.get(key);
    if (
      row?.generation !== expected.generation ||
      row.binding_hash !== expected.binding_hash ||
      row.kind !== kind
    ) {
      return undefined;
    }
    proofs.delete(key);
    return row;
  });
  jest
    .mocked(createAuthenticationOptions)
    .mockResolvedValue({ challengeId, options: { challenge: 'fixture-options' } });
  jest.mocked(verifyAuthentication).mockResolvedValue({ ticket: 'fixture-native-ticket' });
  jest.mocked(verifyAuthenticationOwner).mockResolvedValue(account.id);
  jest.mocked(findUserById).mockResolvedValue(account);
  jest.mocked(publishBrowserAuthority).mockResolvedValue(issuedCookies);
  jest
    .mocked(readBoundBrowserSubject)
    .mockResolvedValue({ status: 'admitted', userId: account.id });
});

test('a valid enabled attempt publishes only after one original-generation continuation, without a native ticket', async () => {
  expect((await call(bodyOptions)).status).toBe(200);
  const response = await call(bodyVerify);
  expect(response.headers.getSetCookie()).toEqual([]);
  const verified = await response.json();
  expect(verified).toEqual({ outcome: 'browser_session_ready', receipt: expect.any(String) });
  expect(JSON.stringify(verified)).not.toContain(account.id);
  expect(verifyAuthentication).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();

  const input = { action: 'continue', receipt: verified.receipt };
  const completed = await call(input);
  expect(completed.status).toBe(200);
  expect(await completed.json()).toEqual({ outcome: 'browser_session_signed_in' });
  expect(completed.headers.getSetCookie()).toEqual(issuedCookies);
  expect(publishBrowserAuthority).toHaveBeenCalledWith(
    authority,
    verified.receipt,
    expect.objectContaining({ family: 'nextauth', userId: account.id }),
    true,
    'binding-marker=fixture'
  );
  expect((await call(input)).status).toBe(409);
  expect(publishBrowserAuthority).toHaveBeenCalledTimes(1);
});

test('the existing UTS account is never reissued, and a later generation cannot redeem its receipt', async () => {
  authority = { ...authority, state: 'live', family: 'uts', user_id: account.id };
  expect((await call(bodyOptions)).status).toBe(200);
  const verified = await (await call(bodyVerify)).json();
  expect(verified).toEqual({ outcome: 'browser_session_current', receipt: expect.any(String) });
  authority = { ...authority, generation: 'generation-two' };
  const response = await call({ action: 'continue', receipt: verified.receipt });
  expect(response.status).toBe(409);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
  expect(verifyAuthentication).not.toHaveBeenCalled();
});

test('a selected but uncheckable browser never falls through to the native issuer and has outcome-only input', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unavailable' });
  const response = await call(bodyVerify);
  expect(response.status).toBe(503);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.json()).toEqual({ error: 'browser_session_unavailable' });
  expect(auditAuthRoute).toHaveBeenCalledWith(
    { route: '/api/auth/passkey/authenticate', ip: null },
    expect.not.objectContaining({ userId: expect.anything(), email: expect.anything() }),
    expect.any(Function)
  );
  expect(verifyAuthentication).not.toHaveBeenCalled();
});

test('an unbound or foreign-origin Web request never issues a native ticket', async () => {
  expect((await call(bodyVerify, { cookie: '' })).status).toBe(409);
  expect((await call(bodyVerify, { originHeader: 'https://elsewhere.example.test' })).status).toBe(
    403
  );
  expect(verifyAuthentication).not.toHaveBeenCalled();
});

test('the native caller and an ordinary flag-off browser keep the ticket route without authority reads', async () => {
  expect(await (await call(bodyVerify, { web: false })).json()).toEqual({
    ticket: 'fixture-native-ticket',
  });
  jest.mocked(utsBrowserSessionEnvironment).mockReturnValue(null);
  expect(await (await call(bodyVerify)).json()).toEqual({ ticket: 'fixture-native-ticket' });
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});
