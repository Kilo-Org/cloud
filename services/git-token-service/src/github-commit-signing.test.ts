import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  buildGitCommitSshSigPreimage,
  encryptKeyedEnvelope,
  generateOpenSshEd25519KeyPair,
  sshEd25519PublicKeyFromSpkiDer,
} from '@kilocode/encryption';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { testSts } from './sts-test-fixture';
import { fakeKmsBinding, forbiddenSts, tamperKmsEnvelope } from './kms-test-fixture';
import { createKmsCommitSigner } from './github-commit-signing-kms.js';
import {
  createGitHubRepoPushPermissionCache,
  type GitHubUserAuthorizationDependencies,
} from './github-user-authorization-service.js';

function sqlFragmentText(value: unknown, seen = new Set<object>()): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || seen.has(value as object)) return '';
  seen.add(value as object);
  if (Array.isArray(value)) return value.map(entry => sqlFragmentText(entry, seen)).join(' ');
  const record = value as Record<string, unknown>;
  const own = typeof record.name === 'string' ? [record.name] : [];
  return [...own, ...Object.values(record).map(entry => sqlFragmentText(entry, seen))].join(' ');
}

const database = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  updates: [] as Array<Record<string, unknown>>,
  organizationMembership: false,
  selectQueries: 0,
  tokenQueries: 0,
  membershipQueries: 0,
  membershipEvaluations: 0,
  membershipQueryError: false,
  accountBlocked: false,
  accountConditions: [] as unknown[],
  tokenSelections: [] as Array<Record<string, unknown> | undefined>,
  hasBlockedColumn: (value: unknown, seen = new Set<object>()): boolean => {
    if (!value || typeof value !== 'object' || seen.has(value as object)) return false;
    seen.add(value as object);
    const record = value as Record<string, unknown>;
    if (record.name === 'blocked_at' || record.name === 'blocked_reason') return true;
    return Object.values(record).some(entry => database.hasBlockedColumn(entry, seen));
  },
}));

const TABLE_NAME = Symbol.for('drizzle:Name');

function executableQuery(execute: () => Promise<unknown[]>) {
  let pending: Promise<unknown[]> | undefined;
  const run = () => (pending ??= execute());
  return {
    then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
      run().then(resolve, reject),
    catch: (reject: (reason: unknown) => unknown) => run().catch(reject),
    finally: (onFinally: () => void) => run().finally(onFinally),
  };
}

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: (selection?: Record<string, unknown>) => ({
      from: (table: { [tableName: symbol]: unknown }) => {
        const where = (condition?: unknown) => {
          if (table[TABLE_NAME] === 'kilocode_users' && condition !== undefined) {
            database.accountConditions.push(condition);
          }
          return {
            limit: () =>
              executableQuery(async () => {
                if (table[TABLE_NAME] === 'kilocode_users') {
                  return database.accountBlocked ? [] : [{ id: 'user_1' }];
                }
                if (table[TABLE_NAME] === 'organization_memberships') {
                  database.selectQueries += 1;
                  database.membershipQueries += 1;
                  if (database.membershipQueryError) throw new Error('membership query failed');
                  return database.organizationMembership ? [{ id: 'membership' }] : [];
                }
                if (table[TABLE_NAME] === 'user_github_app_tokens') {
                  database.selectQueries += 1;
                  database.tokenQueries += 1;
                  database.tokenSelections.push(selection);
                  if (
                    database.accountBlocked &&
                    database.accountConditions.some(condition =>
                      database.hasBlockedColumn(condition)
                    )
                  ) {
                    return [];
                  }
                  if (!database.row) return [];
                  const hasMembershipColumn =
                    selection !== undefined &&
                    Object.prototype.hasOwnProperty.call(selection, 'personalCommitSigningMember');
                  if (!hasMembershipColumn) return [database.row];
                  const membershipSql = sqlFragmentText(
                    selection.personalCommitSigningMember
                  ).toLowerCase();
                  const guarded = membershipSql.includes('case when');
                  const hasStoredSigningKey =
                    database.row.signing_public_key !== null &&
                    database.row.signing_public_key !== undefined &&
                    (database.row.signing_key_encrypted !== null ||
                      database.row.signing_key_kms_key_arn !== null) &&
                    Number(database.row.signing_key_version) > 0 &&
                    database.row.connection_generation !== null;
                  const evaluateMembership = !guarded || hasStoredSigningKey;
                  if (evaluateMembership) {
                    database.membershipEvaluations += 1;
                    if (database.membershipQueryError) throw new Error('membership query failed');
                  }
                  return [
                    {
                      ...database.row,
                      personalCommitSigningMember:
                        evaluateMembership && database.organizationMembership,
                    },
                  ];
                }
                return database.row ? [database.row] : [];
              }),
          };
        };
        return {
          where,
          innerJoin: () => ({ where }),
        };
      },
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
const KMS_ACCOUNT = '111122223333';
const KMS_KEY_ARN = `arn:aws:kms:us-east-1:${KMS_ACCOUNT}:key/11111111-2222-4333-8444-555555555555`;
const OTHER_ACCOUNT_KMS_KEY_ARN =
  'arn:aws:kms:us-east-1:999988887777:key/99999999-2222-4333-8444-555555555555';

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
        keyId: 'active',
        publicKeyPem: activePublicKey,
      },
      signingKeyAad()
    ),
    signing_key_kms_key_arn: null,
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
  envOverrides: Record<string, unknown> = {},
  dependencies?: GitHubUserAuthorizationDependencies
) {
  return new GitHubUserAuthorizationService(
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'active',
      USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY: Buffer.from(activePublicKey).toString('base64'),
      GITHUB_APP_CLIENT_ID: 'client',
      GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: KILO_USER_ID,
      USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: activePrivateKey,
      STS: testSts({}),
      ...values,
      ...envOverrides,
    } as never,
    {} as ExecutionContext,
    dependencies
  );
}

