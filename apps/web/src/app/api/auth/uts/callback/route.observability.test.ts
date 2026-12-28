import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { completeBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  consumeBrowserContinuation,
  publishBrowserAuthority,
  readBrowserAuthority,
  releaseBrowserAuthority,
  restoreBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { createAfterSignInAttributionProofCookie } from '@/lib/auth/after-sign-in-attribution-proof';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    environment: 'production',
    cookies: { session: '__Host-kilo-web-session', transaction: '__Host-kilo-web-tx' },
  }),
  completeBrowserSignIn: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  consumeBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
  readBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  restoreBrowserContinuation: jest.fn(),
}));
jest.mock('@/lib/auth/after-sign-in-attribution-proof', () => ({
  createAfterSignInAttributionProofCookie: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(),
}));

const APP = 'https://app.example.test';
const state = 's'.repeat(43);
const code = 'synthetic-sensitive-code';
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

function callback() {
  return GET(
    new NextRequest(`${APP}/api/auth/uts/callback?${new URLSearchParams({ code, state })}`, {
      headers: { cookie: '__Host-kilo-web-session=sensitive-session-value' },
    })
  );
}

function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'uts.callback.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

let errorSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;

beforeEach(() => {
  jest.resetAllMocks();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority: initial });
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(startProof);
  jest.mocked(createAfterSignInAttributionProofCookie).mockResolvedValue(null);
  jest.mocked(restoreBrowserContinuation).mockResolvedValue(undefined);
  jest.mocked(releaseBrowserAuthority).mockResolvedValue(undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
});

test('an unexpected sign-in exception is attributed without leaking request values', async () => {
  const failure = new Error(`state=${state} code=${code} cookie=sensitive-session-value`);
  jest.mocked(completeBrowserSignIn).mockRejectedValue(failure);

  const response = await callback();

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    event: 'uts.callback.error',
    route: '/api/auth/uts/callback',
    operation: 'complete_sign_in',
    errorName: 'Error',
  });
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(state);
  expect(logged).not.toContain(code);
  expect(logged).not.toContain('sensitive-session-value');
  expect(logged).not.toContain(failure.message);
  expect(captureException).toHaveBeenCalledTimes(1);
  expect(captureException).toHaveBeenCalledWith(failure, {
    tags: { route: '/api/auth/uts/callback', operation: 'complete_sign_in' },
  });
});

test.each([
  ['a non-Error throw', 'sensitive-string-throw', 'NonError'],
  [
    'a malformed error name',
    Object.assign(new Error('state leak'), { name: 'bad name state=sensitive' }),
    'Error',
  ],
])('attributes %s with a bounded error name', async (_label, thrown, expectedName) => {
  jest.mocked(completeBrowserSignIn).mockRejectedValue(thrown);

  await callback();

  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]?.errorName).toBe(expectedName);
  expect(captureException).toHaveBeenCalledWith(thrown, {
    tags: { route: '/api/auth/uts/callback', operation: 'complete_sign_in' },
  });
});

test('normal publication contention does not report an unexpected error', async () => {
  jest.mocked(publishBrowserAuthority).mockResolvedValue(null);
  jest
    .mocked(completeBrowserSignIn)
    .mockImplementation(async (_setup, _request, _admit, reserve) => {
      expect((await reserve?.(state, code))?.kind).toBe('ready');
      return {
        kind: 'signed_in',
        userId: 'user-1',
        location: `${APP}/profile`,
        expiresAt: '2099-01-01T00:00:00Z',
        credential: 'issuer-credential',
        setCookies: [],
      };
    });

  const response = await callback();

  expect(response.status).toBe(503);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();
});
