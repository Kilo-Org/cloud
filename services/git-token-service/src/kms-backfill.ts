import { createPrivateKey } from 'node:crypto';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  user_github_app_tokens,
} from '@kilocode/db/schema';
import {
  addKmsBackfillCount,
  classifyEnvelope,
  decodeKmsBackfillCursor,
  decryptKeyedEnvelope,
  encodeKmsBackfillCursor,
  EncryptionConfigurationError,
  KmsBackfillRequestSchema,
  mapWithKmsConcurrency,
  type EnvelopeClassification,
  type EnvelopePrivateKeySlots,
  type GcpKmsEncrypter,
  type KmsBackfillCounts,
  type KmsBackfillRequest,
  type KmsBackfillResponse,
} from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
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
import { and, asc, eq, gt, isNull, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  buildBitbucketOAuthCredentialAad,
} from './bitbucket-authorization-service.js';
import { admitKmsBackfill, type GitAssertionEnv } from './git-assertion-auth.js';
import {
  GITHUB_USER_TOKEN_SCHEME,
  GitHubAppCredentialLifecycle,
  buildGitHubUserAuthorizationAad,
  type GitHubCredentialKind,
  type GitHubUserAuthorizationEnv,
} from './github-app-credential-lifecycle.js';
import { createGitTokenKmsEncrypter, decryptGitTokenKmsEnvelope } from './kms-envelope.js';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { readGitTokenServiceSecret } from './secrets';

/**
 * IMP-19 Phase 4 operator backfill of every SCM credential this Worker reads onto Cloud KMS
 * (`scm-oauth`), and the strict real-unwrap verification that gates Phase 5. Removed with the
 * route in Phase 5.
 *
 * One request reads one batch of one table and answers only integer counts:
 * - `scanned`: rows read.
 * - `already_kms`, `legacy_rsa`, `unknown`: stored secrets (non-null columns) by envelope.
 * - `migrated`, `conflicted`, `skipped` (backfill `apply`): legacy secrets sealed and written,
 *   left because a live writer changed the row first, or left because neither the reader's AAD
 *   nor the RSA key opens them. `legacy_rsa` is their sum.
 * - `verify_ok`, `verify_failed` (`verify`): secrets Cloud KMS opened under the reader's exact
 *   AAD to a non-empty value, and every other one, legacy and unrecognized envelopes included.
 */
export const KMS_BACKFILL_PATH = '/internal/operator/kms-backfill';

/** In cursor order: an unfiltered run moves on to the next table when one ends. */
const KMS_BACKFILL_TABLES = [
  'user_github_app_tokens',
  'platform_oauth_credentials',
  'platform_access_token_credentials',
] as const;
type KmsBackfillTable = (typeof KMS_BACKFILL_TABLES)[number];

const FIRST_ID = '00000000-0000-0000-0000-000000000000';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_BATCH_SIZE = 25;
const MAX_REQUEST_BYTES = 4096;
const NO_STORE = { 'Cache-Control': 'no-store' };
const ENVELOPE_COUNT: Readonly<Record<EnvelopeClassification, string>> = {
  'gcp-kms': 'already_kms',
  'legacy-rsa': 'legacy_rsa',
  unknown: 'unknown',
};

export type KmsBackfillEnv = GitHubUserAuthorizationEnv &
  GitAssertionEnv & { BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID?: string };

/** The parent integration fields that choose a credential's RSA key and reader AAD. */
type IntegrationIdentity = {
  platform: string;
  ownedByUserId: string | null;
  ownedByOrganizationId: string | null;
};

export type GitHubTokenRecord = Pick<
  typeof user_github_app_tokens.$inferSelect,
  | 'id'
  | 'kilo_user_id'
  | 'github_app_type'
  | 'github_user_id'
  | 'credential_version'
  | 'access_token_encrypted'
  | 'refresh_token_encrypted'
  | 'signing_key_encrypted'
>;

export type OAuthCredentialRecord = Pick<
  typeof platform_oauth_credentials.$inferSelect,
  | 'id'
  | 'platform_integration_id'
  | 'authorized_by_user_id'
  | 'provider_base_url'
  | 'credential_version'
  | 'access_token_encrypted'
  | 'refresh_token_encrypted'
  | 'oauth_client_secret_encrypted'
> & { integration: IntegrationIdentity };

