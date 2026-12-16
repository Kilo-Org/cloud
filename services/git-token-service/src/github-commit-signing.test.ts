import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptKeyedEnvelope, generateOpenSshEd25519KeyPair } from '@kilocode/encryption';
import { testSts } from './sts-test-fixture';

const database = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  updates: [] as Array<Record<string, unknown>>,
  organizationMembership: false,
  membershipQueries: 0,
  membershipQueryError: false,
  accountBlocked: false,
  accountConditions: [] as unknown[],
  hasBlockedColumn: (value: unknown, seen = new Set<object>()): boolean => {
    if (!value || typeof value !== 'object' || seen.has(value as object)) return false;
    seen.add(value as object);
    const record = value as Record<string, unknown>;
    if (record.name === 'blocked_at' || record.name === 'blocked_reason') return true;
    return Object.values(record).some(entry => database.hasBlockedColumn(entry, seen));
  },
}));

const TABLE_NAME = Symbol.for('drizzle:Name');

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: (table: { [tableName: symbol]: unknown }) => ({
        where: (condition?: unknown) => {
          if (table[TABLE_NAME] === 'kilocode_users' && condition !== undefined) {
            database.accountConditions.push(condition);
          }
          return {
            limit: async () => {
              if (table[TABLE_NAME] === 'kilocode_users') {
                return database.accountBlocked ? [] : [{ id: 'user_1' }];
              }
              if (
                table[TABLE_NAME] === 'user_github_app_tokens' &&
                database.accountBlocked &&
                database.accountConditions.some(condition => database.hasBlockedColumn(condition))
              ) {
                return [];
              }
              if (table[TABLE_NAME] === 'organization_memberships') {
                database.membershipQueries += 1;
                if (database.membershipQueryError) throw new Error('membership query failed');
                return database.organizationMembership ? [{ id: 'membership' }] : [];
              }
              return database.row ? [database.row] : [];
            },
          };
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        database.updates.push(values);
        return { where: async () => undefined };
      },
    }),
  }),
}));

import { GitHubUserAuthorizationService } from './github-user-authorization-service.js';

const SCHEME = 'github-user-token-rsa-aes-256-gcm';
const KILO_USER_ID = 'user_1';
const GITHUB_USER_ID = '42';
const GITHUB_LOGIN = 'octocat';
const EMAIL = `${GITHUB_USER_ID}+${GITHUB_LOGIN}@users.noreply.github.com`;
const AUTHORIZATION_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTION_GENERATION = '22222222-2222-4222-8222-222222222222';
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';
const SIGNING_KEY_VERSION = 3;

const active = generateKeyPairSync('rsa', { modulusLength: 2048 });
const activePublicKey = active.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const activePrivateKey = Buffer.from(
  active.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
).toString('base64');
const retired = generateKeyPairSync('rsa', { modulusLength: 2048 });

let signingKey: Awaited<ReturnType<typeof generateOpenSshEd25519KeyPair>>;

function signingKeyAad(): string {
  return `github-user-authorization:v1:${KILO_USER_ID}:standard:${GITHUB_USER_ID}:signing_key`;
}

function accessTokenAad(): string {
  return `github-user-authorization:v1:${KILO_USER_ID}:standard:${GITHUB_USER_ID}:access`;
}

