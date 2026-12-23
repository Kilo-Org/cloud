import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  pending_auth_links,
  user_auth_provider,
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import {
  accountHasVerifiedPrimaryAddress,
  createOrUpdateUser,
  RecoveryBindingMismatchError,
} from '@/lib/user';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { POST } from './route';
import type {
  BrowserAuthority,
  BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import {
  consumeBrowserContinuation,
  ownsBrowserReservation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getImpactTrackingContextFromAuthFlow } from '@/lib/user/next-auth-options';

jest.mock('@/lib/auth/uts-account-import', () => {
  const actual = jest.requireActual('@/lib/auth/uts-account-import');
  return {
    ...actual,
    discardUtsAuthHandoff: jest.fn(),
    noteUtsAuthMethodReceipt: jest.fn(),
    recordAcceptedUtsAccountImport: jest.fn(),
    utsAuthMethodReceipt: jest.fn(),
  };
});
jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: jest.fn() }),
  headers: async () => new Headers(),
}));
jest.mock('@/lib/auth/verify-turnstile-jwt', () => ({
  ...jest.requireActual('@/lib/auth/verify-turnstile-jwt'),
  verifyTurnstileJwtValue: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveSsoAuthorityForDomain: jest.fn(async () => ({ status: 'not_required' })),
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
    recordAuthEvent: jest.fn(async () => {}),
  };
});
jest.mock('@/lib/auth/web-sign-in-device', () => ({ readWebSignInDeviceCookie: () => null }));
jest.mock('@/lib/auth/new-sign-in-check', () => ({
  scheduleNewSignInCheck: jest.fn(async () => {}),
}));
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

const createdUserIds: string[] = [];

async function makeAccountWithGoogle() {
  const id = randomUUID();
  const email = `${id}@gmail.com`;
  const subject = `google-${id}`;
  const user = await insertTestUser({ id, google_user_email: email });
  createdUserIds.push(user.id);
  await db.insert(user_auth_provider).values({
    kilo_user_id: user.id,
    provider: 'google',
    provider_account_id: subject,
    email,
    avatar_url: '',
    hosted_domain: null,
  });
  return { user, email, subject };
}

async function attemptAutoLink(email: string) {
  return createOrUpdateUser(
    {
      google_user_email: email,
      google_user_name: 'Legacy Completer',
      google_user_image_url: '',
      hosted_domain: null,
      provider: 'apple',
      provider_account_id: `apple-${randomUUID()}`,
      email_verified: true,
    },
    undefined,
    true
  );
}

async function providersOf(userId: string) {
  return (
    await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, userId))
  ).map(row => row.provider);
}

afterEach(async () => {
  if (createdUserIds.length === 0) return;
  await db
    .delete(uts_auth_import_handoffs)
    .where(inArray(uts_auth_import_handoffs.user_id, createdUserIds));
  await db
    .delete(uts_mailbox_proof_corrections)
    .where(inArray(uts_mailbox_proof_corrections.user_id, createdUserIds));
  await db
    .delete(pending_auth_links)
    .where(inArray(pending_auth_links.kilo_user_id, createdUserIds));
  await clearUtsCopyFixtures(createdUserIds);
  await deleteTransactionalEmailLogForUsers(createdUserIds);
  await db
    .delete(user_auth_provider)
    .where(inArray(user_auth_provider.kilo_user_id, createdUserIds));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  createdUserIds.length = 0;
});

it.each([
  ['deleted', { deleted: true }],
  ['mailbox_unconfirmed', { mailbox_unconfirmed: true }],
  ['hold_required', { hold_required: true }],
] as const)(
  'never auto-links legacy email sign-in onto a %s quarantined account',
  async (_label, state) => {
    const { user, email } = await makeAccountWithGoogle();
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 7,
      ...state,
    });

    await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(false);
    const result = await attemptAutoLink(email);
    expect(result).toMatchObject({
      success: false,
      error: 'DIFFERENT-OAUTH',
      accountHasVerifiedPrimaryAddress: false,
    });
    expect(await providersOf(user.id)).toEqual(['google']);
  }
);

