jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  readFeatureFlagValue: jest.fn(),
  readFeatureFlagPayload: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: jest.fn(),
  readBrowserSession: jest.fn(),
}));

import {
  readFeatureFlagPayload,
  readFeatureFlagValue,
} from '@kilocode/web-shared/lib/posthog-feature-flags';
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
import type { User } from '@kilocode/db/schema';
import {
  BROWSER_SIGN_IN_FLAG,
  accountIsInternalTester,
  parseAllowUserIds,
  readBrowserSignInStage,
  signInCohort,
  startIsAdmitted,
  utsBrowserSessionServesAccount,
  utsCallbackMayPublish,
  utsPublicationAdmitsAccount,
  utsSignInEntry,
  utsStartLiveness,
} from './browser-signin-ramp';

const flagValue = jest.mocked(readFeatureFlagValue);
const flagPayload = jest.mocked(readFeatureFlagPayload);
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
  jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  flagValue.mockReset();
  flagPayload.mockReset();
  flagPayload.mockResolvedValue(undefined);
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

const user = (
  overrides: Partial<Pick<User, 'id' | 'google_user_email'>>
): Pick<User, 'id' | 'google_user_email'> => ({
  id: 'user-1',
  google_user_email: 'person@example.com',
  ...overrides,
});

describe('readBrowserSignInStage', () => {
  test('is off, without reading PostHog, where the deployment cannot serve UTS', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'off';
    expect(await readBrowserSignInStage()).toEqual({ kind: 'off' });
    expect(flagValue).not.toHaveBeenCalled();
  });

  test('local development is the internal stage', async () => {
    jest.replaceProperty(process.env, 'NODE_ENV', 'development');
    expect(await readBrowserSignInStage()).toEqual({ kind: 'internal' });
    expect(flagValue).not.toHaveBeenCalled();
  });

  test.each([
    ['off', { kind: 'off' }],
    ['internal', { kind: 'internal' }],
    ['10', { kind: 'percent', percent: 10 }],
    ['90', { kind: 'percent', percent: 90 }],
    ['100', { kind: 'complete' }],
    ['0', { kind: 'off' }],
  ])('maps the flag variant %s', async (variant, expected) => {
    flagValue.mockResolvedValue(variant);
    expect(await readBrowserSignInStage()).toEqual(expected);
  });

  test('an absent flag and a failed read both fail toward the old sign-in', async () => {
    flagValue.mockResolvedValue(undefined);
    expect(await readBrowserSignInStage()).toEqual({ kind: 'off' });
  });

  test.each([true, 'true', 'half', '10.5', '101', '-1'])(
    'a value that is not a stage is invalid: %p',
    async value => {
      flagValue.mockResolvedValue(value);
      expect(await readBrowserSignInStage()).toEqual({ kind: 'invalid' });
    }
  );

  test('reads the one ramp flag', async () => {
    flagValue.mockResolvedValue('internal');
    await readBrowserSignInStage();
    expect(flagValue).toHaveBeenCalledWith(BROWSER_SIGN_IN_FLAG);
  });
});