export type AccessTokenCredentialRecord = Pick<
  typeof platform_access_token_credentials.$inferSelect,
  | 'id'
  | 'platform_integration_id'
  | 'provider_credential_type'
  | 'provider_resource_id'
  | 'provider_base_url'
  | 'authorized_by_user_id'
  | 'credential_version'
  | 'token_encrypted'
> & { integration: IntegrationIdentity };

type GitHubColumn = 'access_token_encrypted' | 'refresh_token_encrypted' | 'signing_key_encrypted';
type OAuthColumn =
  | 'access_token_encrypted'
  | 'refresh_token_encrypted'
  | 'oauth_client_secret_encrypted';

export type KmsBackfillTableStore<Row> = {
  /** Up to `limit` rows with an id above `afterId`, in id order. */
  list(afterId: string, limit: number): Promise<Row[]>;
  /**
   * Writes `next`'s ciphertexts only while the row still stores exactly `current`'s ciphertexts
   * and credential version; false when a live writer changed it first. Holds no lock.
   */
  replace(current: Row, next: Row): Promise<boolean>;
};

export type KmsBackfillStore = {
  user_github_app_tokens: KmsBackfillTableStore<GitHubTokenRecord>;
  platform_oauth_credentials: KmsBackfillTableStore<OAuthCredentialRecord>;
  platform_access_token_credentials: KmsBackfillTableStore<AccessTokenCredentialRecord>;
};

/** `github`: `USER_GITHUB_APP_TOKEN_*`; `scm`: `BITBUCKET_OAUTH_CREDENTIAL_*`, GitLab's too. */
type LegacyKeyring = 'github' | 'scm';

/** How the reader opens one secret: its exact AAD, and the scheme and key of its RSA envelope. */
type ColumnBinding = { aad: string; scheme: string; keyring: LegacyKeyring };

/** One stored secret; `binding` is null when the row's identity forms no reader AAD. */
type BackfillColumn<Column extends string> = {
  name: Column;
  ciphertext: string | null;
  binding: ColumnBinding | null;
};

type Cell<Row, Column extends string> = {
  row: Row;
  name: Column;
  ciphertext: string;
  binding: ColumnBinding | null;
  envelope: EnvelopeClassification;
};

type BackfillRun = {
  request: KmsBackfillRequest;
  counts: KmsBackfillCounts;
  env: KmsBackfillEnv;
  /** Present only for backfill `apply`, the one mode that seals. */
  encrypter: GcpKmsEncrypter | null;
  keyring: (name: LegacyKeyring) => Promise<EnvelopePrivateKeySlots>;
};

function githubColumns(row: GitHubTokenRecord): BackfillColumn<GitHubColumn>[] {
  const binding = (kind: GitHubCredentialKind): ColumnBinding => ({
    aad: buildGitHubUserAuthorizationAad(row, kind),
    scheme: GITHUB_USER_TOKEN_SCHEME,
    keyring: 'github',
  });
  return [
    {
      name: 'access_token_encrypted',
      ciphertext: row.access_token_encrypted,
      binding: binding('access'),
    },
    {
      name: 'refresh_token_encrypted',
      ciphertext: row.refresh_token_encrypted,
      binding: binding('refresh'),
    },
    {
      name: 'signing_key_encrypted',
      ciphertext: row.signing_key_encrypted,
      binding: binding('signing_key'),
    },
  ];
}

/**
 * The owner the GitLab and Bitbucket readers bind into a credential's AAD: the integration's
 * organization when it has one (Bitbucket's user reader requires no organization), else its user.
 */
function integrationOwner(integration: IntegrationIdentity): GitLabCredentialOwner | null {
  if (integration.ownedByOrganizationId !== null) {
    return { type: 'org', id: integration.ownedByOrganizationId };
  }
  if (integration.ownedByUserId !== null) return { type: 'user', id: integration.ownedByUserId };
  return null;
}

const OAUTH_SECRETS = [
  ['access_token_encrypted', 'access'],
  ['refresh_token_encrypted', 'refresh'],
  ['oauth_client_secret_encrypted', 'oauth-client-secret'],
] as const satisfies readonly (readonly [OAuthColumn, GitLabOAuthSecretKind])[];

/** The parent integration's platform picks the AAD; the credential row's own copy is advisory. */
function oauthColumns(row: OAuthCredentialRecord): BackfillColumn<OAuthColumn>[] {
  const owner = integrationOwner(row.integration);
  return OAUTH_SECRETS.map(([name, kind]) => ({
    name,
    ciphertext: row[name],
    binding: owner === null ? null : oauthBinding(row, owner, kind),
  }));
}

