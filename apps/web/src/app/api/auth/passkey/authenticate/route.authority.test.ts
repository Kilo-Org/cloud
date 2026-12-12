import { NextRequest } from 'next/server';
import { POST } from './route';
import { POST as bindBrowser } from '../../uts/binding/route';
import {
  createAuthenticationOptions,
  verifyAuthentication,
  verifyAuthenticationOwner,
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
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  recoverBrowserAuthority,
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
  expect(await (await submit(verify, '', origin, false)).json()).toEqual({
    ticket: 'fixture-native-ticket',
  });
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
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

test('rollback never adopts a marker, wrong origin, ambient legacy token or stale client', async () => {
  jest.mocked(utsBrowserSessionEnvironment).mockReturnValue(null);
  jest
    .mocked(browserSessionSetup)
    .mockImplementation((_runtime, _fetch, mode) => (mode === 'existing' ? setup : null));
  const ended = { ...authority, state: 'ended', family: null, user_id: null } as const;
  const jar = 'kilo-web-binding-fixture=fixture; next-auth.session-token=older';
  const unbound = await bindBrowser(
    new Request(`${origin}/api/auth/uts/binding`, { method: 'POST', headers: { origin } })
  );
  expect(unbound.status).toBe(404);
  const bind = (source: string) =>
    bindBrowser(
      new Request(`${origin}/api/auth/uts/binding`, {
        method: 'POST',
        headers: { origin: source, cookie: jar },
      })
    );
  expect((await bind('https://elsewhere.example.test')).status).toBe(403);
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'ended', authority: ended });
  expect((await submit(verify, jar, origin, false)).status).toBe(403);
  expect((await submit(verify, jar, 'https://elsewhere.example.test')).status).toBe(403);
  expect(readBrowserAuthority).toHaveBeenCalledTimes(1);
  jest
    .mocked(readBrowserAuthority)
    .mockResolvedValueOnce({ kind: 'missing_credential', authority });
  const missing = await bind(origin);
  expect(missing.status).toBe(409);
  expect(missing.headers.getSetCookie()).toEqual([]);
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unavailable' });
  expect((await submit({ action: 'options' }, jar)).status).toBe(503);
  jest
    .mocked(readBrowserAuthority)
    .mockResolvedValueOnce({ kind: 'current', authority, credential: 'old' });
  expect((await submit({ action: 'options' }, jar)).status).toBe(409);
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'ended', authority: ended });
  jest
    .mocked(consumeBrowserContinuation)
    .mockResolvedValueOnce({ kind: 'passkey_start', facts: null } as BrowserContinuation);
  expect((await submit(verify, jar)).status).toBe(409);
  expect(verifyAuthentication).not.toHaveBeenCalled();
  expect(verifyAuthenticationOwner).not.toHaveBeenCalled();
  expect(createAuthenticationOptions).not.toHaveBeenCalled();
  expect(recoverBrowserAuthority).not.toHaveBeenCalled();
  expect(createBrowserBinding).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test.each([true, false])(
  'rollback: a verified initial binding is eligible for legacy only without opt-in (%s)',
  async optIn => {
    jest.mocked(utsBrowserSessionEnvironment).mockReturnValue(null);
    jest
      .mocked(browserSessionSetup)
      .mockImplementation((_runtime, _fetch, mode) => (mode === 'existing' ? setup : null));
    const initial = { ...authority, state: 'initial', family: null, user_id: null } as const;
    const jar = 'kilo-web-binding-fixture=verified-initial';
    jest
      .mocked(readBrowserAuthority)
      .mockImplementation(async cookie =>
        cookie === jar ? { kind: 'initial', authority: initial } : { kind: 'unavailable' }
      );
    const options = { challengeId, options: { challenge: 'synthetic' } };
    jest.mocked(createAuthenticationOptions).mockResolvedValue(options);
    jest.mocked(verifyAuthentication).mockResolvedValue({ ticket: 'ordinary-native-fixture' });
    const started = await submit({ action: 'options' }, jar, origin, optIn);
    const refused = { error: 'browser_session_ended' };
    expect(started.status).toBe(optIn ? 409 : 200);
    expect(await started.json()).toEqual(optIn ? refused : options);
    const verified = await submit(verify, jar, origin, optIn);
    expect(verified.status).toBe(optIn ? 409 : 200);
    expect(await verified.json()).toEqual(optIn ? refused : { ticket: 'ordinary-native-fixture' });
    expect(verified.headers.getSetCookie()).toEqual([]);
    expect(auditAuthRoute).toHaveBeenLastCalledWith(
      { route: '/api/auth/passkey/authenticate', ip: optIn ? null : '192.0.2.1' },
      expect.anything(),
      expect.any(Function)
    );
    expect((await submit(verify, `${jar}; ${jar}`, origin, optIn)).status).toBe(503);
    expect((await submit(verify, 'kilo-web-binding-forged=bad', origin, optIn)).status).toBe(503);
    expect((await submit(verify, jar, 'https://elsewhere.example.test', optIn)).status).toBe(403);
    expect(verifyAuthentication).toHaveBeenCalledTimes(optIn ? 0 : 1);
    expect(createAuthenticationOptions).toHaveBeenCalledTimes(optIn ? 0 : 1);
    expect(verifyAuthenticationOwner).not.toHaveBeenCalled();
    expect(storeBrowserContinuation).not.toHaveBeenCalled();
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  }
);