describe('signInCohort', () => {
  const bucket = (value: number) => `kilo-signin-bucket=${value}`;

  test('a percent stage admits a bucket below it and refuses one at or above it', () => {
    expect(
      signInCohort(
        { kind: 'percent', percent: 10 },
        { cookieHeader: bucket(9), optIn: false },
        false
      )
    ).toEqual({ kind: 'in', reason: 'cohort' });
    expect(
      signInCohort(
        { kind: 'percent', percent: 10 },
        { cookieHeader: bucket(10), optIn: false },
        false
      )
    ).toEqual({ kind: 'out', reason: 'out-of-cohort' });
  });

  test('a browser with no bucket is out, never in', () => {
    expect(
      signInCohort({ kind: 'percent', percent: 50 }, { cookieHeader: null, optIn: false }, false)
    ).toEqual({ kind: 'out', reason: 'no-bucket' });
    expect(
      signInCohort(
        { kind: 'percent', percent: 50 },
        { cookieHeader: 'kilo-signin-bucket=abc', optIn: false },
        false
      )
    ).toEqual({ kind: 'out', reason: 'no-bucket' });
  });

  test('the proxy bucket header decides the first render', () => {
    expect(
      signInCohort(
        { kind: 'percent', percent: 10 },
        { cookieHeader: null, bucketHeader: '3', optIn: false },
        false
      )
    ).toEqual({ kind: 'in', reason: 'cohort' });
  });

  test('complete admits every browser and ignores the bucket', () => {
    expect(signInCohort({ kind: 'complete' }, { cookieHeader: null, optIn: false }, false)).toEqual(
      { kind: 'in', reason: 'complete' }
    );
  });

  test('internal admits only the opt-in entry', () => {
    expect(signInCohort({ kind: 'internal' }, { cookieHeader: null, optIn: true }, false)).toEqual({
      kind: 'in',
      reason: 'internal',
    });
    expect(signInCohort({ kind: 'internal' }, { cookieHeader: null, optIn: false }, false)).toEqual(
      { kind: 'out', reason: 'ramp-off' }
    );
  });

  test('a verified UTS browser outranks every stage, including off', () => {
    for (const stage of [
      { kind: 'off' } as const,
      { kind: 'internal' } as const,
      { kind: 'percent', percent: 0 } as const,
      { kind: 'invalid' } as const,
    ]) {
      expect(signInCohort(stage, { cookieHeader: null, optIn: false }, true)).toEqual({
        kind: 'in',
        reason: 'uts-cookie',
      });
    }
  });

  test('an invalid stage is undecided', () => {
    expect(signInCohort({ kind: 'invalid' }, { cookieHeader: null, optIn: false }, false)).toEqual({
      kind: 'undecided',
      reason: 'ramp-invalid',
    });
  });
});

describe('utsSignInEntry', () => {
  test('keeps an out-of-cohort browser on NextAuth and an in-cohort one on UTS', async () => {
    flagValue.mockResolvedValue('10');
    expect(await utsSignInEntry('kilo-signin-bucket=50', false)).toEqual({
      surface: 'nextauth',
    });
    expect(await utsSignInEntry('kilo-signin-bucket=5', false)).toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: false,
    });
  });

  test('marks the stage-0 opt-in as the internal entry', async () => {
    flagValue.mockResolvedValue('internal');
    expect(await utsSignInEntry(null, true)).toEqual({
      surface: 'uts',
      internal: true,
      alreadySignedIn: false,
    });
    expect(await utsSignInEntry(null, false)).toEqual({ surface: 'nextauth' });
  });
});

describe('internal testers', () => {
  test('an exact kilocode.ai primary address or an allow-listed id is internal', () => {
    const allow = parseAllowUserIds({ allowUserIds: ['user-2'] });
    expect(accountIsInternalTester(user({ google_user_email: 'someone@kilocode.ai' }), allow)).toBe(
      true
    );
    expect(accountIsInternalTester(user({ id: 'user-2' }), allow)).toBe(true);
    expect(accountIsInternalTester(user({}), allow)).toBe(false);
  });

  test('subdomains and lookalikes do not match the exact domain', () => {
    const allow = parseAllowUserIds(undefined);
    for (const email of [
      'someone@KILOCODE.ai',
      'someone@sub.kilocode.ai',
      'someone@kilocode.ai.evil.com',
      'someone@notkilocode.ai',
      'someone@kilocode.ai.',
      'kilocode.ai',
    ]) {
      expect(accountIsInternalTester(user({ google_user_email: email }), allow)).toBe(
        email === 'someone@KILOCODE.ai'
      );
    }
  });

  test('a malformed allow-list is empty, never thrown', () => {
    expect(parseAllowUserIds('nope').size).toBe(0);
    expect(parseAllowUserIds({ allowUserIds: 'nope' }).size).toBe(0);
    expect(parseAllowUserIds({ allowUserIds: [1, null, 'ok', ''] })).toEqual(new Set(['ok']));
  });
});