function oauthBinding(
  row: OAuthCredentialRecord,
  owner: GitLabCredentialOwner,
  kind: GitLabOAuthSecretKind
): ColumnBinding | null {
  if (row.integration.platform === 'gitlab') {
    if (row.provider_base_url === null) return null;
    return {
      aad: buildGitLabOAuthCredentialAad({
        credentialId: row.id,
        integrationId: row.platform_integration_id,
        providerBaseUrl: row.provider_base_url,
        owner,
        authorizedByUserId: row.authorized_by_user_id,
        credentialVersion: row.credential_version,
        kind,
      }),
      scheme: GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyring: 'scm',
    };
  }
  // Bitbucket stores no OAuth client secret, and its AAD names the authorizing user.
  if (
    row.integration.platform !== 'bitbucket' ||
    kind === 'oauth-client-secret' ||
    row.authorized_by_user_id === null
  ) {
    return null;
  }
  return {
    aad: buildBitbucketOAuthCredentialAad(
      {
        id: row.id,
        platform_integration_id: row.platform_integration_id,
        authorized_by_user_id: row.authorized_by_user_id,
      },
      owner,
      kind
    ),
    scheme: BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
    keyring: 'scm',
  };
}

/** `provider_credential_type` picks the reader: a Bitbucket workspace or a GitLab token. */
function accessTokenColumns(row: AccessTokenCredentialRecord): BackfillColumn<'token_encrypted'>[] {
  return [
    { name: 'token_encrypted', ciphertext: row.token_encrypted, binding: accessTokenBinding(row) },
  ];
}

function accessTokenBinding(row: AccessTokenCredentialRecord): ColumnBinding | null {
  const { integration } = row;
  if (row.provider_credential_type === 'workspace_access_token') {
    // The workspace reader binds the integration's organization, never the row's own copy.
    if (integration.platform !== 'bitbucket' || integration.ownedByOrganizationId === null) {
      return null;
    }
    return {
      aad: buildBitbucketWorkspaceAccessTokenAad({
        credentialId: row.id,
        integrationId: row.platform_integration_id,
        organizationId: integration.ownedByOrganizationId,
        credentialVersion: row.credential_version,
      }),
      scheme: BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
      keyring: 'scm',
    };
  }
  const owner = integrationOwner(integration);
  if (integration.platform !== 'gitlab' || owner === null || row.provider_base_url === null) {
    return null;
  }
  const identity = {
    credentialId: row.id,
    integrationId: row.platform_integration_id,
    providerBaseUrl: row.provider_base_url,
    owner,
    credentialVersion: row.credential_version,
  };
  if (row.provider_credential_type === 'personal_access_token') {
    return {
      aad: buildGitLabPersonalAccessTokenAad({
        ...identity,
        authorizedByUserId: row.authorized_by_user_id,
      }),
      scheme: GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
      keyring: 'scm',
    };
  }
  if (
    row.provider_credential_type !== 'project_access_token' ||
    row.provider_resource_id === null
  ) {
    return null;
  }
  return {
    aad: buildGitLabProjectAccessTokenAad({
      ...identity,
      providerResourceId: row.provider_resource_id,
    }),
    scheme: GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
    keyring: 'scm',
  };
}

/** Matches a nullable ciphertext column to exactly the value the batch read. */
function storedAs(column: AnyPgColumn, value: string | null): SQL {
  return value === null ? isNull(column) : eq(column, value);
}

const integrationIdentity = {
  platform: platform_integrations.platform,
  ownedByUserId: platform_integrations.owned_by_user_id,
  ownedByOrganizationId: platform_integrations.owned_by_organization_id,
};

/**
 * Each write is one conditional UPDATE on the exact ciphertexts and credential version the batch
 * read. It never bumps `credential_version`: an OAuth refresh racing the backfill must still
 * commit its rotated single-use refresh token.
 */
