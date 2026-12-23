import { createHash } from 'node:crypto';
import { POST } from './route';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { User } from '@kilocode/db/schema';
import {
  revokeWebSessionById,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { revokeStepUpProofsForSession } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  endBrowserSession,
  readBrowserSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  endUtsBrowserSessionsOf,
  requiresUtsSignOutConfirmation,
} from '@/lib/auth/uts-sign-out-everywhere';
import {
  readBrowserAuthority,
  storeBrowserContinuation,
  readBrowserContinuation,
  consumeBrowserContinuation,
  markBrowserEndRotation,
  releaseBrowserAuthority,
  retireBrowserAuthority,
  ownsBrowserReservation,
  completedBrowserEnd,
  endInitialBrowserSession,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  isWebSessionCurrent: (pepper: string | null, user: { web_session_pepper: string | null }) =>
    pepper === user.web_session_pepper,
  revokeWebSessionById: jest.fn(),
  revokeWebSessions: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/step-up-store', () => ({
  revokeStepUpProofsForSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    transaction: async (work: (tx: unknown) => Promise<unknown>) =>
      work({
        select: () => ({
          from: () => ({ where: () => ({ for: async () => [{ web_session_pepper: null }] }) }),
        }),
      }),
  },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-outbox', () => ({
  withWebAuthorityWriter: <T>(work: (tx: DrizzleTransaction) => Promise<T>) => db.transaction(work),
  advanceUserAuthorityVersion: jest.fn(),
  holdsWebAuthority: jest.fn(async () => false),
}));
let mockEnvironment = 'development';
let mockSwitchOff = false;
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  // The bare call asks whether UTS_BROWSER_SESSIONS is on.
  browserSessionSetup: (...args: unknown[]) =>
    args.length === 0 && mockSwitchOff
      ? null
      : {
          appOrigin: 'https://app.example.test',
          environment: mockEnvironment,
          cookies: { session: '__Host-kilo-web-session' },
        },
  endBrowserSession: jest.fn(),
  readBrowserSession: jest.fn(async () => ({
    status: 'active',
    handle: 'bare',
    binding: null,
    session: { subject: 'old-account-fixture' },
  })),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  browserReservationIsLive: (row: BrowserAuthority) =>
    row.reservation_hash !== null && Date.parse(row.reservation_expires_at ?? '') > Date.now(),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
  readBrowserContinuation: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
  markBrowserEndRotation: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  retireBrowserAuthority: jest.fn(),
  ownsBrowserReservation: jest.fn(),
  completedBrowserEnd: jest.fn(),
  endInitialBrowserSession: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => ({
  authAuditRequestFromHeaders: () => ({ ip: null, route: '/api/auth/uts/end' }),
  recordAuthEvent: jest.fn(),
}));
jest.mock('@/lib/auth/uts-sign-out-everywhere', () => ({
  ...jest.requireActual('@/lib/auth/uts-sign-out-everywhere'),
  endUtsBrowserSessionsOf: jest.fn(),
  requiresUtsSignOutConfirmation: jest.fn(() => true),
}));

