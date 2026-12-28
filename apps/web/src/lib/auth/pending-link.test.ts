import { eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  magic_link_tokens,
  pending_auth_links,
  user_auth_provider,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { sendNewSignInMethodEmail } from '@kilocode/web-shared/lib/email';
import {
  accountHasVerifiedPrimaryAddress,
  linkAccountToExistingUser,
  type CreateOrUpdateUserArgs,
} from '@/lib/user';
import {
  cleanupExpiredPendingAuthLinks,
  completePendingLink,
  createPendingLink,
  createPendingLinkForDifferentOAuth,
  getPendingLinkMethods,
  hashPendingLinkSecret,
  issuePendingLinkEmailCode,
  MAX_EMAIL_CODE_SENDS_PER_PENDING_LINK,
  releaseEmailCodeSend,
  resolvePendingLinkForUser,
  resolveStoredPendingLinkForUser,
} from './pending-link';
import type * as UserModule from '@/lib/user';
import { scheduleUtsAuthObservation } from './uts-account-import';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendNewSignInMethodEmail: jest.fn(async () => ({ sent: true })),
}));
jest.mock('@/lib/user', () => {
  const actual = jest.requireActual<typeof UserModule>('@/lib/user');
  return { ...actual, linkAccountToExistingUser: jest.fn(actual.linkAccountToExistingUser) };
});

const mockLinkAccount = jest.mocked(linkAccountToExistingUser);

const mockSendNotice = jest.mocked(sendNewSignInMethodEmail);
const createdUserIds: string[] = [];

async function makeUser(email: string) {
  const user = await insertTestUser({ google_user_email: email });
  createdUserIds.push(user.id);
  return user;
}

async function addProvider(
  userId: string,
  provider: CreateOrUpdateUserArgs['provider'],
  providerAccountId: string,
  email: string
) {
  await db.insert(user_auth_provider).values({
    kilo_user_id: userId,
    provider,
    provider_account_id: providerAccountId,
    email,
    avatar_url: '',
    display_name: null,
    hosted_domain: null,
  });
}

function githubIdentity(email: string, accountId = 'github-pending-1'): CreateOrUpdateUserArgs {
  return {
    google_user_email: email,
    google_user_name: 'Pending User',
    google_user_image_url: '',
    hosted_domain: '@@github@@',
    provider: 'github',
    provider_account_id: accountId,
    display_name: 'octo-pending',
  };
}

beforeEach(() => {
  mockSendNotice.mockClear();
});

afterEach(async () => {
  if (createdUserIds.length === 0) return;
  await db
    .delete(pending_auth_links)
    .where(inArray(pending_auth_links.kilo_user_id, createdUserIds));
  await db
    .delete(user_auth_provider)
    .where(inArray(user_auth_provider.kilo_user_id, createdUserIds));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, createdUserIds));
  // A completed link sends a security notice, which claims its key under the user.
  await deleteTransactionalEmailLogForUsers(createdUserIds);
  await clearUtsCopyFixtures(createdUserIds);
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  createdUserIds.length = 0;
});

