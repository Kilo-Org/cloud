import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { createUtsAccountOperator, type AccountImportResult } from '@kilocode/uts-contracts';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';
import {
  carryGuidedWebSignIn,
  createBrowserBinding,
  readBrowserAuthority,
  readBrowserContinuation,
  reserveBrowserAuthority,
  retireBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { createOrUpdateUser } from '@/lib/user';
import { prepareGuidedResume } from '@/lib/auth/guided-migration-client';
import { GET as resumeEnrollment } from '@/app/users/move-account/signup/resume/route';
import { POST } from './route';

jest.mock('next/headers', () => ({ headers: jest.fn(), cookies: jest.fn() }));
jest.mock('@/lib/user', () => ({
  findUserIdByAuthProvider: jest.fn(async () => null),
  findUserByEmail: jest.fn(async () => null),
  createOrUpdateUser: jest.fn(),
}));
jest.mock('@/lib/user/sso', () => ({ processSSOUserLogin: jest.fn() }));
jest.mock('@/lib/user/next-auth-options', () => ({
  getImpactTrackingContextFromAuthFlow: jest.fn(),
  getInvitationTokenFromCallbackPath: jest.fn(),
}));
jest.mock('@/lib/auth/guided-migration-client', () => ({
  guidedUtsConnection: () => ({}),
  prepareGuidedResume: jest.fn(),
}));
jest.mock('@kilocode/uts-contracts', () => ({
  ...jest.requireActual('@kilocode/uts-contracts'),
  createUtsAccountOperator: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/stripe-client'),
  createStripeCustomer: async () => ({ id: `cus_${randomUUID()}` }),
  deleteStripeCustomer: jest.fn(async () => {}),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/client'),
  bouncerEnabledForDeployment: () => false,
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isBlockedTLD: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveSsoAuthorityForDomain: async () => ({ status: 'not_required' }),
}));

const origin = 'http://localhost:3000';

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_TARGET_ENV: undefined,
    VERCEL_ENV: 'development',
    UTS_BROWSER_SESSIONS: 'on',
  });
});
afterEach(() => jest.restoreAllMocks());

/** A browser that was signed in and then signed out normally: its binding, now ended, remains. */
async function signedOutBinding() {
  const signedIn = await scopedWebSessionCookie(await insertTestUser());
  const current = await readBrowserAuthority(signedIn, false);
  if (current.kind !== 'current') throw new Error('Expected a signed-in browser');
  const { binding_hash, generation } = current.authority;
  const end = randomUUID();
  if (!(await reserveBrowserAuthority(binding_hash, generation, end, 'end'))) {
    throw new Error('Could not reserve the sign-out');
  }
  const expired = await retireBrowserAuthority(
    current.authority,
    end,
    false,
    signedIn,
    'confirmed'
  );
  if (expired === null) throw new Error('Expected the sign-out to settle');
  // The browser drops only the cookies the sign-out expired.
  const gone = new Set(expired.map(value => value.slice(0, value.indexOf('='))));
  return signedIn
    .split('; ')
    .filter(pair => !gone.has(pair.slice(0, pair.indexOf('='))))
    .join('; ');
}

/** A browser whose Web sign-in the guided move interrupted, holding an email proof for `path`. */
async function enrollmentBrowser(returnPath: string, address: string, signedOut?: string) {
  const binding = signedOut ?? (await createBrowserBinding(false)).split(';')[0];
  const selected = await readBrowserAuthority(binding, false);
  if (selected.kind !== 'initial' && selected.kind !== 'ended') {
    throw new Error('Expected a signed-out browser binding');
  }
  expect(selected.kind).toBe(signedOut === undefined ? 'initial' : 'ended');
  const { authority } = selected;
  const startState = randomBytes(32).toString('base64url');
  const otherStart = randomBytes(32).toString('base64url');
  for (const state of [startState, otherStart]) {
    await storeBrowserContinuation(state, authority, { kind: 'uts_start' });
  }
  const attempt = randomUUID();
  const receipt = randomBytes(32).toString('base64url');
  await storeBrowserContinuation(receipt, authority, {
    kind: 'legacy_sign_in',
    user_id: null,
    facts: {
      account: {
        google_user_email: address,
        google_user_name: 'Fixture',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'email',
        provider_account_id: address,
      },
      verifiedEmail: true,
      githubMailboxProof: null,
      returnPath,
      guidedProof: true,
    },
  });
  const cookie = `${binding}; kilo-web-sign-in-proof-${authority.generation}-${attempt}=${receipt}`;
  const complete = () =>
    POST(
      new NextRequest(`${origin}/api/auth/uts/legacy-complete?attempt=${attempt}`, {
        method: 'POST',
        headers: { origin, cookie },
      })
    );
  return { attempt, binding, cookie, complete, startState, otherStart };
}