it('blocks auto-linking while a mailbox proof correction or active handoff hold exists', async () => {
  const corrected = await makeAccountWithGoogle();
  await db.insert(uts_mailbox_proof_corrections).values({
    id: randomUUID(),
    user_id: corrected.user.id,
    provider: 'google',
    provider_account_id: corrected.subject,
    expected_verified_email: corrected.email,
    observed_at: new Date().toISOString(),
  });
  await expect(accountHasVerifiedPrimaryAddress(corrected.user.id)).resolves.toBe(false);
  expect(await attemptAutoLink(corrected.email)).toMatchObject({
    success: false,
    error: 'DIFFERENT-OAUTH',
    accountHasVerifiedPrimaryAddress: false,
  });

  const held = await makeAccountWithGoogle();
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: held.user.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'google',
    receipt_method: held.subject,
    receipt_at: new Date().toISOString(),
    hold_until: new Date(Date.now() + 60_000).toISOString(),
  });
  await expect(accountHasVerifiedPrimaryAddress(held.user.id)).resolves.toBe(false);
  expect(await attemptAutoLink(held.email)).toMatchObject({
    success: false,
    error: 'DIFFERENT-OAUTH',
    accountHasVerifiedPrimaryAddress: false,
  });
  expect(await providersOf(held.user.id)).toEqual(['google']);
});