const origin = 'https://app.example.test';
const oldUser = { id: 'old-account-fixture' } as User;
const newUser = { id: 'new-account-fixture' } as User;
const clearedOld = '__Host-kilo-web-authority-old=; Max-Age=0; Path=/; Secure; HttpOnly';
let authority: BrowserAuthority;
const originalBinding = 'b'.repeat(43);
const bindingHash = createHash('sha256').update(originalBinding).digest('hex');
const oldGeneration = '00351116-daae-4d18-82be-9f619180090e';
const oldScopedName = `__Host-kilo-web-authority-${oldGeneration}`;
const deletedHeader = `__Host-kilo-web-binding-${bindingHash}=${originalBinding}; ${oldScopedName}=old; next-auth.session-token=unscoped`;
const deletedExpiry = `${oldScopedName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
let pending: Map<string, BrowserContinuation>;
let completed: Set<string>;

function call(body: unknown, cookie = 'binding=fixture; selected=old', callerOrigin = origin) {
  return POST(
    new Request(`${origin}/api/auth/uts/end`, {
      method: 'POST',
      headers: { origin: callerOrigin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

async function prepare(cookie?: string) {
  const response = await call({ action: 'prepare', revokeAllBrowsers: true }, cookie);
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([]);
  // A prepared receipt signs nothing out yet, so the cache stays.
  expect(response.headers.get('Clear-Site-Data')).toBeNull();
  const data = await response.json();
  expect(data).toEqual({ status: 'prepared', receipt: expect.any(String) });
  expect(JSON.stringify(data)).not.toContain(oldUser.id);
  return { action: 'commit', receipt: data.receipt } as const;
}

function replaceBrowser() {
  authority = {
    ...authority,
    state: 'live',
    generation: 'new-generation',
    user_id: newUser.id,
    reservation_hash: null,
    reservation_action: null,
    reservation_rotated: false,
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(requiresUtsSignOutConfirmation).mockReturnValue(true);
  mockEnvironment = 'development';
  mockSwitchOff = false;
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValue(true);
  pending = new Map();
  completed = new Set();
  authority = {
    binding_hash: 'binding-fixture',
    generation: 'old-generation',
    state: 'live',
    family: 'uts',
    user_id: oldUser.id,
    reservation_hash: null,
    reservation_action: null,
    reservation_rotated: false,
    reservation_expires_at: null,
  } as BrowserAuthority;
  jest.mocked(readBrowserAuthority).mockImplementation(async () => ({
    kind: 'current',
    authority,
    credential: `${authority.generation}-opaque`,
  }));
  jest.mocked(storeBrowserContinuation).mockImplementation(async (receipt, browser, init) => {
    pending.set(receipt, {
      proof_hash: 'fixture',
      binding_hash: browser.binding_hash,
      generation: browser.generation,
      user_id: null,
      facts: null,
      captcha_guid: null,
      expires_at: '2099-12-31T00:00:00.000Z',
      ...init,
    });
    return true;
  });
  jest.mocked(readBrowserContinuation).mockImplementation(async receipt => pending.get(receipt));
  jest
    .mocked(consumeBrowserContinuation)
    .mockImplementation(
      async (
        receipt,
        expected,
        _kind,
        scope,
        _operation,
        _replaceOperation,
        protectRotatedEndAll = true
      ) => {
        const stored = pending.get(receipt);
        // The derived-action claim takes its scope from the stored row's facts.
        const derived =
          scope === 'sign_out_facts'
            ? stored?.facts === 'end' || stored?.facts === 'end_all'
              ? stored.facts
              : undefined
            : scope;
        if (
          derived === undefined ||
          derived === null ||
          stored?.generation !== expected.generation ||
          stored.binding_hash !== expected.binding_hash ||
          stored.user_id !== expected.user_id ||
          (authority.reservation_hash !== null &&
            !(
              Date.parse(authority.reservation_expires_at ?? '') <= Date.now() &&
              ((derived === 'end' && !(protectRotatedEndAll && authority.reservation_rotated)) ||
                (derived === 'end_all' &&
                  (authority.reservation_action === 'issue' ||
                    authority.reservation_action === 'end_all')))
            ))
        )
          return undefined;
        pending.delete(receipt);
        authority = {
          ...authority,
          reservation_hash: receipt,
          reservation_action: derived,
          reservation_expires_at: stored.expires_at,
          reservation_rotated:
            derived === 'end_all' &&
            authority.reservation_action === 'end_all' &&
            authority.reservation_rotated,
        };
        return stored;
      }
    );
  jest.mocked(markBrowserEndRotation).mockImplementation(async (expected, receipt) => {
    if (
      expected.generation !== authority.generation ||
      authority.reservation_hash !== receipt ||
      authority.reservation_rotated
    )
      return false;
    authority = { ...authority, reservation_rotated: true };
    return true;
  });
  // The real release clears only this operation's reservation, and never a rotated one.
  jest.mocked(releaseBrowserAuthority).mockImplementation(async (expected, receipt) => {
    if (
      expected.generation === authority.generation &&
      authority.reservation_hash === receipt &&
      !authority.reservation_rotated
    )
      authority = {
        ...authority,
        reservation_hash: null,
        reservation_action: null,
        reservation_rotated: false,
        reservation_expires_at: null,
      };
  });
  jest
    .mocked(ownsBrowserReservation)
    .mockImplementation(
      (browser, receipt, scope) =>
        browser.reservation_hash === receipt && browser.reservation_action === scope
    );
  jest
    .mocked(completedBrowserEnd)
    .mockImplementation((_browser, receipt) => completed.has(receipt));
  jest.mocked(retireBrowserAuthority).mockImplementation(async (expected, receipt) => {
    if (expected.generation !== authority.generation || authority.reservation_hash !== receipt)
      return null;
    completed.add(receipt);
    authority = { ...authority, state: 'ended', reservation_hash: null, reservation_action: null };
    return [clearedOld];
  });
  jest.mocked(endBrowserSession).mockResolvedValue({
    kind: 'ended',
    setCookies: ['unscoped-must-not-forward=; Path=/'],
    othersEnded: true,
  });
  jest.mocked(getUserFromAuth).mockImplementation(async () => ({
    user: authority.user_id === oldUser.id ? oldUser : newUser,
    webSessionPepper: null,
    authFailedResponse: null,
  }));
});

test('flag-on sign-out retires a verified unscoped NextAuth session with or without an initial binding', async () => {
  const legacy =
    '__Secure-next-auth.session-token.0=legacy-part; __Secure-next-auth.session-token.1=legacy-end';
  const expectedCookies = [
    '__Secure-next-auth.session-token.0=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    '__Secure-next-auth.session-token.1=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
  ];
  const initialCookie = `__Host-kilo-web-binding-${bindingHash}=${originalBinding}`;
  const initial = { ...authority, state: 'initial', user_id: null, family: null } as const;
  jest.mocked(getUserFromAuth).mockImplementation(async opts => {
    expect(opts.requestHeaders?.get('cookie')).toContain(legacy);
    return { user: oldUser, webSessionPepper: null, authFailedResponse: null };
  });

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unbound' });
  const local = await call({ action: 'prepare', revokeAllBrowsers: false }, legacy);
  expect(local.status).toBe(200);
  expect(await local.json()).toEqual({ status: 'ended' });
  expect(local.headers.getSetCookie()).toEqual(expectedCookies);
  // The legacy sign-out completes in one step, so its `ended` answer clears the cache.
  expect(local.headers.get('Clear-Site-Data')).toBe('"cache"');
  expect(revokeWebSessions).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'initial', authority: initial });
  const all = await call(
    { action: 'prepare', revokeAllBrowsers: true },
    `${legacy}; ${initialCookie}`
  );
  expect(all.status).toBe(200);
  expect(await all.json()).toEqual({ status: 'ended' });
  expect(all.headers.getSetCookie()).toEqual(expectedCookies);
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
  expect(revokeWebSessions).toHaveBeenCalledWith(oldUser.id, expect.anything());
  // That browser held no UTS handle, so UTS ended the account's sessions by subject first.
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledTimes(1);
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith(
    'development',
    oldUser.id,
    expect.any(String)
  );
  expect(endBrowserSession).not.toHaveBeenCalled();
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  jest.mocked(getUserFromAuth).mockClear();
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unavailable' });
  const unavailable = await call({ action: 'prepare', revokeAllBrowsers: true }, deletedHeader);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.getSetCookie()).toEqual([]);
  expect(unavailable.headers.get('Clear-Site-Data')).toBeNull();
  expect(getUserFromAuth).not.toHaveBeenCalled();
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});

test('a browser holding only the bare UTS session cookie can sign out through its own handle', async () => {
  const bare = '__Host-kilo-web-session=bare-handle';
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unbound' });
  jest.mocked(getUserFromAuth).mockResolvedValueOnce({
    user: oldUser,
    browserSessionFamily: 'uts',
    authFailedResponse: null,
  } as never);
  jest.mocked(endBrowserSession).mockResolvedValueOnce({
    kind: 'ended',
    setCookies: ['__Host-kilo-web-session=; Path=/; Max-Age=0'],
    othersEnded: true,
  });

  const response = await call({ action: 'prepare', revokeAllBrowsers: false }, bare);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'ended' });
  expect(response.headers.getSetCookie()).toEqual(['__Host-kilo-web-session=; Path=/; Max-Age=0']);
  expect(endBrowserSession).toHaveBeenCalledWith(expect.anything(), bare, true, 'this');
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
});

describe('a bare UTS session cookie signing out everywhere', () => {
  const bare = '__Host-kilo-web-session=bare-handle';
  const cleared = ['__Host-kilo-web-session=; Path=/; Max-Age=0'];
  const signedIn = {
    user: oldUser,
    browserSessionFamily: 'uts',
    webSessionPepper: null,
    authFailedResponse: null,
  } as never;
  // What Web answers for the same cookie once its pepper binding rotated.
  const staleBinding = {
    user: null,
    credentialsRejected: true,
    authFailedResponse: new Response(null, { status: 401 }),
  } as never;
  let order: string[];

  beforeEach(() => {
    order = [];
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
    jest.mocked(getUserFromAuth).mockResolvedValue(signedIn);
    jest.mocked(readBrowserSession).mockResolvedValue({
      status: 'active',
      handle: 'bare',
      binding: null,
      session: { subject: oldUser.id },
    } as never);
    jest.mocked(endBrowserSession).mockImplementation(async () => {
      order.push('uts');
      return { kind: 'ended', setCookies: cleared, othersEnded: true };
    });
    // revokeWebSessions rotates web_session_pepper and revokes every step-up proof in one unit.
    jest.mocked(revokeWebSessions).mockImplementation(async userId => {
      order.push('pepper');
      return { userId } as never;
    });
  });

  test('rotates the pepper before UTS ends the other sessions', async () => {
    const response = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ended' });
    expect(response.headers.getSetCookie()).toEqual(cleared);
    expect(endBrowserSession).toHaveBeenCalledWith(expect.anything(), bare, true, 'all');
    expect(revokeWebSessions).toHaveBeenCalledWith(oldUser.id, expect.anything());
    expect(order).toEqual(['pepper', 'uts']);
  });

  test('a failed rotation leaves the UTS handle untouched, and the retry finishes', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValueOnce({
      user: oldUser,
      browserSessionFamily: 'uts',
      webSessionPepper: 'pepper-that-moved',
      authFailedResponse: null,
    } as never);
    const failed = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ status: 'retry' });
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();

    const retried = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(retried.status).toBe(200);
    expect(order).toEqual(['pepper', 'uts']);
  });

  test('an unconfirmed UTS end after the rotation finishes through the handle on retry', async () => {
    jest
      .mocked(endBrowserSession)
      .mockResolvedValueOnce({ kind: 'retry', reason: 'uts_unavailable', retryAfterSeconds: 4 });
    const failed = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('Retry-After')).toBe('4');
    // Bridge sessions and step-up proofs already ended with the rotation.
    expect(revokeWebSessions).toHaveBeenCalledTimes(1);

    // Web now refuses the cookie as stale; the handle still ends its subject's UTS sessions.
    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    const retried = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ status: 'ended' });
    expect(retried.headers.getSetCookie()).toEqual(cleared);
    expect(endBrowserSession).toHaveBeenLastCalledWith(expect.anything(), bare, true, 'all');
    expect(revokeWebSessions).toHaveBeenCalledTimes(1);
  });

  test('a stale retry whose handle already ended in UTS replays historical confirmation and refuses an unconfirmed dead handle', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    jest
      .mocked(readBrowserSession)
      .mockResolvedValueOnce({ status: 'ended', wellFormedHandle: true });
    const replayed = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual({ status: 'ended' });
    expect(endBrowserSession).toHaveBeenCalledWith(expect.anything(), bare, true, 'all');

    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    jest
      .mocked(readBrowserSession)
      .mockResolvedValueOnce({ status: 'ended', wellFormedHandle: true });
    jest
      .mocked(endBrowserSession)
      .mockResolvedValueOnce({ kind: 'ended', setCookies: cleared, othersEnded: false });
    const dead = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(dead.status).toBe(409);

    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    jest
      .mocked(readBrowserSession)
      .mockResolvedValueOnce({ status: 'ended', wellFormedHandle: true });
    const boundEnded = await call(
      { action: 'prepare', revokeAllBrowsers: true, expectedUserId: oldUser.id },
      bare
    );
    expect(boundEnded.status).toBe(409);
    expect(endBrowserSession).toHaveBeenCalledTimes(2);

    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    jest
      .mocked(readBrowserSession)
      .mockResolvedValueOnce({ status: 'ended', wellFormedHandle: false });
    const malformed = await call({ action: 'prepare', revokeAllBrowsers: true }, bare);
    expect(malformed.status).toBe(409);
    expect(endBrowserSession).toHaveBeenCalledTimes(2);

    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    const duplicated = await call(
      { action: 'prepare', revokeAllBrowsers: true },
      `${bare}; ${bare}`
    );
    expect(duplicated.status).toBe(409);
    expect(endBrowserSession).toHaveBeenCalledTimes(2);
  });

  test('a stale retry on a live handle belonging to another account answers session_changed without ending it', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    jest.mocked(readBrowserSession).mockResolvedValueOnce({
      status: 'active',
      handle: 'bare',
      binding: null,
      session: { subject: newUser.id },
    } as never);
    const response = await call(
      { action: 'prepare', revokeAllBrowsers: true, expectedUserId: oldUser.id },
      bare
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'session_changed' });
    expect(endBrowserSession).not.toHaveBeenCalled();
  });

  test('a stale cookie never ends sessions for a plain sign-out', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValueOnce(staleBinding);
    const response = await call({ action: 'prepare', revokeAllBrowsers: false }, bare);
    expect(response.status).toBe(409);
    expect(endBrowserSession).not.toHaveBeenCalled();
  });
});

test('a generation that already holds its live sign-out receipts refuses another prepare', async () => {
  jest.mocked(storeBrowserContinuation).mockResolvedValueOnce(false);
  const response = await call({ action: 'prepare', revokeAllBrowsers: false });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ status: 'fresh_action_required' });
});

test('an unconfirmed initial-binding rollback keeps the pepper and every cookie for a retry', async () => {
  mockSwitchOff = true;
  const legacy =
    '__Secure-next-auth.session-token.0=legacy-part; __Secure-next-auth.session-token.1=legacy-end';
  const expectedCookies = [
    '__Secure-next-auth.session-token.0=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    '__Secure-next-auth.session-token.1=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
  ];
  const cookie = `${legacy}; __Host-kilo-web-binding-${bindingHash}=${originalBinding}`;
  const initial = { ...authority, state: 'initial', user_id: null, family: null } as const;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority: initial });
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: oldUser,
    webSessionPepper: null,
    authFailedResponse: null,
  } as never);
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

  // UTS has not confirmed the account's end, so the local pepper never rotates and no cookie
  // expires: the browser stays signed in for an account-bound retry.
  const unconfirmed = await call({ action: 'prepare', revokeAllBrowsers: true }, cookie);
  expect(unconfirmed.status).toBe(503);
  expect(await unconfirmed.json()).toEqual({ status: 'retry' });
  expect(unconfirmed.headers.getSetCookie()).toEqual([]);
  expect(endInitialBrowserSession).not.toHaveBeenCalled();
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith('development', oldUser.id, 'pepper:none');

  jest.mocked(endInitialBrowserSession).mockResolvedValueOnce(true);
  const confirmed = await call({ action: 'prepare', revokeAllBrowsers: true }, cookie);
  expect(confirmed.status).toBe(200);
  expect(await confirmed.json()).toEqual({ status: 'ended' });
  expect(confirmed.headers.getSetCookie()).toEqual(expectedCookies);
  expect(endInitialBrowserSession).toHaveBeenCalledWith(
    cookie,
    true,
    initial,
    oldUser.id,
    null,
    true
  );
});

test('local rollback sign-out revokes the named session and its proofs before clearing cookies', async () => {
  mockSwitchOff = true;
  const legacyCookie = '__Secure-next-auth.session-token=legacy-fixture';
  const cookie = `${legacyCookie}; __Host-kilo-web-binding-${bindingHash}=${originalBinding}`;
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'initial',
    authority: { ...authority, state: 'initial', user_id: null, family: null },
  });
  const webSessionId = 'local-session-fixture';
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: oldUser,
    webSessionId,
    webSessionPepper: null,
    authFailedResponse: null,
  });
  jest.mocked(endInitialBrowserSession).mockResolvedValue(true);
  jest
    .mocked(revokeWebSessionById)
    .mockRejectedValueOnce(new Error('Revocation store unavailable'));

  const retry = await call({ action: 'prepare', revokeAllBrowsers: false }, cookie);
  expect(retry.status).toBe(503);
  expect(await retry.json()).toEqual({ status: 'retry' });
  expect(retry.headers.getSetCookie()).toEqual([]);
  expect(recordAuthEvent).not.toHaveBeenCalled();

  const ended = await call({ action: 'prepare', revokeAllBrowsers: false }, cookie);
  expect(ended.status).toBe(200);
  expect(ended.headers.getSetCookie()).toEqual([
    '__Secure-next-auth.session-token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
  ]);
  expect(revokeWebSessionById).toHaveBeenLastCalledWith(
    oldUser.id,
    webSessionId,
    expect.any(Date),
    expect.anything()
  );
  expect(revokeStepUpProofsForSession).toHaveBeenCalledWith(
    oldUser.id,
    webSessionId,
    'session_revoked',
    jest.mocked(revokeWebSessionById).mock.lastCall?.[3]
  );
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

test('a rollback initial binding still requires UTS confirmation', async () => {
  const savedSessions = process.env.UTS_BROWSER_SESSIONS;
  delete process.env.UTS_BROWSER_SESSIONS;
  try {
    mockSwitchOff = true;
    const legacy =
      '__Secure-next-auth.session-token.0=legacy-part; __Secure-next-auth.session-token.1=legacy-end';
    const expectedCookies = [
      '__Secure-next-auth.session-token.0=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
      '__Secure-next-auth.session-token.1=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    ];
    const cookie = `${legacy}; __Host-kilo-web-binding-${bindingHash}=${originalBinding}`;
    const initial = { ...authority, state: 'initial', user_id: null, family: null } as const;
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority: initial });
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: oldUser,
      webSessionPepper: null,
      authFailedResponse: null,
    } as never);
    jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

    const unconfirmed = await call({ action: 'prepare', revokeAllBrowsers: true }, cookie);
    expect(unconfirmed.status).toBe(503);
    expect(await unconfirmed.json()).toEqual({ status: 'retry' });
    expect(unconfirmed.headers.getSetCookie()).toEqual([]);
    expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith('development', oldUser.id, 'pepper:none');
    expect(endInitialBrowserSession).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();

    jest.mocked(endInitialBrowserSession).mockResolvedValueOnce(true);
    const confirmed = await call({ action: 'prepare', revokeAllBrowsers: true }, cookie);
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ status: 'ended' });
    expect(confirmed.headers.getSetCookie()).toEqual(expectedCookies);
    // The retry names the same batch the first attempt committed.
    expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
      ['development', oldUser.id, 'pepper:none'],
      ['development', oldUser.id, 'pepper:none'],
    ]);
  } finally {
    if (savedSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = savedSessions;
  }
});

test('a legacy sign-out bound to another rendered account is refused before any mutation', async () => {
  mockSwitchOff = true;
  const legacy =
    '__Secure-next-auth.session-token.0=legacy-part; __Secure-next-auth.session-token.1=legacy-end';
  const cookie = `${legacy}; __Host-kilo-web-binding-${bindingHash}=${originalBinding}`;
  const initial = { ...authority, state: 'initial', user_id: null, family: null } as const;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority: initial });
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: oldUser,
    webSessionPepper: 'pepper-a',
    authFailedResponse: null,
  } as never);

  const changed = await call(
    { action: 'prepare', revokeAllBrowsers: true, expectedUserId: newUser.id },
    cookie
  );
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ error: 'session_changed' });
  // No cookie expires and nothing is ended: the newer sign-in stays intact for its own action.
  expect(changed.headers.getSetCookie()).toEqual([]);
  expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
  expect(endInitialBrowserSession).not.toHaveBeenCalled();
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(recordAuthEvent).not.toHaveBeenCalled();

  // The account the page rendered still completes its own sign-out.
  jest.mocked(endInitialBrowserSession).mockResolvedValueOnce(true);
  const own = await call(
    { action: 'prepare', revokeAllBrowsers: true, expectedUserId: oldUser.id },
    cookie
  );
  expect(own.status).toBe(200);
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledWith(
    'development',
    oldUser.id,
    'pepper:pepper-a'
  );
});

test('a scoped prepare bound to another rendered account issues no receipt and ends nothing', async () => {
  const changed = await call({
    action: 'prepare',
    revokeAllBrowsers: true,
    expectedUserId: newUser.id,
  });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ error: 'session_changed' });
  expect(changed.headers.getSetCookie()).toEqual([]);
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(markBrowserEndRotation).not.toHaveBeenCalled();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  const own = await call({
    action: 'prepare',
    revokeAllBrowsers: true,
    expectedUserId: oldUser.id,
  });
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual({ status: 'prepared', receipt: expect.any(String) });
});

test('preparing is non-mutating and its receipt cannot target a newer account', async () => {
  const commit = await prepare();
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(endBrowserSession).not.toHaveBeenCalled();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();
  replaceBrowser();
  const refused = await call(commit, 'binding=fixture; selected=new');
  expect(refused.status).toBe(409);
  expect(refused.headers.getSetCookie()).toEqual([]);
  // The derived claim itself refuses the generation mismatch and consumes nothing.
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(1);
  expect(pending.size).toBe(1);
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(endBrowserSession).not.toHaveBeenCalled();
});

test('a lost commit reply never clears or revokes a newer generation on replay', async () => {
  const commit = await prepare();
  const first = await call(commit);
  expect(first.status).toBe(200);
  expect(first.headers.getSetCookie()).toEqual([clearedOld]);
  expect(revokeWebSessions).toHaveBeenCalledWith(oldUser.id, expect.anything());
  // Sign out everywhere ends every issuer browser session of the account.
  expect(endBrowserSession).toHaveBeenCalledWith(
    expect.anything(),
    '__Host-kilo-web-session=old-generation-opaque',
    true,
    'all'
  );
  replaceBrowser();
  const repeated = await call(commit, 'binding=fixture; selected=new');
  expect(repeated.status).toBe(200);
  expect(repeated.headers.getSetCookie()).toEqual([]);
  expect(endBrowserSession).toHaveBeenCalledTimes(1);
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});

test('an unconfirmed end writes no cookies, resumes the same handle, and rotates only once', async () => {
  const commit = await prepare();
  jest
    .mocked(endBrowserSession)
    .mockResolvedValueOnce({ kind: 'retry', reason: 'unavailable', retryAfterSeconds: 9 });
  const unfinished = await call(commit);
  expect(unfinished.status).toBe(503);
  expect(unfinished.headers.get('retry-after')).toBe('9');
  expect(unfinished.headers.getSetCookie()).toEqual([]);
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  const confirmed = await call(commit);
  expect(confirmed.status).toBe(200);
  expect(confirmed.headers.getSetCookie()).toEqual([clearedOld]);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(1);
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
  expect(endBrowserSession).toHaveBeenCalledTimes(2);
});

test('an expired receipt is refused even while its completed result is retained', async () => {
  const commit = await prepare();
  expect((await call(commit)).status).toBe(200);
  replaceBrowser();
  const afterExpiry = Date.now() + 121_000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(afterExpiry);
  try {
    const replay = await call(commit, 'binding=fixture; selected=new');
    expect(replay.status).toBe(409);
    expect(replay.headers.getSetCookie()).toEqual([]);
    expect(revokeWebSessions).toHaveBeenCalledTimes(1);
    expect(endBrowserSession).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

test('an expired or locally recoverable original generation can end without redoing other-browser revocation', async () => {
  jest.mocked(readBrowserAuthority).mockImplementation(async () => ({
    kind: 'recoverable',
    retirement: 'expired',
    authority,
  }));
  expect((await call({ action: 'prepare', revokeAllBrowsers: true })).status).toBe(409);
  const prepared = await call({ action: 'prepare', revokeAllBrowsers: false });
  expect(prepared.status).toBe(200);
  const { receipt } = await prepared.json();
  expect((await call({ action: 'commit', receipt })).status).toBe(200);
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(endBrowserSession).not.toHaveBeenCalled();
});

test('a foreign-origin request cannot prepare or end a session', async () => {
  expect(
    (await call({ action: 'prepare', revokeAllBrowsers: true }, '', 'https://foreign.example.test'))
      .status
  ).toBe(403);
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
  expect(revokeWebSessions).not.toHaveBeenCalled();
});

function abandonRotatedEndAll() {
  authority = {
    ...authority,
    reservation_action: 'end_all',
    reservation_hash: 'expired-original',
    reservation_expires_at: '2000-01-01T00:00:00Z',
    reservation_rotated: true,
  };
}

test.each([true, false])(
  'in production a fresh sign-out after an abandoned rotated sign out everywhere continues it by subject without rotating again (revokeAllBrowsers %s)',
  async revokeAllBrowsers => {
    mockEnvironment = 'production';
    abandonRotatedEndAll();
    const prepared = await call({ action: 'prepare', revokeAllBrowsers });
    expect(prepared.status).toBe(200);
    const { receipt } = await prepared.json();
    expect(storeBrowserContinuation).toHaveBeenCalledWith(
      receipt,
      authority,
      expect.objectContaining({ facts: 'end_all' })
    );
    expect((await call({ action: 'commit', receipt })).status).toBe(200);
    expect(revokeWebSessions).not.toHaveBeenCalled();
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
      ['production', oldUser.id, 'old-generation'],
    ]);
  }
);

test('in production a plain end receipt cannot take over an abandoned rotated sign out everywhere', async () => {
  mockEnvironment = 'production';
  const prepared = await call({ action: 'prepare', revokeAllBrowsers: false });
  const { receipt } = await prepared.json();
  abandonRotatedEndAll();
  expect((await call({ action: 'commit', receipt })).status).toBe(409);
  expect(endBrowserSession).not.toHaveBeenCalled();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();
});

test('outside production an expired sign out everywhere whose handle can no longer end the others answers 503', async () => {
  const commit = await prepare();
  jest
    .mocked(endBrowserSession)
    .mockResolvedValueOnce({ kind: 'retry', reason: 'unavailable', retryAfterSeconds: null });
  expect((await call(commit)).status).toBe(503);
  authority = { ...authority, reservation_expires_at: '2000-01-01T00:00:00Z' };

  // UTS ended the sessions before the reply was lost, so the handle now ends nothing.
  jest
    .mocked(endBrowserSession)
    .mockResolvedValueOnce({ kind: 'ended', setCookies: [], othersEnded: false });
  const prepared = await call({ action: 'prepare', revokeAllBrowsers: true });
  expect(prepared.status).toBe(200);
  const { receipt } = await prepared.json();
  expect(storeBrowserContinuation).toHaveBeenLastCalledWith(
    receipt,
    authority,
    expect.objectContaining({ facts: 'end_all' })
  );
  const unconfirmed = await call({ action: 'commit', receipt });
  expect(unconfirmed.status).toBe(503);
  expect(unconfirmed.headers.getSetCookie()).toEqual([]);
  expect(endBrowserSession).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.anything(),
    true,
    'all'
  );
  expect(retireBrowserAuthority).not.toHaveBeenCalled();
  expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});

test('outside production a this-browser sign-out after a failed sign out everywhere completes', async () => {
  const commit = await prepare();
  jest
    .mocked(endBrowserSession)
    .mockResolvedValueOnce({ kind: 'retry', reason: 'unavailable', retryAfterSeconds: null });
  expect((await call(commit)).status).toBe(503);
  authority = { ...authority, reservation_expires_at: '2000-01-01T00:00:00Z' };

  const prepared = await call({ action: 'prepare', revokeAllBrowsers: false });
  const { receipt } = await prepared.json();
  const ended = await call({ action: 'commit', receipt });
  expect(ended.status).toBe(200);
  expect(ended.headers.getSetCookie()).toEqual([clearedOld]);
  expect(endBrowserSession).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.anything(),
    true,
    'this'
  );
  expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
});

test('in production a bridge sign out everywhere prepared before a rollback answers 503 until UTS confirms', async () => {
  mockEnvironment = 'production';
  authority = { ...authority, family: 'nextauth' };
  const commit = await prepare();
  mockSwitchOff = true;
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);
  const rolledBack = await call(commit);
  expect(rolledBack.status).toBe(503);
  expect(rolledBack.headers.getSetCookie()).toEqual([]);
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  expect((await call(commit)).status).toBe(200);
  expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
    ['production', oldUser.id, 'old-generation'],
    ['production', oldUser.id, 'old-generation'],
  ]);
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});

test('a bridge sign out everywhere that rotated the pepper still needs UTS after UTS_BROWSER_SESSIONS is turned off', async () => {
  authority = { ...authority, family: 'nextauth' };
  const commit = await prepare();
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  expect((await call(commit)).status).toBe(503);
  mockSwitchOff = true;
  const rolledBack = await call(commit);
  expect(rolledBack.status).toBe(503);
  expect(rolledBack.headers.getSetCookie()).toEqual([]);
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  expect((await call(commit)).status).toBe(200);
  expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
    ['development', oldUser.id, 'old-generation'],
    ['development', oldUser.id, 'old-generation'],
    ['development', oldUser.id, 'old-generation'],
  ]);
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});

test('in production a sign out everywhere ends the account by subject under one id until UTS confirms, even across a fresh sign-out', async () => {
  mockEnvironment = 'production';
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);
  const unconfirmed = await call(await prepare());
  expect(unconfirmed.status).toBe(503);
  expect(unconfirmed.headers.getSetCookie()).toEqual([]);
  expect(unconfirmed.headers.get('Clear-Site-Data')).toBeNull();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  // Its reservation expires; a new sign out everywhere still ends the others by subject.
  authority = { ...authority, reservation_expires_at: '2000-01-01T00:00:00Z' };
  const confirmed = await call(await prepare());
  expect(confirmed.status).toBe(200);
  expect(confirmed.headers.getSetCookie()).toEqual([clearedOld]);
  expect(confirmed.headers.get('Clear-Site-Data')).toBe('"cache"');
  expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
    ['production', oldUser.id, 'old-generation'],
    ['production', oldUser.id, 'old-generation'],
  ]);
  expect(endBrowserSession).not.toHaveBeenCalled();
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
});

describe('a finish-sign-out page binds its end to the sign-out this browser still owes', () => {
  const recovery = { action: 'prepare', revokeAllBrowsers: false, pendingEndOnly: true } as const;

  // The newer generation another tab's sign-in leaves: live, healthy, with an idle reservation.
  function signInElsewhere() {
    replaceBrowser();
    authority = { ...authority, reservation_expires_at: null };
  }

  function oweEnd(scope: 'end' | 'end_all') {
    authority = {
      ...authority,
      reservation_action: scope,
      reservation_hash: 'expired-original',
      reservation_expires_at: '2000-01-01T00:00:00Z',
      reservation_rotated: scope === 'end_all',
    };
  }

  test('an expired plain end finishes as this browser only', async () => {
    oweEnd('end');
    const prepared = await call(recovery);
    expect(prepared.status).toBe(200);
    const { receipt } = await prepared.json();
    expect(storeBrowserContinuation).toHaveBeenCalledWith(
      receipt,
      authority,
      expect.objectContaining({ facts: 'end' })
    );
    const ended = await call({ action: 'commit', receipt });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ status: 'ended' });
    expect(ended.headers.getSetCookie()).toEqual([clearedOld]);
    expect(endBrowserSession).toHaveBeenCalledWith(
      expect.anything(),
      '__Host-kilo-web-session=old-generation-opaque',
      true,
      'this'
    );
    expect(revokeWebSessions).not.toHaveBeenCalled();
    expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
    expect(authority.state).toBe('ended');
  });

  test.each(['current', 'recoverable'] as const)(
    'in production an expired rotated end_all of a %s browser still waits for UTS to end the account',
    async kind => {
      mockEnvironment = 'production';
      oweEnd('end_all');
      if (kind === 'recoverable') {
        jest.mocked(readBrowserAuthority).mockImplementation(async () => ({
          kind: 'recoverable',
          retirement: 'expired',
          authority,
        }));
      }
      const prepared = await call(recovery);
      expect(prepared.status).toBe(200);
      const { receipt } = await prepared.json();
      expect(storeBrowserContinuation).toHaveBeenCalledWith(
        receipt,
        authority,
        expect.objectContaining({ facts: 'end_all' })
      );
      jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);
      const unconfirmed = await call({ action: 'commit', receipt });
      expect(unconfirmed.status).toBe(503);
      expect(retireBrowserAuthority).not.toHaveBeenCalled();

      const ended = await call({ action: 'commit', receipt });
      expect(ended.status).toBe(200);
      expect(ended.headers.getSetCookie()).toEqual([clearedOld]);
      expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
        ['production', oldUser.id, 'old-generation'],
        ['production', oldUser.id, 'old-generation'],
      ]);
      // The pepper already rotated when the original end_all was abandoned.
      expect(revokeWebSessions).not.toHaveBeenCalled();
      expect(endBrowserSession).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['end', 'development'],
    ['end_all', 'production'],
  ] as const)(
    'a stale page never ends the newer session another tab signed in after its %s (%s)',
    async (scope, environment) => {
      mockEnvironment = environment;
      oweEnd(scope);
      // Another tab finished that sign-out and signed in again before this page asked.
      signInElsewhere();
      const stale = await call(recovery, 'binding=fixture; selected=new');
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ status: 'nothing_pending' });
      expect(stale.headers.getSetCookie()).toEqual([]);
      expect(stale.headers.get('Clear-Site-Data')).toBeNull();
      expect(storeBrowserContinuation).not.toHaveBeenCalled();
      expect(consumeBrowserContinuation).not.toHaveBeenCalled();
      expect(getUserFromAuth).not.toHaveBeenCalled();
      expect(revokeWebSessions).not.toHaveBeenCalled();
      expect(endBrowserSession).not.toHaveBeenCalled();
      expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
      expect(retireBrowserAuthority).not.toHaveBeenCalled();
      expect(authority).toMatchObject({
        state: 'live',
        generation: 'new-generation',
        user_id: newUser.id,
        reservation_hash: null,
      });

      // The ordinary sign-out of the same browser is unchanged: it ends whatever session is
      // current, which is why the finish page never sends it.
      const ordinary = await call(
        { action: 'prepare', revokeAllBrowsers: false },
        'binding=fixture; selected=new'
      );
      expect(ordinary.status).toBe(200);
      expect(await ordinary.json()).toEqual({ status: 'prepared', receipt: expect.any(String) });
    }
  );

  test('a newer sign-in between the recovery prepare and its commit is never ended', async () => {
    oweEnd('end');
    const prepared = await call(recovery);
    const { receipt } = await prepared.json();
    signInElsewhere();
    const refused = await call({ action: 'commit', receipt }, 'binding=fixture; selected=new');
    expect(refused.status).toBe(409);
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(retireBrowserAuthority).not.toHaveBeenCalled();
    expect(authority).toMatchObject({ generation: 'new-generation', reservation_hash: null });
  });

  test.each([
    ['an unbound browser holding a bare UTS session', { kind: 'unbound' }],
    ['a stale browser holding a bare UTS session', { kind: 'stale' }],
  ] as const)('%s owes no end and keeps its session', async (_label, selected) => {
    jest.mocked(readBrowserAuthority).mockResolvedValueOnce(selected);
    const response = await call(recovery, '__Host-kilo-web-session=bare-handle');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: 'nothing_pending' });
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();
  });

  const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

  test.each([
    ['a live end', 'end', false],
    ['a live end_all before its rotation', 'end_all', false],
    ['a live rotated end_all', 'end_all', true],
  ] as const)(
    '%s still in flight answers a retry until it settles, and ends nothing',
    async (_label, action, rotated) => {
      authority = {
        ...authority,
        reservation_action: action,
        reservation_hash: 'in-flight-receipt',
        reservation_expires_at: inSeconds(90),
        reservation_rotated: rotated,
      };
      const response = await call(recovery);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: 'retry' });
      const retryAfter = Number(response.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThanOrEqual(89);
      expect(retryAfter).toBeLessThanOrEqual(90);
      expect(storeBrowserContinuation).not.toHaveBeenCalled();
      expect(endBrowserSession).not.toHaveBeenCalled();
      expect(retireBrowserAuthority).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['an idle healthy session', {}],
    [
      'a live issue',
      {
        reservation_action: 'issue',
        reservation_hash: 'live',
        reservation_expires_at: inSeconds(90),
      },
    ],
    [
      'an expired issue',
      {
        reservation_action: 'issue',
        reservation_hash: 'expired',
        reservation_expires_at: '2000-01-01T00:00:00Z',
      },
    ],
    [
      'an expired end_all that never rotated',
      {
        reservation_action: 'end_all',
        reservation_hash: 'expired',
        reservation_expires_at: '2000-01-01T00:00:00Z',
      },
    ],
  ] as const)('%s owes no end', async (_label, reservation) => {
    authority = { ...authority, ...reservation };
    const response = await call(recovery);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: 'nothing_pending' });
    expect(storeBrowserContinuation).not.toHaveBeenCalled();
  });

  function loseCredential() {
    jest.mocked(readBrowserAuthority).mockImplementation(async () => ({
      kind: 'missing_credential',
      authority,
    }));
  }

  test('in production a browser that lost its credential finishes a rotated end_all by subject', async () => {
    mockEnvironment = 'production';
    oweEnd('end_all');
    loseCredential();
    const prepared = await call(recovery);
    expect(prepared.status).toBe(200);
    const { receipt } = await prepared.json();
    expect(storeBrowserContinuation).toHaveBeenCalledWith(
      receipt,
      authority,
      expect.objectContaining({ facts: 'end_all' })
    );
    const ended = await call({ action: 'commit', receipt });
    expect(ended.status).toBe(200);
    expect(jest.mocked(endUtsBrowserSessionsOf).mock.calls).toEqual([
      ['production', oldUser.id, 'old-generation'],
    ]);
    // Its issuer session is still live, so only a UTS confirmation retires it.
    expect(jest.mocked(retireBrowserAuthority).mock.calls[0]?.[4]).toBe('confirmed');
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();
  });

  test.each([
    ['a plain end', 'end', 'production'],
    ['a plain end', 'end', 'development'],
    ['a rotated end_all', 'end_all', 'development'],
  ] as const)(
    'a browser that lost its credential cannot finish %s that needs its handle (%s)',
    async (_label, scope, environment) => {
      mockEnvironment = environment;
      oweEnd(scope);
      loseCredential();
      const refused = await call(recovery);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ status: 'fresh_action_required' });
      expect(storeBrowserContinuation).not.toHaveBeenCalled();
      expect(endBrowserSession).not.toHaveBeenCalled();
      expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
    }
  );

  test('outside production a rotated end_all finishes as this browser, through its own handle', async () => {
    oweEnd('end_all');
    const prepared = await call(recovery);
    const { receipt } = await prepared.json();
    expect(storeBrowserContinuation).toHaveBeenCalledWith(
      receipt,
      authority,
      expect.objectContaining({ facts: 'end' })
    );
    expect((await call({ action: 'commit', receipt })).status).toBe(200);
    expect(endBrowserSession).toHaveBeenCalledWith(
      expect.anything(),
      '__Host-kilo-web-session=old-generation-opaque',
      true,
      'this'
    );
    expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
  });

  test('a live session with no reservation owes no end', async () => {
    const response = await call(recovery);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: 'nothing_pending' });
    expect(storeBrowserContinuation).not.toHaveBeenCalled();
  });
});

function observeDeletion(lastEnd = 'account-deleted') {
  authority = {
    ...authority,
    binding_hash: bindingHash,
    generation: '7164290e-1827-4b69-b420-a100a688960f',
    state: 'ended',
    family: null,
    user_id: null,
    credential_hash: null,
    reservation_hash: null,
    reservation_action: null,
    reservation_expires_at: null,
    reservation_rotated: false,
    last_end_hash: lastEnd,
  };
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority });
}

test.each(['prepare', 'stale commit', 'expired commit'] as const)(
  'a validated deletion marker settles %s without repeating sign-out effects',
  async stage => {
    authority = { ...authority, binding_hash: bindingHash, generation: oldGeneration };
    const request =
      stage === 'prepare'
        ? { action: 'prepare', revokeAllBrowsers: true }
        : await prepare(deletedHeader);
    jest.clearAllMocks();
    observeDeletion();
    const clock =
      stage === 'expired commit'
        ? jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000)
        : undefined;
    try {
      const response = await call(request, deletedHeader);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ended' });
      expect(response.headers.getSetCookie()).toEqual([deletedExpiry]);
      expect(storeBrowserContinuation).not.toHaveBeenCalled();
      expect(consumeBrowserContinuation).not.toHaveBeenCalled();
      expect(getUserFromAuth).not.toHaveBeenCalled();
      expect(revokeWebSessions).not.toHaveBeenCalled();
      expect(endBrowserSession).not.toHaveBeenCalled();
      expect(retireBrowserAuthority).not.toHaveBeenCalled();
    } finally {
      clock?.mockRestore();
    }
  }
);

test('deletion during a reserved commit settles only the same verified binding', async () => {
  authority = { ...authority, binding_hash: bindingHash, generation: oldGeneration };
  const commit = await prepare(deletedHeader);
  jest.mocked(consumeBrowserContinuation).mockImplementationOnce(async () => {
    observeDeletion();
    return undefined;
  });
  const response = await call(commit, deletedHeader);
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([deletedExpiry]);
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(endBrowserSession).not.toHaveBeenCalled();
});

test('deletion during the account-wide UTS call settles without a failure record', async () => {
  authority = {
    ...authority,
    binding_hash: bindingHash,
    generation: oldGeneration,
    family: 'nextauth',
  };
  const commit = await prepare(deletedHeader);
  jest.mocked(recordAuthEvent).mockClear();
  jest.mocked(endUtsBrowserSessionsOf).mockImplementationOnce(async () => {
    observeDeletion();
    return false;
  });

  const response = await call(commit, deletedHeader);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'ended' });
  expect(response.headers.getSetCookie()).toEqual([deletedExpiry]);
  // The reread proved the binding was retired by deletion, so no sign-out
  // failure is recorded for an attempt that did not fail.
  expect(recordAuthEvent).not.toHaveBeenCalled();
});

test.each([
  'deleted',
  'ordinary expiry',
  'ordinary ended',
  'newer current',
  'different binding',
  'unavailable',
] as const)(
  'end-all after expiry uses the existing reread to settle only proven stale cookies: %s',
  async state => {
    authority = { ...authority, binding_hash: bindingHash, generation: oldGeneration };
    const commit = await prepare(deletedHeader);
    const laterGeneration = '5b577a35-2aa3-49d8-94d6-33474d6e7757';
    const laterName = `__Host-kilo-web-authority-${laterGeneration}`;
    const otherBinding = 'c'.repeat(43);
    const otherHash = createHash('sha256').update(otherBinding).digest('hex');
    const priorName = '__Host-kilo-web-authority-c61acbd6-20f0-4f07-9056-c18d46e1f02e';
    const priorExpiry = `${priorName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
    const untrusted = state === 'different binding' || state === 'unavailable';
    const header = untrusted
      ? `${deletedHeader}; ${priorName}=prior; __Host-kilo-web-binding-${otherHash}=${otherBinding}`
      : deletedHeader;
    jest.mocked(readBrowserAuthority).mockClear();
    jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
      kind: 'recoverable',
      authority,
      retirement: 'expired',
    });
    const consume = jest.mocked(consumeBrowserContinuation).getMockImplementation();
    if (consume === undefined) throw new Error('Missing fixture claim');
    jest.mocked(consumeBrowserContinuation).mockImplementationOnce(async (...args) => {
      const claimed = await consume(...args);
      expect(claimed?.facts).toBe('end_all');
      if (state === 'deleted') observeDeletion();
      if (state === 'ordinary ended') observeDeletion('ordinary-receipt-digest');
      if (state === 'ordinary expiry') {
        jest
          .mocked(readBrowserAuthority)
          .mockResolvedValue({ kind: 'recoverable', authority, retirement: 'expired' });
      }
      if (state === 'newer current' || state === 'different binding') {
        replaceBrowser();
        authority = {
          ...authority,
          generation: laterGeneration,
          binding_hash: state === 'different binding' ? otherHash : bindingHash,
        };
      }
      if (state === 'unavailable') {
        jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unavailable' });
      }
      return claimed;
    });
    const response = await call(commit, header);
    expect(response.status).toBe(state === 'deleted' ? 200 : 409);
    expect(await response.json()).toEqual({
      status: state === 'deleted' ? 'ended' : 'fresh_action_required',
    });
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toEqual(
      untrusted ? [priorExpiry] : state === 'ordinary expiry' ? [] : [deletedExpiry]
    );
    expect(setCookies.some(cookie => cookie.startsWith(`${laterName}=`))).toBe(false);
    expect(jest.mocked(readBrowserAuthority).mock.calls).toEqual([
      [header, true],
      [header, true],
    ]);
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(markBrowserEndRotation).not.toHaveBeenCalled();
    expect(revokeWebSessions).not.toHaveBeenCalled();
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(retireBrowserAuthority).not.toHaveBeenCalled();
    if (state === 'ordinary expiry') {
      // The refused end-all rotated nothing, so its reservation is given back.
      expect(authority).toMatchObject({
        reservation_hash: null,
        reservation_action: null,
        reservation_expires_at: null,
      });
    }
  }
);

