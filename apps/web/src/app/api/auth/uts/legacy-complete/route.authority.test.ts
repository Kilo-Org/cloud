import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { NextAuthOptions } from 'next-auth';
import {
  defineTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import type {
  BrowserAuthority,
  BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { POST } from './route';
import {
  createOrUpdateUser,
  findUserByAuthProvider,
  findUserByEmail,
  RecoveryBindingMismatchError,
} from '@/lib/user';
import type * as UserModule from '@/lib/user';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getBrowserSessionState, getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionSetup,
  endBrowserSession,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import type * as AuthAuditModule from '@/lib/auth/auth-audit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { auth_audit_logs, kilocode_users, pending_auth_links } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';
import { verifyTurnstileJwtValue } from '@/lib/auth/verify-turnstile-jwt';
import { getImpactTrackingContextFromAuthFlow } from '@/lib/user/next-auth-options';
import type * as NextAuthOptionsModule from '@/lib/user/next-auth-options';
import {
  discardUtsAuthHandoff,
  recordAcceptedUtsAccountImport,
} from '@/lib/auth/uts-account-import';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { processSSOUserLogin } from '@/lib/user/sso';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  readBrowserAuthority,
  readBrowserContinuation,
  consumeBrowserContinuation,
  deleteBrowserContinuation,
  ownsBrowserReservation,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  publishBrowserAuthority,
  replaceOAuthStartWithVerification,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  legacyOAuthAttemptOptions,
  parkLegacyBrowserVerification,
  recoveryBindingProofHash,
  withLegacyBrowserAttempt,
  workosProvenanceProofHash,
} from '@/lib/auth/legacy-browser-attempt';
import {
  browserSessionPepperBinding,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

jest.mock('@/lib/auth/uts-account-import', () => ({
  discardUtsAuthHandoff: jest.fn(),
  noteUtsAuthMethodReceipt: jest.fn(),
  recordAcceptedUtsAccountImport: jest.fn(),
  utsAuthMethodReceipt: jest.fn(),
}));
jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: jest.fn() }),
  headers: async () => new Headers(),
}));
jest.mock('@/lib/auth/verify-turnstile-jwt', () => ({
  ...jest.requireActual('@/lib/auth/verify-turnstile-jwt'),
  verifyTurnstileJwtValue: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveSsoAuthorityForDomain: jest.fn(),
}));
jest.mock('@/lib/user', () => {
  const actual = jest.requireActual<typeof UserModule>('@/lib/user');
  return {
    createOrUpdateUser: jest.fn(),
    findUserByAuthProvider: jest.fn(),
    findUserByEmail: jest.fn(),
    findUserIdByAuthProvider: jest.fn(),
    RecoveryBindingMismatchError: actual.RecoveryBindingMismatchError,
    SsoRequiredDomainError: actual.SsoRequiredDomainError,
  };
});
jest.mock('@/lib/user/sso', () => ({ processSSOUserLogin: jest.fn() }));
jest.mock('@/lib/user/next-auth-options', () => ({
  getImpactTrackingContextFromAuthFlow: jest.fn(),
  getInvitationTokenFromCallbackPath: jest.fn(),
}));
jest.mock('@/lib/auth/auth-audit', () => {
  const actual = jest.requireActual('@/lib/auth/auth-audit');
  return {
    ...actual,
    authAuditRequestFromHeaders: () => ({ ip: null, route: '/api/auth/uts/legacy-complete' }),
    recordAuthEvent: jest.fn(actual.recordAuthEvent),
  };
});
jest.mock('@/lib/auth/web-sign-in-device', () => ({ readWebSignInDeviceCookie: () => null }));
jest.mock('@/lib/auth/new-sign-in-check', () => ({
  scheduleNewSignInCheck: jest.fn(async () => {}),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getBrowserSessionState: jest.fn(),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isBlockedTLD: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session');
  const setup = jest.fn();
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: () => setup(undefined, undefined, 'existing'),
    endBrowserSession: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-signin'),
  servesUtsBrowserSignIn: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  hasBrowserBinding: (header: string | null) => header?.includes('binding-marker=') ?? false,
  readBrowserAuthority: jest.fn(),
  readBrowserContinuation: jest.fn(),
  ownsBrowserReservation: jest.fn(),
  reserveBrowserAuthority: jest.fn(),
  consumeBrowserContinuation: jest.fn(),
  deleteBrowserContinuation: jest.fn(),
  publishBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  replaceOAuthStartWithVerification: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));

const origin = 'https://app.example.test';
const account = defineTestUser({
  id: 'account-fixture',
  google_user_email: 'fixture@gmail.com',
  google_user_name: 'Fixture',
});
const authority = {
  binding_hash: 'original-binding-fixture',
  generation: 'd1d235bd-0ca4-46b0-bc85-074fcacbb2f3',
  state: 'initial',
  reservation_hash: null,
} as BrowserAuthority;
const setup = {
  appOrigin: origin,
  environment: 'development',
  cookies: { session: '__Host-kilo-web-session' },
} as BrowserSessionSetup;
const receipt = 'r'.repeat(43);
const attempt = '8351b4fe-fa96-47d5-ab13-d449828c8e38';
const cookie = `binding-marker=fixture; __Host-kilo-web-sign-in-proof-${authority.generation}-${attempt}=${receipt}`;
const captchaGuid = 'fc3f7d41-7a71-4d3b-bebc-2bb8a50b792f';
const proof = {
  proof_hash: createHash('sha256').update(receipt).digest('hex'),
  binding_hash: authority.binding_hash,
  generation: authority.generation,
  kind: 'legacy_sign_in',
  expires_at: '2099-01-01T00:00:00Z',
  user_id: account.id,
  captcha_guid: captchaGuid,
  facts: {
    account: {
      google_user_email: account.google_user_email,
      google_user_name: account.google_user_name,
      google_user_image_url: '',
      hosted_domain: null,
      provider: 'apple',
      provider_account_id: 'provider-fixture',
    },
    verifiedEmail: true,
    githubMailboxProof: null,
    returnPath: '/profile',
  },
} satisfies BrowserContinuation;
const chatGptProof = {
  ...proof,
  facts: {
    ...proof.facts,
    account: {
      ...proof.facts.account,
      provider: 'openai',
      provider_account_id: `${OPENAI_ISSUER}#chatgpt-fixture`,
    },
  },
} satisfies BrowserContinuation;
const publishedCookies = [
  '__Host-kilo-web-authority-fixture=fixture; Path=/; Secure; HttpOnly',
  '__Host-kilo-web-binding-fixture=fixture; Path=/; Secure; HttpOnly',
];

function complete(header = cookie, sourceOrigin = origin) {
  return POST(
    new NextRequest(`${origin}/api/auth/uts/legacy-complete?attempt=${attempt}`, {
      method: 'POST',
      headers: { origin: sourceOrigin, cookie: header },
    })
  );
}

test('preflight resolves the provider user in one lookup and reuses the entry browser authority snapshot', async () => {
  const response = await complete();

  expect(response.status).toBe(200);
  expect(findUserByAuthProvider).toHaveBeenCalledWith('apple', 'provider-fixture');
  expect(findUserByAuthProvider).toHaveBeenCalledTimes(1);
  expect(getBrowserSessionState).toHaveBeenCalledWith({
    authorityRead: { kind: 'initial', authority },
    requestHeaders: expect.any(Headers),
  });
});

const savedDeployment = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

function restoreDeployment(): void {
  if (savedDeployment.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (savedDeployment.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedDeployment.VERCEL_ENV;
  if (savedDeployment.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = savedDeployment.VERCEL_TARGET_ENV;
}

function setUtsBrowserSessionsServed(served: boolean): void {
  if (served) {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
  } else {
    Object.assign(process.env, {
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
  }
}

afterEach(() => {
  restoreDeployment();
});

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(browserSessionSetup)
    .mockImplementation(() => (utsBrowserSessionEnvironment() !== null ? setup : null));
  jest.mocked(getImpactTrackingContextFromAuthFlow).mockResolvedValue({
    affiliateTrackingId: null,
    trackingContext: {},
  });
  jest.mocked(recordAuthEvent).mockResolvedValue(undefined);
  jest.mocked(scheduleNewSignInCheck).mockResolvedValue(undefined);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest.mocked(readBrowserContinuation).mockResolvedValue(proof);
  // A park that named the account captured its pepper binding on a sibling receipt;
  // the default fixture settles against the account's live pepper.
  jest.mocked(deleteBrowserContinuation).mockImplementation(async (key, bindingHash, generation) =>
    key === recoveryBindingProofHash(proof.proof_hash)
      ? {
          ...proof,
          proof_hash: key,
          binding_hash: bindingHash,
          generation,
          facts: {
            pepperBinding: browserSessionPepperBinding(account.web_session_pepper ?? null),
          },
        }
      : undefined
  );
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(proof);
  jest.mocked(reserveBrowserAuthority).mockResolvedValue(true);
  jest.mocked(releaseBrowserAuthority).mockResolvedValue(undefined);
  jest.mocked(ownsBrowserReservation).mockReturnValue(false);
  jest.mocked(findUserByAuthProvider).mockResolvedValue({ userId: account.id, user: account });
  jest.mocked(findUserById).mockResolvedValue(account);
  jest.mocked(getBrowserSessionState).mockResolvedValue({ status: 'signed_out' });
  jest.mocked(createOrUpdateUser).mockResolvedValue({ success: true, user: account, isNew: false });
  jest.mocked(publishBrowserAuthority).mockResolvedValue(publishedCookies);
  jest
    .mocked(servesUtsBrowserSignIn)
    .mockImplementation(() => utsBrowserSessionEnvironment() !== null);
});

test.each([
  ['uts-rollout-refused', true, 200],
  ['uts-rollout-refused', false, 404],
  ['end-operation-hash', true, 409],
  ['end-operation-hash', false, 404],
  ['account-deleted', true, 409],
] as const)(
  'scoped fallback proof on an ended binding (%s, UTS serves the browser: %s)',
  async (marker, utsServes, status) => {
    setUtsBrowserSessionsServed(utsServes);
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'ended',
      authority: { ...authority, state: 'ended', last_end_hash: marker },
    });
    const fallbackProof = { ...proof, facts: { ...proof.facts, scopedReauth: true } };
    jest.mocked(readBrowserContinuation).mockResolvedValue(fallbackProof);
    jest.mocked(consumeBrowserContinuation).mockResolvedValue(fallbackProof);
    const response = await complete();
    expect(response.status).toBe(status);
    expect(response.headers.getSetCookie()).toEqual(status === 200 ? publishedCookies : []);
    expect(publishBrowserAuthority).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    expect(endBrowserSession).not.toHaveBeenCalled();
  }
);

test.each(['BLOCKED', 'SSO-REQUIRED'] as const)(
  'discards a scoped proof handoff after %s',
  async error => {
    const handoffId = '8351b4fe-fa96-47d5-ab13-d449828c8e36';
    jest.mocked(readBrowserContinuation).mockResolvedValueOnce({
      ...proof,
      facts: { ...proof.facts, utsImportHandoffId: handoffId },
    });
    jest.mocked(findUserByAuthProvider).mockResolvedValueOnce({
      userId: account.id,
      user: {
        ...account,
        google_user_email: 'fixture@example.test',
        blocked_reason: error === 'BLOCKED' ? 'Fixture access block' : null,
      },
    });
    jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValueOnce({
      status: 'required',
      domain: 'example.test',
      sourceOrganizationId: authority.generation,
      workosOrganizationId: null,
    });
    const response = await complete();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error });
    expect(discardUtsAuthHandoff).toHaveBeenCalledWith(handoffId);
    expect(recordAcceptedUtsAccountImport).not.toHaveBeenCalled();
  }
);

