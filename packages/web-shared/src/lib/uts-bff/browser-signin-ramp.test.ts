jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  readFeatureFlagValue: jest.fn(),
  readFeatureFlagPayload: jest.fn(),
}));

import {
  readFeatureFlagPayload,
  readFeatureFlagValue,
} from '@kilocode/web-shared/lib/posthog-feature-flags';
import type { User } from '@kilocode/db/schema';
import {
  BROWSER_SIGN_IN_FLAG,
  accountIsInternalTester,
  parseAllowUserIds,
  readBrowserSignInStage,
  signInCohort,
  stageRequiresInternalAccount,
  utsBrowserSessionServesAccount,
  utsSignInEntry,
} from './browser-signin-ramp';

const flagValue = jest.mocked(readFeatureFlagValue);
const flagPayload = jest.mocked(readFeatureFlagPayload);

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
  overrides: Partial<Pick<User, 'id' | 'google_user_email' | 'email_domain'>>
): Pick<User, 'id' | 'google_user_email' | 'email_domain'> => ({
  id: 'user-1',
  google_user_email: 'person@example.com',
  email_domain: null,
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
      signInCohort({ kind: 'percent', percent: 10 }, { cookieHeader: bucket(9), optIn: false })
    ).toEqual({ kind: 'in', reason: 'cohort' });
    expect(
      signInCohort({ kind: 'percent', percent: 10 }, { cookieHeader: bucket(10), optIn: false })
    ).toEqual({ kind: 'out', reason: 'out-of-cohort' });
  });

  test('a browser with no bucket is out, never in', () => {
    expect(
      signInCohort({ kind: 'percent', percent: 50 }, { cookieHeader: null, optIn: false })
    ).toEqual({ kind: 'out', reason: 'no-bucket' });
    expect(
      signInCohort(
        { kind: 'percent', percent: 50 },
        { cookieHeader: 'kilo-signin-bucket=abc', optIn: false }
      )
    ).toEqual({ kind: 'out', reason: 'no-bucket' });
  });

  test('the proxy bucket header decides the first render', () => {
    expect(
      signInCohort(
        { kind: 'percent', percent: 10 },
        { cookieHeader: null, bucketHeader: '3', optIn: false }
      )
    ).toEqual({ kind: 'in', reason: 'cohort' });
  });

  test('complete admits every browser and ignores the bucket', () => {
    expect(signInCohort({ kind: 'complete' }, { cookieHeader: null, optIn: false })).toEqual({
      kind: 'in',
      reason: 'complete',
    });
  });

  test('internal admits only the opt-in entry', () => {
    expect(signInCohort({ kind: 'internal' }, { cookieHeader: null, optIn: true })).toEqual({
      kind: 'in',
      reason: 'internal',
    });
    expect(signInCohort({ kind: 'internal' }, { cookieHeader: null, optIn: false })).toEqual({
      kind: 'out',
      reason: 'ramp-off',
    });
  });

  test('a UTS cookie outranks every stage, including off', () => {
    const cookie = 'a=b; kilo-web-session=handle; c=d';
    for (const stage of [
      { kind: 'off' } as const,
      { kind: 'internal' } as const,
      { kind: 'percent', percent: 0 } as const,
      { kind: 'invalid' } as const,
    ]) {
      expect(signInCohort(stage, { cookieHeader: cookie, optIn: false })).toEqual({
        kind: 'in',
        reason: 'uts-cookie',
      });
    }
  });

  test('an invalid stage is undecided', () => {
    expect(signInCohort({ kind: 'invalid' }, { cookieHeader: null, optIn: false })).toEqual({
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
    });
  });

  test('marks the stage-0 opt-in as the internal entry', async () => {
    flagValue.mockResolvedValue('internal');
    expect(await utsSignInEntry(null, true)).toEqual({ surface: 'uts', internal: true });
    expect(await utsSignInEntry(null, false)).toEqual({ surface: 'nextauth' });
  });
});

describe('internal testers', () => {
  test('a kilocode.ai primary domain or an allow-listed id is internal', () => {
    const allow = parseAllowUserIds({ allowUserIds: ['user-2'] });
    expect(accountIsInternalTester(user({ email_domain: 'kilocode.ai' }), allow)).toBe(true);
    expect(accountIsInternalTester(user({ id: 'user-2' }), allow)).toBe(true);
    expect(accountIsInternalTester(user({}), allow)).toBe(false);
  });

  test('a null email_domain falls back to the primary address', () => {
    const allow = parseAllowUserIds(undefined);
    expect(accountIsInternalTester(user({ google_user_email: 'someone@KILOCODE.ai' }), allow)).toBe(
      true
    );
    expect(accountIsInternalTester(user({ google_user_email: 'someone@example.com' }), allow)).toBe(
      false
    );
  });

  test('a malformed allow-list is empty, never thrown', () => {
    expect(parseAllowUserIds('nope').size).toBe(0);
    expect(parseAllowUserIds({ allowUserIds: 'nope' }).size).toBe(0);
    expect(parseAllowUserIds({ allowUserIds: [1, null, 'ok', ''] })).toEqual(new Set(['ok']));
  });
});

describe('utsBrowserSessionServesAccount', () => {
  test('at stage internal, a domain tester is admitted even when the payload fails', async () => {
    flagValue.mockResolvedValue('internal');
    flagPayload.mockResolvedValue(undefined);
    expect(await utsBrowserSessionServesAccount(user({ email_domain: 'kilocode.ai' }))).toBe(true);
  });

  test('at stage internal, an allow-listed account is admitted', async () => {
    flagValue.mockResolvedValue('internal');
    flagPayload.mockResolvedValue({ allowUserIds: ['user-1'] });
    expect(await utsBrowserSessionServesAccount(user({}))).toBe(true);
  });

  test('at stage internal, a non-internal account is refused', async () => {
    flagValue.mockResolvedValue('internal');
    expect(await utsBrowserSessionServesAccount(user({}))).toBe(false);
    expect(await utsBrowserSessionServesAccount(null)).toBe(false);
  });

  test('every other stage admits the account without reading the allow-list', async () => {
    for (const variant of ['off', '10', '100', true]) {
      flagValue.mockResolvedValue(variant);
      flagPayload.mockClear();
      expect(await utsBrowserSessionServesAccount(user({}))).toBe(true);
      expect(flagPayload).not.toHaveBeenCalled();
    }
  });

  test('the callback probe matches the stage', async () => {
    flagValue.mockResolvedValue('internal');
    await expect(stageRequiresInternalAccount()).resolves.toBe(true);
    flagValue.mockResolvedValue('10');
    await expect(stageRequiresInternalAccount()).resolves.toBe(false);
  });
});
