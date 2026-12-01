import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { cohortSubjectCookie } from '@/lib/auth/browser-session-cohort';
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

const mockBindingRead = jest.fn();
const mockBindingClear = jest.fn();

jest.mock('@/lib/auth/auth-audit', () => ({
  recordAuthEvent: jest.fn(),
}));
jest.mock('@/lib/auth/browser-session-cohort', () => ({
  ...jest.requireActual('@/lib/auth/browser-session-cohort'),
  readBrowserCohortSubjectBinding: (...args: [string]) => mockBindingRead(...args),
  clearBrowserCohortSubjectBinding: (...args: [string]) => mockBindingClear(...args),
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
const cohortSecret = 'synthetic-cohort-secret';
const launchedSubject = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';

beforeEach(() => {
  jest.resetAllMocks();
  process.env.UTS_BROWSER_COHORT_KEY = cohortSecret;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  mockBindingRead.mockReset().mockResolvedValue(null);
  mockBindingClear.mockReset().mockResolvedValue(undefined);
  lastReservation = undefined;
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  issuer = 'retry';
  authority = initial;
  proof = startProof;
  jest
    .mocked(readBrowserAuthority)
    .mockImplementation(async () => ({ kind: 'initial', authority }));
  jest.mocked(readBrowserContinuation).mockImplementation(async () => proof);
  jest
    .mocked(consumeBrowserContinuation)
    .mockImplementation(async (value, expected, _kind, _action, operation) => {
      if (value !== state || proof?.generation !== expected.generation || !operation)
        return undefined;
      const claimed = proof;
      proof = undefined;
      authority = {
        ...expected,
        reservation_hash: createHash('sha256').update(operation).digest('hex'),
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

test('a retry sticks to its code and generation; terminal failure releases only that claim', async () => {
  const retry = await callback();
  expect(retry.status).toBe(503);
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
  const [, , , , operation] = jest.mocked(consumeBrowserContinuation).mock.calls[0];
  expect(releaseBrowserAuthority).toHaveBeenCalledWith(authority, operation);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(2);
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

test('a launched subject is carried to the reservation', async () => {
  proof = { ...startProof, facts: { expected_subject: launchedSubject } } as BrowserContinuation;
  const cookie = cohortSubjectCookie({
    secure: true,
    secret: cohortSecret,
    state,
    subject: launchedSubject,
  }).split(';')[0];
  await callback(code, cookie ?? '');
  expect(lastReservation).toMatchObject({ kind: 'ready', expectedSubject: launchedSubject });
});

test('a binding without its signed subject cookie is stale before any exchange', async () => {
  proof = { ...startProof, facts: { expected_subject: launchedSubject } } as BrowserContinuation;
  const response = await callback();
  expect(lastReservation).toEqual({ kind: 'stale' });
  expect(response.status).toBe(400);
});

test('a resumed callback with its continued attempt consumed keeps the subject', async () => {
  proof = undefined;
  const cookie = cohortSubjectCookie({
    secure: true,
    secret: cohortSecret,
    state,
    subject: launchedSubject,
  }).split(';')[0];
  const operation = createHash('sha256').update(state).update('\0').update(code).digest('hex');
  authority = {
    ...initial,
    reservation_hash: createHash('sha256').update(operation).digest('hex'),
    reservation_action: 'issue',
    reservation_expires_at: '2099-01-01T00:00:00Z',
  };
  await callback(code, cookie ?? '');
  expect(lastReservation).toMatchObject({ kind: 'ready', expectedSubject: launchedSubject });
});

test('a retry keeps the signed subject binding instead of clearing it', async () => {
  proof = { ...startProof, facts: { expected_subject: launchedSubject } } as BrowserContinuation;
  const cookie = cohortSubjectCookie({
    secure: true,
    secret: cohortSecret,
    state,
    subject: launchedSubject,
  }).split(';')[0];
  const response = await callback(code, cookie ?? '');
  expect(response.status).toBe(503);
  expect(
    response.headers.getSetCookie().some(value => value.includes('kilo-web-cohort-subject'))
  ).toBe(false);
  expect(mockBindingClear).not.toHaveBeenCalled();
  expect(lastReservation).toMatchObject({ expectedSubject: launchedSubject });
});

test('the binding is enforced after the cohort is frozen', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  proof = { ...startProof, facts: { expected_subject: launchedSubject } } as BrowserContinuation;
  const cookie = cohortSubjectCookie({
    secure: true,
    secret: cohortSecret,
    state,
    subject: launchedSubject,
  }).split(';')[0];
  await callback(code, cookie ?? '');
  expect(lastReservation).toMatchObject({ expectedSubject: launchedSubject });

  delete process.env.UTS_BROWSER_SESSION_COHORT;
  proof = undefined;
  mockBindingRead.mockResolvedValue(launchedSubject);
  await callback(code, cookie ?? '');
  expect(lastReservation).toMatchObject({ expectedSubject: launchedSubject });
});

test('a terminal answer clears the subject cookie and the server-side binding', async () => {
  issuer = 'terminal';
  proof = { ...startProof, facts: { expected_subject: launchedSubject } } as BrowserContinuation;
  const cookie = cohortSubjectCookie({
    secure: true,
    secret: cohortSecret,
    state,
    subject: launchedSubject,
  }).split(';')[0];
  const response = await callback(code, cookie ?? '');
  expect(response.status).toBe(400);
  expect(
    response.headers.getSetCookie().some(value => value.includes('kilo-web-cohort-subject'))
  ).toBe(true);
  expect(mockBindingClear).toHaveBeenCalledWith(state);
});
