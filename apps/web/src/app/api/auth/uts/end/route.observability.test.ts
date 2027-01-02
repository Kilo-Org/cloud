import { createHash } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  endBrowserSession,
  readBrowserSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  consumeBrowserContinuation,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  retireBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { revokeLocalWebSession } from '@/lib/auth/revoke-local-web-session';
import { endUtsBrowserSessionsOf, recordSignOut } from '@/lib/auth/uts-sign-out-everywhere';
import { POST } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-config', () => ({
  webAccountCopyEnabled: () => false,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    environment: 'development',
    cookies: { session: 'kilo-web-session', transaction: 'kilo-web-tx' },
  }),
  isAppOriginSubmission: () => true,
  endBrowserSession: jest.fn(),
  readBrowserSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  retireBrowserAuthority: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  authAuditRequestFromHeaders: () => ({ ip: null, route: '/api/auth/uts/end' }),
  recordAuthEvent: jest.fn(),
}));
jest.mock('@/lib/auth/uts-sign-out-everywhere', () => ({
  ...jest.requireActual('@/lib/auth/uts-sign-out-everywhere'),
  endUtsBrowserSessionsOf: jest.fn(),
  recordSignOut: jest.fn(),
}));
jest.mock('@/lib/auth/revoke-local-web-session', () => ({
  revokeLocalWebSession: jest.fn(),
}));

const APP = 'https://app.example.test';
const ROUTE = '/api/auth/uts/end';
const binding = 'b'.repeat(43);
const bindingHash = createHash('sha256').update(binding).digest('hex');
const bindingCookie = `__Host-kilo-web-binding-${bindingHash}=${binding}`;
const sessionCookie = 'kilo-web-session=sensitive-cookie-value';
const userId = 'sensitive-user-id';
const expectedUserId = 'sensitive-expected-user-id';
const generation = '00000000-0000-4000-8000-000000000001';

function makeLiveReceipt(): string {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(Math.floor(Date.now() / 1000) + 120);
  return bytes.toString('base64url');
}

function makeExpiredReceipt(): string {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(1);
  return bytes.toString('base64url');
}

function makeAuthority(overrides: Partial<BrowserAuthority> = {}): BrowserAuthority {
  return {
    binding_hash: 'a'.repeat(64),
    generation,
    state: 'live',
    family: 'nextauth',
    user_id: userId,
    credential_hash: null,
    reservation_hash: null,
    reservation_action: null,
    reservation_expires_at: null,
    reservation_rotated: false,
    expires_at: '2099-12-31T00:00:00.000Z',
    binding_expires_at: '2099-12-31T00:00:00.000Z',
    last_end_hash: null,
    ...overrides,
  };
}

function post(body: unknown, cookie?: string): Promise<Response> {
  return POST(
    new Request(`${APP}/api/auth/uts/end`, {
      method: 'POST',
      headers: {
        origin: APP,
        'content-type': 'application/json',
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: JSON.stringify(body),
    })
  );
}

function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'uts.end.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.resetAllMocks();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: { id: userId, web_session_pepper: 'pepper' },
    browserSessionFamily: 'web',
    webSessionPepper: 'pepper',
    webSessionId: 'session-id',
  } as never);
  jest.mocked(endBrowserSession).mockRejectedValue(new Error('end failed'));
  jest.mocked(readBrowserSession).mockRejectedValue(new Error('read failed'));
  jest.mocked(storeBrowserContinuation).mockRejectedValue(new Error('store failed'));
  jest.mocked(consumeBrowserContinuation).mockRejectedValue(new Error('consume failed'));
  jest.mocked(readBrowserContinuation).mockRejectedValue(new Error('read proof failed'));
  jest.mocked(releaseBrowserAuthority).mockRejectedValue(new Error('release failed'));
  jest.mocked(retireBrowserAuthority).mockRejectedValue(new Error('retire failed'));
  jest.mocked(endUtsBrowserSessionsOf).mockRejectedValue(new Error('uts end failed'));
  jest.mocked(recordSignOut).mockRejectedValue(new Error('audit failed'));
  jest.mocked(revokeLocalWebSession).mockRejectedValue(new Error('local revoke failed'));
  jest.mocked(db.transaction).mockRejectedValue(new Error('transaction failed'));
});

afterEach(() => {
  errorSpy.mockRestore();
});

