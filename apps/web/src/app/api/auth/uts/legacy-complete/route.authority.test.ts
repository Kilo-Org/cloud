import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { headers } from 'next/headers';
import { createUtsAccountOperator, type AccountImportResult } from '@kilocode/uts-contracts';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { findUserIdByAuthProvider, createOrUpdateUser } from '@/lib/user';
import { prepareGuidedResume } from '@/lib/auth/guided-migration-client';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { GET as resumeEnrollment } from '@/app/users/move-account/signup/resume/route';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import { readGuidedPreviousProof } from '@/lib/auth/guided-previous-proof';
import { POST } from './route';

jest.mock('next/headers', () => ({ headers: jest.fn(), cookies: jest.fn() }));
jest.mock('@/lib/user', () => ({
  findUserIdByAuthProvider: jest.fn(),
  createOrUpdateUser: jest.fn(),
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
const email = 'guided-fixture@example.com';
const facts = {
  account: {
    google_user_email: email,
    google_user_name: 'Fixture',
    google_user_image_url: '',
    hosted_domain: null,
    provider: 'email',
    provider_account_id: email,
  },
  verifiedEmail: true,
  githubMailboxProof: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_TARGET_ENV: undefined,
    VERCEL_ENV: 'development',
    UTS_GUIDED_ACCOUNT_MIGRATION: undefined,
  });
  jest.mocked(findUserIdByAuthProvider).mockResolvedValue(null);
});
afterEach(() => jest.restoreAllMocks());

async function setupProof(
  returnPath: string,
  guided: boolean,
  owner: string | null,
  address = email
) {
  const setup = browserSessionSetup();
  if (!setup) throw new Error('Expected the local Web BFF');
  const binding = (await createBrowserBinding(false)).split(';')[0];
  const selected = await readBrowserAuthority(binding, false);
  if (selected.kind !== 'initial') throw new Error('Expected a new browser binding');
  const attempt = randomUUID();
  const receipt = 'x'.repeat(22) + randomUUID().replaceAll('-', '').slice(0, 21);
  const { authority } = selected;
  await storeBrowserContinuation(receipt, authority, {
    kind: 'legacy_sign_in',
    user_id: owner,
    facts: {
      ...facts,
      account: { ...facts.account, google_user_email: address, provider_account_id: address },
      returnPath,
      ...(guided ? { guidedProof: true } : {}),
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
  return { attempt, binding, cookie, complete };
}

test.each(['/profile', '/users/move-account'])(
  'a pre-cutover receipt for %s cannot issue a session or a proof',
  async path => {
    const proof = await setupProof(path, false, null);
    const response = await proof.complete();
    expect(response.status).toBe(409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(createOrUpdateUser).not.toHaveBeenCalled();
  }
);

test('a verified previous method provides only a migration proof in its original browser and flow', async () => {
  const user = await insertTestUser({ google_user_email: email });
  jest.mocked(findUserIdByAuthProvider).mockResolvedValue(user.id);
  const flow = randomUUID();
  const proof = await setupProof(`/users/move-account?flow=${flow}`, true, user.id);
  const response = await proof.complete();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    outcome: 'guided_proof_verified',
    location: `/users/move-account?flow=${flow}`,
  });
  const [cookie] = response.headers.getSetCookie();
  expect(response.headers.getSetCookie()).toHaveLength(1);
  expect(cookie).toMatch(/^kilo-guided-previous=/);
  jest
    .mocked(headers)
    .mockResolvedValue(new Headers({ cookie: `${proof.binding}; ${cookie.split(';')[0]}` }));
  expect(await getBrowserSessionState()).toEqual({ status: 'signed_out' });
  expect(await readGuidedPreviousProof(flow)).toMatchObject({
    auth: { user: { id: user.id } },
    provider: 'email',
  });
  expect(await readGuidedPreviousProof(randomUUID())).toBeNull();
  jest.mocked(headers).mockResolvedValue(new Headers({ cookie: cookie.split(';')[0] }));
  expect(await readGuidedPreviousProof(flow)).toBeNull();
  expect((await proof.complete()).status).toBe(409);
});

test('a refused previous method keeps the issuer flow and the refusal reason', async () => {
  jest.mocked(findUserIdByAuthProvider).mockResolvedValue(null);
  const flow = randomUUID();
  const proof = await setupProof(`/users/move-account?flow=${flow}`, true, null);
  const response = await proof.complete();
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    status: 'refused',
    error: 'fresh_sign_in_required',
    location: `/users/move-account?result=another-method&flow=${flow}`,
  });
});

test('enrollment survives a lost import, retries the exact subject, and resumes only its issuer flow', async () => {
  const address = `new-${randomUUID()}@example.com`;
  const flow = randomUUID();
  const actualUser = jest.requireActual<{ createOrUpdateUser: typeof createOrUpdateUser }>(
    '@/lib/user'
  );
  jest.mocked(createOrUpdateUser).mockImplementationOnce(actualUser.createOrUpdateUser);
  const actual = jest.requireActual<{ createUtsAccountOperator: typeof createUtsAccountOperator }>(
    '@kilocode/uts-contracts'
  );
  const importAccount = jest
    .fn<Promise<AccountImportResult>, unknown[]>()
    .mockResolvedValueOnce({ outcome: 'unavailable' })
    .mockResolvedValueOnce({ outcome: 'already_imported' });
  jest.mocked(createUtsAccountOperator).mockReturnValue({
    ...actual.createUtsAccountOperator({
      issuer: 'http://localhost:8800',
      mint: async () => 'fixture',
    }),
    importAccount,
  });
  jest.mocked(prepareGuidedResume).mockResolvedValueOnce({ status: 'prepared' });
  const proof = await setupProof(`/users/move-account/signup?flow=${flow}`, true, null, address);

  const first = await proof.complete();
  expect(first.status).toBe(503);
  expect(first.headers.getSetCookie()).toEqual([]);
  const created = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.google_user_email, address));
  expect(created).toHaveLength(1);
  expect(prepareGuidedResume).not.toHaveBeenCalled();

  const response = await proof.complete();
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([]);
  const expected = `/users/move-account/signup/resume?attempt=${proof.attempt}&flow=${flow}`;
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
    intent_id: proof.attempt,
    flow_id: flow,
    kind: 'mailbox',
  });

  const navigate = (path: string, cookie = proof.cookie) =>
    resumeEnrollment(
      new NextRequest(`${origin}${path}`, {
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
      })
    );
  expect((await navigate(expected.replace(flow, randomUUID()))).status).toBe(409);
  expect((await navigate(expected, proof.binding)).status).toBe(409);
  const handoff = await navigate(`${expected}&redirect=https://other.example`);
  expect(handoff.status).toBe(200);
  const html = await handoff.text();
  expect(html).toContain('action="http://localhost:8800/signin/guided/resume"');
  expect(html).toContain(`name="resume_token" value="${grant.resume_token}"`);
  expect(html).not.toContain('other.example');
});

test('a new proof cannot claim an existing account at the same address', async () => {
  const address = `existing-${randomUUID()}@example.com`;
  await insertTestUser({ google_user_email: address });
  const actual = jest.requireActual<{ createOrUpdateUser: typeof createOrUpdateUser }>(
    '@/lib/user'
  );
  jest.mocked(createOrUpdateUser).mockImplementationOnce(actual.createOrUpdateUser);
  const proof = await setupProof('/users/move-account/signup', true, null, address);
  expect((await proof.complete()).status).toBe(409);
  expect(createUtsAccountOperator).not.toHaveBeenCalled();
});