test('an ordinary ended row or mismatched deletion binding cannot settle a stale action', async () => {
  const end = await prepare();
  observeDeletion('ordinary-receipt-digest');
  const ordinary = await call(end, deletedHeader);
  expect(ordinary.status).toBe(409);
  expect(ordinary.headers.getSetCookie()).toEqual([deletedExpiry]);
  observeDeletion();
  expect((await call(end, deletedHeader, 'https://elsewhere.example.test')).status).toBe(403);
  const wrongBinding = await call(end, `${oldScopedName}=old`);
  expect(wrongBinding.status).toBe(409);
  expect(wrongBinding.headers.getSetCookie()).toEqual([]);
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(endBrowserSession).not.toHaveBeenCalled();
});

test.each([true, false])(
  'end prunes old cookies but not the current one on prepare success and refusal (%s)',
  async canPrepare => {
    const currentGeneration = '07aa322c-34ba-4e53-af56-a1ceeaff02a4';
    if (!canPrepare) {
      authority = {
        ...authority,
        reservation_hash: 'held',
        reservation_action: 'issue',
        reservation_expires_at: '2099-01-01T00:00:00Z',
      };
    }
    authority = { ...authority, binding_hash: bindingHash, generation: currentGeneration };
    const header = `${deletedHeader}; __Host-kilo-web-authority-${currentGeneration}=${currentGeneration}-opaque`;
    const response = await call({ action: 'prepare', revokeAllBrowsers: true }, header);
    expect(response.status).toBe(canPrepare ? 200 : 409);
    expect(response.headers.getSetCookie()).toEqual([deletedExpiry]);
    expect(storeBrowserContinuation).toHaveBeenCalledTimes(canPrepare ? 1 : 0);
    expect(readBrowserAuthority).toHaveBeenCalledTimes(1);
    expect(revokeWebSessions).not.toHaveBeenCalled();
    expect(endBrowserSession).not.toHaveBeenCalled();
  }
);

