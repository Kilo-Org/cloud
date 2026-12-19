import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  user_github_app_tokens,
} from '@kilocode/db/schema';
import {
  classifyEnvelope,
  encodeKmsBackfillCursor,
  encryptKeyedEnvelope,
  KmsBackfillResponseSchema,
  type GcpFederatedBinding,
} from '@kilocode/encryption';
import {
  STS_GIT_TOKEN_SERVICE_KMS_BACKFILL,
  STS_GIT_TOKEN_SERVICE_ROUTES,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildBitbucketWorkspaceAccessTokenAad,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  type GitLabCredentialOwner,
  type GitLabOAuthSecretKind,
} from '@kilocode/worker-utils/gitlab-credential';
import {
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handleKmsBackfillRequest,
  KMS_BACKFILL_PATH,
  type AccessTokenCredentialRecord,
  type GitHubTokenRecord,
  type KmsBackfillEnv,
  type KmsBackfillStore,
  type KmsBackfillTableStore,
  type OAuthCredentialRecord,
} from './kms-backfill';
import { decryptGitTokenKmsEnvelope } from './kms-envelope';
import { fakeKmsBinding, forbiddenSts } from './kms-test-fixture';
import { testSts } from './sts-test-fixture';

const ORIGIN = 'https://git-token-service.test';
const GITHUB_SCHEME = 'github-user-token-rsa-aes-256-gcm';
const BITBUCKET_OAUTH_SCHEME = 'bitbucket-oauth-credential-rsa-aes-256-gcm';
const GITHUB_KEY_ID = 'github-active';
const SCM_KEY_ID = 'scm-active';
const USER = 'user-1';
const ORG = '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f';
const GITLAB_URL = 'https://gitlab.com';
const FIRST = '00000000-0000-0000-0000-000000000000';
const TABLES = [
  'user_github_app_tokens',
  'platform_oauth_credentials',
  'platform_access_token_credentials',
] as const;
const INTEGRATION = {
  gitlabOAuth: '10000000-0000-4000-8000-000000000001',
  bitbucketOAuth: '10000000-0000-4000-8000-000000000002',
  gitlabPat: '10000000-0000-4000-8000-000000000003',
  gitlabProjects: '10000000-0000-4000-8000-000000000004',
  bitbucketWorkspace: '10000000-0000-4000-8000-000000000005',
};
const RSA_OPTIONS = {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
} as const;
const githubRsa = generateKeyPairSync('rsa', RSA_OPTIONS);
const scmRsa = generateKeyPairSync('rsa', RSA_OPTIONS);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const githubAad = (kind: string, githubUserId = '4242', userId = USER) =>
  `github-user-authorization:v1:${userId}:standard:${githubUserId}:${kind}`;
const gitlabOAuthAad = (kind: GitLabOAuthSecretKind) =>
  buildGitLabOAuthCredentialAad({
    credentialId: id(3),
    integrationId: INTEGRATION.gitlabOAuth,
    providerBaseUrl: GITLAB_URL,
    owner: { type: 'user', id: USER },
    authorizedByUserId: USER,
    credentialVersion: 3,
    kind,
  });
const bitbucketOAuthAad = (kind: 'access' | 'refresh') =>
  JSON.stringify({
    scheme: BITBUCKET_OAUTH_SCHEME,
    version: 1,
    platform: 'bitbucket',
    credentialId: id(4),
    integrationId: INTEGRATION.bitbucketOAuth,
    owner: { type: 'org', id: ORG },
    authorizedByUserId: USER,
    kind,
  });
const ORG_OWNER: GitLabCredentialOwner = { type: 'org', id: ORG };

type LegacySecret = {
  id: string;
  column: string;
  plaintext: string;
  aad: string;
  scheme: string;
  keyring: 'github' | 'scm';
};

function legacy(secret: Omit<LegacySecret, 'id' | 'column'>): string {
  return encryptKeyedEnvelope(
    secret.plaintext,
    secret.scheme,
    secret.keyring === 'github'
      ? { keyId: GITHUB_KEY_ID, publicKeyPem: githubRsa.publicKey }
      : { keyId: SCM_KEY_ID, publicKeyPem: scmRsa.publicKey },
    secret.aad
  );
}

