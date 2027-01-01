import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { GET } from './route';
import { completeBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  recordAuthEvent,
  setAuthActionSinkForTest,
  type AuthActionEvent,
} from '@/lib/auth/auth-audit';
import type * as AuthAuditModule from '@/lib/auth/auth-audit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { auth_audit_logs } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  restoreBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

jest.mock('@/lib/auth/auth-audit', () => {
  const actual = jest.requireActual('@/lib/auth/auth-audit');
  // The spy delegates to the real writer unless a test replaces it, so the
  // durable tests below exercise the same insert the route runs in production.
  return { ...actual, recordAuthEvent: jest.fn(actual.recordAuthEvent) };
});
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getRedisClient: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    cookies: { session: '__Host-kilo-web-session' },
  }),
  completeBrowserSignIn: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  consumeBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
  readBrowserAuthority: jest.fn(),
  readBrowserContinuation: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  restoreBrowserContinuation: jest.fn(),
}));

const state = 's'.repeat(43);
const code = 'synthetic-original-code';
const initial = {
  generation: 'original',
  binding_hash: 'original-browser',
  user_id: null,
  state: 'initial',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
} as BrowserAuthority;
const startProof = {
  generation: initial.generation,
  binding_hash: initial.binding_hash,
  kind: 'uts_start',
  facts: null,
  user_id: null,
} as BrowserContinuation;
let authority: BrowserAuthority;
let proof: BrowserContinuation | undefined;
let issuer: 'retry' | 'terminal';

function callback(chosenCode = code, cookieHeader?: string) {
  return GET(
    new NextRequest(
      `https://app.example.test/api/auth/uts/callback?${new URLSearchParams({ code: chosenCode, state })}`,
      cookieHeader === undefined ? undefined : { headers: { cookie: cookieHeader } }
    )
  );
}

let lastReservation: unknown;
const launchedSubject = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';

beforeEach(() => {
  jest.resetAllMocks();
  lastReservation = undefined;
  jest.mocked(readNextAuthSecret).mockResolvedValue('test-only-dbsc-secret');
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  // The route chains `.catch` on both restore and release, so every default is a resolved promise.
  jest.mocked(restoreBrowserContinuation).mockResolvedValue(undefined);
  jest.mocked(releaseBrowserAuthority).mockResolvedValue(undefined);
  issuer = 'retry';
  authority = initial;
  proof = startProof;
  jest
    .mocked(readBrowserAuthority)
    .mockImplementation(async () =>
      authority.user_id === null
        ? { kind: 'initial', authority }
        : { kind: 'current', authority, credential: 'synthetic-session' }
    );
  jest
    .mocked(readBrowserContinuation)
    .mockImplementation(async (_value, kind) => (kind === 'uts_start' ? proof : undefined));
  jest
    .mocked(consumeBrowserContinuation)
    .mockImplementation(async (value, expected, _kind, _action, operation) => {
      if (value !== state || proof?.generation !== expected.generation || !operation)
        return undefined;
      const claimedOperation =
        typeof operation === 'string'
          ? operation
          : 'onClaim' in operation
            ? operation.onClaim(proof)
            : proof.facts === null && proof.user_id === operation.userId
              ? operation.operation
              : null;
      if (claimedOperation === null) return undefined;
      const claimed = proof;
      proof = undefined;
      authority = {
        ...expected,
        reservation_hash: createHash('sha256').update(claimedOperation).digest('hex'),
        reservation_action: 'issue',
        reservation_expires_at: '2099-01-01T00:00:00Z',
      };
      return claimed;
    });
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, request, _admit, reserve) => {
      const actualCode = new URL(request.url).searchParams.get('code') ?? '';
      const reserved = await reserve?.(state, actualCode);
      lastReservation = reserved;
      if (reserved?.kind === 'stale')
        return { kind: 'restart', reason: 'stale_authority', setCookies: [] };
      if (reserved?.kind !== 'ready')
        return {
          kind: 'retry',
          reason: 'browser_authority_unavailable',
          retryAfterSeconds: null,
          setCookies: [],
        };
      return issuer === 'retry'
        ? { kind: 'retry', reason: 'unavailable', retryAfterSeconds: 7, setCookies: [] }
        : {
            kind: 'failed',
            reason: 'exchange_failed',
            code: 'invalid_grant',
            setCookies: [`__Host-kilo-web-tx-${state}=; Path=/; Max-Age=0; Secure`],
          };
    });
});

afterEach(() => {
  expect(readServerSecret).not.toHaveBeenCalled();
  expect(getRedisClient).not.toHaveBeenCalled();
});