describe('utsBrowserSessionServesAccount', () => {
  const INTERNAL = { kind: 'internal' } as const;

  test('at stage internal, a domain tester is admitted even when the payload fails', async () => {
    flagPayload.mockResolvedValue(undefined);
    expect(
      await utsBrowserSessionServesAccount(
        INTERNAL,
        user({ google_user_email: 'someone@kilocode.ai' })
      )
    ).toBe(true);
  });

  test('at stage internal, an allow-listed account is admitted', async () => {
    flagPayload.mockResolvedValue({ allowUserIds: ['user-1'] });
    expect(await utsBrowserSessionServesAccount(INTERNAL, user({}))).toBe(true);
  });

  test('at stage internal, a non-internal account is refused', async () => {
    expect(await utsBrowserSessionServesAccount(INTERNAL, user({}))).toBe(false);
    expect(await utsBrowserSessionServesAccount(INTERNAL, null)).toBe(false);
  });

  test('every other stage admits the account without reading the allow-list', async () => {
    for (const stage of [
      { kind: 'off' } as const,
      { kind: 'percent', percent: 10 } as const,
      { kind: 'complete' } as const,
      { kind: 'invalid' } as const,
    ]) {
      flagPayload.mockClear();
      expect(await utsBrowserSessionServesAccount(stage, user({}))).toBe(true);
      expect(flagPayload).not.toHaveBeenCalled();
    }
  });
});

describe('utsPublicationAdmitsAccount', () => {
  const internalUser = user({ google_user_email: 'someone@kilocode.ai' });

  test('off and an invalid stage publish no new UTS session, even for an internal tester', async () => {
    for (const stage of [{ kind: 'off' } as const, { kind: 'invalid' } as const]) {
      expect(await utsPublicationAdmitsAccount(stage, internalUser)).toBe(false);
      expect(await utsPublicationAdmitsAccount(stage, null)).toBe(false);
    }
  });

  test('internal publishes only for an internal tester', async () => {
    const stage = { kind: 'internal' } as const;
    expect(await utsPublicationAdmitsAccount(stage, internalUser)).toBe(true);
    flagPayload.mockResolvedValue({ allowUserIds: ['user-1'] });
    expect(await utsPublicationAdmitsAccount(stage, user({}))).toBe(true);
    flagPayload.mockResolvedValue(undefined);
    expect(await utsPublicationAdmitsAccount(stage, user({}))).toBe(false);
    expect(await utsPublicationAdmitsAccount(stage, null)).toBe(false);
  });

  test('percentage stages and complete publish for the account UTS authenticated', async () => {
    for (const stage of [
      { kind: 'percent', percent: 10 } as const,
      { kind: 'complete' } as const,
    ]) {
      expect(await utsPublicationAdmitsAccount(stage, user({}))).toBe(true);
    }
  });
});

describe('utsCallbackMayPublish', () => {
  const internalUser = user({ google_user_email: 'someone@kilocode.ai' });

  test('every non-internal stage publishes a started flow', async () => {
    for (const stage of [
      { kind: 'off' } as const,
      { kind: 'invalid' } as const,
      { kind: 'percent', percent: 10 } as const,
      { kind: 'complete' } as const,
    ]) {
      expect(await utsCallbackMayPublish(stage, null)).toBe(true);
      expect(await utsCallbackMayPublish(stage, internalUser)).toBe(true);
    }
  });

  test('internal publishes only for the internal tester', async () => {
    expect(await utsCallbackMayPublish({ kind: 'internal' }, internalUser)).toBe(true);
    flagPayload.mockResolvedValue(undefined);
    expect(await utsCallbackMayPublish({ kind: 'internal' }, user({}))).toBe(false);
    flagPayload.mockResolvedValue({ allowUserIds: ['user-1'] });
    expect(await utsCallbackMayPublish({ kind: 'internal' }, user({}))).toBe(true);
    expect(await utsCallbackMayPublish({ kind: 'internal' }, null)).toBe(false);
  });
});