describe('pending auth link attach rule', () => {
  it('reports EXPIRED for an unknown secret', async () => {
    await expect(completePendingLink('not-a-real-secret', 'any-user')).resolves.toEqual({
      status: 'failed',
      reason: 'EXPIRED',
    });
  });

  it('keeps pending link insert failures free of bound identity data', async () => {
    await expect(
      createPendingLink({
        kiloUserId: randomUUID(),
        kind: 'explicit_link',
        identity: githubIdentity('rejected-insert@example.test'),
        emailCodeAllowed: false,
        utsImportHandoffId: randomUUID(),
      })
    ).rejects.toThrow(/^Failed to create pending auth link$/);
  });

  it('reports EXPIRED after the expiry time', async () => {
    const user = await makeUser('pending-expired@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    await db
      .update(pending_auth_links)
      .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(pending_auth_links.id, pendingLink.id));

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'failed',
      reason: 'EXPIRED',
    });
  });

  it('does not consume the link on WRONG_ACCOUNT, then links for the right account', async () => {
    const user = await makeUser('pending-wrong@example.com');
    const other = await makeUser('pending-other@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });

    await expect(completePendingLink(secret, other.id)).resolves.toEqual({
      status: 'failed',
      reason: 'WRONG_ACCOUNT',
    });
    const [row] = await db
      .select()
      .from(pending_auth_links)
      .where(eq(pending_auth_links.id, pendingLink.id));
    expect(row.consumed_at).toBeNull();

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'linked',
      provider: 'github',
    });
  });

  it('does not attach the provider when account recovery rotates the peppers after the claim', async () => {
    const user = await makeUser('pending-recovery@example.com');
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    const actualLink =
      jest.requireActual<typeof UserModule>('@/lib/user').linkAccountToExistingUser;
    mockLinkAccount.mockImplementationOnce(async (userId, identity, hooks) => {
      // Recovery commits after the pending row was claimed: both peppers rotate.
      await db
        .update(kilocode_users)
        .set({ web_session_pepper: randomUUID(), api_token_pepper: randomUUID() })
        .where(eq(kilocode_users.id, userId));
      return actualLink(userId, identity, hooks);
    });

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'failed',
      reason: 'LINKING-FAILED',
    });
    const providers = await db
      .select()
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, user.id));
    expect(providers).toHaveLength(0);
  });

  it('refuses the attach when a mailbox-proof quarantine lands after the pending link is claimed', async () => {
    const user = await makeUser('pending-quarantine@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    const actualLink =
      jest.requireActual<typeof UserModule>('@/lib/user').linkAccountToExistingUser;
    mockLinkAccount.mockImplementationOnce(async (userId, identity, hooks) => {
      await db.insert(uts_web_authority_versions).values({
        stream: 'user',
        subject: userId,
        source_version: 3,
        mailbox_unconfirmed: true,
      });
      return actualLink(userId, identity, hooks);
    });

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'failed',
      reason: 'LINKING-FAILED',
    });
    const providers = await db
      .select()
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, user.id));
    expect(providers).toHaveLength(0);
    const [row] = await db
      .select()
      .from(pending_auth_links)
      .where(eq(pending_auth_links.id, pendingLink.id));
    expect(row.consumed_at).toBeNull();
  });

  it('persists an authenticated staged proof only after the right account finishes linking', async () => {
    const flags = jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
      UTS_ACCOUNT_IMPORT_LAZY: 'off',
    });
    try {
      const owner = await makeUser('pending-proof-owner@example.com');
      const other = await makeUser('pending-proof-other@example.com');
      const identity = githubIdentity(owner.google_user_email, '42');
      const proof = {
        provider: 'github',
        providerAccountId: identity.provider_account_id,
        subject: identity.provider_account_id,
        issuer: 'https://github.com/login/oauth',
        clientId: 'local-github-registration',
        verifiedEmail: identity.google_user_email,
        observedAt: new Date(Date.now() - 30_000).toISOString(),
      } as const;
      const handoffId = randomUUID();
      const { secret } = await createPendingLink({
        kiloUserId: owner.id,
        kind: 'explicit_link',
        identity,
        emailCodeAllowed: false,
        utsImportHandoffId: handoffId,
      });
      await scheduleUtsAuthObservation(handoffId, owner.id, async () => proof);
      await expect(completePendingLink(secret, other.id)).resolves.toEqual({
        status: 'failed',
        reason: 'WRONG_ACCOUNT',
      });
      const where = eq(user_auth_provider.kilo_user_id, owner.id);
      expect(await db.query.user_auth_provider.findFirst({ where })).toBeUndefined();
      await expect(completePendingLink(secret, owner.id)).resolves.toEqual({
        status: 'linked',
        provider: 'github',
      });
      expect(await db.query.user_auth_provider.findFirst({ where })).toMatchObject({
        uts_import_proof: proof,
      });
    } finally {
      flags.restore();
    }
  });

  it('maps PROVIDER-ALREADY-LINKED when the account has another account of that provider', async () => {
    const user = await makeUser('pending-provider@example.com');
    await addProvider(user.id, 'github', 'github-existing', user.google_user_email);
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email, 'github-different'),
      emailCodeAllowed: true,
    });

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'failed',
      reason: 'PROVIDER-ALREADY-LINKED',
    });
  });

  it('consumes the link once on success and sends the security notice', async () => {
    const user = await makeUser('pending-success@example.com');
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'linked',
      provider: 'github',
    });
    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'failed',
      reason: 'EXPIRED',
    });
    expect(mockSendNotice).toHaveBeenCalledTimes(1);
    expect(mockSendNotice).toHaveBeenCalledWith(
      user.google_user_email,
      'GitHub',
      { email: user.google_user_email, displayName: 'octo-pending' },
      { kind: 'added' },
      expect.objectContaining({ actor: 'owner', occurredAt: expect.any(Date) })
    );
  });

  it('restores the claim when the link call throws, then links on retry', async () => {
    const user = await makeUser('pending-throws@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    mockLinkAccount.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(completePendingLink(secret, user.id)).rejects.toThrow('database unavailable');
    const [row] = await db
      .select()
      .from(pending_auth_links)
      .where(eq(pending_auth_links.id, pendingLink.id));
    expect(row.consumed_at).toBeNull();

    await expect(completePendingLink(secret, user.id)).resolves.toEqual({
      status: 'linked',
      provider: 'github',
    });
  });

  it('caps email code sends per pending row and returns a released send', async () => {
    const user = await makeUser('pending-code-cap@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });

    try {
      for (let i = 0; i < MAX_EMAIL_CODE_SENDS_PER_PENDING_LINK; i++) {
        const result = await issuePendingLinkEmailCode(secret, user.google_user_email);
        expect(result.status).toBe('issued');
      }
      const before = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, user.google_user_email));
      expect(before).toHaveLength(1);

      await expect(issuePendingLinkEmailCode(secret, user.google_user_email)).resolves.toEqual({
        status: 'too_many_codes',
      });
      const unchanged = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, user.google_user_email));
      expect(unchanged).toHaveLength(1);
      expect(unchanged[0]?.token_hash).toBe(before[0]?.token_hash);

      await releaseEmailCodeSend(secret);
      const released = await issuePendingLinkEmailCode(secret, user.google_user_email);
      if (released.status !== 'issued') throw new Error('expected issued');
      await expect(issuePendingLinkEmailCode(secret, user.google_user_email)).resolves.toEqual({
        status: 'too_many_codes',
      });

      const [row] = await db
        .select()
        .from(pending_auth_links)
        .where(eq(pending_auth_links.id, pendingLink.id));
      expect(row?.email_code_send_count).toBe(MAX_EMAIL_CODE_SENDS_PER_PENDING_LINK);
      expect(row?.email_code_challenge_id).toBe(released.challengeId);
    } finally {
      await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, user.google_user_email));
    }
  });

  it('rolls back the send count, challenge, and code when code creation fails', async () => {
    const user = await makeUser('pending-code-rollback@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    const env = jest.replaceProperty(process, 'env', { ...process.env });
    const priorRead = globalThis.__kilocodeServerSecretRead;
    delete process.env.NEXTAUTH_SECRET;
    globalThis.__kilocodeServerSecretRead = undefined;
    try {
      await expect(issuePendingLinkEmailCode(secret, user.google_user_email)).rejects.toThrow(
        'The Web token signer is not configured'
      );
      const [row] = await db
        .select()
        .from(pending_auth_links)
        .where(eq(pending_auth_links.id, pendingLink.id));
      expect(row?.email_code_send_count).toBe(0);
      expect(row?.email_code_challenge_id).toBeNull();
      const tokens = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, user.google_user_email));
      expect(tokens).toEqual([]);
    } finally {
      env.restore();
      globalThis.__kilocodeServerSecretRead = priorRead;
      await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, user.google_user_email));
    }
  });

  it('reports expired for past-expiry and consumed pending links without touching codes', async () => {
    const user = await makeUser('pending-code-expired@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });

    try {
      await db
        .update(pending_auth_links)
        .set({ expires_at: sql`NOW() - interval '1 minute'` })
        .where(eq(pending_auth_links.id, pendingLink.id));
      await expect(issuePendingLinkEmailCode(secret, user.google_user_email)).resolves.toEqual({
        status: 'expired',
      });

      await db
        .update(pending_auth_links)
        .set({ expires_at: sql`NOW() + interval '15 minutes'`, consumed_at: sql`NOW()` })
        .where(eq(pending_auth_links.id, pendingLink.id));
      await expect(issuePendingLinkEmailCode(secret, user.google_user_email)).resolves.toEqual({
        status: 'expired',
      });

      const tokens = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, user.google_user_email));
      expect(tokens).toEqual([]);
    } finally {
      await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, user.google_user_email));
    }
  });

  it('serializes concurrent issuance so the challenge matches the live code', async () => {
    const user = await makeUser('pending-code-concurrent@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });

    try {
      const results = await Promise.all([
        issuePendingLinkEmailCode(secret, user.google_user_email),
        issuePendingLinkEmailCode(secret, user.google_user_email),
      ]);
      expect(results.every(result => result.status === 'issued')).toBe(true);
      const tokens = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, user.google_user_email));
      expect(tokens).toHaveLength(1);
      const [row] = await db
        .select()
        .from(pending_auth_links)
        .where(eq(pending_auth_links.id, pendingLink.id));
      expect(row?.email_code_send_count).toBe(2);
      expect(row?.email_code_challenge_id).toBe(tokens[0]?.challenge_id);
    } finally {
      await db.delete(magic_link_tokens).where(eq(magic_link_tokens.email, user.google_user_email));
    }
  });

  it('claims and reads owner metadata without separate selects', async () => {
    const user = await makeUser('pending-single-query@example.com');
    const { secret, pendingLink } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    mockLinkAccount.mockResolvedValueOnce({ success: true, user });
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(completePendingLink(secret, user.id)).resolves.toEqual({
        status: 'linked',
        provider: 'github',
      });
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
    const [row] = await db
      .select()
      .from(pending_auth_links)
      .where(eq(pending_auth_links.id, pendingLink.id));
    expect(row.consumed_at).not.toBeNull();
  });

  it('links exactly once under concurrent completion', async () => {
    const user = await makeUser('pending-concurrent@example.com');
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });

    const results = await Promise.all([
      completePendingLink(secret, user.id),
      completePendingLink(secret, user.id),
    ]);
    expect(results.filter(r => r.status === 'linked')).toHaveLength(1);
    expect(results.filter(r => r.status === 'failed')).toHaveLength(1);
  });
});

