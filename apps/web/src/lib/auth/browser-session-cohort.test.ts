import { createHash } from 'node:crypto';
import {
  assignBrowserSessionCohort,
  clearBrowserCohortSubjectBinding,
  evaluateBrowserSessionCohort,
  browserCohortAttemptId,
  browserCohortBucket,
  browserCohortCookieName,
  browserCohortLaunchCookieName,
  browserCohortSubjectCookieName,
  browserSessionCohortStage,
  clearedBrowserCohortSubject,
  cohortSubjectCookie,
  mintBrowserCohortLaunch,
  readBrowserCohortId,
  readBrowserCohortLaunch,
  readBrowserCohortSubject,
  readBrowserCohortSubjectBinding,
  storeBrowserCohortSubjectBinding,
} from './browser-session-cohort';

const redisStore = new Map<string, string>();
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({
    set: async (key: string, value: string) => {
      redisStore.set(key, value);
      return 'OK';
    },
    get: async (key: string) => redisStore.get(key) ?? null,
    del: async (key: string) => (redisStore.delete(key) ? 1 : 0),
  }),
}));

const SECRET = 'synthetic-cohort-secret';
const SECURE = true;
const cookieName = browserCohortCookieName(SECURE);
const STATE = 's'.repeat(43);
const SUBJECT = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';

function stage(value?: string) {
  return browserSessionCohortStage({
    UTS_BROWSER_SESSIONS: 'on',
    ...(value === undefined ? {} : { UTS_BROWSER_SESSION_COHORT: value }),
  });
}

function idInBucket(canary: boolean): string {
  for (let counter = 0; ; counter += 1) {
    const id = createHash('sha256').update(`browser-${counter}`).digest('base64url');
    if (browserCohortBucket(id) < 10 === canary) return id;
  }
}

function cookie(name: string, value: string) {
  return `${name}=${value}`;
}

function assign(stageValue: string, cookieHeader: string | null, staff = false, holder = false) {
  return assignBrowserSessionCohort({
    stage: stage(stageValue),
    secure: SECURE,
    cookieHeader,
    secret: SECRET,
    staff,
    holder,
  });
}

test('a stage needs both switches and only accepts the three rollout values', () => {
  expect(browserSessionCohortStage({ UTS_BROWSER_SESSION_COHORT: 'all' })).toBe('off');
  expect(stage()).toBe('off');
  expect(stage('off')).toBe('off');
  expect(stage('canary-50')).toBe('off');
  expect(stage('staff')).toBe('staff');
  expect(stage('canary')).toBe('canary');
  expect(stage('all')).toBe('all');
  expect(browserSessionCohortStage({ UTS_BROWSER_SESSIONS: 'on', VERCEL_ENV: 'preview' })).toBe(
    'off'
  );
});

test('the bucket is stable, bounded and differs across browsers', () => {
  const first = idInBucket(true);
  expect(browserCohortBucket(first)).toBe(browserCohortBucket(first));
  expect(browserCohortBucket(first)).toBeLessThan(10);
  expect(browserCohortBucket(idInBucket(false))).toBeGreaterThanOrEqual(10);
});

test('an assignment is a signed id and a forged or edited value is refused', () => {
  const assigned = assign('all', null);
  expect(assigned.setCookie).toContain(cookieName);
  const value = assigned.setCookie?.split(';')[0]?.split('=')[1] ?? '';
  expect(readBrowserCohortId(cookie(cookieName, value), SECURE, SECRET)).toBe(assigned.id);
  expect(readBrowserCohortId(cookie(cookieName, value), SECURE, 'another-secret')).toBeNull();
  const [, mac] = value.split('.');
  expect(
    readBrowserCohortId(cookie(cookieName, `${idInBucket(true)}.${mac}`), SECURE, SECRET)
  ).toBeNull();
  expect(readBrowserCohortId(cookie(cookieName, idInBucket(true)), SECURE, SECRET)).toBeNull();
});

test('off and unset stages leave the browser untouched and on the legacy route', () => {
  for (const value of [undefined, 'off']) {
    expect(assign(value ?? 'off', null, true, true)).toEqual({ cohort: 'legacy', id: null });
  }
});

test('every stage assigns a stable server-side id exactly once', () => {
  const assigned = assign('canary', null);
  expect(assigned.id).not.toBeNull();
  expect(assigned.setCookie).toContain('HttpOnly');
  expect(assigned.setCookie).toContain('Secure');
  const value = assigned.setCookie?.split(';')[0]?.split('=')[1] ?? '';
  const again = assign('canary', cookie(cookieName, value));
  expect(again).toMatchObject({ id: assigned.id, cohort: assigned.cohort });
  expect(again.setCookie).toBeUndefined();
});