test('a refusal once the provider is known writes a durable failed sign-in row', async () => {
  const blocked = {
    ...account,
    id: `legacy-blocked-${crypto.randomUUID()}`,
    blocked_reason: 'Fixture access block',
  };
  jest.mocked(readBrowserContinuation).mockResolvedValueOnce({ ...proof, user_id: blocked.id });
  jest.mocked(findUserByAuthProvider).mockResolvedValue({ userId: blocked.id, user: blocked });
  jest.mocked(findUserById).mockResolvedValue(blocked);
  jest
    .mocked(recordAuthEvent)
    .mockImplementation(
      jest.requireActual<typeof AuthAuditModule>('@/lib/auth/auth-audit').recordAuthEvent
    );

  const response = await complete();

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: 'BLOCKED' });
  const rows = await db
    .select()
    .from(auth_audit_logs)
    .where(eq(auth_audit_logs.user_id, blocked.id));
  expect(rows).toEqual([
    expect.objectContaining({
      action: 'auth.sign_in',
      outcome: 'failure',
      method: 'apple',
      failure_reason: 'blocked',
      user_id: blocked.id,
    }),
  ]);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
});

test('attributes a provider collision to the target account in the sign-in audit', async () => {
  const targetUserId = `legacy-collision-${crypto.randomUUID()}`;
  jest.mocked(readBrowserContinuation).mockResolvedValueOnce({ ...proof, user_id: null });
  jest.mocked(findUserByAuthProvider).mockResolvedValueOnce(null);
  jest.mocked(createOrUpdateUser).mockResolvedValueOnce({
    success: false,
    error: 'DIFFERENT-OAUTH',
    targetUserId,
    accountHasVerifiedPrimaryAddress: false,
    providerAlreadyPresent: true,
  });
  jest
    .mocked(recordAuthEvent)
    .mockImplementationOnce(
      jest.requireActual<typeof AuthAuditModule>('@/lib/auth/auth-audit').recordAuthEvent
    );

  const response = await complete();

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: 'DIFFERENT-OAUTH' });
  const rows = await db
    .select()
    .from(auth_audit_logs)
    .where(eq(auth_audit_logs.user_id, targetUserId));
  expect(rows).toContainEqual(
    expect.objectContaining({
      action: 'auth.sign_in',
      outcome: 'failure',
      method: 'apple',
      failure_reason: 'different_oauth',
    })
  );
});

test('the handler reserves the original stored generation before account effects or publication', async () => {
  const response = await complete();
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual(publishedCookies);
  expect(await response.json()).toEqual({
    outcome: 'browser_session_signed_in',
    location: '/profile',
  });
  expect(consumeBrowserContinuation).toHaveBeenCalledWith(
    receipt,
    authority,
    'legacy_sign_in',
    'issue'
  );
  const [facts, guid, _verified, headers] = jest.mocked(createOrUpdateUser).mock.calls[0];
  expect(facts.provider).toBe('apple');
  expect(guid).toBe(captchaGuid);
  expect(headers?.get('origin')).toBe(origin);
  expect(jest.mocked(consumeBrowserContinuation).mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(createOrUpdateUser).mock.invocationCallOrder[0]
  );
  expect(publishBrowserAuthority).toHaveBeenCalledWith(
    authority,
    receipt,
    expect.objectContaining({ family: 'nextauth', userId: account.id }),
    true,
    cookie
  );
});

test.each([false, true])(
  'ChatGPT completion settles the verified identity and offers BYOK after scoped publication, new: %s',
  async isNew => {
    jest
      .mocked(readBrowserContinuation)
      .mockResolvedValue({ ...chatGptProof, user_id: isNew ? null : account.id });
    jest
      .mocked(findUserByAuthProvider)
      .mockResolvedValue(isNew ? null : { userId: account.id, user: account });
    jest.mocked(createOrUpdateUser).mockResolvedValue({ success: true, user: account, isNew });
    const response = await complete();
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(publishedCookies);
    expect(await response.json()).toEqual({
      outcome: 'browser_session_signed_in',
      location: '/profile',
      offerChatGptConnection: true,
    });
    expect(findUserByAuthProvider).toHaveBeenCalledWith(
      'openai',
      `${OPENAI_ISSUER}#chatgpt-fixture`
    );
    expect(createOrUpdateUser).toHaveBeenCalledTimes(1);
    expect(jest.mocked(createOrUpdateUser).mock.calls[0][0]).toEqual({
      ...chatGptProof.facts.account,
      email_verified: true,
    });
  }
);

