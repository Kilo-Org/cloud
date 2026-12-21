/* eslint-disable drizzle/enforce-delete-with-where */
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  github_signing_key_cleanups,
  kilocode_users,
  organization_memberships,
  organizations,
  user_github_app_tokens,
} from '@kilocode/db/schema';
import { generateOpenSshEd25519KeyPair } from '@kilocode/encryption';
import { githubUserSigningKeyGenerationLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  SIGNING_KEY_GENERATION_RATE_LIMIT,
  generateGitHubUserSigningKey,
  removeGitHubUserSigningKey,
} from './signing-key';
import { GitHubSigningKeyKmsError } from './signing-key-kms';
import { getGitHubUserAuthorizationStatus } from './user-authorization';
import { storeGitHubIdentity } from './identity-store';
import { revokeStoredGitHubUserAuthorization } from './user-authorization';

const mockEnabledUserIds = { value: '*' };
const mockEnabledOrganizationIds = { value: '' };
const mockKms = {
  createKey: jest.fn<Promise<{ keyArn: string; publicKey: string }>, []>(),
  scheduleKeyDeletion: jest.fn<Promise<'scheduled' | 'already_unavailable'>, [string]>(),
};
const mockRedis = {
  multi: jest.fn(),
  set: jest.fn<Promise<'OK' | null>, [string, string, { nx: true; px: number }]>(),
  eval: jest.fn<Promise<number>, [string, string[], string[]]>(),
};
const mockGetRedisClient = jest.fn<Promise<typeof mockRedis>, []>();

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}));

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

jest.mock('./signing-key-kms', () => ({
  GitHubSigningKeyKmsError: class GitHubSigningKeyKmsError extends Error {
    constructor(
      readonly code: string,
      readonly unregisteredKeyArn?: string
    ) {
      super(code);
      this.name = 'GitHubSigningKeyKmsError';
    }
  },
  getGitHubSigningKeyManager: () => mockKms,
}));

const NOW = () => new Date().toISOString();
const KEY_ARN_1 = 'arn:aws:kms:us-east-1:111122223333:key/11111111-2222-4333-8444-555555555555';
const KEY_ARN_2 = 'arn:aws:kms:us-east-1:111122223333:key/22222222-2222-4333-8444-555555555555';
let generatedKey: Awaited<ReturnType<typeof generateOpenSshEd25519KeyPair>>;
let rotatedKey: Awaited<ReturnType<typeof generateOpenSshEd25519KeyPair>>;

beforeAll(async () => {
  generatedKey = await generateOpenSshEd25519KeyPair();
  rotatedKey = await generateOpenSshEd25519KeyPair();
});

let rateCounts = new Map<string, number>();
const lockOwners = new Map<string, string>();
const leaseRenewals: Array<{ key: string; token: string; ttlMs: string }> = [];

function mockNextQuotaExec(exec: () => Promise<unknown>) {
  mockRedis.multi.mockImplementationOnce(() => {
    const chain = {
      incr: (_key: string) => chain,
      expire: (_key: string, _seconds: number) => chain,
      exec,
    };
    return chain;
  });
}

beforeEach(() => {
  mockKms.createKey.mockReset();
  mockKms.scheduleKeyDeletion.mockReset();
  mockKms.createKey.mockResolvedValue({
    keyArn: KEY_ARN_1,
    publicKey: generatedKey.publicKey,
  });
  mockKms.scheduleKeyDeletion.mockResolvedValue('scheduled');
  rateCounts = new Map();
  lockOwners.clear();
  leaseRenewals.length = 0;
  mockRedis.multi.mockReset();
  mockRedis.multi.mockImplementation(() => {
    let key = '';
    let expiresIn = 0;
    const chain = {
      incr: (nextKey: string) => {
        key = nextKey;
        return chain;
      },
      expire: (nextKey: string, seconds: number) => {
        key = nextKey;
        expiresIn = seconds;
        return chain;
      },
      exec: async () => {
        const count = (rateCounts.get(key) ?? 0) + 1;
        rateCounts.set(key, count);
        return [count, expiresIn > 0 ? 1 : 0];
      },
    };
    return chain;
  });
  mockRedis.set.mockReset();
  mockRedis.set.mockImplementation(async (key, token) => {
    if (lockOwners.has(key)) return null;
    lockOwners.set(key, token);
    return 'OK';
  });
  mockRedis.eval.mockReset();
  mockRedis.eval.mockImplementation(async (script, keys, args) => {
    const [key] = keys;
    const [token, ttlMs] = args;
    if (key === undefined || token === undefined || lockOwners.get(key) !== token) return 0;
    if (script.includes('PEXPIRE')) {
      leaseRenewals.push({ key, token, ttlMs: ttlMs ?? '' });
      return 1;
    }
    lockOwners.delete(key);
    return 1;
  });
  mockGetRedisClient.mockReset();
  mockGetRedisClient.mockImplementation(async () => mockRedis);
});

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

