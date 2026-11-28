import { describe, expect, test } from '@jest/globals';
import { checkBrowserSession, type BrowserSessionCheck } from './UtsSessionProvider';

const session = {
  user: { id: 'u1', name: 'Person', email: 'person@example.com', image: null },
  expires: '2026-12-27T00:00:00.000Z',
  kiloUserId: 'u1',
  isAdmin: false,
  isNewUser: false,
};
const signedIn: BrowserSessionCheck = { kind: 'signed_in', session };

function answering(status: number, body: unknown, headers: Record<string, string> = {}) {
  return jest.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status, headers })
  );
}

describe('checkBrowserSession', () => {
  test('a signed-in answer shows its session', async () => {
    const fetchImpl = answering(200, { status: 'signed_in', family: 'uts', session });
    expect(await checkBrowserSession(undefined, fetchImpl)).toEqual(signedIn);
    expect(fetchImpl).toHaveBeenCalledWith('/api/auth/uts/session', { cache: 'no-store' });
  });

  test.each(['ended', 'signed_out', 'refused'])('a %s answer signs the page out', async status => {
    const fetchImpl = answering(status === 'refused' ? 403 : 401, { status });
    expect(await checkBrowserSession(signedIn, fetchImpl)).toEqual({ kind: 'signed_out' });
  });

  test('an unchecked session keeps the identity already shown and its Retry-After', async () => {
    const fetchImpl = answering(503, { status: 'unavailable' }, { 'Retry-After': '7' });
    expect(await checkBrowserSession(signedIn, fetchImpl)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: 7,
      session,
    });
  });

  test.each<[string, typeof fetch]>([
    ['a network failure', jest.fn(async () => Promise.reject(new TypeError('network')))],
    ['a server error', answering(500, { error: 'internal' })],
    ['an absent route', answering(404, {})],
    ['an unreadable answer', answering(200, { status: 'signed_in' })],
  ])('%s keeps the identity and never signs the page out', async (_, fetchImpl) => {
    expect(await checkBrowserSession(signedIn, fetchImpl)).toEqual({
      kind: 'unavailable',
      retryAfterSeconds: null,
      session,
    });
    expect(await checkBrowserSession(undefined, fetchImpl)).toMatchObject({ session: null });
  });

  test('a NextAuth token without a name reads as an empty name', async () => {
    const fetchImpl = answering(200, {
      status: 'signed_in',
      family: 'nextauth',
      session: { ...session, user: { ...session.user, name: null } },
    });
    expect(await checkBrowserSession(undefined, fetchImpl)).toMatchObject({
      kind: 'signed_in',
      session: { user: { name: '' } },
    });
  });
});