function encryptFixture(value: string, aad: string): string {
  return encryptKeyedEnvelope(
    value,
    SCHEME,
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      keyId: 'active',
      publicKeyPem: activePublicKey,
    },
    aad
  );
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: AUTHORIZATION_ID,
    kilo_user_id: KILO_USER_ID,
    github_app_type: 'standard',
    credential_source: 'github_app',
    github_user_id: GITHUB_USER_ID,
    github_login: GITHUB_LOGIN,
    access_token_encrypted: encryptFixture('access-token', accessTokenAad()),
    access_token_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    refresh_token_encrypted: 'unused',
    refresh_token_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    credential_version: 1,
    connection_generation: CONNECTION_GENERATION,
    revoked_at: null,
    revocation_reason: null,
    last_used_at: null,
    signing_key_encrypted: encryptKeyedEnvelope(
      signingKey.privateKeyPem,
      SCHEME,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        keyId: 'active',
        publicKeyPem: activePublicKey,
      },
      signingKeyAad()
    ),
    signing_public_key: signingKey.publicKey,
    signing_key_updated_at: new Date().toISOString(),
    signing_key_version: SIGNING_KEY_VERSION,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeCommit(overrides: { email?: string; timestamp?: number; extraHeader?: string } = {}) {
  const timestamp = overrides.timestamp ?? Math.floor(Date.now() / 1000);
  const lines = [
    'tree 0123456789abcdef0123456789abcdef01234567',
    'author Example Person <person@example.com> 1765200000 +0000',
    `committer Example Person <${overrides.email ?? EMAIL}> ${timestamp} +0000`,
    ...(overrides.extraHeader ? [overrides.extraHeader] : []),
    '',
    '',
  ];
  return new TextEncoder().encode(`${lines.join('\n')}body\n`);
}

function createService(
  values: Record<string, string> = {},
  envOverrides: Record<string, unknown> = {}
) {
  return new GitHubUserAuthorizationService(
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'active',
      USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY: Buffer.from(activePublicKey).toString('base64'),
      GITHUB_APP_CLIENT_ID: 'client',
      GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: KILO_USER_ID,
      ...envOverrides,
      STS: testSts({
        USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: activePrivateKey,
        ...values,
      }),
    } as never,
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    } as ExecutionContext
  );
}