async function insertLegacySigningKey(
  rowId: string,
  key: Awaited<ReturnType<typeof generateOpenSshEd25519KeyPair>>
) {
  await db
    .update(user_github_app_tokens)
    .set({
      signing_key_encrypted: `envelope:${key.privateKeyPem}:legacy`,
      signing_public_key: key.publicKey,
      signing_key_updated_at: NOW(),
      signing_key_version: 1,
    })
    .where(eq(user_github_app_tokens.id, rowId));
}

async function readCleanupRows() {
  return db.select().from(github_signing_key_cleanups);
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
  await db.delete(github_signing_key_cleanups);
  await db.delete(user_github_app_tokens);
  await db.delete(kilocode_users);
});

describe('GitHub user KMS signing key storage (simulated KMS manager)', () => {
  it('generates a KMS key and stores only its reference, public key and lifecycle metadata', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id, { credential_version: 7 });

    const generated = await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    expect(generated).toMatchObject({
      authorizationId: row.id,
      signingKeyVersion: 1,
      publicKey: generatedKey.publicKey,
    });
    expect(JSON.stringify(generated)).not.toContain('OPENSSH PRIVATE KEY');
    expect(mockKms.createKey).toHaveBeenCalledTimes(1);
    expect(mockKms.scheduleKeyDeletion).not.toHaveBeenCalled();

    const stored = await readAuthorization(row.id);
    expect(stored.credential_version).toBe(7);
    expect(stored.signing_key_version).toBe(1);
    expect(stored.signing_public_key).toBe(generatedKey.publicKey);
    expect(stored.signing_key_kms_key_arn).toBe(KEY_ARN_1);
    expect(stored.signing_key_encrypted).toBeNull();
    expect(stored.signing_key_updated_at).not.toBeNull();
    await expect(readCleanupRows()).resolves.toEqual([]);
  });

  it('reports KMS creation failure safely without changing the stored key', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    mockKms.createKey.mockRejectedValueOnce(new GitHubSigningKeyKmsError('ThrottlingException'));

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'key_service_unavailable' });
    const stored = await readAuthorization(row.id);
    expect(stored.signing_key_version).toBe(0);
    expect(stored.signing_key_kms_key_arn).toBeNull();
    expect(stored.signing_public_key).toBeNull();
  });

  it('keeps the active key when the database commits but the client receives an error', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const transaction = db.transaction.bind(db);
    const spy = jest.spyOn(db, 'transaction').mockImplementationOnce(async (callback, config) => {
      await transaction(callback, config);
      throw new Error('Commit acknowledgement lost');
    });

    try {
      await expect(
        generateGitHubUserSigningKey(user.id, {
          expected: { authorizationId: row.id, signingKeyVersion: 0 },
        })
      ).rejects.toThrow('Commit acknowledgement lost');
    } finally {
      spy.mockRestore();
    }

    expect((await readAuthorization(row.id)).signing_key_kms_key_arn).toBe(KEY_ARN_1);
    expect(mockKms.scheduleKeyDeletion).not.toHaveBeenCalled();
    await expect(readCleanupRows()).resolves.toEqual([]);
  });

  it('keeps the unused key in the outbox when public-key retrieval and retirement fail', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    mockKms.createKey.mockRejectedValueOnce(
      new GitHubSigningKeyKmsError('GetPublicKeyFailed', KEY_ARN_1)
    );
    mockKms.scheduleKeyDeletion.mockRejectedValueOnce(new GitHubSigningKeyKmsError('AccessDenied'));

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'key_service_unavailable' });

    expect((await readAuthorization(row.id)).signing_key_kms_key_arn).toBeNull();
    await expect(readCleanupRows()).resolves.toEqual([
      expect.objectContaining({ kms_key_arn: KEY_ARN_1, reason: 'abandoned' }),
    ]);
  });

  it('rotates to a new KMS key and schedules the old key for deletion', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

    mockKms.createKey.mockResolvedValueOnce({
      keyArn: KEY_ARN_2,
      publicKey: rotatedKey.publicKey,
    });
    const rotated = await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 1 },
    });
    expect(rotated).toMatchObject({
      signingKeyVersion: 2,
      publicKey: rotatedKey.publicKey,
    });
    expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledWith(KEY_ARN_1);
    const stored = await readAuthorization(row.id);
    expect(stored.signing_key_kms_key_arn).toBe(KEY_ARN_2);
    expect(stored.signing_public_key).toBe(rotatedKey.publicKey);
    await expect(readCleanupRows()).resolves.toEqual([]);
  });

  it('keeps a cleanup outbox row when immediate KMS deletion scheduling fails', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    mockKms.createKey.mockResolvedValueOnce({
      keyArn: KEY_ARN_2,
      publicKey: rotatedKey.publicKey,
    });
    mockKms.scheduleKeyDeletion.mockRejectedValueOnce(
      new GitHubSigningKeyKmsError('ThrottlingException')
    );

    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 1 },
    });
    await expect(readCleanupRows()).resolves.toEqual([
      expect.objectContaining({ kms_key_arn: KEY_ARN_1, reason: 'replaced', attempts: 0 }),
    ]);
  });

  it('retires a newly created key when the row update loses its revision race', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    mockKms.createKey.mockImplementationOnce(async () => {
      await db
        .update(user_github_app_tokens)
        .set({ signing_key_version: 9 })
        .where(eq(user_github_app_tokens.id, row.id));
      return { keyArn: KEY_ARN_1, publicKey: generatedKey.publicKey };
    });

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'connection_conflict' });
    expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledWith(KEY_ARN_1);
    await expect(readCleanupRows()).resolves.toEqual([]);
  });

  it('removes a KMS key and schedules deletion, even after revocation', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    await db
      .update(user_github_app_tokens)
      .set({ revoked_at: NOW() })
      .where(eq(user_github_app_tokens.id, row.id));

    await expect(
      removeGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: row.id, signingKeyVersion: 2 });
    expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledWith(KEY_ARN_1);
    const stored = await readAuthorization(row.id);
    expect(stored.signing_key_encrypted).toBeNull();
    expect(stored.signing_key_kms_key_arn).toBeNull();
    expect(stored.signing_public_key).toBeNull();
    expect(stored.signing_key_updated_at).toBeNull();
    await expect(readCleanupRows()).resolves.toEqual([]);
  });

  it('still removes a legacy uploaded key without scheduling a KMS cleanup', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await insertLegacySigningKey(row.id, generatedKey);

    await expect(
      removeGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: row.id, signingKeyVersion: 2 });
    expect(mockKms.scheduleKeyDeletion).not.toHaveBeenCalled();
    const stored = await readAuthorization(row.id);
    expect(stored.signing_key_encrypted).toBeNull();
    expect(stored.signing_public_key).toBeNull();
  });

  it('uses signing_key_version as the optimistic lock and never credential_version', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id, { credential_version: 4 });
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });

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
    expect(stored.signing_key_kms_key_arn).toBeNull();
    expect(stored.signing_public_key).toBeNull();
    expect(stored.signing_key_updated_at).toBeNull();
  });

  it('requires a new connection before a key when the generation is missing', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id, { connection_generation: null });

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
    expect(mockKms.createKey).not.toHaveBeenCalled();
    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      reconnectRequired: true,
      signingKey: null,
      signingKeySource: null,
    });

    // A key stored before this rule (or left behind when the generation was
    // cleared) must stay removable, under the same revision check.
    await insertLegacySigningKey(row.id, generatedKey);
    await expect(
      removeGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: row.id, signingKeyVersion: 2 });
    expect((await readAuthorization(row.id)).signing_public_key).toBeNull();
  });

  it('refuses a stale revision and another authorization before creating a KMS key', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    mockKms.createKey.mockClear();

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
    expect(mockKms.createKey).not.toHaveBeenCalled();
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

    mockKms.createKey.mockClear();
    await expect(
      generateGitHubUserSigningKey(revokedUser.id, {
        expected: { authorizationId: revokedRow.id, signingKeyVersion: 1 },
      })
    ).rejects.toMatchObject({ reason: 'not_connected' });
    expect(mockKms.createKey).not.toHaveBeenCalled();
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
    await insertLegacySigningKey(expiredRow.id, rotatedKey);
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
      removeGitHubUserSigningKey(expiredUser.id, {
        expected: { authorizationId: expiredRow.id, signingKeyVersion: 1 },
      })
    ).resolves.toEqual({ authorizationId: expiredRow.id, signingKeyVersion: 2 });
    expect((await readAuthorization(expiredRow.id)).signing_public_key).toBeNull();
  });

  it('preserves the signing key when the same account replaces its token', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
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
    expect(after.signing_key_kms_key_arn).toBe(before.signing_key_kms_key_arn);
    expect(after.signing_public_key).toBe(before.signing_public_key);
    expect(after.signing_key_updated_at).toEqual(before.signing_key_updated_at);
    expect(after.signing_key_version).toBe(before.signing_key_version);
    expect(after.credential_version).toBe(before.credential_version + 1);
  });

  it('clears the key, advances its revision and enqueues cleanup on webhook revocation', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    mockKms.scheduleKeyDeletion.mockClear();

    await expect(
      revokeStoredGitHubUserAuthorization('42', 'standard', 'github_app_uninstalled')
    ).resolves.toEqual({ kiloUserId: user.id });

    const stored = await readAuthorization(row.id);
    expect(stored.revoked_at).not.toBeNull();
    expect(stored.signing_key_encrypted).toBeNull();
    expect(stored.signing_key_kms_key_arn).toBeNull();
    expect(stored.signing_public_key).toBeNull();
    expect(stored.signing_key_updated_at).toBeNull();
    expect(stored.signing_key_version).toBe(2);
    expect(stored.credential_version).toBe(row.credential_version);
    expect(mockKms.scheduleKeyDeletion).not.toHaveBeenCalled();
    await expect(readCleanupRows()).resolves.toEqual([
      expect.objectContaining({ kms_key_arn: KEY_ARN_1, reason: 'revoked' }),
    ]);
  });

  it('reports the key source in status and enforces the rollout allowlist on writes but not removal', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      signingKeyEnabled: true,
      signingKeySource: null,
    });
    await generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    await expect(getGitHubUserAuthorizationStatus(user.id)).resolves.toMatchObject({
      signingKeyEnabled: true,
      signingKeySource: 'kms',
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

  it('serializes concurrent generations so only one KMS key is created', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const createStarted = Promise.withResolvers<void>();
    const releaseCreate = Promise.withResolvers<void>();
    mockKms.createKey.mockImplementationOnce(async () => {
      createStarted.resolve();
      await releaseCreate.promise;
      return { keyArn: KEY_ARN_1, publicKey: generatedKey.publicKey };
    });

    const first = generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    await createStarted.promise;
    const second = generateGitHubUserSigningKey(user.id, {
      expected: { authorizationId: row.id, signingKeyVersion: 0 },
    });
    let secondRejection: unknown;
    try {
      secondRejection = await second.then(
        () => undefined,
        (error: unknown) => error
      );
    } finally {
      releaseCreate.resolve();
    }
    await expect(first).resolves.toMatchObject({ signingKeyVersion: 1 });
    expect(secondRejection).toMatchObject({ reason: 'generation_in_progress' });

    expect(mockKms.createKey).toHaveBeenCalledTimes(1);
    expect(mockRedis.multi).toHaveBeenCalledTimes(1);
    expect((await readAuthorization(row.id)).signing_key_version).toBe(1);
  });

  it('renews the generation lease while generation is still in flight', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const lockKey = githubUserSigningKeyGenerationLockRedisKey(user.id);
    const createStarted = Promise.withResolvers<void>();
    const finishCreate = Promise.withResolvers<void>();
    mockKms.createKey.mockImplementationOnce(async () => {
      createStarted.resolve();
      await finishCreate.promise;
      return { keyArn: KEY_ARN_1, publicKey: generatedKey.publicKey };
    });

    jest.useFakeTimers({
      doNotFake: [
        'Date',
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
      ],
    });
    let pending: ReturnType<typeof generateGitHubUserSigningKey> | undefined;
    try {
      pending = generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      });
      await createStarted.promise;
      await jest.advanceTimersByTimeAsync(120_000);
      expect(leaseRenewals.length).toBeGreaterThanOrEqual(3);
      expect(
        leaseRenewals.every(
          renewal =>
            renewal.key === lockKey &&
            lockOwners.get(renewal.key) === renewal.token &&
            renewal.ttlMs.length > 0
        )
      ).toBe(true);
      expect(lockOwners.has(lockKey)).toBe(true);
    } finally {
      finishCreate.resolve();
      jest.useRealTimers();
    }
    await expect(pending!).resolves.toMatchObject({ signingKeyVersion: 1 });
    expect(lockOwners.has(lockKey)).toBe(false);
  });

  it('releases the lease when an acquire reply times out after the write applied', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const lockKey = githubUserSigningKeyGenerationLockRedisKey(user.id);
    mockRedis.set.mockImplementationOnce(async (key, token) => {
      lockOwners.set(key, token);
      throw new Error('redis timeout');
    });

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'key_service_unavailable' });
    expect(lockOwners.has(lockKey)).toBe(false);
    expect(mockRedis.multi).not.toHaveBeenCalled();
    expect(mockKms.createKey).not.toHaveBeenCalled();

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).resolves.toMatchObject({ signingKeyVersion: 1 });
  });

  it('bounds sequential generate and remove loops per user before creating another KMS key', async () => {
    jest
      .useFakeTimers({
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'requestAnimationFrame',
          'cancelAnimationFrame',
          'requestIdleCallback',
          'cancelIdleCallback',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      })
      .setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const user = await insertTestUser();
      const row = await insertAuthorization(user.id);
      let version = 0;
      for (let index = 0; index < SIGNING_KEY_GENERATION_RATE_LIMIT; index++) {
        await generateGitHubUserSigningKey(user.id, {
          expected: { authorizationId: row.id, signingKeyVersion: version },
        });
        version += 1;
        await removeGitHubUserSigningKey(user.id, {
          expected: { authorizationId: row.id, signingKeyVersion: version },
        });
        version += 1;
      }
      expect(mockKms.createKey).toHaveBeenCalledTimes(SIGNING_KEY_GENERATION_RATE_LIMIT);

      mockKms.createKey.mockClear();
      await expect(
        generateGitHubUserSigningKey(user.id, {
          expected: { authorizationId: row.id, signingKeyVersion: version },
        })
      ).rejects.toMatchObject({ reason: 'rate_limited' });
      expect(mockKms.createKey).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('runs quota and KMS work outside database transactions', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    const transaction = db.transaction.bind(db);
    let openTransactions = 0;
    let quotaTransactions = -1;
    let kmsTransactions = -1;
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockImplementation(async (callback, config) => {
        openTransactions += 1;
        try {
          return await transaction(callback, config);
        } finally {
          openTransactions -= 1;
        }
      });
    mockNextQuotaExec(async () => {
      quotaTransactions = openTransactions;
      return [1, 1];
    });
    mockKms.createKey.mockImplementationOnce(async () => {
      kmsTransactions = openTransactions;
      return { keyArn: KEY_ARN_1, publicKey: generatedKey.publicKey };
    });

    try {
      await generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      });
    } finally {
      transactionSpy.mockRestore();
    }

    expect(quotaTransactions).toBe(0);
    expect(kmsTransactions).toBe(0);
  });

  it('fails closed without creating a KMS key when Redis is unavailable', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    mockGetRedisClient.mockRejectedValueOnce(new Error('redis unavailable'));

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'key_service_unavailable' });
    expect(mockKms.createKey).not.toHaveBeenCalled();
  });

  it('fails closed without creating a KMS key when Redis returns an invalid reply', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    mockNextQuotaExec(async () => ['not-a-number', 1]);

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'key_service_unavailable' });
    expect(mockKms.createKey).not.toHaveBeenCalled();
  });

  it('fails closed without creating a KMS key when the quota transaction rejects', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);
    mockNextQuotaExec(() => Promise.reject(new Error('redis timeout')));

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: row.id, signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'key_service_unavailable' });
    expect(mockKms.createKey).not.toHaveBeenCalled();
  });

  it('does not consume generation quota before validation rejects a request', async () => {
    const user = await insertTestUser();
    const row = await insertAuthorization(user.id);

    await expect(
      generateGitHubUserSigningKey(user.id, {
        expected: { authorizationId: crypto.randomUUID(), signingKeyVersion: 0 },
      })
    ).rejects.toMatchObject({ reason: 'connection_conflict' });
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockRedis.multi).not.toHaveBeenCalled();
    expect(mockKms.createKey).not.toHaveBeenCalled();
    expect((await readAuthorization(row.id)).signing_key_version).toBe(0);
  });

  it('enforces the all-null, legacy, or KMS signing key database constraint', async () => {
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

    failure = '';
    try {
      await db
        .update(user_github_app_tokens)
        .set({
          signing_key_encrypted: 'legacy-encrypted-key',
          signing_key_kms_key_arn: KEY_ARN_1,
          signing_public_key: 'ssh-ed25519 AAAA',
          signing_key_updated_at: NOW(),
          signing_key_version: 1,
        })
        .where(eq(user_github_app_tokens.id, row.id));
    } catch (error) {
      const cause = (error as { cause?: { message?: string } }).cause?.message ?? '';
      failure = `${(error as Error).message} ${cause}`;
    }
    expect(failure).toContain('user_github_app_tokens_signing_key_check');
  });
});
