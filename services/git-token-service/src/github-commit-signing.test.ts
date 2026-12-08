import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptKeyedEnvelope, generateOpenSshEd25519KeyPair } from '@kilocode/encryption';
import { testSts } from './sts-test-fixture';

const database = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  updates: [] as Array<Record<string, unknown>>,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (database.row ? [database.row] : []),
        }),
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

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: AUTHORIZATION_ID,
    kilo_user_id: KILO_USER_ID,
    github_app_type: 'standard',
    credential_source: 'github_app',
    github_user_id: GITHUB_USER_ID,
    github_login: GITHUB_LOGIN,
    access_token_encrypted: 'unused',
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
      { keyId: 'active', publicKeyPem: activePublicKey },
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
    {} as ExecutionContext
  );
}

function verifySignature(signature: string, commit: Uint8Array) {
  const directory = mkdtempSync(join(tmpdir(), 'kilo-gts-signing-'));
  try {
    const signaturePath = join(directory, 'commit.sig');
    const allowedPath = join(directory, 'allowed_signers');
    writeFileSync(signaturePath, signature);
    writeFileSync(allowedPath, `${EMAIL} ${signingKey.publicKey}\n`);
    execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', allowedPath, '-I', EMAIL, '-n', 'git', '-s', signaturePath],
      { input: Buffer.from(commit), stdio: ['pipe', 'pipe', 'pipe'] }
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

beforeEach(async () => {
  signingKey ??= await generateOpenSshEd25519KeyPair();
  database.row = makeRow();
  database.updates = [];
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

  it('refuses a delisted user even with a matching stored key and tuple', async () => {
    const result = await createService(
      {},
      { GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user' }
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