function verifySignature(signature: string, commit: Uint8Array) {
  const directory = mkdtempSync(join(tmpdir(), 'kilo-gts-signing-'));
  try {
    const signaturePath = join(directory, 'commit.sig');
    const allowedPath = join(directory, 'allowed_signers');
    writeFileSync(signaturePath, signature);
    writeFileSync(allowedPath, `${EMAIL} ${signingKey.publicKey}\n`);
    try {
      execFileSync(
        'ssh-keygen',
        ['-Y', 'verify', '-f', allowedPath, '-I', EMAIL, '-n', 'git', '-s', signaturePath],
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          input: Buffer.from(commit),
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
    } catch (error) {
      // Some environments (minimal CI containers) lack OpenSSH and cannot
      // run this external verification step.
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function conditionColumnNames(value: unknown, seen = new Set<object>()): string[] {
  if (!value || typeof value !== 'object' || seen.has(value as object)) return [];
  seen.add(value as object);
  const record = value as Record<string, unknown>;
  const own = typeof record.name === 'string' ? [record.name] : [];
  return [...own, ...Object.values(record).flatMap(entry => conditionColumnNames(entry, seen))];
}

beforeEach(async () => {
  signingKey ??= await generateOpenSshEd25519KeyPair();
  database.accountBlocked = false;
  database.accountConditions = [];
  database.row = makeRow();
  database.updates = [];
  database.organizationMembership = false;
  database.membershipQueries = 0;
  database.membershipQueryError = false;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GitHubUserAuthorizationService.signCommitForUser', () => {
  it('signs untouched commit bytes with a signature real ssh-keygen accepts', async () => {
    const commit = makeCommit();
    const result = await createService().signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: commit,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a signature');
    verifySignature(result.signature, commit);
  });

  it('refuses to sign for a suspended account', async () => {
    database.accountBlocked = true;
    const result = await createService().signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason: 'not_connected' });
    const names = database.accountConditions.flatMap(condition => conditionColumnNames(condition));
    expect(names).toContain('blocked_at');
    expect(names).toContain('blocked_reason');
  });

  it('refuses a delisted user even with a matching stored key and tuple', async () => {
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason: 'feature_disabled' });
  });

  it('signs for a member of an enrolled organization when no user id is listed', async () => {
    database.organizationMembership = true;
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result.ok).toBe(true);
    expect(database.membershipQueries).toBe(1);
  });

  it('refuses an account with no membership in an enrolled organization', async () => {
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason: 'feature_disabled' });
    expect(database.membershipQueries).toBe(1);
  });

  it('stops signing as soon as the organization membership is gone', async () => {
    const service = createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    );
    const request = {
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    };
    database.organizationMembership = true;
    await expect(service.signCommitForUser(request)).resolves.toMatchObject({ ok: true });

    database.organizationMembership = false;
    await expect(service.signCommitForUser(request)).resolves.toEqual({
      ok: false,
      reason: 'feature_disabled',
    });
  });

  it('ignores malformed and wildcard organization ids without a query', async () => {
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: '*, not-a-uuid',
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason: 'feature_disabled' });
    expect(database.membershipQueries).toBe(0);
  });

  it('enables a listed user id without reading membership', async () => {
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result.ok).toBe(true);
    expect(database.membershipQueries).toBe(0);
  });

  it('fails closed and logs a structured warning when the membership query fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database.membershipQueryError = true;
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason: 'feature_disabled' });
    const allowlistWarnings = warn.mock.calls
      .map(([message]) => String(message))
      .filter(message => message.includes('github_personal_commit_signing_allowlist_unavailable'));
    expect(allowlistWarnings).toHaveLength(1);
    expect(JSON.parse(allowlistWarnings[0])).toEqual({
      event: 'github_personal_commit_signing_allowlist_unavailable',
      reason: 'membership_lookup_failed',
    });
    expect(allowlistWarnings[0]).not.toContain(KILO_USER_ID);
    warn.mockRestore();
  });

  it('fails closed and logs a structured warning without a database binding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        HYPERDRIVE: undefined,
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason: 'feature_disabled' });
    const allowlistWarnings = warn.mock.calls
      .map(([message]) => String(message))
      .filter(message => message.includes('github_personal_commit_signing_allowlist_unavailable'));
    expect(allowlistWarnings).toHaveLength(1);
    expect(JSON.parse(allowlistWarnings[0])).toEqual({
      event: 'github_personal_commit_signing_allowlist_unavailable',
      reason: 'database_not_configured',
    });
    expect(allowlistWarnings[0]).not.toContain(KILO_USER_ID);
    warn.mockRestore();
  });

  it('decrypts a signing key written under a decrypt-only previous wrapping key', async () => {
    database.row = makeRow({
      signing_key_encrypted: encryptKeyedEnvelope(
        signingKey.privateKeyPem,
        SCHEME,
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          keyId: 'retired',
          publicKeyPem: retired.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        },
        signingKeyAad()
      ),
    });
    const result = await createService({
      USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS: JSON.stringify([
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          keyId: 'retired',
          privateKey: Buffer.from(
            retired.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
          ).toString('base64'),
        },
      ]),
    }).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ['a revoked row', { revoked_at: new Date().toISOString() }, 'not_connected'],
    ['no row', undefined, 'not_connected'],
    ['a stale generation', { connection_generation: crypto.randomUUID() }, 'stale_grant'],
    ['a stale key revision', { signing_key_version: SIGNING_KEY_VERSION + 1 }, 'stale_grant'],
    ['another authorization', { id: crypto.randomUUID() }, 'stale_grant'],
    ['another GitHub user', { github_user_id: '43' }, 'stale_grant'],
    ['a cleared key', { signing_key_encrypted: null, signing_public_key: null }, 'stale_grant'],
  ])('refuses %s', async (_label, overrides, reason) => {
    database.row = overrides === undefined ? undefined : makeRow(overrides);
    const result = await createService().signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });
    expect(result).toEqual({ ok: false, reason });
  });

  it('refuses a commit for another email, a stale timestamp, and an existing signature', async () => {
    const service = createService();
    const base = {
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
    };
    await expect(
      service.signCommitForUser({ ...base, commitBytes: makeCommit({ email: 'x@example.com' }) })
    ).resolves.toEqual({ ok: false, reason: 'committer_email_mismatch' });
    await expect(
      service.signCommitForUser({
        ...base,
        commitBytes: makeCommit({ timestamp: Math.floor(Date.now() / 1000) - 3600 }),
      })
    ).resolves.toEqual({ ok: false, reason: 'committer_timestamp_skew' });
    await expect(
      service.signCommitForUser({
        ...base,
        commitBytes: makeCommit({ extraHeader: 'gpgsig -----BEGIN PGP SIGNATURE-----' }),
      })
    ).resolves.toEqual({ ok: false, reason: 'already_signed' });
  });

  it('refuses when the decrypted key does not match the stored public key', async () => {
    const other = await generateOpenSshEd25519KeyPair();
    database.row = makeRow({ signing_public_key: other.publicKey });
    await expect(
      createService().signCommitForUser({
        kiloUserId: KILO_USER_ID,
        githubUserId: GITHUB_USER_ID,
        authorizationId: AUTHORIZATION_ID,
        connectionGeneration: CONNECTION_GENERATION,
        signingKeyVersion: SIGNING_KEY_VERSION,
        commitBytes: makeCommit(),
      })
    ).resolves.toEqual({ ok: false, reason: 'key_mismatch' });
  });
});

