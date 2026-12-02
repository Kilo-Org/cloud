import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { headers } from 'next/headers';
import {
  createUtsAccountOperator,
  UTS_EXACT_MAILBOX_REPLAY,
  type AccountImportRequest,
  type AccountImportResult,
} from '@kilocode/uts-contracts';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { findUserIdByAuthProvider, createOrUpdateUser } from '@/lib/user';
import { loadGuidedUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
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
jest.mock('@/lib/auth/guided-migration-client', () => ({ guidedUtsConnection: () => ({}) }));
jest.mock('@kilocode/uts-contracts', () => ({
  ...jest.requireActual('@kilocode/uts-contracts'),
  createUtsAccountOperator: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-snapshot', () => ({
  loadGuidedUtsAccountSnapshot: jest.fn(),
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

async function setupProof(returnPath: string, guided: boolean, owner: string | null) {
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
    facts: { ...facts, returnPath, ...(guided ? { guidedProof: true } : {}) },
  });
  const cookie = `${binding}; kilo-web-sign-in-proof-${authority.generation}-${attempt}=${receipt}`;
  const complete = () =>
    POST(
      new NextRequest(`${origin}/api/auth/uts/legacy-complete?attempt=${attempt}`, {
        method: 'POST',
        headers: { origin, cookie },
      })
    );
  return { binding, complete };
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
  expect(await response.json()).toEqual({ location: `/users/move-account?flow=${flow}` });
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

test('verified enrollment imports the new Web subject without issuing any browser cookie', async () => {
  const user = defineTestUser({ google_user_email: email });
  jest.mocked(createOrUpdateUser).mockResolvedValue({ success: true, user, isNew: true });
  const snapshot: AccountImportRequest = {
    app_user_id: user.id,
    primary_email: email,
    status: 'active',
    verified_identities: [],
    sso_authority: null,
    source_version: 1,
    passkeys: [],
  };
  jest.mocked(loadGuidedUtsAccountSnapshot).mockResolvedValue({
    outcome: 'snapshot',
    snapshot,
    current: {
      fingerprint: 'fixture',
      primaryEmail: email,
      hasPasskeys: false,
      passkeyIds: [],
      providers: ['email'],
      methodKeys: [],
      needsMailbox: false,
    },
  });
  const importAccount = jest.fn(async (): Promise<AccountImportResult> => ({
    outcome: 'imported',
    replay_attestation: UTS_EXACT_MAILBOX_REPLAY,
  }));
  const actual = jest.requireActual<{ createUtsAccountOperator: typeof createUtsAccountOperator }>(
    '@kilocode/uts-contracts'
  );
  jest.mocked(createUtsAccountOperator).mockReturnValue({
    ...actual.createUtsAccountOperator({
      issuer: 'http://localhost:8800',
      mint: async () => 'fixture',
    }),
    importAccount,
  });
  const proof = await setupProof('/users/move-account/signup', true, null);
  const response = await proof.complete();
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.json()).toEqual({ location: '/users/sign_in' });
  expect(importAccount).toHaveBeenCalledWith(snapshot, { exactReplay: UTS_EXACT_MAILBOX_REPLAY });
  expect((await proof.complete()).status).toBe(409);
  expect(importAccount).toHaveBeenCalledTimes(1);
});