test('an unexpected authority exception is attributed without leaking request values', async () => {
  const failure = Object.assign(
    new Error(`cookie=${sessionCookie} receipt=${makeLiveReceipt()} user=${userId} origin=${APP}`),
    { code: '57014' }
  );
  jest.mocked(readBrowserAuthority).mockRejectedValue(failure);

  const response = await post(
    { action: 'prepare', revokeAllBrowsers: false, expectedUserId },
    sessionCookie
  );

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    event: 'uts.end.error',
    route: ROUTE,
    operation: 'read_authority',
    errorName: 'Error',
    errorCode: '57014',
  });
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(sessionCookie);
  expect(logged).not.toContain('sensitive-cookie-value');
  expect(logged).not.toContain(userId);
  expect(logged).not.toContain(APP);
  expect(logged).not.toContain(failure.message);
  expect(captureException).toHaveBeenCalledTimes(1);
  const [reported, options] = jest.mocked(captureException).mock.calls[0]!;
  expect(reported).toBeInstanceOf(Error);
  expect(reported).not.toBe(failure);
  expect(options).toEqual({
    tags: { route: ROUTE, operation: 'read_authority', errorCode: '57014' },
  });
  const serialized = JSON.stringify({
    name: (reported as Error).name,
    message: (reported as Error).message,
    stack: (reported as Error).stack,
    cause: (reported as Error).cause,
    options,
  });
  expect(serialized).not.toContain('sensitive-cookie-value');
  expect(serialized).not.toContain(userId);
  expect(serialized).not.toContain(APP);
  expect(serialized).not.toContain(failure.message);
});

test('does not forward raw exception details or crafted error names to error tracking', async () => {
  const canaryName = `canary-name-${'r'.repeat(32)}`;
  const failure = Object.assign(new TypeError(`canary-message-${canaryName}`), {
    name: canaryName,
    code: '57014',
    cause: new Error(`canary-cause-${canaryName}`),
    cookie: sessionCookie,
    receipt: makeLiveReceipt(),
    userId,
    origin: APP,
    customProperty: `canary-extra-${canaryName}`,
  });
  jest.mocked(readBrowserAuthority).mockRejectedValue(failure);

  const response = await post(
    { action: 'prepare', revokeAllBrowsers: false, expectedUserId },
    sessionCookie
  );

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toEqual([
    {
      event: 'uts.end.error',
      route: ROUTE,
      operation: 'read_authority',
      errorName: 'Error',
      errorCode: '57014',
    },
  ]);
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(canaryName);
  expect(logged).not.toContain('sensitive-cookie-value');
  expect(logged).not.toContain(userId);
  expect(logged).not.toContain(APP);

  const [reported, options] = jest.mocked(captureException).mock.calls[0]!;
  expect(reported).toBeInstanceOf(Error);
  expect(reported).not.toBe(failure);
  expect((reported as Error).name).toBe('Error');
  expect((reported as Error).message).toBe('uts.end.error:read_authority:Error:57014');
  const reportedRecord = reported as Record<string, unknown>;
  expect(reportedRecord.cause).toBeUndefined();
  expect(reportedRecord.cookie).toBeUndefined();
  expect(reportedRecord.receipt).toBeUndefined();
  expect(reportedRecord.customProperty).toBeUndefined();
  expect(options).toEqual({
    tags: { route: ROUTE, operation: 'read_authority', errorCode: '57014' },
  });
  const serialized = JSON.stringify({
    name: (reported as Error).name,
    message: (reported as Error).message,
    stack: (reported as Error).stack,
    cause: (reported as Error).cause,
    options,
  });
  expect(serialized).not.toContain(canaryName);
  expect(serialized).not.toContain('sensitive-cookie-value');
  expect(serialized).not.toContain(userId);
  expect(serialized).not.toContain(APP);
  expect(serialized).not.toContain('canary-message');
  expect(serialized).not.toContain('canary-cause');
  expect(serialized).not.toContain('canary-extra');
});