describe('startIsAdmitted', () => {
  const scoped =
    'kilo-web-binding-4f0e0d0c-0000-4000-8000-000000000000=binding; ' +
    'kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential';
  const bareSession = 'a=b; kilo-web-session=credential; c=d';

  test('at off/invalid a UTS-bound browser admits; a legacy marker does not', async () => {
    for (const stage of [{ kind: 'off' } as const, { kind: 'invalid' } as const]) {
      readAuthority.mockResolvedValue(authority('uts'));
      await expect(startIsAdmitted(stage, { cookieHeader: scoped, optIn: false })).resolves.toBe(
        true
      );
      readAuthority.mockResolvedValue(authority('nextauth'));
      await expect(startIsAdmitted(stage, { cookieHeader: scoped, optIn: false })).resolves.toBe(
        false
      );
      await expect(
        startIsAdmitted(stage, { cookieHeader: bareSession, optIn: false })
      ).resolves.toBe(true);
      await expect(startIsAdmitted(stage, { cookieHeader: null, optIn: true })).resolves.toBe(
        false
      );
    }
  });

  test('at internal, the opt-in or any UTS-bound browser admits', async () => {
    const stage = { kind: 'internal' } as const;
    readAuthority.mockResolvedValue(authority('nextauth'));
    await expect(startIsAdmitted(stage, { cookieHeader: scoped, optIn: false })).resolves.toBe(
      false
    );
    await expect(startIsAdmitted(stage, { cookieHeader: scoped, optIn: true })).resolves.toBe(true);
    await expect(startIsAdmitted(stage, { cookieHeader: null, optIn: true })).resolves.toBe(true);
    readAuthority.mockResolvedValue(authority('uts'));
    await expect(startIsAdmitted(stage, { cookieHeader: scoped, optIn: false })).resolves.toBe(
      true
    );
    await expect(startIsAdmitted(stage, { cookieHeader: bareSession, optIn: false })).resolves.toBe(
      true
    );
  });

  test('at a percentage stage, the cohort or a UTS-bound browser admits, nothing else', async () => {
    const stage = { kind: 'percent', percent: 10 } as const;
    await expect(
      startIsAdmitted(stage, { cookieHeader: 'kilo-signin-bucket=5', optIn: false })
    ).resolves.toBe(true);
    readAuthority.mockResolvedValue(authority('nextauth'));
    await expect(
      startIsAdmitted(stage, { cookieHeader: `${scoped}; kilo-signin-bucket=50`, optIn: false })
    ).resolves.toBe(false);
    readAuthority.mockResolvedValue(authority('uts'));
    await expect(
      startIsAdmitted(stage, { cookieHeader: `${scoped}; kilo-signin-bucket=50`, optIn: false })
    ).resolves.toBe(true);
  });

  test('an unavailable authority read never admits a scoped marker', async () => {
    readAuthority.mockResolvedValue({ kind: 'unavailable' });
    await expect(
      startIsAdmitted({ kind: 'off' }, { cookieHeader: scoped, optIn: false })
    ).resolves.toBe(false);
  });
});

describe('utsSignInEntry verified family', () => {
  const scoped =
    'kilo-web-binding-4f0e0d0c-0000-4000-8000-000000000000=binding; ' +
    'kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential';

  test('a legacy NextAuth scoped browser stays on NextAuth at off and uses the opt-in at internal', async () => {
    readAuthority.mockResolvedValue(authority('nextauth'));
    flagValue.mockResolvedValue('off');
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({ surface: 'nextauth' });
    await expect(utsSignInEntry(scoped, true)).resolves.toEqual({ surface: 'nextauth' });
    flagValue.mockResolvedValue('internal');
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({ surface: 'nextauth' });
    await expect(utsSignInEntry(scoped, true)).resolves.toEqual({
      surface: 'uts',
      internal: true,
      alreadySignedIn: false,
    });
  });

  test('a scoped UTS browser is already signed in at off and at internal without the opt-in', async () => {
    readAuthority.mockResolvedValue(authority('uts'));
    flagValue.mockResolvedValue('off');
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: true,
    });
    flagValue.mockResolvedValue('internal');
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: true,
    });
    await expect(utsSignInEntry(scoped, true)).resolves.toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: false,
    });
    flagValue.mockResolvedValue('100');
    await expect(utsSignInEntry(scoped, false)).resolves.toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: true,
    });
    flagValue.mockResolvedValue('10');
    await expect(utsSignInEntry(scoped, false, '5')).resolves.toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: true,
    });
  });
});