describe('pending auth link sign-in mapping', () => {
  it('returns undefined for a missing secret', async () => {
    await expect(resolvePendingLinkForUser(undefined, 'any-user')).resolves.toBeUndefined();
  });

  it('returns undefined for a null secret hash', async () => {
    await expect(resolveStoredPendingLinkForUser(null, 'any-user')).resolves.toBeUndefined();
  });

  it('reports EXPIRED for an unknown secret hash', async () => {
    await expect(
      resolveStoredPendingLinkForUser(hashPendingLinkSecret('not-a-real-secret'), 'any-user')
    ).resolves.toEqual({ status: 'failed', reason: 'EXPIRED' });
  });

  it('completes a live link by hash, then maps a thrown link failure', async () => {
    const user = await makeUser('pending-stored@example.com');
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email, 'github-stored-1'),
      emailCodeAllowed: true,
    });

    await expect(
      resolveStoredPendingLinkForUser(hashPendingLinkSecret(secret), user.id)
    ).resolves.toEqual({ status: 'linked', provider: 'github' });

    const again = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email, 'github-stored-2'),
      emailCodeAllowed: true,
    });
    mockLinkAccount.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(
      resolveStoredPendingLinkForUser(hashPendingLinkSecret(again.secret), user.id)
    ).resolves.toEqual({ status: 'failed', reason: 'LINKING-FAILED' });
  });

  it('maps a thrown link failure for a secret to LINKING-FAILED', async () => {
    const user = await makeUser('pending-signin-throws@example.com');
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email),
      emailCodeAllowed: true,
    });
    mockLinkAccount.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(resolvePendingLinkForUser(secret, user.id)).resolves.toEqual({
      status: 'failed',
      reason: 'LINKING-FAILED',
    });
  });
});

