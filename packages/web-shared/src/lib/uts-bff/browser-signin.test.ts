jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: jest.fn(),
  readBrowserSession: jest.fn(),
}));

import {
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionSetup,
  readBrowserSession,
  type BrowserSessionRead,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { hasVerifiedUtsBrowser, servesUtsBrowserSignIn, utsSignInEntry } from './browser-signin';

const readAuthority = jest.mocked(readBrowserAuthority);
const setup = jest.mocked(browserSessionSetup);
const readSession = jest.mocked(readBrowserSession);

function authority(family: 'uts' | 'nextauth'): BrowserAuthorityRead {
  // A test seam: the production read returns the full stored row.
  return {
    kind: 'current',
    authority: { family },
    credential: 'credential',
  } as BrowserAuthorityRead;
}

const saved = {
  UTS_BROWSER_SESSIONS: process.env.UTS_BROWSER_SESSIONS,
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeEach(() => {
  saved.UTS_BROWSER_SESSIONS = process.env.UTS_BROWSER_SESSIONS;
  saved.VERCEL = process.env.VERCEL;
  saved.VERCEL_ENV = process.env.VERCEL_ENV;
  saved.VERCEL_TARGET_ENV = process.env.VERCEL_TARGET_ENV;
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
  readAuthority.mockReset();
  readAuthority.mockResolvedValue({ kind: 'unbound' });
  setup.mockReset();
  setup.mockReturnValue({ cookies: { session: 'kilo-web-session' } } as BrowserSessionSetup);
  readSession.mockReset();
  readSession.mockResolvedValue({ status: 'active' } as BrowserSessionRead);
});

afterEach(() => {
  if (saved.UTS_BROWSER_SESSIONS === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = saved.UTS_BROWSER_SESSIONS;
  if (saved.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (saved.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = saved.VERCEL_ENV;
  if (saved.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = saved.VERCEL_TARGET_ENV;
  jest.restoreAllMocks();
});

describe('servesUtsBrowserSignIn', () => {
  test('is on only where UTS_BROWSER_SESSIONS selects a serving deployment', () => {
    expect(servesUtsBrowserSignIn()).toBe(true);
    process.env.UTS_BROWSER_SESSIONS = 'off';
    expect(servesUtsBrowserSignIn()).toBe(false);
    process.env.UTS_BROWSER_SESSIONS = 'true';
    expect(servesUtsBrowserSignIn()).toBe(false);
    process.env.UTS_BROWSER_SESSIONS = 'on';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    expect(servesUtsBrowserSignIn()).toBe(false);
  });
});

describe('utsSignInEntry', () => {
  const scoped =
    'kilo-web-binding-4f0e0d0c-0000-4000-8000-000000000000=binding; ' +
    'kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential';

  test('keeps the NextAuth form where the deployment does not serve UTS, without a session read', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'off';
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({ surface: 'nextauth' });
    expect(readAuthority).not.toHaveBeenCalled();
    expect(readSession).not.toHaveBeenCalled();
  });

  test('serves the UTS entry to an unbound browser', async () => {
    await expect(utsSignInEntry(null, false)).resolves.toEqual({
      surface: 'uts',
      alreadySignedIn: false,
    });
  });

  test('marks a verified UTS browser as already signed in unless it opted into a reauth', async () => {
    readAuthority.mockResolvedValue(authority('uts'));
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({
      surface: 'uts',
      alreadySignedIn: true,
    });
    await expect(utsSignInEntry(scoped, true)).resolves.toEqual({
      surface: 'uts',
      alreadySignedIn: false,
    });
  });

  test('a legacy NextAuth scoped browser is served the UTS entry but not as signed in', async () => {
    readAuthority.mockResolvedValue(authority('nextauth'));
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({
      surface: 'uts',
      alreadySignedIn: false,
    });
  });

  test('a UTS binding whose credential cookie was lost is still signed in', async () => {
    readAuthority.mockResolvedValue({
      kind: 'missing_credential',
      authority: { family: 'uts' },
    } as unknown as BrowserAuthorityRead);
    await expect(utsSignInEntry('kilo-web-binding-x=binding', false)).resolves.toEqual({
      surface: 'uts',
      alreadySignedIn: true,
    });
  });
});

describe('hasVerifiedUtsBrowser', () => {
  test('a bare session cookie needs a real UTS handle', async () => {
    readSession.mockResolvedValue({ status: 'absent' } as BrowserSessionRead);
    await expect(hasVerifiedUtsBrowser('kilo-web-session=handle')).resolves.toBe(false);
    readSession.mockResolvedValue({ status: 'active' } as BrowserSessionRead);
    await expect(hasVerifiedUtsBrowser('kilo-web-session=handle')).resolves.toBe(true);
  });

  test('an unavailable authority read is never UTS', async () => {
    readAuthority.mockResolvedValue({ kind: 'unavailable' });
    await expect(
      hasVerifiedUtsBrowser(
        'kilo-web-binding-4f0e0d0c-0000-4000-8000-000000000000=binding; ' +
          'kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential'
      )
    ).resolves.toBe(false);
  });
});