function verifySignature(
  signature: string,
  commit: Uint8Array,
  publicKey: string = signingKey.publicKey
) {
  const directory = mkdtempSync(join(tmpdir(), 'kilo-gts-signing-'));
  try {
    const signaturePath = join(directory, 'commit.sig');
    const allowedPath = join(directory, 'allowed_signers');
    writeFileSync(signaturePath, signature);
    writeFileSync(allowedPath, `${EMAIL} ${publicKey}\n`);
    try {
      execFileSync(
        'ssh-keygen',
        ['-Y', 'verify', '-f', allowedPath, '-I', EMAIL, '-n', 'git', '-s', signaturePath],
        {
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
  database.selectQueries = 0;
  database.tokenQueries = 0;
  database.membershipQueries = 0;
  database.membershipEvaluations = 0;
  database.membershipQueryError = false;
  database.tokenSelections = [];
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

  it('logs a denial warning without the account identifier', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await createService(
      {},
      {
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
    const denialWarnings = warn.mock.calls
      .map(([message]) => String(message))
      .filter(message => message.includes('github_user_commit_sign_denied'));
    expect(denialWarnings).toHaveLength(1);
    expect(JSON.parse(denialWarnings[0])).toEqual({
      logTag: 'github_user_commit_sign_denied',
      reason: 'feature_disabled',
    });
    expect(denialWarnings[0]).not.toContain(KILO_USER_ID);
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

  it.each([
    ['revoked', { revoked_at: new Date().toISOString() }],
    [
      'an expired provided token',
      {
        credential_source: 'provided_token',
        access_token_expires_at: new Date(Date.now() - 1_000).toISOString(),
      },
    ],
  ])(
    'invalidates a cached repository probe when the row is already %s',
    async (_label, overrides) => {
      const repoPushPermissionCache = createGitHubRepoPushPermissionCache();
      repoPushPermissionCache.set('probe', AUTHORIZATION_ID);
      database.row = makeRow(overrides);

      const result = await createService({}, {}, { repoPushPermissionCache }).signCommitForUser({
        kiloUserId: KILO_USER_ID,
        githubUserId: GITHUB_USER_ID,
        authorizationId: AUTHORIZATION_ID,
        connectionGeneration: CONNECTION_GENERATION,
        signingKeyVersion: SIGNING_KEY_VERSION,
        commitBytes: makeCommit(),
      });

      expect(result).toEqual({ ok: false, reason: 'not_connected' });
      expect(repoPushPermissionCache.get('probe')).toBe(false);
    }
  );

  it('refuses a delisted user even with a matching stored key and tuple', async () => {
    const result = await createService(
      {},
      {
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
      {},
      {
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
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(1);
  });

  it('refuses an account with no membership in an enrolled organization', async () => {
    const result = await createService(
      {},
      {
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
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(1);
  });

  it('stops signing as soon as the organization membership is gone', async () => {
    const service = createService(
      {},
      {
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
    expect(database.selectQueries).toBe(2);
    expect(database.tokenQueries).toBe(2);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(2);
  });

  it('ignores malformed and wildcard organization ids without a query', async () => {
    const result = await createService(
      {},
      {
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
    expect(database.selectQueries).toBe(0);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(0);
  });

  it('enables a listed user id without reading membership', async () => {
    const result = await createService(
      {},
      {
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
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(0);
    const selection = database.tokenSelections.at(-1);
    expect(selection).not.toHaveProperty('personalCommitSigningMember');
  });

  it('fails closed and logs a structured warning when the membership query fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database.membershipQueryError = true;
    const result = await createService(
      {},
      {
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
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(1);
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
      {},
      {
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
    expect(database.selectQueries).toBe(0);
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
          keyId: 'retired',
          publicKeyPem: retired.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        },
        signingKeyAad()
      ),
    });
    const result = await createService({
      USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS: JSON.stringify([
        {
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

  it('denies signing with a legacy RSA envelope when Cloud KMS is bound', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();

    const result = await createService({}, { KMS_GCP: kms.binding, STS: sts }).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });

    expect(result).toEqual({ ok: false, reason: 'key_unavailable' });
    expect(reads).toEqual([]);
    expect(kms.calls).toEqual([]);
  });

  it.each([
    ['a healthy Cloud KMS', null, false, true],
    ['a Cloud KMS outage', 503, false, 'signing_unavailable'],
    ['a refused Cloud KMS identity', 403, false, 'signing_unavailable'],
    ['a tampered KMS envelope', null, true, 'key_unavailable'],
  ])('signs with a KMS-sealed signing key under %s', async (_case, failure, tamper, expected) => {
    const kms = fakeKmsBinding();
    const sealed = await kms.seal(signingKey.privateKeyPem, signingKeyAad());
    database.row = makeRow({ signing_key_encrypted: tamper ? tamperKmsEnvelope(sealed) : sealed });
    if (failure !== null) kms.failWith(failure);

    const result = await createService({}, { KMS_GCP: kms.binding }).signCommitForUser({
      kiloUserId: KILO_USER_ID,
      githubUserId: GITHUB_USER_ID,
      authorizationId: AUTHORIZATION_ID,
      connectionGeneration: CONNECTION_GENERATION,
      signingKeyVersion: SIGNING_KEY_VERSION,
      commitBytes: makeCommit(),
    });

    expect(result).toEqual(
      expected === true
        ? { ok: true, signature: expect.any(String) }
        : { ok: false, reason: expected }
    );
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

  describe('Kilo-managed KMS signing (simulated KMS)', () => {
    const kmsPair = generateKeyPairSync('ed25519');
    let kmsPublicKey: string;

    async function prepareKmsKey() {
      if (!kmsPublicKey) {
        const spki = kmsPair.publicKey.export({ type: 'spki', format: 'der' });
        kmsPublicKey = await sshEd25519PublicKeyFromSpkiDer(new Uint8Array(spki));
      }
      database.row = makeRow({
        signing_key_encrypted: null,
        signing_key_kms_key_arn: KMS_KEY_ARN,
        signing_public_key: kmsPublicKey,
      });
      return kmsPublicKey;
    }

    function makeDependencies(
      signEd25519: (keyArn: string, message: Uint8Array) => Promise<Uint8Array>
    ) {
      const calls: Array<{ keyArn: string; message: Uint8Array }> = [];
      const kmsCommitSigner = createKmsCommitSigner({
        allowedAccountId: KMS_ACCOUNT,
        allowedRegion: 'us-east-1',
        signEd25519: async (keyArn, message) => {
          calls.push({ keyArn, message });
          return signEd25519(keyArn, message);
        },
      });
      return {
        calls,
        dependencies: { kmsCommitSigner } satisfies GitHubUserAuthorizationDependencies,
      };
    }

    const kmsSign = async (_keyArn: string, message: Uint8Array) =>
      new Uint8Array(nodeSign(null, message, kmsPair.privateKey));

    it('signs the 95-byte SSHSIG preimage and real ssh-keygen accepts it (simulated KMS)', async () => {
      const publicKey = await prepareKmsKey();
      const calls: Array<{ keyArn: string; message: Uint8Array }> = [];
      const commit = makeCommit();
      const service = createService(
        {},
        {
          GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID: KMS_ACCOUNT,
          GITHUB_COMMIT_SIGNING_KMS_REGION: 'us-east-1',
          GITHUB_COMMIT_SIGNING_KMS: {
            async fetch(request: Request) {
              const body = await request.json<{ KeyId: string; Message: string }>();
              const message = new Uint8Array(Buffer.from(body.Message, 'base64'));
              calls.push({ keyArn: body.KeyId, message });
              return Response.json({
                KeyId: body.KeyId,
                Signature: Buffer.from(await kmsSign(body.KeyId, message)).toString('base64'),
                SigningAlgorithm: 'ED25519_SHA_512',
              });
            },
          },
        }
      );
      const result = await service.signCommitForUser({
        kiloUserId: KILO_USER_ID,
        githubUserId: GITHUB_USER_ID,
        authorizationId: AUTHORIZATION_ID,
        connectionGeneration: CONNECTION_GENERATION,
        signingKeyVersion: SIGNING_KEY_VERSION,
        commitBytes: commit,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected a signature');
      verifySignature(result.signature, commit, publicKey);
      expect(calls).toHaveLength(1);
      expect(calls[0].keyArn).toBe(KMS_KEY_ARN);
      const expectedPreimage = await buildGitCommitSshSigPreimage(commit);
      expect(calls[0].message).toEqual(expectedPreimage);
      expect(calls[0].message).toHaveLength(95);
      expect(Buffer.from(calls[0].message).equals(Buffer.from(commit))).toBe(false);
    });

    it('rejects unauthorized and stale calls before any simulated KMS call', async () => {
      await prepareKmsKey();
      const { calls, dependencies } = makeDependencies(kmsSign);
      const request = {
        kiloUserId: KILO_USER_ID,
        githubUserId: GITHUB_USER_ID,
        authorizationId: AUTHORIZATION_ID,
        connectionGeneration: CONNECTION_GENERATION,
        signingKeyVersion: SIGNING_KEY_VERSION,
        commitBytes: makeCommit(),
      };
      await expect(
        createService(
          {},
          { GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user' },
          dependencies
        ).signCommitForUser(request)
      ).resolves.toEqual({ ok: false, reason: 'feature_disabled' });
      database.row = makeRow({
        signing_key_encrypted: null,
        signing_key_kms_key_arn: KMS_KEY_ARN,
        signing_public_key: await prepareKmsKey(),
        signing_key_version: SIGNING_KEY_VERSION + 1,
      });
      await expect(createService({}, {}, dependencies).signCommitForUser(request)).resolves.toEqual(
        {
          ok: false,
          reason: 'stale_grant',
        }
      );
      await prepareKmsKey();
      await expect(
        createService({}, {}, dependencies).signCommitForUser({
          ...request,
          commitBytes: makeCommit({ email: 'x@example.com' }),
        })
      ).resolves.toEqual({ ok: false, reason: 'committer_email_mismatch' });
      expect(calls).toHaveLength(0);
    });

    it('refuses a KMS key ARN from another AWS account before any simulated KMS call', async () => {
      const publicKey = await prepareKmsKey();
      database.row = makeRow({
        signing_key_encrypted: null,
        signing_key_kms_key_arn: OTHER_ACCOUNT_KMS_KEY_ARN,
        signing_public_key: publicKey,
      });
      const { calls, dependencies } = makeDependencies(kmsSign);
      await expect(
        createService({}, {}, dependencies).signCommitForUser({
          kiloUserId: KILO_USER_ID,
          githubUserId: GITHUB_USER_ID,
          authorizationId: AUTHORIZATION_ID,
          connectionGeneration: CONNECTION_GENERATION,
          signingKeyVersion: SIGNING_KEY_VERSION,
          commitBytes: makeCommit(),
        })
      ).resolves.toEqual({ ok: false, reason: 'key_unavailable' });
      expect(calls).toHaveLength(0);
    });

    it.each([
      ['DisabledException', 'key_unavailable', 400],
      ['NotFoundException', 'key_unavailable', 400],
      ['KMSInvalidStateException', 'key_unavailable', 400],
      ['AccessDeniedException', 'signing_unavailable', 400],
      ['ThrottlingException', 'signing_unavailable', 400],
      ['KMSInternalException', 'signing_unavailable', 500],
    ])(
      'maps simulated KMS %s to %s without another key or signature',
      async (code, reason, status) => {
        await prepareKmsKey();
        const { dependencies } = makeDependencies(async () => {
          throw new AwsRequestError(status, code);
        });
        await expect(
          createService({}, {}, dependencies).signCommitForUser({
            kiloUserId: KILO_USER_ID,
            githubUserId: GITHUB_USER_ID,
            authorizationId: AUTHORIZATION_ID,
            connectionGeneration: CONNECTION_GENERATION,
            signingKeyVersion: SIGNING_KEY_VERSION,
            commitBytes: makeCommit(),
          })
        ).resolves.toEqual({ ok: false, reason });
      }
    );

    it('reports key_mismatch when the simulated KMS key differs from the stored public key', async () => {
      await prepareKmsKey();
      const other = generateKeyPairSync('ed25519');
      const { calls, dependencies } = makeDependencies(
        async (_keyArn, message) => new Uint8Array(nodeSign(null, message, other.privateKey))
      );
      await expect(
        createService({}, {}, dependencies).signCommitForUser({
          kiloUserId: KILO_USER_ID,
          githubUserId: GITHUB_USER_ID,
          authorizationId: AUTHORIZATION_ID,
          connectionGeneration: CONNECTION_GENERATION,
          signingKeyVersion: SIGNING_KEY_VERSION,
          commitBytes: makeCommit(),
        })
      ).resolves.toEqual({ ok: false, reason: 'key_mismatch' });
      expect(calls).toHaveLength(1);
      expect((await prepareKmsKey()).startsWith('ssh-ed25519 ')).toBe(true);
    });

    it('bounds federation even when the binding ignores the abort signal', async () => {
      await prepareKmsKey();
      const fetch = vi.fn(() => new Promise<Response>(() => {}));
      const service = createService(
        {},
        {
          GITHUB_COMMIT_SIGNING_KMS: { fetch },
          GITHUB_COMMIT_SIGNING_KMS_ACCOUNT_ID: KMS_ACCOUNT,
          GITHUB_COMMIT_SIGNING_KMS_REGION: 'us-east-1',
        },
        { kmsSignBudgetMs: 100 }
      );
      await expect(
        service.signCommitForUser({
          kiloUserId: KILO_USER_ID,
          githubUserId: GITHUB_USER_ID,
          authorizationId: AUTHORIZATION_ID,
          connectionGeneration: CONNECTION_GENERATION,
          signingKeyVersion: SIGNING_KEY_VERSION,
          commitBytes: makeCommit(),
        })
      ).resolves.toEqual({ ok: false, reason: 'signing_unavailable' });
      expect(fetch).toHaveBeenCalledOnce();
    }, 1500);
  });
});

describe('terminal revocation', () => {
  it('clears the signing key, enqueues KMS cleanup, and advances its revision without touching credential_version', async () => {
    const service = createService();
    const row = makeRow({
      signing_key_encrypted: null,
      signing_key_kms_key_arn: KMS_KEY_ARN,
      signing_public_key: 'ssh-ed25519 AAAA',
    });
    const updates: Array<Record<string, unknown>> = [];
    const grantUpdates: Array<Record<string, unknown>> = [];
    const grantUpdateConditions: unknown[] = [];
    const inserts: Array<Record<string, unknown>> = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [{ kmsKeyArn: KMS_KEY_ARN }],
          }),
        }),
      }),
      update: (table?: unknown) => {
        const isGrantTable =
          table !== undefined &&
          typeof table === 'object' &&
          (table as Record<symbol, unknown>)[TABLE_NAME] === 'user_github_forge_grants';
        return {
          set: (values: Record<string, unknown>) => {
            if (isGrantTable) grantUpdates.push(values);
            else updates.push(values);
            return {
              where: (condition?: unknown) => {
                if (isGrantTable) grantUpdateConditions.push(condition);
                return {
                  returning: async () => [{ id: AUTHORIZATION_ID }],
                };
              },
            };
          },
        };
      },
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          inserts.push(values);
          return { onConflictDoNothing: async () => undefined };
        },
      }),
    };
    await (
      service as unknown as {
        revokeCurrentGeneration: (
          db: unknown,
          row: Record<string, unknown>,
          reason: string
        ) => Promise<void>;
      }
    ).revokeCurrentGeneration(
      { transaction: async (run: (value: typeof tx) => Promise<void>) => run(tx) },
      row,
      'github_token_rejected'
    );
    expect(updates).toHaveLength(1);
    expect(grantUpdates).toEqual([{ next_retire_attempt_at: expect.anything() }]);
    expect(grantUpdateConditions).toHaveLength(1);
    const grantCondition = new PgDialect().sqlToQuery(grantUpdateConditions[0] as never);
    expect(grantCondition.sql).toContain(
      `"user_github_forge_grants"."next_retire_attempt_at" = 'infinity'::timestamptz`
    );
    expect(updates.at(-1)).toMatchObject({
      revoked_at: expect.any(String),
      revocation_reason: 'github_token_rejected',
      signing_key_encrypted: null,
      signing_key_kms_key_arn: null,
      signing_public_key: null,
      signing_key_updated_at: null,
    });
    expect(updates.at(-1)).not.toHaveProperty('credential_version');
    expect(updates.at(-1)).toHaveProperty('signing_key_version');
    expect(inserts).toEqual([{ kms_key_arn: KMS_KEY_ARN, reason: 'revoked' }]);
  });
});

describe('GitHubUserAuthorizationService.selectUserAuthorization', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ full_name: 'acme/repo', permissions: { push: true } }))
    );
  });

  function enroll(envOverrides: Record<string, unknown> = {}) {
    return createService(
      {},
      {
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
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(1);
    const membershipSelection = database.tokenSelections.at(-1)?.personalCommitSigningMember;
    expect(sqlFragmentText(membershipSelection).toLowerCase()).toContain('case when');
    expect(sqlFragmentText(membershipSelection)).toContain('signing_public_key');
    expect(sqlFragmentText(membershipSelection)).toContain('connection_generation');
  });

  it('withholds signing from an account outside every enrolled organization', async () => {
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(1);
  });

  it('returns the user token without signing when the membership lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database.organizationMembership = true;
    database.membershipQueryError = true;
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.tokenQueries).toBe(2);
    expect(database.tokenSelections.at(-1)).not.toHaveProperty('personalCommitSigningMember');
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

  it('reads no membership when the caller cannot carry signing', async () => {
    database.organizationMembership = true;
    const selection = await enroll().selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: false,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(0);
    expect(database.tokenSelections.at(-1)).not.toHaveProperty('personalCommitSigningMember');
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
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(0);
    const membershipSelection = database.tokenSelections.at(-1)?.personalCommitSigningMember;
    const membershipSql = sqlFragmentText(membershipSelection).toLowerCase();
    expect(membershipSql).toContain('case when');
    expect(membershipSql).toContain('signing_key_encrypted');
    expect(membershipSql).toContain('signing_key_kms_key_arn');
    expect(membershipSql).toContain('connection_generation');
  });

  it('grants signing to a listed user id without reading membership', async () => {
    database.organizationMembership = false;
    const selection = await createService(
      {},
      {
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
      }
    ).selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection).toMatchObject({ selected: true, gitSigning: { signingKeyVersion: 3 } });
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(0);
    expect(database.tokenSelections.at(-1)).not.toHaveProperty('personalCommitSigningMember');
  });

  it('omits the membership predicate when no valid organization id is enrolled', async () => {
    database.organizationMembership = true;
    const selection = await enroll({
      GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: '*, not-a-uuid',
    }).selectUserAuthorization({
      userId: KILO_USER_ID,
      githubRepo: 'acme/repo',
      allowCommitSigning: true,
    });
    expect(selection.selected).toBe(true);
    expect(selection).not.toHaveProperty('gitSigning');
    expect(database.tokenQueries).toBe(1);
    expect(database.selectQueries).toBe(1);
    expect(database.membershipQueries).toBe(0);
    expect(database.membershipEvaluations).toBe(0);
    expect(database.tokenSelections.at(-1)).not.toHaveProperty('personalCommitSigningMember');
  });

  it('grants signing for a Kilo-managed KMS key row', async () => {
    database.row = makeRow({
      signing_key_encrypted: null,
      signing_key_kms_key_arn: KMS_KEY_ARN,
    });
    const selection = await createService().selectUserAuthorization({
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
      },
    });
    expect(JSON.stringify(selection)).not.toContain(KMS_KEY_ARN);
  });
});