test('reports SQLSTATE codes wrapped in the cause chain without leaking cause details', async () => {
  const canaryMessage = `canary-driver-${'w'.repeat(32)}`;
  const driverError = Object.assign(new Error(`driver failure ${canaryMessage}`), {
    code: '57014',
    detail: `canary-detail-${canaryMessage}`,
  });
  const failure = Object.assign(new Error(`query failed ${canaryMessage}`), {
    name: 'DrizzleQueryError',
    cause: driverError,
    cookie: sessionCookie,
    receipt: makeLiveReceipt(),
    userId,
    origin: APP,
  });
  jest.mocked(readBrowserAuthority).mockRejectedValue(failure);

  const response = await post(
    { action: 'prepare', revokeAllBrowsers: false, expectedUserId },
    sessionCookie
  );

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toEqual([
    {
      event: 'uts.end.error',
      route: ROUTE,
      operation: 'read_authority',
      errorName: 'DrizzleQueryError',
      errorCode: '57014',
    },
  ]);
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(canaryMessage);
  expect(logged).not.toContain(sessionCookie);
  expect(logged).not.toContain(userId);
  expect(logged).not.toContain(APP);
  const [reported, options] = jest.mocked(captureException).mock.calls[0]!;
  expect(reported).toBeInstanceOf(Error);
  expect(reported).not.toBe(failure);
  expect((reported as Error).name).toBe('DrizzleQueryError');
  expect((reported as Error).message).toBe('uts.end.error:read_authority:DrizzleQueryError:57014');
  expect((reported as Error).cause).toBeUndefined();
  expect(options).toEqual({
    tags: { route: ROUTE, operation: 'read_authority', errorCode: '57014' },
  });
  const serialized = JSON.stringify({
    name: (reported as Error).name,
    message: (reported as Error).message,
    stack: (reported as Error).stack,
    cause: (reported as Error).cause,
    options,
  });
  expect(serialized).not.toContain(canaryMessage);
  expect(serialized).not.toContain(sessionCookie);
  expect(serialized).not.toContain(userId);
  expect(serialized).not.toContain(APP);
  expect(serialized).not.toContain(driverError.message);
});

test('expired commit failures are attributed and still answer 409', async () => {
  const failure = new Error('authority read failed');
  jest.mocked(readBrowserAuthority).mockRejectedValue(failure);

  const response = await post({ action: 'commit', receipt: makeExpiredReceipt() }, bindingCookie);

  expect(response.status).toBe(409);
  expect(errorEvents(errorSpy)).toHaveLength(1);
  expect(errorEvents(errorSpy)[0]).toMatchObject({
    event: 'uts.end.error',
    route: ROUTE,
    operation: 'read_authority',
    errorName: 'Error',
  });
  expect(captureException).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'Error',
      message: 'uts.end.error:read_authority:Error',
    }),
    {
      tags: { route: ROUTE, operation: 'read_authority' },
    }
  );
});

test.each<[string, () => void | Promise<void>]>([
  [
    'read_auth',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
      jest.mocked(getUserFromAuth).mockRejectedValue(new Error('auth read failed'));
    },
  ],
  [
    'read_browser_session',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
      jest.mocked(getUserFromAuth).mockResolvedValue({
        user: null,
        credentialsRejected: true,
      } as never);
    },
  ],
  [
    'store_continuation',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority(),
        credential: 'credential-fixture',
      });
    },
  ],
  [
    'consume_continuation',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority(),
        credential: 'credential-fixture',
      });
    },
  ],
  [
    'read_continuation',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority(),
        credential: 'credential-fixture',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue(undefined);
    },
  ],
  [
    'release_authority',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'recoverable',
        authority: makeAuthority(),
        retirement: 'expired',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end_all' } as never);
    },
  ],
  [
    'revoke_web_sessions',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority(),
        credential: 'credential-fixture',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end_all' } as never);
    },
  ],
  [
    'revoke_local_session',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
    },
  ],
  [
    'end_browser_session',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority({ family: 'uts' }),
        credential: 'credential-fixture',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end' } as never);
    },
  ],
  [
    'end_uts_sessions',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority({
          reservation_hash: 'reservation-fixture',
          reservation_action: 'end_all',
          reservation_expires_at: '2099-12-31T00:00:00.000Z',
          reservation_rotated: true,
        }),
        credential: 'credential-fixture',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end_all' } as never);
    },
  ],
  [
    'retire_authority',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority(),
        credential: 'credential-fixture',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end' } as never);
    },
  ],
  [
    'record_sign_out',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: makeAuthority(),
        credential: 'credential-fixture',
      });
      jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end' } as never);
      jest.mocked(retireBrowserAuthority).mockResolvedValue([]);
    },
  ],
])('attributes %s failures with the active operation', async (operation, arrange) => {
  await arrange();
  const prepare =
    operation === 'read_auth' ||
    operation === 'read_browser_session' ||
    operation === 'store_continuation' ||
    operation === 'revoke_local_session';
  const body = prepare
    ? {
        action: 'prepare',
        revokeAllBrowsers: operation === 'read_browser_session',
      }
    : { action: 'commit', receipt: makeLiveReceipt() };
  const cookie =
    operation === 'read_auth' || operation === 'read_browser_session'
      ? sessionCookie
      : operation === 'revoke_local_session'
        ? 'next-auth.session-token=unrelated-fixture'
        : undefined;

  const response = await post(body, cookie);

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    event: 'uts.end.error',
    route: ROUTE,
    operation,
    errorName: 'Error',
  });
  expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
    tags: { route: ROUTE, operation },
  });
});