describe('pending auth link email code eligibility', () => {
  it('allows the code for an account with a verified primary address', async () => {
    const user = await makeUser('pending-verified@gmail.com');
    await addProvider(user.id, 'google', 'google-1', user.google_user_email);
    await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(true);
  });

  it('refuses the code for a consumer Google account on an address Google does not own', async () => {
    const user = await makeUser('pending-google-corp@example.com');
    await addProvider(user.id, 'google', 'google-corp-1', user.google_user_email);
    await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(false);
  });

  it('allows the code for an account with no provider rows', async () => {
    const user = await makeUser('pending-noproviders@example.com');
    await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(true);
  });

  it('refuses the code for a GitHub-only account', async () => {
    const user = await makeUser('pending-github-only@example.com');
    await addProvider(user.id, 'github', 'github-only-1', user.google_user_email);
    await expect(accountHasVerifiedPrimaryAddress(user.id)).resolves.toBe(false);
  });

  it('creates no link when the provider type is already present', async () => {
    const user = await makeUser('pending-present@example.com');
    const created = await createPendingLinkForDifferentOAuth(
      githubIdentity(user.google_user_email),
      {
        success: false,
        error: 'DIFFERENT-OAUTH',
        targetUserId: user.id,
        accountHasVerifiedPrimaryAddress: true,
        providerAlreadyPresent: true,
      }
    );
    expect(created).toBeNull();
  });

  it('stores the eligibility decided at creation and lists existing methods', async () => {
    const user = await makeUser('pending-methods@example.com');
    await addProvider(user.id, 'google', 'google-1', user.google_user_email);
    await addProvider(user.id, 'workos', 'workos-1', user.google_user_email);
    const created = await createPendingLinkForDifferentOAuth(
      githubIdentity(user.google_user_email),
      {
        success: false,
        error: 'DIFFERENT-OAUTH',
        targetUserId: user.id,
        accountHasVerifiedPrimaryAddress: false,
        providerAlreadyPresent: false,
      }
    );
    expect(created?.pendingLink.email_code_allowed).toBe(false);
    await expect(getPendingLinkMethods(user.id, 'github')).resolves.toEqual(['google']);
  });
});