describe('terminal revocation', () => {
  it('clears the signing key and advances its revision without touching credential_version', async () => {
    const service = createService();
    const row = makeRow();
    await (
      service as unknown as {
        revokeCurrentGeneration: (
          db: unknown,
          row: Record<string, unknown>,
          reason: string
        ) => Promise<void>;
      }
    ).revokeCurrentGeneration(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        update: () => ({
          set: (values: Record<string, unknown>) => {
            database.updates.push(values);
            return { where: async () => undefined };
          },
        }),
      },
      row,
      'github_token_rejected'
    );
    const update = database.updates.at(-1);
    expect(update).toMatchObject({
      revoked_at: expect.any(String),
      revocation_reason: 'github_token_rejected',
      signing_key_encrypted: null,
      signing_public_key: null,
      signing_key_updated_at: null,
    });
    expect(update).not.toHaveProperty('credential_version');
    expect(update).toHaveProperty('signing_key_version');
  });
});

describe('GitHubUserAuthorizationService.selectUserAuthorization', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ permissions: { push: true } }))
    );
  });

  function enroll(envOverrides: Record<string, unknown> = {}) {
    return createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
        ...envOverrides,
      }
    );
  }

  it('grants signing to a member of an enrolled organization', async () => {
    database.organizationMembership = true;
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection).toMatchObject({
      selected: true,
      gitSigning: {
        authorizationId: AUTHORIZATION_ID,
        githubUserId: GITHUB_USER_ID,
        connectionGeneration: CONNECTION_GENERATION,
        signingKeyVersion: SIGNING_KEY_VERSION,
        email: EMAIL,
      },
    });
    expect(database.membershipQueries).toBe(1);
  });

  it('withholds signing from an account outside every enrolled organization', async () => {
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.membershipQueries).toBe(1);
  });

  it('reads no membership when the caller cannot carry signing', async () => {
    database.organizationMembership = true;
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: false,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.membershipQueries).toBe(0);
  });

  it('reads no membership for an account without a stored key', async () => {
    database.row = makeRow({
      signing_key_encrypted: null,
      signing_public_key: null,
      signing_key_updated_at: null,
      signing_key_version: 0,
    });
    database.organizationMembership = true;
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.membershipQueries).toBe(0);
  });

  it('grants signing to a listed user id without reading membership', async () => {
    database.organizationMembership = false;
    const selection = await createService(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection).toMatchObject({ selected: true, gitSigning: { signingKeyVersion: 3 } });
    expect(database.membershipQueries).toBe(0);
  });
});