test.each([
  ['a non-Error throw', 'sensitive-string-throw', 'NonError'],
  [
    'a malformed error name',
    Object.assign(new Error('state leak'), { name: 'bad name state=sensitive' }),
    'Error',
  ],
  [
    'a base64url receipt as an error name',
    Object.assign(new Error('state leak'), { name: makeLiveReceipt() }),
    'Error',
  ],
  [
    'a UUID as an error name',
    Object.assign(new Error('state leak'), { name: generation }),
    'Error',
  ],
  [
    'a known error class name',
    Object.assign(new TypeError('bad input'), { name: 'TypeError' }),
    'TypeError',
  ],
])('attributes %s with a bounded error name', async (_label, thrown, expectedName) => {
  jest.mocked(readBrowserAuthority).mockRejectedValue(thrown);

  await post({ action: 'prepare', revokeAllBrowsers: false });

  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ errorName: expectedName });
  expect(events[0]).not.toHaveProperty('errorCode');
  expect(captureException).toHaveBeenCalledWith(
    expect.objectContaining({
      name: expectedName,
      message: `uts.end.error:read_authority:${expectedName}`,
    }),
    {
      tags: { route: ROUTE, operation: 'read_authority' },
    }
  );
});

test('attributes the original failure when settledAfterLoss settles to 200 ended', async () => {
  jest
    .mocked(readBrowserAuthority)
    .mockResolvedValueOnce({
      kind: 'current',
      authority: makeAuthority({ binding_hash: bindingHash, family: 'uts' }),
      credential: 'credential-fixture',
    })
    .mockResolvedValueOnce({
      kind: 'ended',
      authority: makeAuthority({
        binding_hash: bindingHash,
        family: 'uts',
        last_end_hash: 'account-deleted',
      }),
    });
  jest.mocked(consumeBrowserContinuation).mockResolvedValue({ facts: 'end' } as never);

  const response = await post({ action: 'commit', receipt: makeLiveReceipt() }, bindingCookie);

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ status: 'ended' });
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    event: 'uts.end.error',
    route: ROUTE,
    operation: 'end_browser_session',
    errorName: 'Error',
  });
  expect(captureException).toHaveBeenCalledTimes(1);
  expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
    tags: { route: ROUTE, operation: 'end_browser_session' },
  });
});

test('normal non-throwing 503 and 409 answers do not report errors', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unavailable' });
  expect((await post({ action: 'prepare', revokeAllBrowsers: false })).status).toBe(503);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
    kind: 'current',
    authority: makeAuthority(),
    credential: 'credential-fixture',
  });
  expect(
    (await post({ action: 'commit', receipt: makeExpiredReceipt() }, bindingCookie)).status
  ).toBe(409);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
    kind: 'current',
    authority: makeAuthority(),
    credential: 'credential-fixture',
  });
  jest.mocked(storeBrowserContinuation).mockResolvedValueOnce(false);
  expect((await post({ action: 'prepare', revokeAllBrowsers: false })).status).toBe(409);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: makeAuthority(),
    credential: 'credential-fixture',
  });
  jest.mocked(consumeBrowserContinuation).mockResolvedValueOnce({ facts: 'end' } as never);
  jest.mocked(retireBrowserAuthority).mockResolvedValueOnce(null);
  expect((await post({ action: 'commit', receipt: makeLiveReceipt() })).status).toBe(503);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();
});
