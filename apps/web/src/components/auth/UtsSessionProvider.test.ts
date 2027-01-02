import { describe, expect, test } from '@jest/globals';
import {
  browserSessionAnswerSchema,
  browserSessionSignedInSchema,
  browserSessionUnavailableSchema,
  browserSessionViewerAnswerSchema,
  browserSessionViewerUserSchema,
} from '@/lib/auth/browser-session-check';
import {
  checkBrowserSession,
  checkBrowserSessionWithViewer,
  type BrowserSessionCheck,
} from './UtsSessionProvider';

const status = {
  status: 'signed_in',
  family: 'uts',
  expires: '2026-12-27T00:00:00.000Z',
  isNewUser: false,
} as const;
const signedIn: BrowserSessionCheck = { kind: 'signed_in', signedIn: status };

function answering(status: number, body: unknown, headers: Record<string, string> = {}) {
  return jest.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status, headers })
  );
}

describe('checkBrowserSession', () => {
  test('a signed-in answer keeps only status, family and expiry', async () => {
    const fetchImpl = answering(200, { ...status, session: { kiloUserId: 'fixture-id' } });
    expect(await checkBrowserSession(undefined, fetchImpl)).toEqual(signedIn);
    expect(fetchImpl).toHaveBeenCalledWith('/api/auth/uts/session', { cache: 'no-store' });
  });

  test.each(['ended', 'signed_out', 'refused'])('a %s answer signs the page out', async outcome => {
    const fetchImpl = answering(outcome === 'refused' ? 403 : 401, { status: outcome });
    expect(await checkBrowserSession(signedIn, fetchImpl)).toEqual({ kind: 'signed_out' });
  });

  test('an unchecked session keeps the known status and its Retry-After', async () => {
    const fetchImpl = answering(503, { status: 'unavailable' }, { 'Retry-After': '7' });
    expect(await checkBrowserSession(signedIn, fetchImpl)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: 7,
      signedIn: status,
    });
  });

  test.each<[string, typeof fetch]>([
    ['a network failure', jest.fn(async () => Promise.reject(new TypeError('network')))],
    ['a server error', answering(500, { error: 'internal' })],
    ['an absent route', answering(404, {})],
    ['an unreadable answer', answering(200, { status: 'signed_in' })],
  ])('%s keeps the status and never signs the page out', async (_, fetchImpl) => {
    expect(await checkBrowserSession(signedIn, fetchImpl)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: null,
      signedIn: status,
    });
    expect(await checkBrowserSession(undefined, fetchImpl)).toMatchObject({ signedIn: null });
  });

  test('rejects retired nextauth family status as unreadable', async () => {
    const nextAuth = { ...status, family: 'nextauth' };
    expect(await checkBrowserSession(undefined, answering(200, nextAuth))).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: null,
      signedIn: null,
    });
  });
});

describe('browser-session response contract', () => {
  test('accepts a signed-in answer and strips unknown properties', () => {
    const parsed = browserSessionSignedInSchema.parse({ ...status, extra: 'dropped' });
    expect(parsed).toEqual(status);
    expect('extra' in parsed).toBe(false);
  });

  test('rejects retired nextauth family values', () => {
    expect(browserSessionSignedInSchema.safeParse({ ...status, family: 'nextauth' }).success).toBe(
      false
    );
    expect(browserSessionAnswerSchema.safeParse({ ...status, family: 'nextauth' }).success).toBe(
      false
    );
  });

  test.each(['signed_out', 'ended', 'refused'])('accepts the %s signed-out status', outcome => {
    expect(browserSessionAnswerSchema.safeParse({ status: outcome }).success).toBe(true);
    expect(browserSessionViewerAnswerSchema.safeParse({ status: outcome }).success).toBe(true);
  });

  test('rejects unknown statuses and unavailable in the answer union', () => {
    expect(browserSessionAnswerSchema.safeParse({ status: 'unknown' }).success).toBe(false);
    expect(browserSessionAnswerSchema.safeParse({ status: 'unavailable' }).success).toBe(false);
    expect(browserSessionUnavailableSchema.safeParse({ status: 'unavailable' }).success).toBe(true);
  });

  test('passes through viewer users with a non-empty id', () => {
    const user = { id: 'fixture-id', google_user_name: 'Fixture', is_admin: true };
    expect(browserSessionViewerUserSchema.parse(user)).toEqual(user);
    expect(browserSessionViewerUserSchema.safeParse({ id: '' }).success).toBe(false);
    expect(browserSessionViewerUserSchema.safeParse({ google_user_name: 'Fixture' }).success).toBe(
      false
    );
    expect(browserSessionViewerAnswerSchema.parse({ ...status, user })).toEqual({
      ...status,
      user,
    });
  });
});

describe('checkBrowserSessionWithViewer', () => {
  test('reads the combined session and viewer route with the client user', async () => {
    const user = {
      id: 'fixture-id',
      google_user_name: 'Fixture',
      google_user_email: 'fixture@example.com',
    };
    const fetchImpl = answering(200, { ...status, user });
    expect(await checkBrowserSessionWithViewer(undefined, fetchImpl)).toEqual({
      kind: 'signed_in',
      signedIn: status,
      user,
    });
    expect(fetchImpl).toHaveBeenCalledWith('/api/auth/uts/session/viewer', { cache: 'no-store' });
  });

  test('keeps a signed-in answer usable when the user is omitted', async () => {
    const fetchImpl = answering(200, status);
    expect(await checkBrowserSessionWithViewer(undefined, fetchImpl)).toEqual(signedIn);
  });

  test.each(['ended', 'signed_out', 'refused'])('a %s answer signs the page out', async outcome => {
    const fetchImpl = answering(outcome === 'refused' ? 403 : 401, { status: outcome });
    expect(await checkBrowserSessionWithViewer(signedIn, fetchImpl)).toEqual({
      kind: 'signed_out',
    });
  });

  test('an unavailable or unreadable answer keeps the known status', async () => {
    const unavailable = answering(503, { status: 'unavailable' }, { 'Retry-After': '7' });
    expect(await checkBrowserSessionWithViewer(signedIn, unavailable)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: 7,
      signedIn: status,
    });
    const unreadable = answering(200, { ...status, user: { google_user_name: 'No id' } });
    expect(await checkBrowserSessionWithViewer(signedIn, unreadable)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: null,
      signedIn: status,
    });
  });
});