function githubRow(
  rowId: string,
  githubUserId: string,
  secrets: { access: string; refresh?: string; signingKey?: string }
): GitHubTokenRecord {
  return {
    id: rowId,
    kilo_user_id: USER,
    github_app_type: 'standard',
    github_user_id: githubUserId,
    credential_version: 1,
    access_token_encrypted: secrets.access,
    refresh_token_encrypted: secrets.refresh ?? null,
    signing_key_encrypted: secrets.signingKey ?? null,
  };
}

type Memory = {
  store: KmsBackfillStore;
  lists: string[];
  writes: string[];
  github: GitHubTokenRecord[];
  oauth: OAuthCredentialRecord[];
  tokens: AccessTokenCredentialRecord[];
};

/** An in-memory table with the conditional write the Drizzle store issues. */
function memoryStore(seed: {
  github?: GitHubTokenRecord[];
  oauth?: OAuthCredentialRecord[];
  tokens?: AccessTokenCredentialRecord[];
}): Memory {
  const lists: string[] = [];
  const writes: string[] = [];
  const github = seed.github ?? [];
  const oauth = seed.oauth ?? [];
  const tokens = seed.tokens ?? [];
  function table<Row extends { id: string; credential_version: number }>(
    name: string,
    rows: Row[],
    ciphertexts: readonly (keyof Row)[]
  ): KmsBackfillTableStore<Row> {
    return {
      async list(afterId, limit) {
        lists.push(name);
        return rows
          .filter(row => row.id > afterId)
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(0, limit)
          .map(row => ({ ...row }));
      },
      async replace(current, next) {
        const index = rows.findIndex(row => row.id === current.id);
        const stored = rows[index];
        if (
          stored === undefined ||
          stored.credential_version !== current.credential_version ||
          ciphertexts.some(column => stored[column] !== current[column])
        ) {
          return false;
        }
        rows[index] = { ...next };
        writes.push(current.id);
        return true;
      },
    };
  }
  const store: KmsBackfillStore = {
    user_github_app_tokens: table('user_github_app_tokens', github, [
      'access_token_encrypted',
      'refresh_token_encrypted',
      'signing_key_encrypted',
    ]),
    platform_oauth_credentials: table('platform_oauth_credentials', oauth, [
      'access_token_encrypted',
      'refresh_token_encrypted',
      'oauth_client_secret_encrypted',
    ]),
    platform_access_token_credentials: table('platform_access_token_credentials', tokens, [
      'token_encrypted',
    ]),
  };
  return { store, lists, writes, github, oauth, tokens };
}

function storedValue(memory: Memory, rowId: string, column: string): unknown {
  const row = [...memory.github, ...memory.oauth, ...memory.tokens].find(
    candidate => candidate.id === rowId
  );
  return row && Object.entries(row).find(([key]) => key === column)?.[1];
}

let kms: ReturnType<typeof fakeKmsBinding>;
let signer: TestSigner;

function env(overrides: Record<string, unknown> = {}): KmsBackfillEnv {
  return {
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: ORIGIN,
    WORKER_ENV: 'production',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: GITHUB_KEY_ID,
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: SCM_KEY_ID,
    STS: testSts({
      USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: Buffer.from(githubRsa.privateKey).toString(
        'base64'
      ),
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(scmRsa.privateKey).toString(
        'base64'
      ),
    }),
    KMS_GCP: kms.binding,
    ...overrides,
  } as unknown as KmsBackfillEnv;
}

function token(claims: { workload?: string; scope?: string } = {}): Promise<string> {
  return signToken(
    signer,
    serviceClaims({
      issuer: STS_ISSUERS.production,
      workload: claims.workload ?? 'web',
      audience: STS_GIT_TOKEN_SERVICE_KMS_BACKFILL.audience,
      scope: claims.scope ?? STS_GIT_TOKEN_SERVICE_KMS_BACKFILL.scope,
    })
  );
}

