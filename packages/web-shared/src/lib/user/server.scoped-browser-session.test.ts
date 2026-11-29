import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import type {
  BrowserAuthority,
  BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

// SWC does not hoist `jest.mock` in this module, so the factories are registered explicitly with
// `jest.doMock` before the deferred import; each factory only reads its mock when the subject
// calls it, so module evaluation order cannot leave the real implementation in place.
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockGetServerSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadBrowserAuthority =
  jest.fn<(cookieHeader: string | null, secure: boolean) => Promise<BrowserAuthorityRead>>();

jest.doMock('next-auth', () => ({
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.doMock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.doMock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  ),
  readBrowserAuthority: (cookieHeader: string | null, secure: boolean) =>
    mockReadBrowserAuthority(cookieHeader, secure),
}));

// A static `import './server'` would evaluate the subject before these doMock factories are
// registered under SWC, so the subject loads after them; the dynamic import substitutes for the
// hoisting that `jest.mock` would have provided.
let server: typeof import('./server');

beforeAll(async () => {
  server = await import('./server');
});

/** A stored credential digest, as the authority row carries for a browser that may still present one. */
const CREDENTIAL_DIGEST = '6a3f1c2d9b7e4058a1d6c3e9f2b0478c5d1e8a3b6c9f2d5e8a1b4c7d0e3f6a9b';
const row = (): BrowserAuthority => ({
  binding_hash: 'synthetic',
  generation: '6f1d2c3b-4a59-4e8f-9b07-1c2d3e4f5a6b',
  state: 'live',
  family: 'uts',
  credential_hash: CREDENTIAL_DIGEST,
  user_id: 'synthetic-user',
  expires_at: '2026-12-31T00:00:00.000Z',
  binding_expires_at: '2026-12-31T00:00:00.000Z',
  reservation_hash: null,
  reservation_action: null,
  reservation_rotated: false,
  reservation_expires_at: null,
  last_end_hash: null,
});
/** A live row whose browser presents no credential for its generation. */
const liveMissingCredential: BrowserAuthority = { ...row(), state: 'live' };
/** The identity-free row an explicit end leaves behind. */
const endedIdentityFree: BrowserAuthority = {
  ...row(),
  state: 'ended',
  family: null,
  credential_hash: null,
  user_id: null,
};
const authorityFor = {
  missing_credential: liveMissingCredential,
  ended: endedIdentityFree,
} as const;

const legacy = 'next-auth.session-token=older-unscoped';
const bindingOnly = `kilo-web-binding-synthetic=fixture; ${legacy}`;

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_SESSIONS: 'off',
    KILO_BROWSER_SESSIONS: undefined,
  });
});
afterEach(() => {
  jest.restoreAllMocks();
});

test.each(['missing_credential', 'ended'] as const)(
  'an established %s binding excludes an older unscoped session even switch-off',
  async kind => {
    mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
    mockReadBrowserAuthority.mockResolvedValue({ kind, authority: authorityFor[kind] });
    expect(await server.getUserFromSession()).toBeNull();
    expect(await server.getBrowserSessionState()).toEqual({ status: 'signed_out' });
    expect(mockGetServerSession).not.toHaveBeenCalled();
  }
);

test('an unknown binding fails closed and gives an unavailable status without legacy hydration', async () => {
  mockHeaders.mockResolvedValue(new Headers({ cookie: bindingOnly }));
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });
  expect(await server.getUserFromSession()).toBeNull();
  expect(await server.getBrowserSessionState()).toEqual({
    status: 'unavailable',
    retryAfterSeconds: null,
  });
  expect(mockGetServerSession).not.toHaveBeenCalled();
});

test('a never-established untagged browser keeps the flag-off legacy read', async () => {
  mockHeaders.mockResolvedValue(new Headers({ cookie: legacy }));
  mockGetServerSession.mockResolvedValue({ kiloUserId: 'legacy-fixture' });
  expect(await server.getUserFromSession()).toEqual({ id: 'legacy-fixture' });
  expect(mockReadBrowserAuthority).not.toHaveBeenCalled();
});
