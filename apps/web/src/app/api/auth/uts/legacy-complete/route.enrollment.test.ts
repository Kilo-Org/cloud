import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { createUtsAccountOperator, type AccountImportResult } from '@kilocode/uts-contracts';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createBrowserBinding,
  readBrowserAuthority,
  readBrowserContinuation,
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

/** A browser whose Web sign-in the guided move interrupted, holding an email proof for `path`. */
async function enrollmentBrowser(returnPath: string, address: string) {
  const binding = (await createBrowserBinding(false)).split(';')[0];
  const selected = await readBrowserAuthority(binding, false);
  if (selected.kind !== 'initial') throw new Error('Expected a new browser binding');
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

test('a new account survives a lost import, binds the interrupted Web sign-in and resumes only its flow', async () => {
  const address = `new-${randomUUID()}@example.com`;
  const flow = randomUUID();
  realAccountCreation();
  const importAccount = importsWith({ outcome: 'unavailable' }, { outcome: 'already_imported' });
  const browser = await enrollmentBrowser(`/users/move-account/signup?flow=${flow}`, address);
  jest
    .mocked(prepareGuidedResume)
    .mockResolvedValueOnce({ status: 'prepared', web_authorization_state: browser.startState });

  const first = await browser.complete();
  expect(first.status).toBe(503);
  expect(first.headers.getSetCookie()).toEqual([]);
  const created = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.google_user_email, address));
  expect(created).toHaveLength(1);
  expect(prepareGuidedResume).not.toHaveBeenCalled();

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

  const navigate = (path: string, cookie = browser.cookie) =>
    resumeEnrollment(
      new NextRequest(`${origin}${path}`, {
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
      })
    );
  expect((await navigate(expected.replace(flow, randomUUID()))).status).toBe(409);
  expect((await navigate(expected, browser.binding)).status).toBe(409);
  const handoff = await navigate(`${expected}&redirect=https://other.example`);
  expect(handoff.status).toBe(200);
  const html = await handoff.text();
  expect(html).toContain('action="http://localhost:8800/signin/guided/resume"');
  expect(html).toContain(`name="resume_token" value="${grant.resume_token}"`);
  expect(html).not.toContain('other.example');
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
