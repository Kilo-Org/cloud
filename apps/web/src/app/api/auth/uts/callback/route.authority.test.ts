import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { GET } from './route';
import { completeBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

jest.mock('@/lib/auth/auth-audit', () => ({
  recordAuthEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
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
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  issuer = 'retry';
  authority = initial;
  proof = startProof;
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({ user: null } as never);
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
      const claimedOperation = typeof operation === 'string' ? operation : operation.onClaim(proof);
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
  expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
  expect(retry.headers.get('retry-after')).toBe('7');
  expect(retry.headers.getSetCookie()).toEqual([]);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();
  const otherCode = await callback('synthetic-different-code');
  expect(otherCode.status).toBe(400);
  expect(otherCode.headers.getSetCookie()).toEqual([]);
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);

  issuer = 'terminal';
  const terminal = await callback();
  expect(terminal.status).toBe(400);
  expect(terminal.headers.getSetCookie()).toHaveLength(1);
  const operation = createHash('sha256').update(state).update('\0').update(code).digest('hex');
  expect(releaseBrowserAuthority).toHaveBeenCalledWith(authority, operation);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);
  expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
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
  const session = '__Host-kilo-web-session=issuer-credential; Path=/';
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
            setCookies: [session, cleanup],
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
    kind === 'signed_in' ? [...publication, cleanup] : [cleanup]
  );
  expect(recordAuthEvent).toHaveBeenCalledWith(
    { route: '/api/auth/uts/callback', ip: null },
    kind === 'signed_in'
      ? { action: 'auth.sign_in', method: 'uts', outcome: 'success' }
      : {
          action: 'auth.sign_in',
          method: 'uts',
          outcome: 'failure',
          failureReason: 'account_blocked',
        }
  );
});

test('a subject-bound claim keeps its subject across a freeze and another callback result', async () => {
  authority = { ...initial, user_id: launchedSubject, family: 'nextauth' };
  proof = { ...startProof, facts: { expected_subject: launchedSubject } };

  const first = await callback();
  expect({ status: first.status, reservation: lastReservation }).toMatchObject({
    status: 503,
    reservation: { kind: 'ready', expectedSubject: launchedSubject },
  });

  const other = await callback('synthetic-other-code');
  expect({ status: other.status, cookies: other.headers.getSetCookie() }).toEqual({
    status: 400,
    cookies: [],
  });
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();

  issuer = 'terminal';
  const terminal = await callback();
  expect({ status: terminal.status, reservation: lastReservation }).toMatchObject({
    status: 400,
    reservation: { kind: 'ready', expectedSubject: launchedSubject },
  });
  const ordinary = createHash('sha256').update(state).update('\0').update(code).digest('hex');
  expect(releaseBrowserAuthority).toHaveBeenCalledWith(
    authority,
    `${ordinary}\0cohort\0${launchedSubject}`
  );
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);
});

test.each(['other-subject', null])(
  'a continuation with subject %s never becomes ready',
  async subject => {
    authority = { ...initial, user_id: launchedSubject, family: 'nextauth' };
    proof = { ...startProof, facts: { expected_subject: subject } };
    expect((await callback()).status).toBe(400);
    expect(lastReservation).toEqual({ kind: 'stale' });
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
    expect(releaseBrowserAuthority).not.toHaveBeenCalled();
  }
);

test('a transient failure of a start bound only by its own record frees the browser to start again', async () => {
  proof = { ...startProof, facts: { expected_subject: launchedSubject } };

  const first = await callback();
  expect(lastReservation).toMatchObject({ kind: 'ready', expectedSubject: launchedSubject });
  expect(first.status).toBe(503);
  expect(await first.text()).toBe('The sign-in could not finish. Start the sign-in again.');
  const ordinary = createHash('sha256').update(state).update('\0').update(code).digest('hex');
  expect(releaseBrowserAuthority).toHaveBeenCalledWith(
    initial,
    `${ordinary}\0cohort\0${launchedSubject}`
  );
  expect(publishBrowserAuthority).not.toHaveBeenCalled();

  // The consumed start named the account; a reload finds nothing to claim and never signs in.
  const reload = await callback();
  expect(reload.status).toBe(400);
  expect(lastReservation).toEqual({ kind: 'stale' });
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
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
  expect(lastReservation).not.toHaveProperty('expectedSubject');
  expect(readBrowserContinuation).not.toHaveBeenCalled();
  expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
});
