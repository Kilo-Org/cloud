/* eslint-disable drizzle/enforce-delete-with-where */
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  user_github_app_tokens,
} from '@kilocode/db/schema';
import { generateOpenSshEd25519KeyPair } from '@kilocode/encryption';
import {
  generateGitHubUserSigningKey,
  removeGitHubUserSigningKey,
  setGitHubUserSigningKey,
} from './signing-key';
import { getGitHubUserAuthorizationStatus } from './user-authorization';
import { storeGitHubIdentity } from './identity-store';
import { revokeStoredGitHubUserAuthorization } from './user-authorization';

const mockEnabledUserIds = { value: '*' };
const mockEnabledOrganizationIds = { value: '' };

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  IS_IN_AUTOMATED_TEST: true,
  get USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID() {
    return 'github-token-key-v1';
  },
  get USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY() {
    return Buffer.from('test-public-key').toString('base64');
  },
  get GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS() {
    return mockEnabledUserIds.value;
  },
  get GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS() {
    return mockEnabledOrganizationIds.value;
  },
}));

jest.mock('@kilocode/web-shared/lib/encryption', () => ({
  encryptKeyedEnvelope: (value: string, _scheme: string, _key: unknown, aad: string) =>
    `envelope:${value}:${aad}`,
}));

const NOW = () => new Date().toISOString();

async function insertAuthorization(
  kiloUserId: string,
  overrides: Partial<typeof user_github_app_tokens.$inferInsert> = {}
) {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const [row] = await db
    .insert(user_github_app_tokens)
    .values({
      kilo_user_id: kiloUserId,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: '42',
      github_login: 'octocat',
      access_token_encrypted: 'encrypted-access',
      access_token_expires_at: expiresAt,
      refresh_token_encrypted: 'encrypted-refresh',
      refresh_token_expires_at: expiresAt,
      connection_generation: crypto.randomUUID(),
      ...overrides,
    })
    .returning();
  return row;
}

async function readAuthorization(id: string) {
  const [row] = await db
    .select()
    .from(user_github_app_tokens)
    .where(eq(user_github_app_tokens.id, id))
    .limit(1);
  return row;
}

const createdOrganizationIds: string[] = [];

async function createOrganizationOwnedBy(ownerId: string): Promise<string> {
  const organization = await createTestOrganization('Signing Rollout', ownerId, 0);
  createdOrganizationIds.push(organization.id);
  return organization.id;
}

afterEach(async () => {
  mockEnabledUserIds.value = '*';
  mockEnabledOrganizationIds.value = '';
  if (createdOrganizationIds.length > 0) {
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, [...createdOrganizationIds]));
    await db.delete(organizations).where(inArray(organizations.id, [...createdOrganizationIds]));
    createdOrganizationIds.length = 0;
  }
  await db.delete(user_github_app_tokens);
  await db.delete(kilocode_users);
});