function workosMainProof(ids: Record<string, string> = {}) {
  return {
    ...proof,
    facts: {
      ...proof.facts,
      account: {
        ...proof.facts.account,
        provider: 'workos',
        provider_account_id: 'workos-fixture',
        google_user_email: 'fixture@example.test',
        ...ids,
      },
    },
  };
}

function mockWorkosSettlement(workosProof: BrowserContinuation) {
  jest.mocked(readBrowserContinuation).mockResolvedValue(workosProof);
  jest.mocked(processSSOUserLogin).mockResolvedValue(true);
  jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValue({
    status: 'required',
    domain: 'gmail.com',
    sourceOrganizationId: authority.generation,
    workosOrganizationId: null,
  });
}

test.each([
  ['apple', 403, 'blocked'],
  ['workos', 409, 'fresh_sign_in_required'],
] as const)(
  'audits the %s refusal against the account first found after settlement',
  async (provider, status, failureReason) => {
    const blocked = {
      ...account,
      id: `legacy-settled-${crypto.randomUUID()}`,
      blocked_reason: 'Fixture access block',
    };
    jest.mocked(findUserByAuthProvider).mockResolvedValueOnce(null);
    if (provider === 'workos') {
      const workosProof = {
        ...workosMainProof({ organization_id: 'workos-org', connection_id: 'conn-123' }),
        user_id: null,
      };
      mockWorkosSettlement(workosProof);
      jest.mocked(consumeBrowserContinuation).mockResolvedValue(workosProof);
      jest
        .mocked(findUserByAuthProvider)
        .mockResolvedValueOnce({ userId: blocked.id, user: blocked });
    } else {
      jest.mocked(readBrowserContinuation).mockResolvedValue({ ...proof, user_id: null });
      jest.mocked(createOrUpdateUser).mockResolvedValue({
        success: true,
        user: blocked,
        isNew: false,
      });
    }
    jest
      .mocked(recordAuthEvent)
      .mockImplementationOnce(
        jest.requireActual<typeof AuthAuditModule>('@/lib/auth/auth-audit').recordAuthEvent
      );

    const response = await complete();

    expect(response.status).toBe(status);
    expect(response.headers.getSetCookie()).toEqual([]);
    const rows = await db
      .select()
      .from(auth_audit_logs)
      .where(eq(auth_audit_logs.user_id, blocked.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in',
        outcome: 'failure',
        method: provider,
        failure_reason: failureReason,
        user_id: blocked.id,
      }),
    ]);
  }
);

test('WorkOS completion with ids on the account settles strictly with those ids', async () => {
  const workosProof = workosMainProof({
    organization_id: 'workos-org',
    connection_id: 'conn-123',
  });
  mockWorkosSettlement(workosProof);
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(workosProof);

  const response = await complete();

  expect(response.status).toBe(200);
  expect(processSSOUserLogin).toHaveBeenCalledTimes(1);
  expect(jest.mocked(processSSOUserLogin).mock.calls[0]).toHaveLength(5);
  expect(jest.mocked(processSSOUserLogin).mock.calls[0]?.[0]).toMatchObject({
    provider: 'workos',
    provider_account_id: 'workos-fixture',
    organization_id: 'workos-org',
    connection_id: 'conn-123',
  });
  expect(createOrUpdateUser).not.toHaveBeenCalled();
});

test('WorkOS completion restores ids from the sibling provenance receipt and survives a retryable retirement 503', async () => {
  const workosProof = workosMainProof();
  mockWorkosSettlement(workosProof);
  const provenanceProof = workosProvenanceProofHash(workosProof.proof_hash);
  const sibling = {
    ...workosProof,
    proof_hash: provenanceProof,
    facts: { organizationId: 'workos-org', connectionId: 'conn-123' },
  };
  let siblingPresent = true;
  jest
    .mocked(readBrowserContinuation)
    .mockImplementation(async (key: string) =>
      key === provenanceProof ? (siblingPresent ? sibling : undefined) : workosProof
    );
  jest.mocked(deleteBrowserContinuation).mockImplementation(async (key: string) => {
    if (key === recoveryBindingProofHash(workosProof.proof_hash)) {
      return {
        ...workosProof,
        proof_hash: key,
        facts: {
          pepperBinding: browserSessionPepperBinding(account.web_session_pepper ?? null),
        },
      };
    }
    if (key !== provenanceProof || !siblingPresent) return undefined;
    siblingPresent = false;
    return sibling;
  });
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(workosProof);

  // First attempt hits a retryable retirement failure: sibling receipt must NOT be deleted.
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
    kind: 'current',
    authority: { ...authority, family: 'uts', state: 'live', user_id: account.id },
    credential: 'prior-uts-session',
  });
  jest.mocked(getBrowserSessionState).mockResolvedValueOnce({
    status: 'signed_out',
    retirement: 'pending',
  } as never);
  jest
    .mocked(endBrowserSession)
    .mockResolvedValueOnce({ kind: 'unavailable', retryAfterSeconds: 5 } as never);
  const first = await complete();
  expect(first.status).toBe(503);
  expect(siblingPresent).toBe(true);
  expect(deleteBrowserContinuation).not.toHaveBeenCalled();

  // Retry succeeds after retirement recovers, consuming the sibling receipt exactly once.
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
    kind: 'current',
    authority: { ...authority, family: 'uts', state: 'live', user_id: account.id },
    credential: 'prior-uts-session',
  });
  jest.mocked(getBrowserSessionState).mockResolvedValueOnce({
    status: 'signed_out',
    retirement: 'pending',
  } as never);
  jest.mocked(endBrowserSession).mockResolvedValueOnce({ kind: 'ended' } as never);
  const second = await complete();

  expect(second.status).toBe(200);
  expect(siblingPresent).toBe(false);
  expect(deleteBrowserContinuation).toHaveBeenCalledWith(
    provenanceProof,
    authority.binding_hash,
    authority.generation,
    'legacy_sign_in'
  );
  expect(jest.mocked(processSSOUserLogin).mock.calls[0]).toHaveLength(5);
  expect(jest.mocked(processSSOUserLogin).mock.calls[0]?.[0]).toMatchObject({
    organization_id: 'workos-org',
    connection_id: 'conn-123',
  });
});