test('a retry sticks to its code and generation; terminal failure releases only that claim', async () => {
  const retry = await callback();
  expect(retry.status).toBe(503);
  expect(retry.headers.get('retry-after')).toBe('7');
  const retryHtml = await retry.text();
  expect(retryHtml).toContain('The sign-in could not finish yet. Reload this page to try again.');
  expect(retryHtml).toContain('Wait 7 seconds, then try again.');
  expect(retryHtml).toContain(
    `href="/api/auth/uts/callback?code=${encodeURIComponent(code)}&amp;state=${encodeURIComponent(state)}"`
  );
  expect(retryHtml).toContain('href="/users/sign_in"');
  expect(retry.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(retry.headers.getSetCookie()).toEqual([]);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();
  // The retry page asks for a reload, so the consumed claim is claimable again for the row's
  // bounded lifetime; the live reservation still pins this operation.
  expect(restoreBrowserContinuation).toHaveBeenCalledWith(startProof);
  const otherCode = await callback('synthetic-different-code');
  expect(otherCode.status).toBe(400);
  expect(otherCode.headers.getSetCookie()).toEqual([]);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);

  issuer = 'terminal';
  const terminal = await callback();
  expect(terminal.status).toBe(400);
  expect(await terminal.text()).toContain('Start sign-in again');
  expect(terminal.headers.getSetCookie()).toHaveLength(1);
  const operation = createHash('sha256').update(state).update('\0').update(code).digest('hex');
  expect(releaseBrowserAuthority).toHaveBeenCalledWith(authority, operation);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);
});

test('a publication rollback restores the consumed claim so reloading finishes the sign-in', async () => {
  const userId = 'synthetic-reload-subject';
  const signedIn = {
    kind: 'signed_in' as const,
    userId,
    location: 'https://app.example.test/profile',
    expiresAt: '2099-01-01T00:00:00Z',
    credential: 'issuer-credential',
    setCookies: [],
  };
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, code))?.kind).toBe('ready');
      return signedIn;
    });
  jest.mocked(publishBrowserAuthority).mockResolvedValueOnce(null);

  const failed = await callback();
  expect(failed.status).toBe(503);
  const failedHtml = await failed.text();
  expect(failedHtml).toContain('Start sign-in again');
  expect(failedHtml).toContain('href="/users/sign_in"');
  expect(restoreBrowserContinuation).toHaveBeenCalledWith(startProof);
  expect(releaseBrowserAuthority).toHaveBeenCalledTimes(1);

  // The browser reloads the same callback after the rollback: the restored row is claimed again,
  // and the repeated exchange returns the same deterministic handle.
  proof = startProof;
  authority = initial;
  jest
    .mocked(publishBrowserAuthority)
    .mockResolvedValueOnce(['__Host-kilo-web-authority-new=synthetic']);
  const reloaded = await callback();
  expect(reloaded.status).toBe(303);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);
  expect(restoreBrowserContinuation).toHaveBeenCalledTimes(1);
});

test('a failed claim restore keeps the reservation instead of destroying both', async () => {
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, code))?.kind).toBe('ready');
      return {
        kind: 'signed_in' as const,
        userId: 'synthetic-reload-subject',
        location: 'https://app.example.test/profile',
        expiresAt: '2099-01-01T00:00:00Z',
        credential: 'issuer-credential',
        setCookies: [],
      };
    });
  jest.mocked(publishBrowserAuthority).mockResolvedValueOnce(null);
  jest
    .mocked(restoreBrowserContinuation)
    .mockRejectedValueOnce(new Error('synthetic restore failure'));

  const failed = await callback();
  expect(failed.status).toBe(503);
  const failedHtml = await failed.text();
  expect(failedHtml).toContain('Start sign-in again');
  expect(failedHtml).toContain('href="/users/sign_in"');
  expect(restoreBrowserContinuation).toHaveBeenCalledWith(startProof);
  // The proof never came back, so the reservation must stay: releasing it would destroy the only
  // remaining record of the operation.
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();
});

test('a second publication failure keeps the reservation a reload already owns', async () => {
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, code))?.kind).toBe('ready');
      return {
        kind: 'signed_in' as const,
        userId: 'synthetic-reload-subject',
        location: 'https://app.example.test/profile',
        expiresAt: '2099-01-01T00:00:00Z',
        credential: 'issuer-credential',
        setCookies: [],
      };
    });
  jest.mocked(publishBrowserAuthority).mockResolvedValue(null);
  // The first failure cannot put its consumed continuation back.
  jest
    .mocked(restoreBrowserContinuation)
    .mockRejectedValueOnce(new Error('synthetic restore failure'));

  const first = await callback();
  expect(first.status).toBe(503);
  expect(restoreBrowserContinuation).toHaveBeenCalledWith(startProof);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();

  // The reload owns the reservation without a separate continuation. Its own publication failure
  // must not release it: the third reload has nothing else to claim.
  const second = await callback();
  expect(second.status).toBe(503);
  expect(restoreBrowserContinuation).toHaveBeenCalledTimes(1);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();

  jest
    .mocked(publishBrowserAuthority)
    .mockResolvedValueOnce(['__Host-kilo-web-authority-new=synthetic']);
  const third = await callback();
  expect(third.status).toBe(303);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(1);
});