describe('GitHub user signing key storage', () => {
  it('generates and stores a key without returning the private half or moving credential_version', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id, { credential_version: 7 });

    const generated = await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    expect(generated).toMatchObject({
      authorizationId: row.id,
      signingKeyVersion: 1,
      publicKey: expect.stringMatching(/^ssh-ed25519 /),
    });
    expect(JSON.stringify(generated)).not.toContain('OPENSSH PRIVATE KEY');

    const stored = await readAuthorization(row.id);
    expect(stored.credential_version).toBe(7);
    expect(stored.signing_key_version).toBe(1);
    expect(stored.signing_public_key).toBe(generated.publicKey);
    expect(stored.signing_key_updated_at).not.toBeNull();
    expect(stored.signing_key_encrypted).toContain(
      `:github-user-authorization:v1:${user.id}:standard:42:signing_key`
    );
    expect(stored.signing_key_encrypted).toContain(['BEGIN OPENSSH', 'PRIVATE', 'KEY'].join(' '));
  });

  it('accepts a pasted key and refuses input that is not an unencrypted ed25519 key', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const key = await generateOpenSshEd25519KeyPair();

    await expect(
      setGitHubUserSigningKey(user.id, {
        privateKey: key.privateKeyPem,
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).resolves.toMatchObject({ publicKey: key.publicKey, signingKeyVersion: 1 });

    await expect(
      setGitHubUserSigningKey(user.id, {
        privateKey: 'not a key',
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'invalid_signing_key' });

    const stored = await readAuthorization(row.id);
    expect(stored.signing_key_version).toBe(1);
    expect(stored.signing_public_key).toBe(key.publicKey);
  });

  it('uses signing_key_version as the optimistic lock and never credential_version', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id, { credential_version: 4 });
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    // A concurrent OAuth refresh advanced credential_version. A signing write
    // that read the key revision before it must still succeed.
    await db
      .update(user_github_app_tokens)
      .set({ credential_version: 5 })
      .where(eq(user_github_app_tokens.id, row.id));
    await expect(
      removeGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: row.id, signingKeyVersion: 2 });

    const stored = await readAuthorization(row.id);
    expect(stored.credential_version).toBe(5);
    expect(stored.signing_key_encrypted).toBeNull();
    expect(stored.signing_public_key).toBeNull();
    expect(stored.signing_key_updated_at).toBeNull();
  });

  it('requires a new connection before a key when the generation is missing', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id, { connection_generation: null });
    const key = await generateOpenSshEd25519KeyPair();

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
    await expect(
      setGitHubUserSigningKey(user.id, {
        privateKey: key.privateKeyPem,
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      reconnectRequired: true,
      signingKey: null,
    });

    // A key stored before this rule (or left behind when the generation was
    // cleared) must stay removable, under the same revision check.
    await db
      .update(user_github_app_tokens)
      .set({
        signing_key_encrypted: 'encrypted-signing-key',
        signing_public_key: key.publicKey,
        signing_key_updated_at: NOW(),
        signing_key_version: 1,
      })
      .where(eq(user_github_app_tokens.id, row.id));
    await expect(
      removeGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: row.id, signingKeyVersion: 2 });
    expect((await readAuthorization(row.id)).signing_public_key).toBeNull();
  });

  it('refuses a stale revision and another authorization', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'connection_conflict' });

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: crypto.randomUUID(), signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'connection_conflict' });
  });

  it('still removes a stored key after revocation or provided-token expiry', async () => {
    const revokedUser = await insertTestUser();
    const revokedRow = await insertAuthorization(revokedUser.id);
    await generateGitHubUserSigningKey(revokedUser.id, {
      expected: { authorizationId: revokedRow.id, signingKeyVersion: 0 },
    });
    await db
      .update(user_github_app_tokens)
      .set({ revoked_at: NOW() })
      .where(eq(user_github_app_tokens.id, revokedRow.id));

    await expect(
      generateGitHubUserSigningKey(revokedUser.id, {
        expected: { authorizationId: revokedRow.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'not_connected' });
    await expect(
      removeGitHubUserSigningKey(revokedUser.id, {
        expected: { authorizationId: revokedRow.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: revokedRow.id, signingKeyVersion: 2 });
    expect((await readAuthorization(revokedRow.id)).signing_public_key).toBeNull();

    const expiredUser = await insertTestUser();
    const expiredRow = await insertAuthorization(expiredUser.id, {
      github_user_id: '43',
      github_login: 'other-user',
    });
    const key = await generateOpenSshEd25519KeyPair();
    await setGitHubUserSigningKey(expiredUser.id, {
      privateKey: key.privateKeyPem,
      expected: { authorizationId: expiredRow.id, signingKeyVersion: 0 },
    });
    await db
      .update(user_github_app_tokens)
      .set({
        credential_source: 'provided_token',
        access_token_expires_at: new Date(Date.now() - 60_000).toISOString(),
        refresh_token_encrypted: null,
        refresh_token_expires_at: null,
      })
      .where(eq(user_github_app_tokens.id, expiredRow.id));

    await expect(
      generateGitHubUserSigningKey(expiredUser.id, {
        expected: { authorizationId: expiredRow.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'not_connected' });
    await expect(
      setGitHubUserSigningKey(expiredUser.id, {
        privateKey: key.privateKeyPem,
        expected: { authorizationId: expiredRow.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'not_connected' });
    await expect(
      removeGitHubUserSigningKey(expiredUser.id, {
        expected: { authorizationId: expiredRow.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: expiredRow.id, signingKeyVersion: 2 });
    expect((await readAuthorization(expiredRow.id)).signing_public_key).toBeNull();
  });

  it('preserves the signing key when the same account replaces its token', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const key = await generateOpenSshEd25519KeyPair();
    await setGitHubUserSigningKey(user.id, {
      privateKey: key.privateKeyPem,
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    const before = await readAuthorization(row.id);

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await expect(
      storeGitHubIdentity(
        {
          kilo_user_id: user.id,
          github_app_type: 'standard',
          credential_source: 'github_app',
          github_user_id: '42',
          github_login: 'octocat',
          access_token_encrypted: 'encrypted-access-2',
          access_token_expires_at: expiresAt,
          refresh_token_encrypted: 'encrypted-refresh-2',
          refresh_token_expires_at: expiresAt,
        },
        { authorizationId: row.id, credentialVersion: row.credential_version }
      )
    ).resolves.toMatchObject({ status: 'connected' });

    const after = await readAuthorization(row.id);
    expect(after.signing_key_encrypted).toBe(before.signing_key_encrypted);
    expect(after.signing_public_key).toBe(before.signing_public_key);
    expect(after.signing_key_updated_at).toEqual(before.signing_key_updated_at);
    expect(after.signing_key_version).toBe(before.signing_key_version);
    expect(after.credential_version).toBe(before.credential_version + 1);
  });

  it('clears the key and advances its revision on webhook revocation', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    await expect(
      revokeStoredGitHubUserAuthorization('42', 'standard', 'github_app_uninstalled')
    ).resolves.toEqual({ kiloUserId: user.id });

    const stored = await readAuthorization(row.id);
    expect(stored.revoked_at).not.toBeNull();
    expect(stored.signing_key_encrypted).toBeNull();
    expect(stored.signing_public_key).toBeNull();
    expect(stored.signing_key_updated_at).toBeNull();
    expect(stored.signing_key_version).toBe(2);
    expect(stored.credential_version).toBe(row.credential_version);
  });

  it('reports the rollout state and enforces the allowlist on writes but not removal', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      signingKeyEnabled: true,
    });
    const key = await generateOpenSshEd25519KeyPair();
    await setGitHubUserSigningKey(user.id, {
      privateKey: key.privateKeyPem,
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    mockEnabledUserIds.value = 'another-user';
    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      signingKeyEnabled: false,
    });
    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'feature_disabled' });
    await expect(
      setGitHubUserSigningKey(user.id, {
        privateKey: key.privateKeyPem,
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'feature_disabled' });
    await expect(
      removeGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: row.id, signingKeyVersion: 2 });
  });

  it('enables a member of an enrolled organization and stops when the membership goes away', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organizationId = await createOrganizationOwnedBy(owner.id);
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: member.id,
      role: 'member',
    });
    mockEnabledUserIds.value = 'another-user';
    mockEnabledOrganizationIds.value = organizationId;
    const memberRow = await insertAuthorization(member.id);
    const outsiderRow = await insertAuthorization(outsider.id, {
      github_user_id: '43',
      github_login: 'other-user',
    });

    await expect(getGitHubUserAuthorizationStatus(member.id)).resolves.toMatchObject({
      signingKeyEnabled: true,
    });
    await expect(
      generateGitHubUserSigningKey(member.id, {
        expected: { authorizationId: memberRow.id, signingKeyVersion: 0 },
      })
    ).resolves.toMatchObject({ signingKeyVersion: 1 });
    await expect(getGitHubUserAuthorizationStatus(outsider.id)).resolves.toMatchObject({
      signingKeyEnabled: false,
    });
    await expect(
      generateGitHubUserSigningKey(outsider.id, {
        expected: { authorizationId: outsiderRow.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'feature_disabled' });

    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, member.id));
    await expect(getGitHubUserAuthorizationStatus(member.id)).resolves.toMatchObject({
      signingKeyEnabled: false,
    });
    await expect(
      generateGitHubUserSigningKey(member.id, {
        expected: { authorizationId: memberRow.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'feature_disabled' });
    await expect(
      removeGitHubUserSigningKey(member.id, {
        expected: { authorizationId: memberRow.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: memberRow.id, signingKeyVersion: 2 });
  });

  it('ignores malformed and wildcard organization ids without a query error', async () => {
    const user = await insertTestUser();
    const owner = await insertTestUser();
    const organizationId = await createOrganizationOwnedBy(owner.id);
    const row = await insertAuthorization(user.id);
    mockEnabledUserIds.value = 'another-user';
    mockEnabledOrganizationIds.value = `*, not-a-uuid, ${organizationId}0`;

    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      signingKeyEnabled: false,
    });
    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'feature_disabled' });
  });

  it('enforces the all-null or complete-standard-key database constraint', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    let failure = '';
    try {
      await db
        .update(user_github_app_tokens)
        .set({ signing_public_key: 'ssh-ed25519 AAAA' })
        .where(eq(user_github_app_tokens.id, row.id));
    } catch (error) {
      const cause = (error as { cause?: { message?: string } }).cause?.message ?? '';
      failure = `${(error as Error).message} ${cause}`;
    }
    expect(failure).toContain('user_github_app_tokens_signing_key_check');
  });
});