test('a parked proof whose pepper rotated before completion is refused without publishing', async () => {
  // The sibling receipt carries the binding captured at park time; the account's
  // pepper has since rotated, so settlement must refuse and publish nothing.
  jest.mocked(deleteBrowserContinuation).mockImplementation(async (key, bindingHash, generation) =>
    key === recoveryBindingProofHash(proof.proof_hash)
      ? {
          ...proof,
          proof_hash: key,
          binding_hash: bindingHash,
          generation,
          facts: { pepperBinding: browserSessionPepperBinding('parked-pepper') },
        }
      : undefined
  );
  jest.mocked(findUserById).mockResolvedValue({ ...account, web_session_pepper: 'rotated-pepper' });

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('a parked proof with no sibling recovery receipt is refused without publishing', async () => {
  jest.mocked(deleteBrowserContinuation).mockResolvedValue(undefined);

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('a no-account parked proof whose pepper rotates during settlement is refused before publishing', async () => {
  jest.mocked(readBrowserContinuation).mockResolvedValue({ ...proof, user_id: null });
  jest
    .mocked(findUserById)
    .mockResolvedValue({ ...account, web_session_pepper: 'rotated-during-settlement' });

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('an unnamed parked proof auto-linking by verified email refuses 409 when pepper rotates before settlement', async () => {
  const unnamedProof = { ...proof, user_id: null };
  jest.mocked(readBrowserContinuation).mockResolvedValue(unnamedProof);
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(unnamedProof);
  jest.mocked(findUserByAuthProvider).mockResolvedValue(null);
  jest.mocked(findUserByEmail).mockResolvedValue(account);
  jest
    .mocked(findUserById)
    .mockResolvedValue({ ...account, web_session_pepper: 'rotated-before-settlement' });

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(findUserByEmail).toHaveBeenCalledWith(account.google_user_email);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test.each([
  {
    label: 'verified email (apple)',
    provider: 'apple' as const,
    verifiedEmail: true,
    githubMailboxProof: null,
  },
  {
    label: 'github mailbox proof',
    provider: 'github' as const,
    verifiedEmail: false,
    githubMailboxProof: true,
  },
])(
  'an unnamed parked proof auto-linking by $label refuses 409 when pepper rotates during settlement',
  async ({ provider, verifiedEmail, githubMailboxProof }) => {
    const autoLinkProof: BrowserContinuation = {
      ...proof,
      user_id: null,
      facts: {
        ...proof.facts,
        account: {
          ...proof.facts.account,
          provider,
          provider_account_id: `${provider}-unlinked-fixture`,
        },
        verifiedEmail,
        githubMailboxProof,
      },
    };
    jest.mocked(readBrowserContinuation).mockResolvedValue(autoLinkProof);
    jest.mocked(consumeBrowserContinuation).mockResolvedValue(autoLinkProof);
    jest.mocked(findUserByAuthProvider).mockResolvedValue(null);
    jest.mocked(findUserByEmail).mockResolvedValue(account);
    // Pre-settlement read still sees the pre-rotation pepper; settlement then
    // races with account recovery / sign-out-everywhere rotating the pepper.
    jest
      .mocked(findUserById)
      .mockResolvedValueOnce(account)
      .mockResolvedValue({ ...account, web_session_pepper: 'rotated-during-settlement' });
    jest.mocked(createOrUpdateUser).mockResolvedValue({
      success: true,
      user: account,
      isNew: false,
    });

    const response = await complete();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      status: 'refused',
      error: 'fresh_sign_in_required',
    });
    expect(findUserByEmail).toHaveBeenCalledWith(account.google_user_email);
    expect(createOrUpdateUser).toHaveBeenCalledTimes(1);
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  }
);

test('a named-account parked proof whose pepper rotates during settlement is refused before publishing', async () => {
  // The park named `account`, so the sibling receipt binding passes the
  // pre-settlement fresh read (first two reads carry the parked pepper).
  // Settlement then rotates the pepper: the post-settlement re-read must
  // refuse and publish nothing, even though settlement itself ran.
  jest
    .mocked(findUserById)
    .mockResolvedValueOnce(account)
    .mockResolvedValue({ ...account, web_session_pepper: 'rotated-during-settlement' });

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(createOrUpdateUser).toHaveBeenCalledTimes(1);
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('a named-account WorkOS proof whose pepper rotates during settlement is refused before publishing', async () => {
  const workosProof = workosMainProof({
    organization_id: 'workos-org',
    connection_id: 'conn-123',
  });
  mockWorkosSettlement(workosProof);
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(workosProof);
  // Existing-account read and the pre-settlement sibling-binding read pass
  // with the parked pepper; the primary re-read after `processSSOUserLogin`
  // (the exact row handed to publication) carries the rotated pepper.
  jest.mocked(findUserById).mockResolvedValueOnce(account);
  jest
    .mocked(findUserByAuthProvider)
    .mockResolvedValueOnce({ userId: account.id, user: account })
    .mockResolvedValue({
      userId: account.id,
      user: { ...account, web_session_pepper: 'rotated-during-settlement' },
    });

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(processSSOUserLogin).toHaveBeenCalledTimes(1);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('an unmarked pre-cutover WorkOS continuation is refused fresh_sign_in_required', async () => {
  const workosProof = workosMainProof();
  mockWorkosSettlement(workosProof);
  const provenanceProof = workosProvenanceProofHash(workosProof.proof_hash);
  jest
    .mocked(readBrowserContinuation)
    .mockImplementation(async (key: string) => (key === provenanceProof ? undefined : workosProof));

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(processSSOUserLogin).not.toHaveBeenCalled();
  expect(createOrUpdateUser).not.toHaveBeenCalled();
});

test.each([true, false])(
  'parks only the existing mailbox facts for a new GitHub account (verified: %s)',
  async verified => {
    setUtsBrowserSessionsServed(true);
    const { readAuthOptions } = jest.requireActual<typeof NextAuthOptionsModule>(
      '@/lib/user/next-auth-options'
    );
    const options = await readAuthOptions();
    const signIn = options.callbacks?.signIn;
    if (!signIn) throw new Error('Expected the NextAuth sign-in callback');

    const email = `github-${crypto.randomUUID()}@gmail.com`;
    const oauth = {
      id: attempt,
      provider: 'github',
      mode: 'issue',
      returnPath: '/profile',
    } as const;
    jest.mocked(readBrowserContinuation).mockResolvedValueOnce({
      ...proof,
      kind: 'oauth_start',
      facts: oauth,
    });
    jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValueOnce({
      status: 'not_required',
      domain: 'gmail.com',
    });
    jest.mocked(findUserByAuthProvider).mockResolvedValueOnce(null);
    jest.mocked(findUserByEmail).mockResolvedValueOnce(undefined);
    jest.mocked(replaceOAuthStartWithVerification).mockResolvedValueOnce(true);
    jest.mocked(verifyTurnstileJwtValue).mockResolvedValueOnce({
      ok: true,
      payload: { guid: captchaGuid, ip: '203.0.113.7', iat: 0, exp: 1 },
    });

    const stateCookie = legacyOAuthAttemptOptions(options, oauth, true).cookies?.state?.name;
    const fetchEmails = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json([
        { email, verified },
        { email: 'different-mailbox@gmail.com', verified: true },
      ])
    );
    try {
      const response = await withLegacyBrowserAttempt(
        new NextRequest(
          `${origin}/api/auth/callback/github?state=fixture-github-state-1234&code=fixture-code`,
          {
            headers: { origin, cookie: `binding-marker=fixture; ${stateCookie}=sealed-state` },
          }
        ),
        ['callback', 'github'],
        async () => {
          const location = await signIn({
            user: { id: 'fixture', email, name: 'GitHub Fixture' },
            account: {
              type: 'oauth',
              provider: 'github',
              providerAccountId: 'github-fixture',
              access_token: 'fixture-access-token',
            },
          });
          return new Response(null, {
            status: 302,
            headers: typeof location === 'string' ? { location } : {},
          });
        }
      );
      expect(response.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
      expect(fetchEmails).toHaveBeenCalledWith(
        'https://api.github.com/user/emails',
        expect.anything()
      );
      expect(replaceOAuthStartWithVerification).toHaveBeenCalledTimes(1);
      const [, , , storedFacts] = jest.mocked(replaceOAuthStartWithVerification).mock.calls[0];
      expect(JSON.parse(JSON.stringify(storedFacts))).toEqual({
        account: {
          provider: 'github',
          provider_account_id: 'github-fixture',
          google_user_email: email,
          google_user_name: 'GitHub Fixture',
          google_user_image_url: '',
          hosted_domain: '@@github@@',
          display_name: null,
        },
        verifiedEmail: verified,
        githubMailboxProof: null,
        returnPath: '/profile',
      });
    } finally {
      fetchEmails.mockRestore();
    }
  }
);

function settleUnverifiedParkedAppleCallback(email: string) {
  const { createOrUpdateUser: settle } = jest.requireActual<typeof UserModule>('@/lib/user');
  jest.mocked(createOrUpdateUser).mockImplementationOnce(settle);
  jest.mocked(readBrowserContinuation).mockResolvedValueOnce({
    ...proof,
    user_id: null,
    facts: {
      ...proof.facts,
      account: {
        ...proof.facts.account,
        google_user_email: email,
        provider_account_id: `apple-${crypto.randomUUID()}`,
      },
      verifiedEmail: false,
    },
  });
  jest.mocked(findUserByAuthProvider).mockResolvedValueOnce(null);
  return complete();
}

test('refuses a new parked signup whose mailbox was never verified', async () => {
  setUtsBrowserSessionsServed(true);
  const email = `unverified-${crypto.randomUUID()}@gmail.com`;

  const response = await settleUnverifiedParkedAppleCallback(email);

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: 'EMAIL-REQUIRED' });
  expect(jest.mocked(createOrUpdateUser).mock.calls[0]?.[0]).toMatchObject({
    email_verified: false,
  });
  const users = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.google_user_email, email));
  expect(users).toEqual([]);
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('parks a pending link when an unverified callback names a mailbox with another provider', async () => {
  setUtsBrowserSessionsServed(true);
  const owner = await insertTestUserAndGoogleAuth({
    google_user_email: `existing-${crypto.randomUUID()}@gmail.com`,
  });

  const response = await settleUnverifiedParkedAppleCallback(owner.google_user_email);

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: 'DIFFERENT-OAUTH',
    location: '/users/pending-link',
  });
  const links = await db
    .select()
    .from(pending_auth_links)
    .where(eq(pending_auth_links.kilo_user_id, owner.id));
  expect(links).toEqual([
    expect.objectContaining({
      kind: 'existing_account',
      provider: 'apple',
      email: owner.google_user_email,
      consumed_at: null,
    }),
  ]);
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('passes the stored verifiedEmail fact to settlement without an account attestation', async () => {
  jest.mocked(readBrowserContinuation).mockResolvedValueOnce({
    ...proof,
    user_id: null,
    facts: { ...proof.facts, verifiedEmail: true, githubMailboxProof: null },
  });
  jest.mocked(findUserByAuthProvider).mockResolvedValueOnce(null);
  jest.mocked(createOrUpdateUser).mockResolvedValueOnce({
    success: true,
    user: account,
    isNew: true,
  });

  const response = await complete();

  expect(response.status).toBe(200);
  expect(jest.mocked(createOrUpdateUser).mock.calls[0][0]).toMatchObject({
    provider: 'apple',
    email_verified: true,
  });
});

test('an unnamed proof with no park or preflight binding refuses 409 if settlement lands on an existing account', async () => {
  jest.mocked(readBrowserContinuation).mockResolvedValueOnce({
    ...proof,
    user_id: null,
    facts: { ...proof.facts, verifiedEmail: true, githubMailboxProof: null },
  });
  jest.mocked(findUserByAuthProvider).mockResolvedValueOnce(null);
  jest.mocked(findUserByEmail).mockResolvedValueOnce(undefined);
  jest.mocked(createOrUpdateUser).mockResolvedValueOnce({
    success: true,
    user: account,
    isNew: false,
  });

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('returns 409 without publishing when in-transaction auto-link rejects a rotated recovery binding', async () => {
  jest.mocked(findUserByAuthProvider).mockResolvedValue(null);
  jest.mocked(findUserByEmail).mockResolvedValue(account);
  jest.mocked(createOrUpdateUser).mockRejectedValueOnce(new RecoveryBindingMismatchError());

  const response = await complete();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(jest.mocked(createOrUpdateUser).mock.calls[0]?.[8]).toMatchObject({
    expectedRecoveryBinding: browserSessionPepperBinding(account.web_session_pepper ?? null),
  });
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('parks verified email auto-link and consumed email magic-link proofs with target user_id and park-time pepper binding', async () => {
  setUtsBrowserSessionsServed(true);
  const { readAuthOptions } = jest.requireActual<typeof NextAuthOptionsModule>(
    '@/lib/user/next-auth-options'
  );
  const options = await readAuthOptions();
  const signIn = options.callbacks?.signIn;
  if (!signIn) throw new Error('Expected the NextAuth sign-in callback');

  const target = defineTestUser({
    id: 'email-autolink-target',
    google_user_email: 'autolink-target@gmail.com',
    web_session_pepper: 'pre-recovery-park-pepper',
  });
  const initialAuthority = {
    ...authority,
    reservation_action: null,
    reservation_expires_at: null,
    reservation_rotated: false,
  } as BrowserAuthority;
  jest
    .mocked(readBrowserAuthority)
    .mockResolvedValue({ kind: 'initial', authority: initialAuthority });
  const store = new Map<string, BrowserContinuation>();
  jest
    .mocked(storeBrowserContinuation)
    .mockImplementation(async (key, original, init, lifetime = 120) => {
      store.set(key, {
        proof_hash: createHash('sha256').update(key).digest('hex'),
        binding_hash: original.binding_hash,
        generation: original.generation,
        user_id: null,
        captcha_guid: null,
        facts: null,
        expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
        ...init,
      });
      return true;
    });
  jest.mocked(findUserByAuthProvider).mockResolvedValue(null);
  jest.mocked(findUserByEmail).mockResolvedValue(target);

  // Park a consumed email magic-link proof whose pepper rotated even before parking.
  const magicResponse = await withLegacyBrowserAttempt(
    new NextRequest(`${origin}/api/auth/callback/email`, {
      method: 'POST',
      headers: { origin, cookie: 'binding-marker=fixture' },
    }),
    ['callback', 'email'],
    async () => {
      const location = await signIn({
        user: {
          id: `email-${target.google_user_email}`,
          email: target.google_user_email,
          name: 'Target',
          webSessionPepperAtConsume: 'pepper-at-magic-consume',
        } as never,
        account: {
          type: 'credentials',
          provider: 'email',
          providerAccountId: target.google_user_email,
        },
      });
      return new Response(null, {
        status: 302,
        headers: typeof location === 'string' ? { location } : {},
      });
    }
  );
  expect(magicResponse.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
  const storedRows = [...store.values()];
  const mainRow = storedRows.find(
    row => row.facts !== null && typeof row.facts === 'object' && 'account' in row.facts
  );
  const receiptRow = storedRows.find(
    row => row.facts !== null && typeof row.facts === 'object' && 'pepperBinding' in row.facts
  );
  expect(mainRow?.user_id).toBe(target.id);
  expect(receiptRow?.user_id).toBe(target.id);
  expect(receiptRow?.facts).toEqual({
    pepperBinding: browserSessionPepperBinding('pepper-at-magic-consume'),
  });

  // Completing the parked proof after recovery rotated target's pepper must fail closed 409.
  jest
    .mocked(readBrowserContinuation)
    .mockImplementation(async (key, kind) =>
      store.get(key)?.kind === kind ? store.get(key) : undefined
    );
  jest.mocked(consumeBrowserContinuation).mockImplementation(async key => {
    const row = store.get(key);
    store.delete(key);
    return row;
  });
  jest
    .mocked(deleteBrowserContinuation)
    .mockImplementation(async (key, bindingHash, generation, kind) => {
      const row = store.get(key);
      if (row?.binding_hash !== bindingHash || row.generation !== generation || row.kind !== kind)
        return undefined;
      store.delete(key);
      return row;
    });
  jest.mocked(findUserById).mockResolvedValue({
    ...target,
    web_session_pepper: 'post-recovery-pepper',
  });
  const finish = new URL(magicResponse.headers.get('location') ?? '', origin);
  const proofCookie = magicResponse.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ');

  const completion = await POST(
    new NextRequest(
      `${origin}/api/auth/uts/legacy-complete?attempt=${finish.searchParams.get('attempt')}`,
      { method: 'POST', headers: { origin, cookie: `binding-marker=fixture; ${proofCookie}` } }
    )
  );
  expect(completion.status).toBe(409);
  expect(await completion.json()).toEqual({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('parks a verified OAuth auto-link proof without a consume stamp using autoLinkTarget.web_session_pepper', async () => {
  setUtsBrowserSessionsServed(true);
  const { readAuthOptions } = jest.requireActual<typeof NextAuthOptionsModule>(
    '@/lib/user/next-auth-options'
  );
  const options = await readAuthOptions();
  const signIn = options.callbacks?.signIn;
  if (!signIn) throw new Error('Expected the NextAuth sign-in callback');

  const target = defineTestUser({
    id: 'oauth-autolink-target',
    google_user_email: 'oauth-autolink-target@gmail.com',
    web_session_pepper: 'pre-recovery-park-pepper',
  });
  const oauth = {
    id: attempt,
    provider: 'google',
    mode: 'issue',
    returnPath: '/profile',
  } as const;
  const store = new Map<string, BrowserContinuation>();
  jest.mocked(readBrowserContinuation).mockResolvedValueOnce({
    ...proof,
    kind: 'oauth_start',
    facts: oauth,
  });
  jest
    .mocked(replaceOAuthStartWithVerification)
    .mockImplementationOnce(async (_corr, nextKey, original, facts, captcha, userId) => {
      store.set(nextKey, {
        proof_hash: createHash('sha256').update(nextKey).digest('hex'),
        binding_hash: original.binding_hash,
        generation: original.generation,
        kind: 'legacy_sign_in',
        user_id: userId,
        captcha_guid: captcha,
        facts,
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      });
      return true;
    });
  jest
    .mocked(storeBrowserContinuation)
    .mockImplementation(async (key, original, init, lifetime = 120) => {
      store.set(key, {
        proof_hash: createHash('sha256').update(key).digest('hex'),
        binding_hash: original.binding_hash,
        generation: original.generation,
        user_id: null,
        captcha_guid: null,
        facts: null,
        expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
        ...init,
      });
      return true;
    });
  const { findUserIdByAuthProvider } = jest.requireMock<typeof UserModule>('@/lib/user');
  jest.mocked(findUserIdByAuthProvider).mockResolvedValueOnce(null);
  jest.mocked(findUserByEmail).mockResolvedValueOnce(target);
  jest.mocked(verifyTurnstileJwtValue).mockResolvedValueOnce({
    ok: true,
    payload: { guid: captchaGuid, ip: '203.0.113.7', iat: 0, exp: 1 },
  });

  const stateCookie = legacyOAuthAttemptOptions(options, oauth, true).cookies?.state?.name;
  const oauthResponse = await withLegacyBrowserAttempt(
    new NextRequest(
      `${origin}/api/auth/callback/google?state=fixture-google-state-1234&code=fixture-code`,
      {
        headers: { origin, cookie: `binding-marker=fixture; ${stateCookie}=sealed-state` },
      }
    ),
    ['callback', 'google'],
    async () => {
      const location = await signIn({
        user: {
          id: 'google-oauth-sub',
          email: target.google_user_email,
          name: 'OAuth Target',
        },
        account: {
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'google-oauth-sub',
        },
        profile: {
          email: target.google_user_email,
          email_verified: true,
        } as never,
      });
      return new Response(null, {
        status: 302,
        headers: typeof location === 'string' ? { location } : {},
      });
    }
  );
  expect(oauthResponse.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
  const storedRows = [...store.values()];
  const mainRow = storedRows.find(
    row => row.facts !== null && typeof row.facts === 'object' && 'account' in row.facts
  );
  const receiptRow = storedRows.find(
    row => row.facts !== null && typeof row.facts === 'object' && 'pepperBinding' in row.facts
  );
  expect(mainRow?.user_id).toBe(target.id);
  expect(receiptRow?.user_id).toBe(target.id);
  expect(receiptRow?.facts).toEqual({
    pepperBinding: browserSessionPepperBinding('pre-recovery-park-pepper'),
  });
});

test.each([
  { label: 'unlinked email auto-link target', providerAlreadyLinked: false },
  { label: 'already-linked email account (existingId)', providerAlreadyLinked: true },
])(
  'preserves null consume-time pepper across null -> rotated recovery before parking ($label)',
  async ({ providerAlreadyLinked }) => {
    setUtsBrowserSessionsServed(true);
    const { readAuthOptions } = jest.requireActual<typeof NextAuthOptionsModule>(
      '@/lib/user/next-auth-options'
    );
    const options = await readAuthOptions();
    const signIn = options.callbacks?.signIn;
    if (!signIn) throw new Error('Expected the NextAuth sign-in callback');

    // Target's pepper was `null` when verifyAndConsumeMagicLinkToken locked the
    // row, then account recovery rotated it to `'post-recovery-pepper'` BEFORE
    // signIn / parkLegacyBrowserVerification ran.
    const rotatedTarget = defineTestUser({
      id: 'null-pepper-recovery-target',
      google_user_email: 'null-pepper-target@gmail.com',
      web_session_pepper: 'post-recovery-pepper',
    });
    const initialAuthority = {
      ...authority,
      reservation_action: null,
      reservation_expires_at: null,
      reservation_rotated: false,
    } as BrowserAuthority;
    jest
      .mocked(readBrowserAuthority)
      .mockResolvedValue({ kind: 'initial', authority: initialAuthority });
    const store = new Map<string, BrowserContinuation>();
    jest
      .mocked(storeBrowserContinuation)
      .mockImplementation(async (key, original, init, lifetime = 120) => {
        store.set(key, {
          proof_hash: createHash('sha256').update(key).digest('hex'),
          binding_hash: original.binding_hash,
          generation: original.generation,
          user_id: null,
          captcha_guid: null,
          facts: null,
          expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
          ...init,
        });
        return true;
      });
    const { findUserIdByAuthProvider } = jest.requireMock<typeof UserModule>('@/lib/user');
    jest
      .mocked(findUserIdByAuthProvider)
      .mockResolvedValue(providerAlreadyLinked ? rotatedTarget.id : null);
    jest
      .mocked(findUserByAuthProvider)
      .mockResolvedValue(
        providerAlreadyLinked ? { userId: rotatedTarget.id, user: rotatedTarget } : null
      );
    jest.mocked(findUserByEmail).mockResolvedValue(rotatedTarget);

    const magicResponse = await withLegacyBrowserAttempt(
      new NextRequest(`${origin}/api/auth/callback/email`, {
        method: 'POST',
        headers: { origin, cookie: 'binding-marker=fixture' },
      }),
      ['callback', 'email'],
      async () => {
        const location = await signIn({
          user: {
            id: `email-${rotatedTarget.google_user_email}`,
            email: rotatedTarget.google_user_email,
            name: 'Null Pepper Target',
            webSessionPepperAtConsume: null,
          } as never,
          account: {
            type: 'credentials',
            provider: 'email',
            providerAccountId: rotatedTarget.google_user_email,
          },
        });
        return new Response(null, {
          status: 302,
          headers: typeof location === 'string' ? { location } : {},
        });
      }
    );
    expect(magicResponse.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
    const storedRows = [...store.values()];
    const receiptRow = storedRows.find(
      row => row.facts !== null && typeof row.facts === 'object' && 'pepperBinding' in row.facts
    );
    expect(receiptRow?.user_id).toBe(rotatedTarget.id);
    // Receipt MUST carry the pre-recovery `null` binding, never the live post-recovery pepper.
    expect(receiptRow?.facts).toEqual({
      pepperBinding: browserSessionPepperBinding(null),
    });

    jest
      .mocked(readBrowserContinuation)
      .mockImplementation(async (key, kind) =>
        store.get(key)?.kind === kind ? store.get(key) : undefined
      );
    jest.mocked(consumeBrowserContinuation).mockImplementation(async key => {
      const row = store.get(key);
      store.delete(key);
      return row;
    });
    jest
      .mocked(deleteBrowserContinuation)
      .mockImplementation(async (key, bindingHash, generation, kind) => {
        const row = store.get(key);
        if (row?.binding_hash !== bindingHash || row.generation !== generation || row.kind !== kind)
          return undefined;
        store.delete(key);
        return row;
      });
    jest.mocked(findUserById).mockResolvedValue(rotatedTarget);
    const finish = new URL(magicResponse.headers.get('location') ?? '', origin);
    const proofCookie = magicResponse.headers
      .getSetCookie()
      .map(value => value.split(';')[0])
      .join('; ');

    const completion = await POST(
      new NextRequest(
        `${origin}/api/auth/uts/legacy-complete?attempt=${finish.searchParams.get('attempt')}`,
        { method: 'POST', headers: { origin, cookie: `binding-marker=fixture; ${proofCookie}` } }
      )
    );
    expect(completion.status).toBe(409);
    expect(await completion.json()).toEqual({
      status: 'refused',
      error: 'fresh_sign_in_required',
    });
    expect(createOrUpdateUser).not.toHaveBeenCalled();
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  }
);

test('a refused ChatGPT publication never offers a connection', async () => {
  jest.mocked(readBrowserContinuation).mockResolvedValue(chatGptProof);
  jest.mocked(publishBrowserAuthority).mockResolvedValue(null);
  const response = await complete();
  expect(response.status).toBe(409);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.json()).toEqual({ status: 'refused', error: 'fresh_sign_in_required' });
});

test.each([true, false])(
  'ChatGPT proof offers BYOK for a matching current UTS account only: %s',
  async matches => {
    const handoffId = '8351b4fe-fa96-47d5-ab13-d449828c8e36';
    jest.mocked(readBrowserContinuation).mockResolvedValue({
      ...chatGptProof,
      facts: { ...chatGptProof.facts, utsImportHandoffId: handoffId },
    });
    jest.mocked(getBrowserSessionState).mockResolvedValue({
      status: 'signed_in',
      family: 'uts',
      expires: '2099-01-01T00:00:00Z',
      isNewUser: false,
    });
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: matches ? account : { ...account, id: 'different-fixture' },
      browserSessionFamily: 'uts',
      authFailedResponse: null,
    });
    const response = await complete();
    expect(response.status).toBe(matches ? 200 : 409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toEqual(
      matches
        ? { status: 'current', location: '/profile', offerChatGptConnection: true }
        : { status: 'refused', error: 'different_browser_account' }
    );
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
    expect(discardUtsAuthHandoff).toHaveBeenCalledWith(handoffId);
    expect(recordAcceptedUtsAccountImport).not.toHaveBeenCalled();
  }
);

test.each(['lost claim', 'foreign origin', 'wrong original binding'])(
  '%s cannot reach account writes or issuance',
  async fault => {
    if (fault === 'lost claim')
      jest.mocked(consumeBrowserContinuation).mockResolvedValue(undefined);
    if (fault === 'wrong original binding') {
      jest
        .mocked(readBrowserContinuation)
        .mockResolvedValue({ ...proof, binding_hash: 'other-binding-fixture' });
    }
    const response = await complete(
      cookie,
      fault === 'foreign origin' ? 'https://other.example.test' : origin
    );
    expect(response.status).toBe(fault === 'foreign origin' ? 403 : 409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(createOrUpdateUser).not.toHaveBeenCalled();
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  }
);

test('a parked guided proof is rejected with 404 on an unregistered deployment', async () => {
  setUtsBrowserSessionsServed(false);
  try {
    const guided = {
      ...proof,
      facts: { ...proof.facts, returnPath: '/users/move-account', guidedProof: true },
    };
    jest.mocked(readBrowserContinuation).mockResolvedValue(guided);
    jest.mocked(consumeBrowserContinuation).mockResolvedValue(guided);
    const response = await complete();
    expect(response.status).toBe(404);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(consumeBrowserContinuation).not.toHaveBeenCalled();
    expect(createOrUpdateUser).not.toHaveBeenCalled();
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  } finally {
    restoreDeployment();
  }
});

test('a parked signup proof is refused, not settled, after the flow is gone', async () => {
  const signupProof = {
    ...proof,
    user_id: null,
    facts: {
      ...proof.facts,
      signup: true,
      returnPath: '/users/after-sign-in?signup=true&callbackPath=%2Fprofile',
    },
  };
  jest.mocked(readBrowserContinuation).mockResolvedValue(signupProof);
  jest.mocked(consumeBrowserContinuation).mockResolvedValue(signupProof);
  jest.mocked(findUserByAuthProvider).mockResolvedValue(null);

  const response = await complete();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: 'fresh_sign_in_required' });
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});

test('post-publication audit and posture errors cannot discard the committed cookies', async () => {
  jest.mocked(recordAuthEvent).mockRejectedValue(new Error('fixture audit outage'));
  jest.mocked(scheduleNewSignInCheck).mockRejectedValue(new Error('fixture notice outage'));
  const response = await complete();
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()).toEqual(publishedCookies);
  expect(recordAuthEvent).toHaveBeenCalledWith(
    { route: '/api/auth/uts/legacy-complete', ip: null },
    {
      action: 'auth.sign_in',
      method: 'apple',
      outcome: 'success',
      userId: account.id,
      email: account.google_user_email,
    }
  );
});

test('the bridge publication writes a durable sign-in row attributed to the user', async () => {
  const durableUser = { ...account, id: `legacy-durable-${crypto.randomUUID()}` };
  jest.mocked(createOrUpdateUser).mockResolvedValue({
    success: true,
    user: durableUser,
    isNew: false,
  });
  jest
    .mocked(recordAuthEvent)
    .mockImplementation(
      jest.requireActual<typeof AuthAuditModule>('@/lib/auth/auth-audit').recordAuthEvent
    );

  const response = await complete();
  expect(response.status).toBe(200);
  const rows = await db
    .select()
    .from(auth_audit_logs)
    .where(eq(auth_audit_logs.user_id, durableUser.id));
  expect(rows).toEqual([
    expect.objectContaining({
      action: 'auth.sign_in',
      outcome: 'success',
      method: 'apple',
      user_id: durableUser.id,
    }),
  ]);
});

test('an issuer outage or an unconfirmed prior retirement gives a cookie-free 503', async () => {
  jest
    .mocked(getBrowserSessionState)
    .mockResolvedValueOnce({ status: 'unavailable', retryAfterSeconds: 7 });
  const outage = await complete();
  expect(outage.status).toBe(503);
  expect(outage.headers.get('retry-after')).toBe('7');
  expect(outage.headers.getSetCookie()).toEqual([]);
  expect(consumeBrowserContinuation).not.toHaveBeenCalled();

  jest
    .mocked(getBrowserSessionState)
    .mockResolvedValueOnce({ status: 'signed_out', retirement: 'pending' });
  jest
    .mocked(endBrowserSession)
    .mockResolvedValueOnce({ kind: 'retry', reason: 'unavailable', retryAfterSeconds: 11 });
  const pending = await complete(`${cookie}; __Host-kilo-web-session=fixture`);
  expect(pending.status).toBe(503);
  expect(pending.headers.get('retry-after')).toBe('11');
  expect(pending.headers.getSetCookie()).toEqual([]);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
  expect(consumeBrowserContinuation).not.toHaveBeenCalled();
  expect(releaseBrowserAuthority).not.toHaveBeenCalled();

  jest
    .mocked(getBrowserSessionState)
    .mockResolvedValue({ status: 'signed_out', retirement: 'pending' });
  jest.mocked(ownsBrowserReservation).mockReturnValue(true);
  jest.mocked(endBrowserSession).mockResolvedValueOnce({
    kind: 'ended',
    setCookies: ['unscoped-must-not-forward'],
    othersEnded: true,
  });
  const retried = await complete(`${cookie}; __Host-kilo-web-session=fixture`);
  expect(retried.status).toBe(200);
  expect(retried.headers.getSetCookie()).toEqual(publishedCookies);
  expect(reserveBrowserAuthority).toHaveBeenCalledTimes(1);
  expect(consumeBrowserContinuation).toHaveBeenCalledWith(
    receipt,
    authority,
    'legacy_sign_in',
    'issue',
    receipt,
    `legacy-retirement:${receipt}`
  );
  expect(createOrUpdateUser).toHaveBeenCalledTimes(1);
  expect(publishBrowserAuthority).toHaveBeenCalledTimes(1);
});

test.each([true, false])(
  'an existing UTS authority is not replaced, matching account: %s',
  async same => {
    jest.mocked(getBrowserSessionState).mockResolvedValue({
      status: 'signed_in',
      family: 'uts',
      expires: '2099-01-01T00:00:00.000Z',
      isNewUser: false,
    });
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: same ? account : { ...account, id: 'other-account-fixture' },
      browserSessionFamily: 'uts',
      authFailedResponse: null,
    });
    const response = await complete();
    expect(response.status).toBe(same ? 200 : 409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toMatchObject(
      same
        ? { status: 'current', location: '/profile' }
        : { status: 'refused', error: 'different_browser_account' }
    );
    if (same)
      expect(consumeBrowserContinuation).toHaveBeenCalledWith(
        receipt,
        authority,
        'legacy_sign_in',
        null
      );
    else expect(consumeBrowserContinuation).not.toHaveBeenCalled();
    expect(endBrowserSession).not.toHaveBeenCalled();
    expect(createOrUpdateUser).not.toHaveBeenCalled();
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
  }
);

test('a terminal publication failure cannot replay the consumed account effect', async () => {
  jest.mocked(consumeBrowserContinuation).mockImplementationOnce(async () => {
    jest.mocked(readBrowserContinuation).mockResolvedValue(undefined);
    return proof;
  });
  jest.mocked(publishBrowserAuthority).mockResolvedValueOnce(null);
  const failed = await complete();
  expect(failed.status).toBe(409);
  expect(await failed.json()).toEqual({ status: 'refused', error: 'fresh_sign_in_required' });
  expect(failed.headers.getSetCookie()).toEqual([]);
  expect((await complete()).status).toBe(409);
  expect(consumeBrowserContinuation).toHaveBeenCalledTimes(1);
  expect(releaseBrowserAuthority).toHaveBeenCalledTimes(1);
  expect(releaseBrowserAuthority).toHaveBeenCalledWith(authority, receipt);
  expect(createOrUpdateUser).toHaveBeenCalledTimes(1);
  expect(publishBrowserAuthority).toHaveBeenCalledTimes(1);
});

test('rollback requires a fresh ended-generation proof and never adopts an older raw session', async () => {
  jest
    .mocked(browserSessionSetup)
    .mockImplementation((_runtime, _fetch, mode) => (mode === 'existing' ? setup : null));
  const ended = { ...authority, state: 'ended' } as const;
  const header = `${cookie}; next-auth.session-token=old-unscoped`;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority: ended });
  expect((await complete(header)).status).toBe(409);
  expect(consumeBrowserContinuation).not.toHaveBeenCalled();

  const reauthProof = { ...proof, facts: { ...(proof.facts as object), scopedReauth: true } };
  jest
    .mocked(readBrowserContinuation)
    .mockResolvedValue({ ...reauthProof, generation: 'older-generation' });
  expect((await complete(header)).status).toBe(409);
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();

  jest.mocked(readBrowserContinuation).mockResolvedValue(reauthProof);
  const fresh = await complete(header);
  expect(fresh.status).toBe(200);
  expect(fresh.headers.getSetCookie()).toEqual(publishedCookies);
  expect(consumeBrowserContinuation).toHaveBeenCalledWith(
    receipt,
    ended,
    'legacy_sign_in',
    'issue'
  );
  expect(getUserFromAuth).not.toHaveBeenCalled();
  expect(getBrowserSessionState).not.toHaveBeenCalled();
  expect(endBrowserSession).not.toHaveBeenCalled();
});

// A browser whose UTS session was ended (`/api/auth/uts/end`) keeps an ended generation without
// the rollout marker; when UTS serves the browser, completion refuses the legacy reauth with 409.
test('a reauth from an ended generation runs start, callback park and completion refusal', async () => {
  const ended = {
    ...authority,
    state: 'ended',
    last_end_hash: 'end-operation-hash',
    reservation_action: null,
    reservation_expires_at: null,
    reservation_rotated: false,
  } as BrowserAuthority;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority: ended });
  setUtsBrowserSessionsServed(true);
  const store = new Map<string, BrowserContinuation>();
  jest
    .mocked(storeBrowserContinuation)
    .mockImplementation(async (key, original, init, lifetime = 120) => {
      store.set(key, {
        proof_hash: createHash('sha256').update(key).digest('hex'),
        binding_hash: original.binding_hash,
        generation: original.generation,
        user_id: null,
        captcha_guid: null,
        facts: null,
        expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
        ...init,
      });
      return true;
    });
  jest
    .mocked(deleteBrowserContinuation)
    .mockImplementation(async (key, bindingHash, generation, kind) => {
      const row = store.get(key);
      if (row?.binding_hash !== bindingHash || row.generation !== generation || row.kind !== kind)
        return undefined;
      store.delete(key);
      return row;
    });
  jest
    .mocked(readBrowserContinuation)
    .mockImplementation(async (key, kind) =>
      store.get(key)?.kind === kind ? store.get(key) : undefined
    );
  jest
    .mocked(replaceOAuthStartWithVerification)
    .mockImplementation(async (key, next, expected, facts, captcha, userId) => {
      const row = store.get(key);
      if (row?.binding_hash !== expected.binding_hash || row.generation !== expected.generation)
        return false;
      store.delete(key);
      store.set(next, {
        ...row,
        proof_hash: createHash('sha256').update(next).digest('hex'),
        kind: 'legacy_sign_in',
        facts,
        captcha_guid: captcha,
        user_id: userId,
      });
      return true;
    });
  jest.mocked(consumeBrowserContinuation).mockImplementation(async key => {
    const row = store.get(key);
    store.delete(key);
    return row;
  });

  const state = 'ended-generation-reauth-state';
  const base = { providers: [] } as NextAuthOptions;
  const started = await withLegacyBrowserAttempt(
    new NextRequest(`${origin}/api/auth/signin/google`, {
      method: 'POST',
      headers: { origin, cookie: 'binding-marker=fixture' },
      body: new URLSearchParams({ callbackUrl: '/profile' }),
    }),
    ['signin', 'google'],
    async (oauth, secure = false) => {
      if (!oauth) throw new Error('Expected a checked provider start');
      const name = legacyOAuthAttemptOptions(base, oauth, secure).cookies?.state?.name;
      return Response.json(
        { url: `https://accounts.example.test/authorize?state=${state}` },
        { headers: { 'set-cookie': `${name}=sealed-state; Path=/; HttpOnly; Secure` } }
      );
    },
    'reauth'
  );
  expect(started.status).toBe(200);

  const stateCookie = started.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ');
  const callback = await withLegacyBrowserAttempt(
    new NextRequest(`${origin}/api/auth/callback/google?state=${state}&code=synthetic-code`, {
      headers: { origin, cookie: `binding-marker=fixture; ${stateCookie}` },
    }),
    ['callback', 'google'],
    async () => {
      const location = await parkLegacyBrowserVerification(
        { ...proof.facts, account: { ...proof.facts.account, provider: 'google' } },
        captchaGuid,
        account.id
      );
      return new Response(null, { status: 302, headers: location === null ? {} : { location } });
    },
    'reauth'
  );
  const finish = new URL(callback.headers.get('location') ?? '', origin);
  expect(finish.pathname).toBe('/users/sign_in/finish');
  const proofCookie = callback.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ');

  const response = await POST(
    new NextRequest(
      `${origin}/api/auth/uts/legacy-complete?attempt=${finish.searchParams.get('attempt')}`,
      { method: 'POST', headers: { origin, cookie: `binding-marker=fixture; ${proofCookie}` } }
    )
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    status: 'refused',
    error: 'fresh_sign_in_required',
  });
  expect(createOrUpdateUser).not.toHaveBeenCalled();
  expect(publishBrowserAuthority).not.toHaveBeenCalled();
});