describe('new sign-in method notice', () => {
  it('skips a no-op re-link and the test login', async () => {
    const user = await makeUser('pending-notice@example.com');
    const identity = githubIdentity(user.google_user_email);

    const first = await linkAccountToExistingUser(user.id, identity);
    expect(first.success).toBe(true);
    expect(mockSendNotice).toHaveBeenCalledTimes(1);

    const again = await linkAccountToExistingUser(user.id, identity);
    expect(again.success).toBe(true);
    expect(mockSendNotice).toHaveBeenCalledTimes(1);

    const fake = await linkAccountToExistingUser(user.id, {
      ...identity,
      provider: 'fake-login',
      provider_account_id: 'fake-pending-notice@example.com',
      hosted_domain: '@@fake@@',
    });
    expect(fake.success).toBe(true);
    expect(mockSendNotice).toHaveBeenCalledTimes(1);
  });

  it('keeps the link when the notice send fails', async () => {
    mockSendNotice.mockRejectedValueOnce(new Error('mail down'));
    const user = await makeUser('pending-notice-fails@example.com');
    const result = await linkAccountToExistingUser(user.id, githubIdentity(user.google_user_email));
    expect(result.success).toBe(true);
  });
});

describe('cleanupExpiredPendingAuthLinks', () => {
  it('deletes rows past the one-day grace period and keeps live ones', async () => {
    const user = await makeUser('pending-cleanup-a@example.com');
    const other = await makeUser('pending-cleanup-b@example.com');
    const stale = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email, 'github-cleanup-stale'),
      emailCodeAllowed: true,
    });
    const recentlyExpired = await createPendingLink({
      kiloUserId: other.id,
      kind: 'existing_account',
      identity: githubIdentity(other.google_user_email, 'github-cleanup-recent'),
      emailCodeAllowed: true,
    });
    const live = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email, 'github-cleanup-live'),
      emailCodeAllowed: true,
    });
    await db
      .update(pending_auth_links)
      .set({ expires_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString() })
      .where(eq(pending_auth_links.id, stale.pendingLink.id));
    await db
      .update(pending_auth_links)
      .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(pending_auth_links.id, recentlyExpired.pendingLink.id));

    const deleted = await cleanupExpiredPendingAuthLinks();

    const rows = await db
      .select({ id: pending_auth_links.id })
      .from(pending_auth_links)
      .where(
        inArray(pending_auth_links.id, [
          stale.pendingLink.id,
          recentlyExpired.pendingLink.id,
          live.pendingLink.id,
        ])
      );
    const remaining = rows.map(row => row.id);
    expect(remaining).not.toContain(stale.pendingLink.id);
    expect(remaining).toContain(recentlyExpired.pendingLink.id);
    expect(remaining).toContain(live.pendingLink.id);
    // Other test workers share this table, so the sweep may also delete their
    // rows; only the lower bound is stable.
    expect(deleted).toBeGreaterThanOrEqual(1);
  });

  it('does not sweep the table when a link is created', async () => {
    const user = await makeUser('pending-cleanup-create@example.com');
    const other = await makeUser('pending-cleanup-old@example.com');
    const [oldRow] = await db
      .insert(pending_auth_links)
      .values({
        secret_hash: hashPendingLinkSecret('old-secret-for-cleanup-test'),
        kilo_user_id: other.id,
        kind: 'existing_account',
        provider: 'github',
        provider_account_id: 'github-cleanup-old',
        email: other.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: '@@github@@',
        email_code_allowed: true,
        callback_path: null,
        expires_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      })
      .returning();
    expect(oldRow).toBeDefined();

    await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: githubIdentity(user.google_user_email, 'github-cleanup-new'),
      emailCodeAllowed: true,
    });

    const rows = await db
      .select({ id: pending_auth_links.id })
      .from(pending_auth_links)
      .where(eq(pending_auth_links.id, oldRow!.id));
    expect(rows.map(row => row.id)).toEqual([oldRow!.id]);
  });
});