test('staff and an admitted holder choose UTS; canary follows the stable bucket', () => {
  expect(assign('staff', null, true).cohort).toBe('uts');
  expect(assign('staff', null, false).cohort).toBe('legacy');
  expect(assign('staff', null, false, true).cohort).toBe('uts');
  const inside = assign('canary', null);
  const insideValue = inside.setCookie?.split(';')[0]?.split('=')[1] ?? '';
  expect(assign('canary', cookie(cookieName, insideValue)).cohort).toBe(inside.cohort);
  const outsideId = idInBucket(false);
  const outsideCookie = assign('canary', null);
  const outsideValue = outsideCookie.setCookie?.split(';')[0]?.split('=')[1] ?? '';
  expect(outsideValue.startsWith(outsideId)).toBe(false);
  expect(assign('canary', cookie(cookieName, outsideValue)).cohort).toBe(outsideCookie.cohort);
  expect(assign('all', null).cohort).toBe('uts');
});

test('each launch proof is one attempt and binds id, provider, subject and return path', () => {
  const cohortId = idInBucket(true);
  const first = browserCohortAttemptId();
  const second = browserCohortAttemptId();
  expect(first).not.toBe(second);
  const minted = mintBrowserCohortLaunch({
    secure: SECURE,
    secret: SECRET,
    attempt: first,
    cohortId,
    subject: SUBJECT,
    provider: 'github',
    returnPath: '/users/after-sign-in?callbackPath=%2Fprofile',
  });
  const header = minted.slice(0, minted.indexOf(';'));
  expect(header.startsWith(`${browserCohortLaunchCookieName(SECURE, first)}=`)).toBe(true);
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      attempt: first,
    })
  ).toEqual({
    attempt: first,
    cohortId,
    subject: SUBJECT,
    provider: 'github',
    returnPath: '/users/after-sign-in?callbackPath=%2Fprofile',
  });
  // Another attempt name never reads this proof, so two tabs cannot overwrite each other.
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      attempt: second,
    })
  ).toBeNull();
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      attempt: first,
      now: Date.now() + 601_000,
    })
  ).toBeNull();
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: 'another-secret',
      cookieHeader: header,
      attempt: first,
    })
  ).toBeNull();
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: `${header}; ${header}`,
      attempt: first,
    })
  ).toBeNull();
});

test('two attempt proofs live side by side in one browser', () => {
  const cohortId = idInBucket(true);
  const first = browserCohortAttemptId();
  const second = browserCohortAttemptId();
  const mint = (attempt: string, returnPath: string) =>
    mintBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      attempt,
      cohortId,
      subject: null,
      provider: null,
      returnPath,
    }).split(';')[0] ?? '';
  const header = `${mint(first, '/one')}; ${mint(second, '/two')}`;
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      attempt: first,
    })
  ).toMatchObject({ returnPath: '/one' });
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      attempt: second,
    })
  ).toMatchObject({ returnPath: '/two' });
});

test('the expected subject is signed per transaction state and clears', () => {
  const minted = cohortSubjectCookie({
    secure: SECURE,
    secret: SECRET,
    state: STATE,
    subject: SUBJECT,
  });
  const header = minted.slice(0, minted.indexOf(';'));
  expect(header.startsWith(`${browserCohortSubjectCookieName(SECURE, STATE)}=`)).toBe(true);
  expect(
    readBrowserCohortSubject({ secure: SECURE, secret: SECRET, cookieHeader: header, state: STATE })
  ).toBe(SUBJECT);
  expect(
    readBrowserCohortSubject({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      state: 't'.repeat(43),
    })
  ).toBeNull();
  expect(
    readBrowserCohortSubject({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      state: STATE,
      now: Date.now() + 601_000,
    })
  ).toBeNull();
  expect(
    readBrowserCohortSubject({
      secure: SECURE,
      secret: 'another-secret',
      cookieHeader: header,
      state: STATE,
    })
  ).toBeNull();
  expect(clearedBrowserCohortSubject(SECURE, STATE)).toContain('Max-Age=0');
});

test('an established assignment is evaluated without drawing a new one', () => {
  const noAssignment = (stageValue: string, staff = false, holder = false) =>
    evaluateBrowserSessionCohort({
      stage: stage(stageValue),
      secure: SECURE,
      cookieHeader: null,
      secret: SECRET,
      staff,
      holder,
    });
  expect(noAssignment('canary')).toEqual({ cohort: 'legacy', id: null });
  expect(noAssignment('all')).toEqual({ cohort: 'uts', id: null });
  expect(noAssignment('staff', true)).toEqual({ cohort: 'uts', id: null });
  expect(noAssignment('staff', false, true)).toEqual({ cohort: 'uts', id: null });
  const assigned = assign('canary', null);
  const value = assigned.setCookie?.split(';')[0]?.split('=')[1] ?? '';
  const evaluated = evaluateBrowserSessionCohort({
    stage: stage('canary'),
    secure: SECURE,
    cookieHeader: cookie(cookieName, value),
    secret: SECRET,
    staff: false,
    holder: false,
  });
  expect(evaluated).toEqual({ cohort: assigned.cohort, id: assigned.id });
});

test('the launched subject binding lives server-side and clears', async () => {
  await storeBrowserCohortSubjectBinding(STATE, SUBJECT);
  expect(await readBrowserCohortSubjectBinding(STATE)).toBe(SUBJECT);
  expect(await readBrowserCohortSubjectBinding('t'.repeat(43))).toBeNull();
  await clearBrowserCohortSubjectBinding(STATE);
  expect(await readBrowserCohortSubjectBinding(STATE)).toBeNull();
});