test('a late callback for a newer generation cannot exchange or release its reservation', async () => {
  authority = { ...initial, generation: 'newer' };
  const response = await callback();
  expect(response.status).toBe(400);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();
});

test.each(['signed_in', 'failed'] as const)('issuer %s audit carries outcome only', async kind => {
  const userId = 'synthetic-sensitive-subject';
  const cleanup = `__Host-kilo-web-tx-${state}=; Path=/; Max-Age=0; Secure`;
  const publication = ['__Host-kilo-web-authority-new=synthetic'];
  jest.mocked(publishBrowserAuthority).mockResolvedValue(publication);
  jest.mocked(recordAuthEvent).mockRejectedValueOnce(new Error('synthetic audit failure'));
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementationOnce(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, code))?.kind).toBe('ready');
      return kind === 'signed_in'
        ? {
            kind,
            userId,
            location: 'https://app.example.test/profile',
            expiresAt: '2099-01-01T00:00:00Z',
            credential: 'issuer-credential',
            setCookies: [cleanup],
          }
        : {
            kind,
            userId,
            reason: 'account_refused',
            code: 'account_blocked',
            setCookies: [cleanup],
          };
    });
  const response = await callback();
  expect(response.status).toBe(kind === 'signed_in' ? 303 : 403);
  expect(response.headers.getSetCookie()).toEqual(
    kind === 'signed_in'
      ? [...publication, cleanup, expect.stringMatching(/^__Host-kilo-web-dbsc-pending=/)]
      : [cleanup]
  );
  expect(recordAuthEvent).toHaveBeenCalledWith(
    { route: '/api/auth/uts/callback', ip: null },
    kind === 'signed_in'
      ? { action: 'auth.sign_in', method: 'uts', outcome: 'success', userId }
      : {
          action: 'auth.sign_in',
          method: 'uts',
          outcome: 'failure',
          failureReason: 'account_blocked',
          userId,
        }
  );
});

test('a failed callback audit records the source address', async () => {
  jest.mocked(completeBrowserSignIn).mockResolvedValueOnce({
    kind: 'failed',
    reason: 'account_refused',
    code: 'account_blocked',
    setCookies: [],
  });
  await GET(
    new NextRequest(
      `https://app.example.test/api/auth/uts/callback?${new URLSearchParams({ code, state })}`,
      { headers: { 'x-forwarded-for': '198.51.100.7' } }
    )
  );
  expect(recordAuthEvent).toHaveBeenCalledWith(
    { route: '/api/auth/uts/callback', ip: '198.51.100.7' },
    expect.objectContaining({ outcome: 'failure', failureReason: 'account_blocked' })
  );
});

const realRecordAuthEvent =
  jest.requireActual<typeof AuthAuditModule>('@/lib/auth/auth-audit').recordAuthEvent;

async function durableRows(userId: string) {
  return db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
}

test('a successful issuer callback writes a durable sign-in row attributed to the user', async () => {
  const userId = `uts-durable-success-${crypto.randomUUID()}`;
  const events: AuthActionEvent[] = [];
  setAuthActionSinkForTest(event => events.push(event));
  jest.mocked(recordAuthEvent).mockImplementation(realRecordAuthEvent);
  jest.mocked(publishBrowserAuthority).mockResolvedValue(['__Host-kilo-web-authority-new=x']);
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementationOnce(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, code))?.kind).toBe('ready');
      return {
        kind: 'signed_in',
        userId,
        location: 'https://app.example.test/profile',
        expiresAt: '2099-01-01T00:00:00Z',
        credential: 'issuer-credential',
        setCookies: [],
      };
    });

  try {
    expect((await callback()).status).toBe(303);
    expect(await durableRows(userId)).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in',
        outcome: 'success',
        method: 'uts',
        user_id: userId,
      }),
    ]);
    expect(events).toEqual([expect.objectContaining({ userId, stored: true, persisted: true })]);
  } finally {
    setAuthActionSinkForTest(null);
  }
});

test('a refusal that resolved the account writes a durable failure row attributed to it', async () => {
  const userId = `uts-durable-refused-${crypto.randomUUID()}`;
  jest.mocked(recordAuthEvent).mockImplementation(realRecordAuthEvent);
  jest.mocked(completeBrowserSignIn).mockImplementationOnce(async () => ({
    kind: 'failed',
    userId,
    reason: 'account_refused',
    code: 'account_blocked',
    setCookies: [],
  }));

  expect((await callback()).status).toBe(403);
  expect(await durableRows(userId)).toEqual([
    expect.objectContaining({
      action: 'auth.sign_in',
      outcome: 'failure',
      method: 'uts',
      failure_reason: 'account_blocked',
      user_id: userId,
    }),
  ]);
});