function importsWith(...outcomes: AccountImportResult[]) {
  const actual = jest.requireActual<{ createUtsAccountOperator: typeof createUtsAccountOperator }>(
    '@kilocode/uts-contracts'
  );
  const importAccount = jest.fn<Promise<AccountImportResult>, unknown[]>();
  for (const outcome of outcomes) importAccount.mockResolvedValueOnce(outcome);
  jest.mocked(createUtsAccountOperator).mockReturnValue({
    ...actual.createUtsAccountOperator({ issuer: 'http://localhost:8800', mint: async () => 'x' }),
    importAccount,
  });
  return importAccount;
}

function realAccountCreation() {
  const actual = jest.requireActual<{ createOrUpdateUser: typeof createOrUpdateUser }>(
    '@/lib/user'
  );
  jest.mocked(createOrUpdateUser).mockImplementation(actual.createOrUpdateUser);
}

function resumeNavigation(browser: { cookie: string }) {
  return (path: string, cookie = browser.cookie) =>
    resumeEnrollment(
      new NextRequest(`${origin}${path}`, {
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
      })
    );
}

test('a new account survives a lost import, binds the interrupted Web sign-in and resumes only its flow', async () => {
  const address = `new-${randomUUID()}@example.com`;
  const flow = randomUUID();
  realAccountCreation();
  const importAccount = importsWith({ outcome: 'unavailable' }, { outcome: 'already_imported' });
  const browser = await enrollmentBrowser(`/users/move-account/signup?flow=${flow}`, address);
  jest
    .mocked(prepareGuidedResume)
    .mockResolvedValue({ status: 'prepared', web_authorization_state: browser.startState });

  const first = await browser.complete();
  expect(first.status).toBe(503);
  expect(first.headers.getSetCookie()).toEqual([]);
  const created = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.google_user_email, address));
  expect(created).toHaveLength(1);

  const response = await browser.complete();
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([]);
  const expected = `/users/move-account/signup/resume?attempt=${browser.attempt}&flow=${flow}`;
  expect(await response.json()).toEqual({
    outcome: 'guided_enrollment_completed',
    location: expected,
  });
  expect(createOrUpdateUser).toHaveBeenCalledTimes(1);
  expect(importAccount).toHaveBeenCalledTimes(2);
  expect(importAccount.mock.calls[1]).toEqual(importAccount.mock.calls[0]);
  expect(importAccount).toHaveBeenCalledWith(
    expect.objectContaining({ app_user_id: created[0].id, primary_email: address })
  );
  // Completion prepares no issuer grant: only the resume route does, right before it binds.
  expect(prepareGuidedResume).not.toHaveBeenCalled();

  const navigate = resumeNavigation(browser);
  expect((await navigate(expected.replace(flow, randomUUID()))).status).toBe(409);
  expect((await navigate(expected, browser.binding)).status).toBe(409);
  expect(prepareGuidedResume).not.toHaveBeenCalled();
  const handoff = await navigate(`${expected}&redirect=https://other.example`);
  expect(handoff.status).toBe(200);
  const [grant] = jest.mocked(prepareGuidedResume).mock.calls[0];
  expect(grant).toMatchObject({
    app_user_id: created[0].id,
    intent_id: browser.attempt,
    flow_id: flow,
    kind: 'mailbox',
  });
  // Only the Web sign-in the issuer named is bound, and only to the new account.
  expect(await readBrowserContinuation(browser.startState, 'uts_start')).toMatchObject({
    facts: { expected_subject: created[0].id },
  });
  expect(await readBrowserContinuation(browser.otherStart, 'uts_start')).toMatchObject({
    facts: null,
  });
  const html = await handoff.text();
  expect(html).toContain('action="http://localhost:8800/signin/guided/resume"');
  expect(html).toContain(`name="resume_token" value="${grant.resume_token}"`);
  expect(html).not.toContain('other.example');
  // A repeated resume finds the start it already bound and hands over the same token.
  const again = await navigate(expected);
  expect(again.status).toBe(200);
  expect(await again.text()).toContain(`name="resume_token" value="${grant.resume_token}"`);
});