async function post(
  body: unknown,
  options: { env?: KmsBackfillEnv; store?: KmsBackfillStore; headers?: Record<string, string> }
): Promise<Response> {
  const headers = options.headers ?? {
    [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await token()}`,
  };
  return handleKmsBackfillRequest(
    new Request(`${ORIGIN}${KMS_BACKFILL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    options.env ?? env(),
    undefined,
    { store: options.store }
  );
}

/** Follows `nextCursor` to the end, as the web operator does, summing every page's counts. */
async function drain(
  request: Record<string, unknown>,
  options: { env?: KmsBackfillEnv; store?: KmsBackfillStore }
) {
  const totals: Record<string, number> = {};
  const cursors: (string | null)[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const response = await post(
      { ...request, ...(cursor === undefined ? {} : { cursor }) },
      options
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = KmsBackfillResponseSchema.parse(await response.json());
    for (const [key, value] of Object.entries(body.counts)) {
      totals[key] = (totals[key] ?? 0) + value;
    }
    cursors.push(body.nextCursor);
    if (body.nextCursor === null) return { totals, cursors };
    cursor = body.nextCursor;
  }
  throw new Error('The backfill never reached the end of its tables');
}

const kmsCalls = (operation: 'encrypt' | 'decrypt') =>
  kms.calls.filter(call => call.url.endsWith(`:${operation}`)).length;

/** One legacy row per credential shape, plus a GitHub row already on Cloud KMS. */
async function seed() {
  const secrets = {
    githubAccess: {
      id: id(1),
      column: 'access_token_encrypted',
      plaintext: 'ghu_access',
      aad: githubAad('access'),
      scheme: GITHUB_SCHEME,
      keyring: 'github',
    },
    githubRefresh: {
      id: id(1),
      column: 'refresh_token_encrypted',
      plaintext: 'ghr_refresh',
      aad: githubAad('refresh'),
      scheme: GITHUB_SCHEME,
      keyring: 'github',
    },
    githubSigningKey: {
      id: id(1),
      column: 'signing_key_encrypted',
      plaintext: 'ssh-signing-key',
      aad: githubAad('signing_key'),
      scheme: GITHUB_SCHEME,
      keyring: 'github',
    },
    gitlabAccess: {
      id: id(3),
      column: 'access_token_encrypted',
      plaintext: 'gitlab-oauth-access',
      aad: gitlabOAuthAad('access'),
      scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyring: 'scm',
    },
    gitlabRefresh: {
      id: id(3),
      column: 'refresh_token_encrypted',
      plaintext: 'gitlab-oauth-refresh',
      aad: gitlabOAuthAad('refresh'),
      scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyring: 'scm',
    },
    gitlabClientSecret: {
      id: id(3),
      column: 'oauth_client_secret_encrypted',
      plaintext: 'gitlab-custom-client-secret',
      aad: gitlabOAuthAad('oauth-client-secret'),
      scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyring: 'scm',
    },
    bitbucketAccess: {
      id: id(4),
      column: 'access_token_encrypted',
      plaintext: 'bitbucket-oauth-access',
      aad: bitbucketOAuthAad('access'),
      scheme: BITBUCKET_OAUTH_SCHEME,
      keyring: 'scm',
    },
    bitbucketRefresh: {
      id: id(4),
      column: 'refresh_token_encrypted',
      plaintext: 'bitbucket-oauth-refresh',
      aad: bitbucketOAuthAad('refresh'),
      scheme: BITBUCKET_OAUTH_SCHEME,
      keyring: 'scm',
    },
    gitlabPat: {
      id: id(5),
      column: 'token_encrypted',
      plaintext: 'glpat-personal',
      aad: buildGitLabPersonalAccessTokenAad({
        credentialId: id(5),
        integrationId: INTEGRATION.gitlabPat,
        providerBaseUrl: GITLAB_URL,
        owner: { type: 'user', id: USER },
        authorizedByUserId: USER,
        credentialVersion: 1,
      }),
      scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
      keyring: 'scm',
    },
    gitlabProjectToken: {
      id: id(6),
      column: 'token_encrypted',
      plaintext: 'glpat-project',
      aad: buildGitLabProjectAccessTokenAad({
        credentialId: id(6),
        integrationId: INTEGRATION.gitlabProjects,
        providerBaseUrl: GITLAB_URL,
        owner: ORG_OWNER,
        providerResourceId: '42',
        credentialVersion: 2,
      }),
      scheme: GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
      keyring: 'scm',
    },
    bitbucketWorkspaceToken: {
      id: id(7),
      column: 'token_encrypted',
      plaintext: 'ATCTT-workspace',
      aad: buildBitbucketWorkspaceAccessTokenAad({
        credentialId: id(7),
        integrationId: INTEGRATION.bitbucketWorkspace,
        organizationId: ORG,
        credentialVersion: 1,
      }),
      scheme: BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
      keyring: 'scm',
    },
  } satisfies Record<string, LegacySecret>;
  const alreadyKms = await kms.seal('ghu_already_kms', githubAad('access', '4343'));
  const tokenRow = (
    secret: LegacySecret,
    row: Omit<AccessTokenCredentialRecord, 'id' | 'token_encrypted'>
  ): AccessTokenCredentialRecord => ({ ...row, id: secret.id, token_encrypted: legacy(secret) });
  const memory = memoryStore({
    github: [
      githubRow(id(1), '4242', {
        access: legacy(secrets.githubAccess),
        refresh: legacy(secrets.githubRefresh),
        signingKey: legacy(secrets.githubSigningKey),
      }),
      githubRow(id(2), '4343', { access: alreadyKms }),
    ],
    oauth: [
      {
        id: id(3),
        platform_integration_id: INTEGRATION.gitlabOAuth,
        authorized_by_user_id: USER,
        provider_base_url: GITLAB_URL,
        credential_version: 3,
        access_token_encrypted: legacy(secrets.gitlabAccess),
        refresh_token_encrypted: legacy(secrets.gitlabRefresh),
        oauth_client_secret_encrypted: legacy(secrets.gitlabClientSecret),
        integration: { platform: 'gitlab', ownedByUserId: USER, ownedByOrganizationId: null },
      },
      {
        id: id(4),
        platform_integration_id: INTEGRATION.bitbucketOAuth,
        authorized_by_user_id: USER,
        provider_base_url: null,
        credential_version: 2,
        access_token_encrypted: legacy(secrets.bitbucketAccess),
        refresh_token_encrypted: legacy(secrets.bitbucketRefresh),
        oauth_client_secret_encrypted: null,
        integration: { platform: 'bitbucket', ownedByUserId: null, ownedByOrganizationId: ORG },
      },
    ],
    tokens: [
      tokenRow(secrets.gitlabPat, {
        platform_integration_id: INTEGRATION.gitlabPat,
        provider_credential_type: 'personal_access_token',
        provider_resource_id: null,
        provider_base_url: GITLAB_URL,
        authorized_by_user_id: USER,
        credential_version: 1,
        integration: { platform: 'gitlab', ownedByUserId: USER, ownedByOrganizationId: null },
      }),
      tokenRow(secrets.gitlabProjectToken, {
        platform_integration_id: INTEGRATION.gitlabProjects,
        provider_credential_type: 'project_access_token',
        provider_resource_id: '42',
        provider_base_url: GITLAB_URL,
        authorized_by_user_id: null,
        credential_version: 2,
        integration: { platform: 'gitlab', ownedByUserId: null, ownedByOrganizationId: ORG },
      }),
      tokenRow(secrets.bitbucketWorkspaceToken, {
        platform_integration_id: INTEGRATION.bitbucketWorkspace,
        provider_credential_type: 'workspace_access_token',
        provider_resource_id: null,
        provider_base_url: null,
        authorized_by_user_id: null,
        credential_version: 1,
        integration: { platform: 'bitbucket', ownedByUserId: null, ownedByOrganizationId: ORG },
      }),
    ],
  });
  return { memory, secrets: Object.values(secrets), alreadyKms };
}

beforeAll(async () => {
  signer = await testSigner('kms-backfill-test');
});

beforeEach(() => {
  kms = fakeKmsBinding();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const jwksUrl = `${STS_ISSUERS.production.replace(/\/+$/, '')}/.well-known/jwks.json`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input instanceof Request ? input.url : input) === jwksUrl
        ? Response.json(signer.jwks)
        : new Response(null, { status: 404 })
    )
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('kms-backfill admission', () => {
  it.each([
    ['no service token', async (): Promise<Record<string, string>> => ({}), 401],
    [
      'a bearer in Authorization instead of the service-token header',
      async (): Promise<Record<string, string>> => ({ Authorization: `Bearer ${await token()}` }),
      401,
    ],
    [
      'a web token for another route',
      async (): Promise<Record<string, string>> => ({
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await token({
          scope: STS_GIT_TOKEN_SERVICE_ROUTES['/internal/gitlab/credentials'].scope,
        })}`,
      }),
      403,
    ],
    [
      'a kms.backfill token held by another workload',
      async (): Promise<Record<string, string>> => ({
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await token({
          workload: 'cloud-agent-next',
        })}`,
      }),
      403,
    ],
  ])('refuses %s before reading any row', async (_case, headers, status) => {
    const memory = memoryStore({});
    const response = await post(
      { action: 'backfill', mode: 'apply' },
      { store: memory.store, headers: await headers() }
    );

    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(memory.lists).toEqual([]);
  });

  it("admits the web app's kms.backfill token", async () => {
    const memory = memoryStore({});
    const response = await post({ action: 'backfill', mode: 'dry-run' }, { store: memory.store });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(KmsBackfillResponseSchema.parse(await response.json())).toEqual({
      nextCursor: encodeKmsBackfillCursor('platform_oauth_credentials', FIRST),
      counts: {},
    });
    expect(memory.lists).toEqual(['user_github_app_tokens']);
  });

  it.each([
    ['an unknown table', { action: 'backfill', mode: 'apply', table: 'slack_oauth_credentials' }],
    [
      'a cursor outside the requested table',
      {
        action: 'verify',
        mode: 'dry-run',
        table: 'platform_oauth_credentials',
        cursor: encodeKmsBackfillCursor('user_github_app_tokens', FIRST),
      },
    ],
    [
      'a cursor whose position is not a row id',
      { action: 'backfill', mode: 'apply', cursor: 'user_github_app_tokens:not-a-uuid' },
    ],
    ['an oversized batch', { action: 'backfill', mode: 'apply', batchSize: 51 }],
    ['an unknown field', { action: 'backfill', mode: 'apply', force: true }],
  ])('answers 400 to %s without reading a row', async (_case, body) => {
    const memory = memoryStore({});
    const response = await post(body, { store: memory.store });

    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(memory.lists).toEqual([]);
  });
});

describe('kms-backfill backfill', () => {
  it('dry-run classifies every secret, writing, sealing and loading no RSA key', async () => {
    const { memory } = await seed();
    const { sts, reads } = forbiddenSts();
    const callsBefore = kms.calls.length;

    const { totals } = await drain(
      { action: 'backfill', mode: 'dry-run' },
      { env: env({ STS: sts }), store: memory.store }
    );

    expect(totals).toEqual({ scanned: 7, legacy_rsa: 11, already_kms: 1 });
    expect(memory.writes).toEqual([]);
    expect(kms.calls.slice(callsBefore)).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('apply moves every legacy secret of the three tables onto Cloud KMS under its reader AAD', async () => {
    const { memory, secrets, alreadyKms } = await seed();

    const applied = await drain(
      { action: 'backfill', mode: 'apply', batchSize: 1 },
      { store: memory.store }
    );

    expect(applied.totals).toEqual({ scanned: 7, legacy_rsa: 11, already_kms: 1, migrated: 11 });
    expect(applied.cursors).toEqual([
      encodeKmsBackfillCursor('user_github_app_tokens', id(1)),
      encodeKmsBackfillCursor('user_github_app_tokens', id(2)),
      encodeKmsBackfillCursor('platform_oauth_credentials', FIRST),
      encodeKmsBackfillCursor('platform_oauth_credentials', id(3)),
      encodeKmsBackfillCursor('platform_oauth_credentials', id(4)),
      encodeKmsBackfillCursor('platform_access_token_credentials', FIRST),
      encodeKmsBackfillCursor('platform_access_token_credentials', id(5)),
      encodeKmsBackfillCursor('platform_access_token_credentials', id(6)),
      encodeKmsBackfillCursor('platform_access_token_credentials', id(7)),
      null,
    ]);
    for (const secret of secrets) {
      const stored = storedValue(memory, secret.id, secret.column);
      expect(classifyEnvelope(stored)).toBe('gcp-kms');
      if (typeof stored !== 'string') throw new Error(`${secret.column} of ${secret.id} is absent`);
      await expect(
        decryptGitTokenKmsEnvelope({ KMS_GCP: kms.binding }, stored, secret.aad)
      ).resolves.toEqual({ status: 'available', plaintext: secret.plaintext });
    }
    expect(storedValue(memory, id(2), 'access_token_encrypted')).toBe(alreadyKms);
    expect(storedValue(memory, id(4), 'oauth_client_secret_encrypted')).toBeNull();

    const verified = await drain({ action: 'verify', mode: 'dry-run' }, { store: memory.store });
    expect(verified.totals).toEqual({ scanned: 7, already_kms: 12, verify_ok: 12 });
  });

  it('counts a row a live writer changed mid-batch as conflicted and keeps the writer', async () => {
    const { memory } = await seed();
    const rotated = await kms.seal('ghu_rotated', githubAad('access'));
    let raced = false;
    const racing: GcpFederatedBinding = {
      fetch: async (input, init) => {
        if (!raced && String(input instanceof Request ? input.url : input).endsWith(':encrypt')) {
          raced = true;
          // A refresh commits between the batch read and its conditional write.
          const [row] = memory.github;
          memory.github[0] = {
            ...row,
            access_token_encrypted: rotated,
            credential_version: row.credential_version + 1,
          };
        }
        return kms.binding.fetch(input, init);
      },
    };
    const request = { action: 'backfill', mode: 'apply', table: 'user_github_app_tokens' };

    const lost = await drain(request, { env: env({ KMS_GCP: racing }), store: memory.store });

    expect(lost.totals).toEqual({ scanned: 2, legacy_rsa: 3, already_kms: 1, conflicted: 3 });
    expect(lost.cursors).toEqual([null]);
    expect(storedValue(memory, id(1), 'access_token_encrypted')).toBe(rotated);
    expect(classifyEnvelope(storedValue(memory, id(1), 'refresh_token_encrypted'))).toBe(
      'legacy-rsa'
    );

    const next = await drain(request, { store: memory.store });
    expect(next.totals).toEqual({ scanned: 2, legacy_rsa: 2, already_kms: 2, migrated: 2 });
    expect(storedValue(memory, id(1), 'access_token_encrypted')).toBe(rotated);
  });

  it.each([
    [
      'a Cloud KMS outage',
      () => {
        kms.failWith(503);
        return env();
      },
    ],
    ['a missing KMS binding', () => env({ KMS_GCP: undefined })],
    ['an unconfigured RSA key', () => env({ BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: '' })],
  ])('writes nothing and answers 503 on %s', async (_case, failingEnv) => {
    const { memory } = await seed();
    const before = structuredClone(memory.oauth);

    const response = await post(
      { action: 'backfill', mode: 'apply', table: 'platform_oauth_credentials' },
      { env: failingEnv(), store: memory.store }
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(memory.writes).toEqual([]);
    expect(memory.oauth).toEqual(before);
  });

  it('skips a legacy secret its reader AAD cannot open and migrates the rest of the row', async () => {
    const wrongOwner = legacy({
      plaintext: 'gitlab-oauth-refresh',
      aad: buildGitLabOAuthCredentialAad({
        credentialId: id(3),
        integrationId: INTEGRATION.gitlabOAuth,
        providerBaseUrl: GITLAB_URL,
        owner: ORG_OWNER,
        authorizedByUserId: USER,
        credentialVersion: 3,
        kind: 'refresh',
      }),
      scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyring: 'scm',
    });
    const { memory } = await seed();
    memory.oauth[0] = { ...memory.oauth[0], refresh_token_encrypted: wrongOwner };

    const { totals } = await drain(
      { action: 'backfill', mode: 'apply', table: 'platform_oauth_credentials' },
      { store: memory.store }
    );

    expect(totals).toEqual({ scanned: 2, legacy_rsa: 5, migrated: 4, skipped: 1 });
    expect(storedValue(memory, id(3), 'refresh_token_encrypted')).toBe(wrongOwner);
    expect(classifyEnvelope(storedValue(memory, id(3), 'access_token_encrypted'))).toBe(
      'gcp-kms'
    );
  });
});

describe('kms-backfill verify', () => {
  it.each(['dry-run', 'apply'] as const)(
    'in %s mode unwraps every KMS secret and fails legacy, unknown and misbound ones',
    async mode => {
      const sealed = await kms.seal('ghu_access', githubAad('access'));
      // Sealed for another kind: Cloud KMS refuses it under the access AAD.
      const misbound = await kms.seal('ghr_moved', githubAad('refresh', '4343'));
      const memory = memoryStore({
        github: [
          githubRow(id(1), '4242', {
            access: sealed,
            refresh: legacy({
              plaintext: 'ghr_refresh',
              aad: githubAad('refresh'),
              scheme: GITHUB_SCHEME,
              keyring: 'github',
            }),
            signingKey: 'not-an-envelope',
          }),
          githubRow(id(2), '4343', { access: misbound }),
        ],
      });
      const encryptsBefore = kmsCalls('encrypt');
      const decryptsBefore = kmsCalls('decrypt');

      const { totals, cursors } = await drain(
        { action: 'verify', mode, table: 'user_github_app_tokens' },
        { store: memory.store }
      );

      expect(totals).toEqual({
        scanned: 2,
        already_kms: 2,
        legacy_rsa: 1,
        unknown: 1,
        verify_ok: 1,
        verify_failed: 3,
      });
      expect(cursors).toEqual([null]);
      expect(memory.writes).toEqual([]);
      expect(kmsCalls('encrypt')).toBe(encryptsBefore);
      expect(kmsCalls('decrypt') - decryptsBefore).toBe(2);
    }
  );
});

/*
 * The Drizzle store against a local Postgres: the joined listing, the conditional UPDATE, and a
 * live writer that commits between the batch read and its write. Every row id sits at the top of
 * the key space and every request starts just below them, so no other suite's rows are touched.
 */
const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;
describe.skipIf(!databaseUrl)('kms-backfill against Postgres', () => {
  const floor = 'ffffffff-ffff-4fff-8fff-ff0000000000';
  const rowId = (n: number) => `ffffffff-ffff-4fff-8fff-ff${String(n).padStart(10, '0')}`;
  const user = `kms-backfill-${randomUUID()}`;
  const organizationId = randomUUID();
  const githubUserId = `kms-backfill-${randomUUID()}`;
  const gitlabIntegration = rowId(10);
  const workspaceIntegration = rowId(11);
  const gitlabAad = (kind: GitLabOAuthSecretKind) =>
    buildGitLabOAuthCredentialAad({
      credentialId: rowId(2),
      integrationId: gitlabIntegration,
      providerBaseUrl: GITLAB_URL,
      owner: { type: 'user', id: user },
      authorizedByUserId: user,
      credentialVersion: 1,
      kind,
    });
  const workspaceAad = buildBitbucketWorkspaceAccessTokenAad({
    credentialId: rowId(3),
    integrationId: workspaceIntegration,
    organizationId,
    credentialVersion: 1,
  });
  let database: ReturnType<typeof createDrizzleClient>;

  beforeAll(async () => {
    if (!databaseUrl || !['localhost', '127.0.0.1', '::1'].includes(new URL(databaseUrl).hostname))
      throw new Error('A local test database is required');
    database = createDrizzleClient({ connectionString: databaseUrl });
    await database.db.insert(kilocode_users).values({
      id: user,
      google_user_email: `${user}@example.com`,
      google_user_name: 'Synthetic identity',
      google_user_image_url: '',
      stripe_customer_id: 'synthetic',
    });
    await database.db
      .insert(organizations)
      .values({ id: organizationId, name: 'KMS backfill fixture', created_by_kilo_user_id: user });
    await database.db.insert(platform_integrations).values([
      {
        id: gitlabIntegration,
        owned_by_user_id: user,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
      },
      {
        id: workspaceIntegration,
        owned_by_organization_id: organizationId,
        platform: 'bitbucket',
        integration_type: 'workspace_access_token',
        integration_status: 'active',
      },
    ]);
  });

  beforeEach(async () => {
    await database.db
      .delete(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, user));
    await database.db
      .delete(platform_oauth_credentials)
      .where(eq(platform_oauth_credentials.platform_integration_id, gitlabIntegration));
    await database.db
      .delete(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, workspaceIntegration));
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const github = (kind: string, plaintext: string) =>
      legacy({
        plaintext,
        aad: githubAad(kind, githubUserId, user),
        scheme: GITHUB_SCHEME,
        keyring: 'github',
      });
    const gitlab = (kind: GitLabOAuthSecretKind, plaintext: string) =>
      legacy({
        plaintext,
        aad: gitlabAad(kind),
        scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
        keyring: 'scm',
      });
    await database.db.insert(user_github_app_tokens).values({
      id: rowId(1),
      kilo_user_id: user,
      github_user_id: githubUserId,
      github_login: 'kms-backfill-fixture',
      access_token_encrypted: github('access', 'ghu_access'),
      access_token_expires_at: at,
      refresh_token_encrypted: github('refresh', 'ghr_refresh'),
      refresh_token_expires_at: at,
    });
    await database.db.insert(platform_oauth_credentials).values({
      id: rowId(2),
      platform_integration_id: gitlabIntegration,
      platform: 'gitlab',
      authorized_by_user_id: user,
      provider_subject_id: '7',
      provider_subject_login: 'kms-backfill-fixture',
      provider_base_url: GITLAB_URL,
      access_token_encrypted: gitlab('access', 'gitlab-access'),
      refresh_token_encrypted: gitlab('refresh', 'gitlab-refresh'),
      oauth_client_secret_encrypted: gitlab('oauth-client-secret', 'gitlab-client-secret'),
    });
    await database.db.insert(platform_access_token_credentials).values({
      id: rowId(3),
      platform_integration_id: workspaceIntegration,
      owned_by_organization_id: organizationId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      provider_credential_type: 'workspace_access_token',
      token_encrypted: legacy({
        plaintext: 'ATCTT-workspace',
        aad: workspaceAad,
        scheme: BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        keyring: 'scm',
      }),
    });
  });

  afterAll(async () => {
    if (!database) return;
    await database.db
      .delete(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, user));
    await database.db
      .delete(platform_integrations)
      .where(inArray(platform_integrations.id, [gitlabIntegration, workspaceIntegration]));
    await database.db.delete(organizations).where(eq(organizations.id, organizationId));
    await database.db.delete(kilocode_users).where(eq(kilocode_users.id, user));
    await database.pool.end();
  });

  it('commits through the conditional write, yields to a live writer, and verifies by real unwrap', async () => {
    const hyperdrive = { connectionString: databaseUrl };
    const from = (table: (typeof TABLES)[number]) => ({
      table,
      cursor: encodeKmsBackfillCursor(table, floor),
    });
    const rotated = legacy({
      plaintext: 'ghu_rotated',
      aad: githubAad('access', githubUserId, user),
      scheme: GITHUB_SCHEME,
      keyring: 'github',
    });
    let raced = false;
    const racing: GcpFederatedBinding = {
      fetch: async (input, init) => {
        if (!raced && String(input instanceof Request ? input.url : input).endsWith(':encrypt')) {
          raced = true;
          // A refresh commits between the batch read and its conditional write.
          await database.db
            .update(user_github_app_tokens)
            .set({ access_token_encrypted: rotated, credential_version: 2 })
            .where(eq(user_github_app_tokens.id, rowId(1)));
        }
        return kms.binding.fetch(input, init);
      },
    };

    const lost = await drain(
      { action: 'backfill', mode: 'apply', ...from('user_github_app_tokens') },
      { env: env({ HYPERDRIVE: hyperdrive, KMS_GCP: racing }) }
    );
    expect(lost.totals).toEqual({ scanned: 1, legacy_rsa: 2, conflicted: 2 });
    const [afterRace] = await database.db
      .select({ access: user_github_app_tokens.access_token_encrypted })
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, rowId(1)));
    expect(afterRace?.access).toBe(rotated);

    const migrated = {
      user_github_app_tokens: 2,
      platform_oauth_credentials: 3,
      platform_access_token_credentials: 1,
    };
    for (const table of TABLES) {
      const expected = migrated[table];
      const applied = await drain(
        { action: 'backfill', mode: 'apply', ...from(table) },
        { env: env({ HYPERDRIVE: hyperdrive }) }
      );
      expect(applied.totals).toEqual({ scanned: 1, legacy_rsa: expected, migrated: expected });
      const verified = await drain(
        { action: 'verify', mode: 'apply', ...from(table) },
        { env: env({ HYPERDRIVE: hyperdrive }) }
      );
      expect(verified.totals).toEqual({
        scanned: 1,
        already_kms: expected,
        verify_ok: expected,
      });
    }

    const [github] = await database.db
      .select({ access: user_github_app_tokens.access_token_encrypted })
      .from(user_github_app_tokens)
      .where(eq(user_github_app_tokens.id, rowId(1)));
    const [workspace] = await database.db
      .select({ token: platform_access_token_credentials.token_encrypted })
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.id, rowId(3)));
    if (!github || !workspace) throw new Error('fixture rows are absent');
    await expect(
      decryptGitTokenKmsEnvelope(
        { KMS_GCP: kms.binding },
        github.access,
        githubAad('access', githubUserId, user)
      )
    ).resolves.toEqual({ status: 'available', plaintext: 'ghu_rotated' });
    await expect(
      decryptGitTokenKmsEnvelope({ KMS_GCP: kms.binding }, workspace.token, workspaceAad)
    ).resolves.toEqual({ status: 'available', plaintext: 'ATCTT-workspace' });
  });
});