function createDrizzleKmsBackfillStore(db: WorkerDb): KmsBackfillStore {
  return {
    user_github_app_tokens: {
      async list(afterId, limit) {
        const table = user_github_app_tokens;
        return db
          .select({
            id: table.id,
            kilo_user_id: table.kilo_user_id,
            github_app_type: table.github_app_type,
            github_user_id: table.github_user_id,
            credential_version: table.credential_version,
            access_token_encrypted: table.access_token_encrypted,
            refresh_token_encrypted: table.refresh_token_encrypted,
            signing_key_encrypted: table.signing_key_encrypted,
          })
          .from(table)
          .where(gt(table.id, afterId))
          .orderBy(asc(table.id))
          .limit(limit);
      },
      async replace(current, next) {
        const table = user_github_app_tokens;
        const written = await db
          .update(table)
          .set({
            access_token_encrypted: next.access_token_encrypted,
            refresh_token_encrypted: next.refresh_token_encrypted,
            signing_key_encrypted: next.signing_key_encrypted,
          })
          .where(
            and(
              eq(table.id, current.id),
              eq(table.credential_version, current.credential_version),
              eq(table.access_token_encrypted, current.access_token_encrypted),
              storedAs(table.refresh_token_encrypted, current.refresh_token_encrypted),
              storedAs(table.signing_key_encrypted, current.signing_key_encrypted)
            )
          )
          .returning({ id: table.id });
        return written.length === 1;
      },
    },
    platform_oauth_credentials: {
      async list(afterId, limit) {
        const table = platform_oauth_credentials;
        return db
          .select({
            id: table.id,
            platform_integration_id: table.platform_integration_id,
            authorized_by_user_id: table.authorized_by_user_id,
            provider_base_url: table.provider_base_url,
            credential_version: table.credential_version,
            access_token_encrypted: table.access_token_encrypted,
            refresh_token_encrypted: table.refresh_token_encrypted,
            oauth_client_secret_encrypted: table.oauth_client_secret_encrypted,
            integration: integrationIdentity,
          })
          .from(table)
          .innerJoin(
            platform_integrations,
            eq(platform_integrations.id, table.platform_integration_id)
          )
          .where(gt(table.id, afterId))
          .orderBy(asc(table.id))
          .limit(limit);
      },
      async replace(current, next) {
        const table = platform_oauth_credentials;
        const written = await db
          .update(table)
          .set({
            access_token_encrypted: next.access_token_encrypted,
            refresh_token_encrypted: next.refresh_token_encrypted,
            oauth_client_secret_encrypted: next.oauth_client_secret_encrypted,
          })
          .where(
            and(
              eq(table.id, current.id),
              eq(table.credential_version, current.credential_version),
              eq(table.access_token_encrypted, current.access_token_encrypted),
              storedAs(table.refresh_token_encrypted, current.refresh_token_encrypted),
              storedAs(table.oauth_client_secret_encrypted, current.oauth_client_secret_encrypted)
            )
          )
          .returning({ id: table.id });
        return written.length === 1;
      },
    },
    platform_access_token_credentials: {
      async list(afterId, limit) {
        const table = platform_access_token_credentials;
        return db
          .select({
            id: table.id,
            platform_integration_id: table.platform_integration_id,
            provider_credential_type: table.provider_credential_type,
            provider_resource_id: table.provider_resource_id,
            provider_base_url: table.provider_base_url,
            authorized_by_user_id: table.authorized_by_user_id,
            credential_version: table.credential_version,
            token_encrypted: table.token_encrypted,
            integration: integrationIdentity,
          })
          .from(table)
          .innerJoin(
            platform_integrations,
            eq(platform_integrations.id, table.platform_integration_id)
          )
          .where(gt(table.id, afterId))
          .orderBy(asc(table.id))
          .limit(limit);
      },
      async replace(current, next) {
        const table = platform_access_token_credentials;
        const written = await db
          .update(table)
          .set({ token_encrypted: next.token_encrypted })
          .where(
            and(
              eq(table.id, current.id),
              eq(table.credential_version, current.credential_version),
              eq(table.token_encrypted, current.token_encrypted)
            )
          )
          .returning({ id: table.id });
        return written.length === 1;
      },
    },
  };
}

/** The RSA key GitLab and Bitbucket credentials share. */
async function loadScmKeyring(
  env: KmsBackfillEnv,
  ctx?: SecretsExecutionContext
): Promise<EnvelopePrivateKeySlots> {
  const keyId = env.BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID;
  const encoded = await readGitTokenServiceSecret(
    env,
    'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY',
    ctx
  );
  const privateKeyPem = Buffer.from(encoded, 'base64').toString('utf8');
  if (!keyId || !privateKeyPem || createPrivateKey(privateKeyPem).asymmetricKeyType !== 'rsa') {
    throw new EncryptionConfigurationError('The SCM credential RSA key is not configured');
  }
  return { active: { keyId, privateKeyPem } };
}