test('a resume whose Web sign-in cannot be bound to the new account hands over no token', async () => {
  const address = `lost-${randomUUID()}@example.com`;
  const flow = randomUUID();
  realAccountCreation();
  importsWith({ outcome: 'imported' });
  const browser = await enrollmentBrowser(`/users/move-account/signup?flow=${flow}`, address);
  expect((await browser.complete()).status).toBe(200);
  const navigate = resumeNavigation(browser);
  const path = `/users/move-account/signup/resume?attempt=${browser.attempt}&flow=${flow}`;

  // The issuer names a Web start this browser no longer holds: the carry is lost.
  jest.mocked(prepareGuidedResume).mockResolvedValue({
    status: 'prepared',
    web_authorization_state: randomBytes(32).toString('base64url'),
  });
  const lost = await navigate(path);
  expect(lost.status).toBe(409);
  expect(await lost.text()).not.toContain('resume_token');

  // The start was already bound to another account: never rebound, never resumed.
  const other = await insertTestUser();
  const selected = await readBrowserAuthority(browser.binding, false);
  if (selected.kind !== 'initial') throw new Error('Expected the enrollment browser binding');
  expect(
    await carryGuidedWebSignIn(browser.binding, false, browser.startState, {
      userId: other.id,
      proof: {
        binding: selected.authority.binding_hash,
        generation: selected.authority.generation,
      },
    })
  ).toBe('carried');
  jest
    .mocked(prepareGuidedResume)
    .mockResolvedValue({ status: 'prepared', web_authorization_state: browser.startState });
  const taken = await navigate(path);
  expect(taken.status).toBe(409);
  expect(await taken.text()).not.toContain('resume_token');
  expect(await readBrowserContinuation(browser.startState, 'uts_start')).toMatchObject({
    facts: { expected_subject: other.id },
  });

  // A denied grant hands over nothing either.
  jest.mocked(prepareGuidedResume).mockResolvedValue({ status: 'denied' });
  expect((await navigate(path)).status).toBe(409);
});

test('a browser signed out after an earlier session enrolls and resumes like a new one', async () => {
  const address = `again-${randomUUID()}@example.com`;
  const flow = randomUUID();
  realAccountCreation();
  importsWith({ outcome: 'imported' });
  const browser = await enrollmentBrowser(
    `/users/move-account/signup?flow=${flow}`,
    address,
    await signedOutBinding()
  );
  jest
    .mocked(prepareGuidedResume)
    .mockResolvedValue({ status: 'prepared', web_authorization_state: browser.startState });

  const completed = await browser.complete();
  expect(completed.status).toBe(200);
  const expected = `/users/move-account/signup/resume?attempt=${browser.attempt}&flow=${flow}`;
  expect(await completed.json()).toEqual({
    outcome: 'guided_enrollment_completed',
    location: expected,
  });
  const [created] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.google_user_email, address));

  const handoff = await resumeNavigation(browser)(expected);
  expect(handoff.status).toBe(200);
  expect(await handoff.text()).toContain('name="resume_token"');
  expect(await readBrowserContinuation(browser.startState, 'uts_start')).toMatchObject({
    facts: { expected_subject: created.id },
  });
});

test('a new account proof cannot claim an existing account at the same address', async () => {
  const address = `existing-${randomUUID()}@example.com`;
  await insertTestUser({ google_user_email: address });
  realAccountCreation();
  const browser = await enrollmentBrowser('/users/move-account/signup', address);
  const response = await browser.complete();
  expect(response.status).toBe(409);
  expect(createUtsAccountOperator).not.toHaveBeenCalled();
});

test('with the Web sign-in switched off a parked new account proof creates nothing', async () => {
  const address = `paused-${randomUUID()}@example.com`;
  realAccountCreation();
  const browser = await enrollmentBrowser(
    `/users/move-account/signup?flow=${randomUUID()}`,
    address
  );
  process.env.UTS_BROWSER_SESSIONS = 'off';
  const response = await browser.complete();
  expect(response.status).toBe(409);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(
    await db.select().from(kilocode_users).where(eq(kilocode_users.google_user_email, address))
  ).toHaveLength(0);
});