it.each([
  [
    'receipt-only observation',
    { observedAt: new Date().toISOString(), sourceEnvironment: 'production' },
  ],
  ['malformed observation', 'not-an-observation'],
  [
    'non-production proof while serving production',
    {
      provider: 'google',
      providerAccountId: 'subject-fixture',
      subject: 'subject-fixture',
      issuer: 'https://accounts.google.com',
      clientId: 'client',
      googleHostedDomain: null,
      verifiedEmail: 'placeholder@gmail.com',
      observedAt: new Date().toISOString(),
      sourceEnvironment: 'staging',
    },
  ],
])('does not auto-link through a %s', async (label, stored) => {
  const original = {
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
  };
  if (label === 'non-production proof while serving production') {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
  }
  try {
    const { user, email, subject } = await makeAccountWithGoogle();
    const proof =
      label === 'non-production proof while serving production'
        ? { ...(stored as object), providerAccountId: subject, subject, verifiedEmail: email }
        : stored;
    await db
      .update(user_auth_provider)
      .set({ uts_import_proof: proof as never })
      .where(eq(user_auth_provider.kilo_user_id, user.id));

    await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(false);
    expect(await attemptAutoLink(email)).toMatchObject({
      success: false,
      error: 'DIFFERENT-OAUTH',
      accountHasVerifiedPrimaryAddress: false,
    });
    expect(await providersOf(user.id)).toEqual(['google']);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

it('withdraws a verified primary while a handoff receipt is unresolved and restores it after a newer proof', async () => {
  const { user, email, subject } = await makeAccountWithGoogle();
  const receiptAt = new Date(Date.now() - 60_000).toISOString();
  await db.insert(uts_auth_import_handoffs).values({
    id: randomUUID(),
    user_id: user.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    cancelled: false,
    receipt_provider: 'google',
    receipt_method: subject,
    receipt_at: receiptAt,
    hold_until: new Date(Date.now() - 30_000).toISOString(),
  });

  await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(false);
  expect(await attemptAutoLink(email)).toMatchObject({
    success: false,
    error: 'DIFFERENT-OAUTH',
    accountHasVerifiedPrimaryAddress: false,
  });

  await db
    .update(user_auth_provider)
    .set({
      uts_import_proof: {
        provider: 'google',
        providerAccountId: subject,
        subject,
        issuer: 'https://accounts.google.com',
        clientId: 'client',
        googleHostedDomain: null,
        verifiedEmail: email,
        observedAt: new Date(Date.now() - 20_000).toISOString(),
        sourceEnvironment: 'production',
      },
    })
    .where(eq(user_auth_provider.kilo_user_id, user.id));

  await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(true);
  const linked = await attemptAutoLink(email);
  expect(linked).toMatchObject({ success: true });
  expect(await providersOf(user.id)).toEqual(expect.arrayContaining(['google', 'apple']));
});

it('keeps legacy proofless accounts auto-linking when not quarantined', async () => {
  const { user, email } = await makeAccountWithGoogle();
  await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(true);
  const result = await attemptAutoLink(email);
  expect(result).toMatchObject({ success: true });
  expect(await providersOf(user.id)).toEqual(expect.arrayContaining(['google', 'apple']));
});

describe('POST /api/auth/uts/legacy-complete quarantine boundary', () => {
  const origin = 'https://app.example.test';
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
  const attempt = '8351b4fe-fa96-47d5-ab13-d449828c8e48';
  const cookie = `binding-marker=fixture; __Host-kilo-web-sign-in-proof-${authority.generation}-${attempt}=${receipt}`;
  const captchaGuid = 'fc3f7d41-7a71-4d3b-bebc-2bb8a50b792f';

  const proofFor = (email: string): BrowserContinuation => ({
    proof_hash: createHash('sha256').update(receipt).digest('hex'),
    binding_hash: authority.binding_hash,
    generation: authority.generation,
    kind: 'legacy_sign_in',
    expires_at: '2099-01-01T00:00:00Z',
    user_id: null,
    captcha_guid: captchaGuid,
    facts: {
      account: {
        google_user_email: email,
        google_user_name: 'Legacy Completer',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'apple',
        provider_account_id: `apple-${randomUUID()}`,
      },
      verifiedEmail: true,
      githubMailboxProof: null,
      returnPath: '/profile',
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(browserSessionSetup).mockReturnValue(setup);
    jest.mocked(getImpactTrackingContextFromAuthFlow).mockResolvedValue({
      affiliateTrackingId: null,
      trackingContext: {},
    });
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
    jest.mocked(getBrowserSessionState).mockResolvedValue({ status: 'signed_out' });
    jest.mocked(ownsBrowserReservation).mockReturnValue(false);
    jest.mocked(servesUtsBrowserSignIn).mockReturnValue(false);
    jest.mocked(publishBrowserAuthority).mockResolvedValue([]);
    jest.mocked(releaseBrowserAuthority).mockResolvedValue(undefined);
  });

  it.each([
    [
      'authority quarantine',
      async (account: { id: string }) => {
        await db.insert(uts_web_authority_versions).values({
          stream: 'user',
          subject: account.id,
          source_version: 9,
          mailbox_unconfirmed: true,
        });
      },
    ],
    [
      'withdrawn handoff receipt',
      async (account: { id: string; subject: string }) => {
        await db.insert(uts_auth_import_handoffs).values({
          id: randomUUID(),
          user_id: account.id,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          cancelled: false,
          receipt_provider: 'google',
          receipt_method: account.subject,
          receipt_at: new Date(Date.now() - 3_600_000).toISOString(),
          hold_until: new Date(Date.now() - 3_600_000).toISOString(),
        });
      },
    ],
  ])(
    'refuses live session issuance and creates a non-email-code pending link for a %s',
    async (_label, prepare) => {
      const { user, email, subject } = await makeAccountWithGoogle();
      await prepare({ id: user.id, subject });
      const proof = proofFor(email);
      jest.mocked(readBrowserContinuation).mockResolvedValue(proof);
      jest.mocked(consumeBrowserContinuation).mockResolvedValue(proof);

      const response = await POST(
        new NextRequest(`${origin}/api/auth/uts/legacy-complete?attempt=${attempt}`, {
          method: 'POST',
          headers: { origin, cookie },
        })
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        status: 'refused',
        error: 'DIFFERENT-OAUTH',
        location: '/users/pending-link',
      });
      expect(publishBrowserAuthority).not.toHaveBeenCalled();
      expect(response.headers.getSetCookie().some(c => c.includes('__Host-kilo-web-session'))).toBe(
        false
      );
      const rows = await db
        .select()
        .from(pending_auth_links)
        .where(eq(pending_auth_links.kilo_user_id, user.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: 'apple', email_code_allowed: false });
    }
  );

  it('fails closed with 409 when an unnamed email auto-link target rotates its pepper before settlement', async () => {
    const { user, email } = await makeAccountWithGoogle();
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: 'pre-recovery-auto-link-pepper' })
      .where(eq(kilocode_users.id, user.id));
    const proof = proofFor(email);
    jest.mocked(readBrowserContinuation).mockResolvedValue(proof);
    // Simulate sign-out-everywhere or account recovery rotating the target
    // account's pepper after preflight read the auto-link target and before
    // settlement links the new provider.
    jest.mocked(consumeBrowserContinuation).mockImplementationOnce(async () => {
      await db
        .update(kilocode_users)
        .set({ web_session_pepper: 'rotated-after-preflight-pepper' })
        .where(eq(kilocode_users.id, user.id));
      return proof;
    });

    const response = await POST(
      new NextRequest(`${origin}/api/auth/uts/legacy-complete?attempt=${attempt}`, {
        method: 'POST',
        headers: { origin, cookie },
      })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      status: 'refused',
      error: 'fresh_sign_in_required',
    });
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
    // The rotation refused before createOrUpdateUser, so Apple was not attached.
    expect(await providersOf(user.id)).toEqual(['google']);
  });

  it('refuses provider insertion inside linkAuthProviderToUser FOR UPDATE when pepper rotates concurrently', async () => {
    const { user, email } = await makeAccountWithGoogle();
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: 'pre-link-race-pepper' })
      .where(eq(kilocode_users.id, user.id));
    const preRaceBinding = browserSessionPepperBinding('pre-link-race-pepper');

    // Hold the kilocode_users row lock while rotating web_session_pepper (as
    // resetAccountToMagicLink / revokeWebSessions does), then start
    // createOrUpdateUser with the pre-race binding. Once recovery commits,
    // linkAuthProviderToUser acquires FOR UPDATE, sees the rotated pepper,
    // throws RecoveryBindingMismatchError, and inserts no provider row.
    const lockAcquired = Promise.withResolvers<number>();
    const releaseRecovery = Promise.withResolvers<void>();
    const recoveryTx = db.transaction(async tx => {
      const pidResult = await tx.execute<{ pid: number | string }>(
        sql`SELECT pg_backend_pid() AS pid`
      );
      const pid = Number(pidResult.rows[0]?.pid);
      await tx
        .update(kilocode_users)
        .set({ web_session_pepper: 'post-link-race-pepper' })
        .where(eq(kilocode_users.id, user.id));
      lockAcquired.resolve(pid);
      await releaseRecovery.promise;
    });

    let linkAttempt: Promise<unknown> | undefined;
    try {
      const recoveryPid = await Promise.race([
        lockAcquired.promise,
        recoveryTx.then(() => {
          throw new Error('recoveryTx completed before acquiring kilocode_users row lock');
        }),
      ]);
      let linkSettled = false;
      linkAttempt = createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Legacy Completer',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'apple',
          provider_account_id: `apple-${randomUUID()}`,
          email_verified: true,
        },
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        { expectedRecoveryBinding: preRaceBinding }
      ).finally(() => {
        linkSettled = true;
      });
      // Attach a rejection handler early so a fast failure before `await expect(linkAttempt)`
      // never triggers an unhandledRejection while awaiting `recoveryTx`.
      void linkAttempt.catch(() => undefined);
      // Wait deterministically on Postgres lock telemetry until linkAuthProviderToUser
      // blocks on recoveryTx's FOR UPDATE lock on kilocode_users.
      const deadline = Date.now() + 5_000;
      let blockedByRecovery = false;
      while (!linkSettled && !blockedByRecovery && Date.now() < deadline) {
        const waiters = await db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${recoveryPid} = ANY(pg_blocking_pids(pid))`
        );
        blockedByRecovery = waiters.rows.length > 0;
        if (!blockedByRecovery && !linkSettled) {
          // Brief backoff between real Postgres lock-table polls so CI does not busy-spin.
          const { promise: backoff, resolve: resume } = Promise.withResolvers<void>();
          setTimeout(resume, 10);
          await backoff;
        }
      }
      expect(blockedByRecovery).toBe(true);
      expect(linkSettled).toBe(false);
      releaseRecovery.resolve();
      await recoveryTx;

      await expect(linkAttempt).rejects.toBeInstanceOf(RecoveryBindingMismatchError);
      expect(await providersOf(user.id)).toEqual(['google']);
    } finally {
      releaseRecovery.resolve();
      await recoveryTx.catch(() => undefined);
      await linkAttempt?.catch(() => undefined);
    }
  });

  it('fails closed with 409 and commits zero provider rows when an unbound proof races with a newly created account', async () => {
    const racedId = randomUUID();
    const email = `${racedId}@gmail.com`;
    const proof = proofFor(email);
    jest.mocked(readBrowserContinuation).mockResolvedValue(proof);
    // At preflight no account exists for `email`, so `expectedRecoveryBinding`
    // is `null`. Right before settlement, another flow creates a Google account
    // for `email`. The in-transaction `expectedRecoveryBinding: null` guard
    // must reject before inserting `user_auth_provider`.
    jest.mocked(consumeBrowserContinuation).mockImplementationOnce(async () => {
      const created = await insertTestUser({ id: racedId, google_user_email: email });
      createdUserIds.push(created.id);
      await db.insert(user_auth_provider).values({
        kilo_user_id: created.id,
        provider: 'google',
        provider_account_id: `google-${racedId}`,
        email,
        avatar_url: '',
        hosted_domain: null,
      });
      return proof;
    });

    const response = await POST(
      new NextRequest(`${origin}/api/auth/uts/legacy-complete?attempt=${attempt}`, {
        method: 'POST',
        headers: { origin, cookie },
      })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      status: 'refused',
      error: 'fresh_sign_in_required',
    });
    expect(publishBrowserAuthority).not.toHaveBeenCalled();
    // The link transaction aborted before INSERT, so Apple was never committed.
    expect(await providersOf(racedId)).toEqual(['google']);
  });
});
