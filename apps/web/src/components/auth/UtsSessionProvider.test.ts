import { describe, expect, test } from '@jest/globals';
import { checkBrowserSession, type BrowserSessionCheck } from './UtsSessionProvider';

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