describe('utsStartLiveness', () => {
  const scoped =
    'kilo-web-binding-4f0e0d0c-0000-4000-8000-000000000000=binding; ' +
    'kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential';

  test('a scoped UTS authority reads live, dead or unavailable', async () => {
    readAuthority.mockResolvedValue(authority('uts'));
    readSession.mockResolvedValue({ status: 'active' } as BrowserSessionRead);
    await expect(utsStartLiveness(scoped)).resolves.toBe('live');
    readSession.mockResolvedValue({
      status: 'ended',
      wellFormedHandle: true,
    } as BrowserSessionRead);
    await expect(utsStartLiveness(scoped)).resolves.toBe('start');
    readSession.mockResolvedValue({
      status: 'unavailable',
      reason: 'retryable',
      retryAfterSeconds: null,
    } as BrowserSessionRead);
    await expect(utsStartLiveness(scoped)).resolves.toBe('unavailable');
  });

  test('a missing credential starts a fresh sign-in', async () => {
    readAuthority.mockResolvedValue({
      kind: 'missing_credential',
      authority: { family: 'uts' },
    } as unknown as BrowserAuthorityRead);
    await expect(utsStartLiveness(scoped)).resolves.toBe('start');
  });

  test('an expired authority starts its recovery', async () => {
    readAuthority.mockResolvedValue({
      kind: 'recoverable',
      authority: { family: 'uts' },
      retirement: 'expired',
    } as unknown as BrowserAuthorityRead);
    await expect(utsStartLiveness(scoped)).resolves.toBe('start');
  });

  test('a legacy NextAuth family or no cookie starts normally', async () => {
    readAuthority.mockResolvedValue(authority('nextauth'));
    await expect(utsStartLiveness(scoped)).resolves.toBe('start');
    await expect(utsStartLiveness(null)).resolves.toBe('start');
  });
});

describe('a bare session cookie needs a real UTS handle', () => {
  const dummy = 'kilo-web-session=not-a-real-handle';
  const scoped =
    'kilo-web-binding-4f0e0d0c-0000-4000-8000-000000000000=binding; ' +
    'kilo-web-authority-0f0e0d0c-0000-4000-8000-000000000000=credential';

  test('a dummy cookie resolves to nothing and is unbound at off', async () => {
    readSession.mockResolvedValue({ status: 'absent' } as BrowserSessionRead);
    flagValue.mockResolvedValue('off');
    await expect(utsSignInEntry(dummy, false)).resolves.toEqual({ surface: 'nextauth' });
    await expect(
      startIsAdmitted({ kind: 'off' }, { cookieHeader: dummy, optIn: false })
    ).resolves.toBe(false);
    await expect(utsStartLiveness(dummy)).resolves.toBe('start');
  });

  test('an ended but well-formed handle is still bound', async () => {
    readSession.mockResolvedValue({
      status: 'ended',
      wellFormedHandle: true,
    } as BrowserSessionRead);
    flagValue.mockResolvedValue('off');
    await expect(utsSignInEntry(dummy, false)).resolves.toEqual({
      surface: 'uts',
      internal: false,
      alreadySignedIn: true,
    });
    await expect(
      startIsAdmitted({ kind: 'off' }, { cookieHeader: dummy, optIn: false })
    ).resolves.toBe(true);
  });

  test('a malformed or unavailable read is unbound', async () => {
    readSession.mockResolvedValue({
      status: 'ended',
      wellFormedHandle: false,
    } as BrowserSessionRead);
    await expect(
      startIsAdmitted({ kind: 'off' }, { cookieHeader: dummy, optIn: false })
    ).resolves.toBe(false);
    readSession.mockResolvedValue({
      status: 'unavailable',
      reason: 'retryable',
      retryAfterSeconds: null,
    } as BrowserSessionRead);
    await expect(
      startIsAdmitted({ kind: 'off' }, { cookieHeader: dummy, optIn: false })
    ).resolves.toBe(false);
  });

  test('a scoped family still binds independently of the bare read', async () => {
    readSession.mockResolvedValue({ status: 'absent' } as BrowserSessionRead);
    readAuthority.mockResolvedValue(authority('uts'));
    await expect(
      startIsAdmitted({ kind: 'off' }, { cookieHeader: scoped, optIn: false })
    ).resolves.toBe(true);
  });
});