test('a refusal that resolved no account leaves no durable row', async () => {
  const events: AuthActionEvent[] = [];
  setAuthActionSinkForTest(event => events.push(event));
  jest.mocked(recordAuthEvent).mockImplementation(realRecordAuthEvent);
  jest.mocked(completeBrowserSignIn).mockImplementationOnce(async () => ({
    kind: 'failed',
    reason: 'account_refused',
    code: 'account_blocked',
    setCookies: [],
  }));

  const before = await db.select().from(auth_audit_logs);
  try {
    expect((await callback()).status).toBe(403);
    expect(await db.select().from(auth_audit_logs)).toHaveLength(before.length);
    expect(events).toEqual([
      expect.objectContaining({ userId: null, stored: false, persisted: false }),
    ]);
  } finally {
    setAuthActionSinkForTest(null);
  }
});

test('a reauth callback uses only the reauth subject and the existing issue claim', async () => {
  authority = { ...initial, user_id: launchedSubject, family: 'uts' };
  proof = { ...startProof, user_id: launchedSubject };
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementationOnce(async (_setup, _request, _admit, reserve) => {
      lastReservation = await reserve?.(state, code, true);
      return { kind: 'retry', reason: 'unavailable', retryAfterSeconds: null, setCookies: [] };
    });
  expect((await callback()).status).toBe(503);
  expect(lastReservation).toMatchObject({ kind: 'ready', reauthSubject: launchedSubject });
  expect(readBrowserContinuation).not.toHaveBeenCalled();
});

test('a reauth refusal that did not confirm the signed-in account returns to its settings page', async () => {
  jest.mocked(completeBrowserSignIn).mockImplementationOnce(async () => ({
    kind: 'failed',
    reason: 'account_refused',
    code: 'reauth_not_confirmed',
    returnPath: '/organizations/org-123',
    setCookies: [],
  }));
  const response = await callback();
  expect(response.status).toBe(403);
  const html = await response.text();
  expect(html).toContain('Verify your current account');
  expect(html).toContain('verify the currently signed-in account');
  expect(html).toContain('href="/organizations/org-123"');
  expect(html).toContain('Return to account page');
  expect(html).not.toContain('Use another account');
});

test('a retry 503 emits one structured diagnostic without codes, cookies or accounts', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    // The start proof is still pending but its claim loses to a live reservation: retry.
    jest.mocked(consumeBrowserContinuation).mockResolvedValueOnce(undefined);
    const cookie = '__Host-kilo-web-session=synthetic-secret-session';
    const response = await callback(code, cookie);
    expect(response.status).toBe(503);
    expect(warn).toHaveBeenCalledTimes(1);
    const [line] = warn.mock.calls[0];
    expect(JSON.parse(String(line))).toEqual({
      event: 'uts.callback.retry_503',
      reason: 'browser_authority_unavailable',
      retryAfterSeconds: null,
    });
    for (const secret of [state, code, 'synthetic-secret-session', initial.binding_hash])
      expect(String(line)).not.toContain(secret);
  } finally {
    warn.mockRestore();
  }
});

test.each(['publish_failed', 'release_failed'] as const)(
  'a %s 503 emits one structured diagnostic without codes, cookies or accounts',
  async reason => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const userId = 'synthetic-diagnostic-subject';
    try {
      if (reason === 'publish_failed') {
        jest.mocked(publishBrowserAuthority).mockResolvedValue(null);
        jest
          .mocked(completeBrowserSignIn)
          .mockImplementation(async (_setup, _request, _admit, reserve) => {
            expect((await reserve?.(state, code))?.kind).toBe('ready');
            return {
              kind: 'signed_in',
              userId,
              location: 'https://app.example.test/profile',
              expiresAt: '2099-01-01T00:00:00Z',
              credential: 'synthetic-issuer-credential',
              setCookies: [],
            };
          });
      } else {
        issuer = 'terminal';
        jest.mocked(releaseBrowserAuthority).mockRejectedValue(new Error('synthetic fault'));
      }
      const response = await callback(code, '__Host-kilo-web-session=synthetic-secret-session');
      expect(response.status).toBe(503);
      expect(warn).toHaveBeenCalledTimes(1);
      const [line] = warn.mock.calls[0];
      expect(JSON.parse(String(line))).toEqual({
        event: 'uts.callback.retry_503',
        reason,
        retryAfterSeconds: null,
      });
      for (const secret of [
        state,
        code,
        userId,
        'synthetic-issuer-credential',
        'synthetic-secret-session',
        'invalid_grant',
        initial.binding_hash,
      ])
        expect(String(line)).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  }
);
