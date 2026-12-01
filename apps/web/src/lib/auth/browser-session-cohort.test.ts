import { createHash } from 'node:crypto';
import {
  assignBrowserSessionCohort,
  browserCohortBucket,
  browserCohortCookieName,
  browserCohortLaunchCookieName,
  browserSessionCohortStage,
  mintBrowserCohortLaunch,
  readBrowserCohortId,
  readBrowserCohortLaunch,
} from './browser-session-cohort';

const SECRET = 'synthetic-cohort-secret';
const SECURE = true;
const cookieName = browserCohortCookieName(SECURE);
const launchName = browserCohortLaunchCookieName(SECURE);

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
  expect(readBrowserCohortId(cookie(cookieName, first), SECURE)).toBe(first);
});

test('off and unset stages leave the browser untouched and on the legacy route', () => {
  for (const value of [undefined, 'off']) {
    const assignment = assignBrowserSessionCohort({
      stage: stage(value),
      secure: SECURE,
      cookieHeader: null,
      staff: true,
      holder: true,
    });
    expect(assignment).toEqual({ cohort: 'legacy', id: null });
  }
});

test('every stage assigns a stable server-side id exactly once', () => {
  const assigned = assignBrowserSessionCohort({
    stage: stage('canary'),
    secure: SECURE,
    cookieHeader: null,
    staff: false,
    holder: false,
  });
  expect(assigned.id).not.toBeNull();
  expect(assigned.setCookie).toContain(`${cookieName}=${assigned.id}`);
  expect(assigned.setCookie).toContain('HttpOnly');
  expect(assigned.setCookie).toContain('Secure');
  const again = assignBrowserSessionCohort({
    stage: stage('canary'),
    secure: SECURE,
    cookieHeader: `${cookieName}=${assigned.id}`,
    staff: false,
    holder: false,
  });
  expect(again).toMatchObject({ id: assigned.id, cohort: assigned.cohort });
  expect(again.setCookie).toBeUndefined();
});

test('staff and an admitted holder choose UTS; canary follows the stable bucket', () => {
  expect(
    assignBrowserSessionCohort({
      stage: stage('staff'),
      secure: SECURE,
      cookieHeader: null,
      staff: true,
      holder: false,
    }).cohort
  ).toBe('uts');
  expect(
    assignBrowserSessionCohort({
      stage: stage('staff'),
      secure: SECURE,
      cookieHeader: null,
      staff: false,
      holder: false,
    }).cohort
  ).toBe('legacy');
  expect(
    assignBrowserSessionCohort({
      stage: stage('staff'),
      secure: SECURE,
      cookieHeader: null,
      staff: false,
      holder: true,
    }).cohort
  ).toBe('uts');
  expect(
    assignBrowserSessionCohort({
      stage: stage('canary'),
      secure: SECURE,
      cookieHeader: cookie(cookieName, idInBucket(true)),
      staff: false,
      holder: false,
    }).cohort
  ).toBe('uts');
  expect(
    assignBrowserSessionCohort({
      stage: stage('canary'),
      secure: SECURE,
      cookieHeader: cookie(cookieName, idInBucket(false)),
      staff: false,
      holder: false,
    }).cohort
  ).toBe('legacy');
  expect(
    assignBrowserSessionCohort({
      stage: stage('all'),
      secure: SECURE,
      cookieHeader: null,
      staff: false,
      holder: false,
    }).cohort
  ).toBe('uts');
});

test('a launch proof round-trips and binds id, subject and return path', () => {
  const cohortId = idInBucket(true);
  const minted = mintBrowserCohortLaunch({
    secure: SECURE,
    secret: SECRET,
    cohortId,
    subject: null,
    returnPath: '/users/after-sign-in?callbackPath=%2Fprofile',
  });
  const header = minted.slice(0, minted.indexOf(';'));
  const [name, value] = header.split('=');
  expect(name).toBe(launchName);
  expect(readBrowserCohortLaunch({ secure: SECURE, secret: SECRET, cookieHeader: header })).toEqual(
    {
      cohortId,
      subject: null,
      returnPath: '/users/after-sign-in?callbackPath=%2Fprofile',
    }
  );
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: header,
      now: Date.now() + 601_000,
    })
  ).toBeNull();
  expect(
    readBrowserCohortLaunch({ secure: SECURE, secret: 'another-secret', cookieHeader: header })
  ).toBeNull();
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: `${header}; ${header}`,
    })
  ).toBeNull();
  const [, signature] = value.split('.');
  const tampered = Buffer.from(
    JSON.stringify({
      v: 1,
      e: Math.floor(Date.now() / 1000) + 60,
      i: idInBucket(false),
      s: null,
      p: '/users/after-sign-in?callbackPath=%2Fprofile',
    })
  ).toString('base64url');
  expect(
    readBrowserCohortLaunch({
      secure: SECURE,
      secret: SECRET,
      cookieHeader: `${launchName}=${tampered}.${signature}`,
    })
  ).toBeNull();
});

test('a staff launch proof carries the intended subject', () => {
  const subject = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';
  const minted = mintBrowserCohortLaunch({
    secure: false,
    secret: SECRET,
    cohortId: idInBucket(true),
    subject,
    returnPath: '/users/after-sign-in',
  });
  const header = minted.slice(0, minted.indexOf(';'));
  expect(header.startsWith(`${browserCohortLaunchCookieName(false)}=`)).toBe(true);
  expect(
    readBrowserCohortLaunch({ secure: false, secret: SECRET, cookieHeader: header })
  ).toMatchObject({ subject, returnPath: '/users/after-sign-in' });
});