/** Loads each RSA key ring once per request, and only when a legacy secret needs it. */
function legacyKeyrings(env: KmsBackfillEnv, ctx?: SecretsExecutionContext) {
  const loaded = new Map<LegacyKeyring, Promise<EnvelopePrivateKeySlots>>();
  return (name: LegacyKeyring): Promise<EnvelopePrivateKeySlots> => {
    let keys = loaded.get(name);
    if (!keys) {
      keys =
        name === 'github'
          ? new GitHubAppCredentialLifecycle(env, ctx).getDecryptionKeys()
          : loadScmKeyring(env, ctx);
      loaded.set(name, keys);
    }
    return keys;
  };
}

/**
 * Opens every secret at Cloud KMS under its reader's exact AAD. A failure counts and the batch
 * goes on, so the operator sees every unreadable secret, not only the first.
 */
async function verifyCells(cells: readonly Cell<unknown, string>[], run: BackfillRun) {
  const opened = await mapWithKmsConcurrency(cells, async ({ ciphertext, binding, envelope }) => {
    if (envelope !== 'gcp-kms' || binding === null) return false;
    const result = await decryptGitTokenKmsEnvelope(run.env, ciphertext, binding.aad);
    return result.status === 'available' && result.plaintext.length > 0;
  });
  for (const ok of opened) addKmsBackfillCount(run.counts, ok ? 'verify_ok' : 'verify_failed');
}

/**
 * Each legacy secret opens locally under its reader's AAD and is sealed at Cloud KMS under that
 * same AAD, so the new envelope opens exactly where the RSA one did. Every seal runs before any
 * write and holds no row lock; a Cloud KMS failure rejects the batch with nothing written, and
 * nothing ever falls back to RSA.
 */
async function migrateCells<Row extends object, Column extends keyof Row & string>(
  cells: readonly Cell<Row, Column>[],
  store: KmsBackfillTableStore<Row>,
  run: BackfillRun
) {
  const encrypter = run.encrypter;
  if (!encrypter) throw new EncryptionConfigurationError('Cloud KMS is not configured');
  const sealed = await mapWithKmsConcurrency(cells, async ({ ciphertext, binding }) => {
    if (binding === null) return null;
    const keys = await run.keyring(binding.keyring);
    let plaintext: string;
    try {
      plaintext = decryptKeyedEnvelope(ciphertext, binding.scheme, keys, binding.aad);
    } catch {
      return null;
    }
    return encrypter.encrypt(plaintext, binding.aad);
  });

  const updates = new Map<Row, Partial<Record<Column, string>>>();
  for (const [index, cell] of cells.entries()) {
    const value = sealed[index];
    if (value === null) {
      addKmsBackfillCount(run.counts, 'skipped');
      continue;
    }
    const next: Partial<Record<Column, string>> = updates.get(cell.row) ?? {};
    next[cell.name] = value;
    updates.set(cell.row, next);
  }
  for (const [row, next] of updates) {
    const written = await store.replace(row, { ...row, ...next });
    addKmsBackfillCount(run.counts, written ? 'migrated' : 'conflicted', Object.keys(next).length);
  }
}

async function backfillBatch<Row extends object, Column extends keyof Row & string>(
  store: KmsBackfillTableStore<Row>,
  columnsOf: (row: Row) => BackfillColumn<Column>[],
  afterId: string,
  limit: number,
  run: BackfillRun
): Promise<Row[]> {
  const rows = await store.list(afterId, limit);
  const cells: Cell<Row, Column>[] = [];
  for (const row of rows) {
    addKmsBackfillCount(run.counts, 'scanned');
    for (const { name, ciphertext, binding } of columnsOf(row)) {
      if (ciphertext === null) continue;
      const envelope = classifyEnvelope(ciphertext);
      addKmsBackfillCount(run.counts, ENVELOPE_COUNT[envelope]);
      cells.push({ row, name, ciphertext, binding, envelope });
    }
  }
  if (run.request.action === 'verify') {
    await verifyCells(cells, run);
  } else if (run.request.mode === 'apply') {
    await migrateCells(
      cells.filter(cell => cell.envelope === 'legacy-rsa'),
      store,
      run
    );
  }
  return rows;
}