test('a NextAuth-bridge sign out everywhere ends the account UTS sessions by subject and never reports success without them', async () => {
  authority = { ...authority, family: 'nextauth' };
  const commit = await prepare();
  jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);
  const unfinished = await call(commit);
  expect(unfinished.status).toBe(503);
  expect(await unfinished.json()).toEqual({ status: 'retry' });
  expect(unfinished.headers.getSetCookie()).toEqual([]);
  // The pepper rotated, but that alone is not success.
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
  expect(retireBrowserAuthority).not.toHaveBeenCalled();

  const finished = await call(commit);
  expect(finished.status).toBe(200);
  expect(finished.headers.getSetCookie()).toEqual([clearedOld]);
  expect(endUtsBrowserSessionsOf).toHaveBeenCalledTimes(2);
  // Both attempts name the same sign-out, so UTS can replay the batch the first one committed.
  expect(endUtsBrowserSessionsOf).toHaveBeenNthCalledWith(
    1,
    'development',
    oldUser.id,
    'old-generation'
  );
  expect(endUtsBrowserSessionsOf).toHaveBeenNthCalledWith(
    2,
    'development',
    oldUser.id,
    'old-generation'
  );
  expect(revokeWebSessions).toHaveBeenCalledTimes(1);
  expect(endBrowserSession).not.toHaveBeenCalled();
  // A NextAuth bridge sign-out is a `web` sign-out attributed to its subject,
  // not a UTS session's.
  expect(recordAuthEvent).toHaveBeenCalledWith(
    { ip: null, route: '/api/auth/uts/end' },
    expect.objectContaining({
      action: 'auth.sign_out',
      outcome: 'success',
      method: 'web',
      userId: oldUser.id,
    })
  );
});

test('a revoked browser whose session pepper is stale cannot commit sign-out-everywhere', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: null,
    authFailedResponse: new Response(null, { status: 401 }),
  } as never);

  const prepared = await call({ action: 'prepare', revokeAllBrowsers: true });
  expect(prepared.status).toBe(200);
  const { receipt } = await prepared.json();

  const refusedCommit = await call({ action: 'commit', receipt });
  expect(refusedCommit.status).toBe(409);
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();
  // The refused end-all rotated nothing, so it gives its reservation back: a later sign-in on
  // this browser can claim the row instead of answering 503 until the reservation expires.
  expect(authority).toMatchObject({
    reservation_hash: null,
    reservation_action: null,
    reservation_rotated: false,
    reservation_expires_at: null,
  });
});

test('a failed reservation release on a refused end-all answers retry instead of throwing', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({ user: null } as never);
  jest.mocked(releaseBrowserAuthority).mockRejectedValue(new Error('synthetic database fault'));
  const commit = await prepare();

  const response = await call(commit);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ status: 'retry' });
  expect(releaseBrowserAuthority).toHaveBeenCalledTimes(1);
  expect(revokeWebSessions).not.toHaveBeenCalled();
  expect(retireBrowserAuthority).not.toHaveBeenCalled();
});