function backfillTable(
  table: KmsBackfillTable,
  store: KmsBackfillStore,
  afterId: string,
  limit: number,
  run: BackfillRun
): Promise<readonly { id: string }[]> {
  switch (table) {
    case 'user_github_app_tokens':
      return backfillBatch(store.user_github_app_tokens, githubColumns, afterId, limit, run);
    case 'platform_oauth_credentials':
      return backfillBatch(store.platform_oauth_credentials, oauthColumns, afterId, limit, run);
    case 'platform_access_token_credentials':
      return backfillBatch(
        store.platform_access_token_credentials,
        accessTokenColumns,
        afterId,
        limit,
        run
      );
  }
}

/** Null when the request names a table or cursor this Worker does not serve. */
async function runKmsBackfill(
  request: KmsBackfillRequest,
  store: KmsBackfillStore,
  env: KmsBackfillEnv,
  ctx?: SecretsExecutionContext
): Promise<KmsBackfillResponse | null> {
  const tables: readonly KmsBackfillTable[] =
    request.table === undefined
      ? KMS_BACKFILL_TABLES
      : KMS_BACKFILL_TABLES.filter(table => table === request.table);
  const cursor =
    request.cursor === undefined ? null : decodeKmsBackfillCursor(request.cursor, tables);
  const table = cursor ? tables.find(candidate => candidate === cursor.table) : tables.at(0);
  const afterId = cursor ? cursor.lastId : FIRST_ID;
  if (
    table === undefined ||
    (request.cursor !== undefined && !cursor) ||
    !UUID_PATTERN.test(afterId)
  ) {
    return null;
  }

  const applies = request.action === 'backfill' && request.mode === 'apply';
  if ((applies || request.action === 'verify') && !env.KMS_GCP) {
    throw new EncryptionConfigurationError('Cloud KMS is not configured');
  }
  const run: BackfillRun = {
    request,
    counts: {},
    env,
    encrypter: applies ? createGitTokenKmsEncrypter(env) : null,
    keyring: legacyKeyrings(env, ctx),
  };
  const limit = request.batchSize ?? DEFAULT_BATCH_SIZE;
  const rows = await backfillTable(table, store, afterId, limit, run);

  const last = rows.at(-1);
  const following = KMS_BACKFILL_TABLES.at(KMS_BACKFILL_TABLES.indexOf(table) + 1);
  const nextCursor =
    last !== undefined && rows.length === limit
      ? encodeKmsBackfillCursor(table, last.id)
      : request.table === undefined && following !== undefined
        ? encodeKmsBackfillCursor(following, FIRST_ID)
        : null;
  return { nextCursor, counts: run.counts };
}

function errorResponse(status: 400 | 503, error: 'invalid_request' | 'temporarily_unavailable') {
  return Response.json({ error }, { status, headers: NO_STORE });
}

export async function handleKmsBackfillRequest(
  request: Request,
  env: KmsBackfillEnv,
  ctx?: ExecutionContext,
  dependencies: { store?: KmsBackfillStore } = {}
): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: NO_STORE });
  const refusal = await admitKmsBackfill(request, env, ctx);
  if (refusal) return refusal;

  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  const body =
    contentType === 'application/json' && request.body
      ? await readBoundedJsonBody(request.body, MAX_REQUEST_BYTES).catch(() => undefined)
      : undefined;
  const parsed = KmsBackfillRequestSchema.safeParse(body);
  if (!parsed.success) return errorResponse(400, 'invalid_request');

  let store = dependencies.store;
  if (!store) {
    if (!env.HYPERDRIVE) return errorResponse(503, 'temporarily_unavailable');
    store = createDrizzleKmsBackfillStore(
      getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 })
    );
  }
  let result: KmsBackfillResponse | null;
  try {
    result = await runKmsBackfill(parsed.data, store, env, ctx);
  } catch (error) {
    // The error class only: a secret, envelope, AAD or query parameter never reaches a log.
    console.warn(
      JSON.stringify({
        logTag: 'git_token_kms_backfill_failed',
        error: error instanceof Error ? error.name : 'unknown',
      })
    );
    return errorResponse(503, 'temporarily_unavailable');
  }
  if (!result) return errorResponse(400, 'invalid_request');
  const { action, mode, table } = parsed.data;
  console.log(
    JSON.stringify({ logTag: 'git_token_kms_backfill', action, mode, table, counts: result.counts })
  );
  return Response.json(result, { headers: NO_STORE });
}
