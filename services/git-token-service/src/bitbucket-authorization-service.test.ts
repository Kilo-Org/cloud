import { testSts } from './sts-test-fixture';
import { clearGitTokenKmsDekCache } from './kms-envelope.js';
import { fakeKmsBinding, forbiddenSts, tamperKmsEnvelope } from './kms-test-fixture';
import { generateKeyPairSync } from 'node:crypto';
import type * as DbClientModule from '@kilocode/db/client';
import {
  oauth_refresh_exchange_leases,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import { BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME as scheme } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const database = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  rows: undefined as Array<Record<string, unknown> | undefined> | undefined,
  updates: [] as Array<Record<string, unknown>>,
  returnedCredential: undefined as Record<string, unknown> | undefined,
  locks: 0,
  selects: 0,
  depth: 0,
  leaseDenied: false,
  releaseDenied: false,
  lastUsedDenied: false,
  integrationUpdateDenied: false,
  leaseReleases: 0,
  leaseClaims: 0,
}));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    getWorkerDb: (connectionString: string) => {
      if (connectionString === 'postgres://query-builder') {
        return actual.getWorkerDb(connectionString);
      }
      const transactionDb = {
        execute: async () => {
          database.locks += 1;
        },
        select: () => {
          const query: Record<string, unknown> = {};
          query.from = () => query;
          query.innerJoin = () => query;
          query.leftJoin = () => query;
          query.where = () => query;
          query.limit = async () => {
            database.selects += 1;
            const row = database.rows ? database.rows.shift() : database.row;
            return row ? [row] : [];
          };
          return query;
        },
        update: (table?: unknown) => ({
          set: (values: Record<string, unknown>) => {
            database.updates.push(values);
            const result = {
              returning: async () => {
                if (table === platform_integrations) {
                  return database.integrationUpdateDenied ? [] : [{ id: 'integration-1' }];
                }
                if ('access_token_encrypted' in values) {
                  if (!database.returnedCredential) return [];
                  const row = database.row as { credential?: Record<string, unknown> } | undefined;
                  if (row) row.credential = database.returnedCredential;
                  return [database.returnedCredential];
                }
                return database.lastUsedDenied ? [] : [{ id: 'credential-1' }];
              },
              then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
            };
            return { where: () => result };
          },
        }),
        insert: () => ({
          values: (values: Record<string, unknown>) => ({
            onConflictDoUpdate: () => ({
              returning: async () => {
                database.leaseClaims += 1;
                return database.leaseDenied ? [] : [{ attemptId: values.attempt_id as string }];
              },
            }),
          }),
        }),
        delete: (table?: unknown) => ({
          where: () => ({
            returning: async () => {
              if (table !== oauth_refresh_exchange_leases) throw new Error('Unexpected table');
              database.leaseReleases += 1;
              return database.releaseDenied ? [] : [{ id: 'lease-1' }];
            },
          }),
        }),
      };
      return {
        ...transactionDb,
        transaction: async (operation: (tx: typeof transactionDb) => Promise<unknown>) => {
          database.depth += 1;
          try {
            return await operation(transactionDb);
          } finally {
            database.depth -= 1;
          }
        },
      };
    },
  };
});

import { getWorkerDb } from '@kilocode/db/client';
import {
  BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS,
  BitbucketAuthorizationService,
  buildBitbucketAuthorizationQuery,
  buildBitbucketOAuthCredentialUpdateCondition,
  buildLiveBitbucketOAuthParentCondition,
} from './bitbucket-authorization-service.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

type TestOwner = { type: 'user' | 'org'; id: string };

function aad(
  kind: 'access' | 'refresh',
  owner: TestOwner = { type: 'user', id: 'user-1' },
  authorizedByUserId: string | null = 'user-1'
) {
  return JSON.stringify({
    scheme,
    version: 1,
    platform: 'bitbucket',
    credentialId: 'credential-1',
    integrationId: 'integration-1',
    owner,
    authorizedByUserId,
    kind,
  });
}

function credential(
  expiresInMs = 60 * 60 * 1000,
  owner: TestOwner = { type: 'user', id: 'user-1' }
) {
  const now = new Date().toISOString();
  return {
    id: 'credential-1',
    platform_integration_id: 'integration-1',
    authorized_by_user_id: 'user-1',
    provider_subject_id: '123e4567-e89b-12d3-a456-426614174010',
    provider_subject_login: 'bucket-user',
    provider_base_url: null,
    access_token_encrypted: encryptKeyedEnvelope(
      'access-token',
      scheme,
      { keyId: 'active', publicKeyPem },
      aad('access', owner)
    ),
    access_token_expires_at: new Date(Date.now() + expiresInMs).toISOString(),
    refresh_token_encrypted: encryptKeyedEnvelope(
      'refresh-token',
      scheme,
      { keyId: 'active', publicKeyPem },
      aad('refresh', owner)
    ),
    refresh_token_expires_at: null,
    oauth_client_secret_encrypted: null,
    credential_version: 1,
    revoked_at: null,
    revocation_reason: null,
    last_used_at: null as string | null,
    created_at: now,
    updated_at: now,
  };
}

function activeRow(expiresInMs?: number, owner: TestOwner = { type: 'user', id: 'user-1' }) {
  return {
    credential: credential(expiresInMs, owner),
    integrationId: 'integration-1',
    integrationStatus: 'active',
    suspendedAt: null,
    authInvalidAt: null,
    installationId: '123e4567-e89b-12d3-a456-426614174020',
    accountId: '123e4567-e89b-12d3-a456-426614174020',
    accountLogin: 'acme',
    scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
    metadata: {
      state: 'active',
      workspace: {
        uuid: '123e4567-e89b-12d3-a456-426614174020',
        slug: 'acme',
        name: 'Acme',
      },
    },
  };
}

function service() {
  return new BitbucketAuthorizationService({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    BITBUCKET_CLIENT_ID: 'client-id',
    STS: testSts({ BITBUCKET_CLIENT_SECRET: 'client-secret' }),
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKeyPem).toString('base64'),
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKeyPem).toString('base64'),
  } as unknown as CloudflareEnv);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BitbucketAuthorizationService', () => {
  it('requires current membership for organization-scoped credentials', () => {
    const db = getWorkerDb('postgres://query-builder');
    const query = buildBitbucketAuthorizationQuery(db, {
      userId: 'member-1',
      orgId: '123e4567-e89b-12d3-a456-426614174030',
    }).toSQL();

    expect(query.sql).toContain('exists (select');
    expect(query.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(query.sql).toContain('"organization_memberships"');
    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.params).toContain('member-1');
    expect(query.params).toContain('123e4567-e89b-12d3-a456-426614174030');
  });

  it('does not admit an administrator without an organization membership', () => {
    const db = getWorkerDb('postgres://query-builder');
    const query = buildBitbucketAuthorizationQuery(db, {
      userId: 'administrator-1',
      orgId: '123e4567-e89b-12d3-a456-426614174030',
    }).toSQL();

    expect(query.sql).not.toContain('"kilocode_users"."is_admin"');
    expect(query.sql.match(/exists \(select/g)).toHaveLength(1);
  });

  it('keeps personal credentials free of the organization condition', () => {
    const db = getWorkerDb('postgres://query-builder');
    const query = buildBitbucketAuthorizationQuery(db, { userId: 'user-1' }).toSQL();

    expect(query.sql).not.toContain('"organization_memberships"');
    expect(query.sql).not.toContain('"organizations"');
    expect(query.sql).not.toContain('"kilocode_users"."is_admin"');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" is null');
  });

  it('fences Bitbucket OAuth updates against deleted orgs, removed members, blocked users, and inactive integrations', () => {
    const db = getWorkerDb('postgres://query-builder');
    const orgId = '123e4567-e89b-12d3-a456-426614174030';
    const integrationId = '123e4567-e89b-12d3-a456-426614174031';

    const orgUpdate = db
      .update(platform_oauth_credentials)
      .set({ last_used_at: '2026-07-13T12:00:00.000Z' })
      .where(
        buildLiveBitbucketOAuthParentCondition(db, { userId: 'member-1', orgId }, integrationId)
      )
      .toSQL();
    expect(orgUpdate.sql).toContain('exists (select');
    expect(orgUpdate.sql).toContain('inner join "kilocode_users"');
    expect(orgUpdate.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(orgUpdate.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(orgUpdate.sql).toContain('inner join "organizations"');
    expect(orgUpdate.sql).toContain('"organizations"."deleted_at" is null');
    expect(orgUpdate.sql).toContain('inner join "organization_memberships"');
    expect(orgUpdate.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(orgUpdate.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(orgUpdate.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(orgUpdate.params).toContain(orgId);
    expect(orgUpdate.params).toContain('member-1');

    const personalUpdate = db
      .update(platform_oauth_credentials)
      .set({ last_used_at: '2026-07-13T12:00:00.000Z' })
      .where(buildLiveBitbucketOAuthParentCondition(db, { userId: 'user-1' }, integrationId))
      .toSQL();
    expect(personalUpdate.sql).toContain('inner join "kilocode_users"');
    expect(personalUpdate.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(personalUpdate.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(personalUpdate.sql).toContain(
      '"platform_integrations"."owned_by_organization_id" is null'
    );
    expect(personalUpdate.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(personalUpdate.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(personalUpdate.sql).not.toContain('"organizations"');
    expect(personalUpdate.sql).not.toContain('"organization_memberships"');
  });

  beforeEach(() => {
    database.row = activeRow();
    database.rows = undefined;
    database.updates = [];
    database.returnedCredential = undefined;
    database.locks = 0;
    database.selects = 0;
    database.depth = 0;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.lastUsedDenied = false;
    database.integrationUpdateDenied = false;
    vi.restoreAllMocks();
  });

  it('returns a decrypted token and credential identity only for an active selected workspace', async () => {
    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toMatchObject({
      status: 'available',
      token: 'access-token',
      integrationId: 'integration-1',
      credentialId: 'credential-1',
      workspace: { slug: 'acme' },
    });
  });

  it('does not return a revoked OAuth credential identity', async () => {
    const row = activeRow();
    database.row = {
      ...row,
      credential: {
        ...row.credential,
        revoked_at: new Date().toISOString(),
        revocation_reason: 'refresh_token_rejected',
      },
    };

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it.each([
    ['suspended', { suspendedAt: '2026-06-24T09:30:00.000Z' }],
    ['auth invalid', { authInvalidAt: '2026-06-24T09:30:00.000Z' }],
  ])('refuses an integration marked %s', async (_label, overrides) => {
    database.row = { ...activeRow(), ...overrides };

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('skips the last_used_at write when the credential timestamp is fresh', async () => {
    const row = activeRow();
    row.credential.last_used_at = new Date().toISOString();
    database.row = row;

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toMatchObject({
      status: 'available',
      token: 'access-token',
    });
    expect(database.updates).toEqual([]);
  });

  it('performs one conditional last_used_at update when the timestamp is stale', async () => {
    const row = activeRow();
    row.credential.last_used_at = null;
    database.row = row;

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toMatchObject({
      status: 'available',
      token: 'access-token',
    });
    expect(database.updates).toHaveLength(1);
    expect(database.updates[0]).toEqual({ last_used_at: expect.any(String) });
  });

  it('guards the stale last_used_at update with the staleness predicate and full live fence', () => {
    const db = getWorkerDb('postgres://query-builder');
    const staleBefore = '2026-07-13T12:00:00.000Z';
    const query = db
      .update(platform_oauth_credentials)
      .set({ last_used_at: '2026-07-13T12:05:00.000Z' })
      .where(
        buildBitbucketOAuthCredentialUpdateCondition(
          db,
          { userId: 'user-1' },
          'integration-1',
          'credential-1',
          1,
          staleBefore
        )
      )
      .toSQL();

    expect(query.sql).toContain('"platform_oauth_credentials"."id" =');
    expect(query.sql).toContain('"platform_oauth_credentials"."platform_integration_id" =');
    expect(query.sql).toContain('"platform_oauth_credentials"."credential_version" =');
    expect(query.sql).toContain('"platform_oauth_credentials"."revoked_at" is null');
    expect(query.sql).toContain(
      '("platform_oauth_credentials"."last_used_at" is null or "platform_oauth_credentials"."last_used_at" <='
    );
    expect(query.sql).toContain('exists (select');
    expect(query.params).toContain(staleBefore);
  });

  it('refuses fresh token release when the read-only live fence matches zero rows', async () => {
    const row = activeRow();
    row.credential.last_used_at = new Date().toISOString();
    database.rows = [row, undefined, row];

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
    expect(database.updates).toEqual([]);

    database.rows = [row, undefined, undefined];
    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'not_connected',
    });
    expect(database.updates).toEqual([]);
  });

  it('allows release when a concurrent read refreshed last_used_at for the same credential version', async () => {
    const stale = activeRow();
    stale.credential.last_used_at = null;
    const refreshed = activeRow();
    refreshed.credential.last_used_at = new Date().toISOString();
    database.rows = [stale, refreshed];
    database.lastUsedDenied = true;

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toMatchObject({
      status: 'available',
      token: 'access-token',
      credentialId: 'credential-1',
    });
    expect(database.updates).toHaveLength(1);
  });

  it('refuses release when a zero-row update reloads a different credential version', async () => {
    const stale = activeRow();
    stale.credential.last_used_at = null;
    const refreshed = activeRow();
    refreshed.credential = {
      ...refreshed.credential,
      credential_version: 2,
      last_used_at: new Date().toISOString(),
    };
    database.rows = [stale, refreshed];
    database.lastUsedDenied = true;

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
  });

  it('refuses token release when the fenced last_used_at update matches zero rows', async () => {
    database.rows = [activeRow(), undefined];
    database.lastUsedDenied = true;

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'not_connected',
    });

    database.rows = [activeRow(), activeRow()];
    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
  });

  it('refuses commitRefresh release when the fenced integration update matches zero rows', async () => {
    const expiring = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    database.rows = [expiring, expiring, expiring, expiring, undefined];
    database.returnedCredential = {
      ...credential(2 * 60 * 60 * 1000),
      credential_version: 2,
    };
    database.integrationUpdateDenied = true;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        Response.json({
          access_token: 'next-access-token',
          refresh_token: 'next-refresh-token',
          token_type: 'bearer',
          expires_in: 7200,
          scope: 'account email pullrequest repository repository:write webhook',
        })
      )
    );

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'not_connected' });
    expect(database.rows).toEqual([]);

    database.rows = [expiring, expiring, expiring, expiring, activeRow()];
    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(database.rows).toEqual([]);
  });

  it('fails closed before using a nullable OAuth authorizer', async () => {
    const row = activeRow();
    database.row = {
      ...row,
      credential: {
        ...row.credential,
        authorized_by_user_id: null,
        access_token_encrypted: encryptKeyedEnvelope(
          'access-token',
          scheme,
          { keyId: 'active', publicKeyPem },
          aad('access', undefined, null)
        ),
      },
    };

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('requires stored OAuth credentials to include webhook scope', async () => {
    database.row = {
      ...activeRow(),
      scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write'],
    };

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('requires stored OAuth credentials to include pull request read scope', async () => {
    database.row = {
      ...activeRow(),
      scopes: ['account', 'email', 'repository', 'repository:write', 'webhook'],
    };

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('decrypts organization credentials only with organization-bound AAD', async () => {
    const orgId = '123e4567-e89b-12d3-a456-426614174030';
    database.row = activeRow(undefined, { type: 'org', id: orgId });

    await expect(service().getAuthorization({ userId: 'member-1', orgId })).resolves.toMatchObject({
      status: 'available',
      token: 'access-token',
    });
    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('returns workspace selection state without decrypting credentials', async () => {
    database.row = {
      ...activeRow(),
      integrationStatus: 'pending',
      installationId: null,
      accountId: null,
      accountLogin: null,
      metadata: {
        state: 'workspace_selection_required',
        availableWorkspaces: [activeRow().metadata.workspace],
      },
    };

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'workspace_selection_required',
    });
  });

  it('fails closed when organization access disappears before a credential refresh', async () => {
    const orgId = '123e4567-e89b-12d3-a456-426614174030';
    database.rows = [
      activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1, { type: 'org', id: orgId }),
      undefined,
    ];
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      service().getAuthorization(
        { userId: 'member-1', orgId },
        BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS
      )
    ).resolves.toEqual({ status: 'not_connected' });
    // The per-credential lock is taken only by the persist transaction.
    expect(database.locks).toBe(0);
    expect(database.updates).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes under a lock and rotates both credential envelopes', async () => {
    database.row = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    const nextCredential = {
      ...credential(2 * 60 * 60 * 1000),
      credential_version: 2,
      access_token_encrypted: encryptKeyedEnvelope(
        'next-access-token',
        scheme,
        { keyId: 'active', publicKeyPem },
        aad('access')
      ),
      refresh_token_encrypted: encryptKeyedEnvelope(
        'next-refresh-token',
        scheme,
        { keyId: 'active', publicKeyPem },
        aad('refresh')
      ),
    };
    database.returnedCredential = nextCredential;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          access_token: 'next-access-token',
          refresh_token: 'next-refresh-token',
          token_type: 'bearer',
          expires_in: 7200,
          scope: 'account repository repository:write pullrequest webhook',
        })
      )
    );

    const result = await service().getAuthorization(
      { userId: 'user-1' },
      BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS
    );

    expect(result).toMatchObject({
      status: 'available',
      token: 'next-access-token',
      credentialId: 'credential-1',
    });
    expect(database.locks).toBe(1);
    const rotation = database.updates.find(update => 'access_token_encrypted' in update);
    expect(JSON.parse(String(rotation?.access_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
    expect(JSON.parse(String(rotation?.refresh_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://bitbucket.org/site/oauth2/access_token',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('normalizes Atlassian legacy scope aliases during credential refresh', async () => {
    database.row = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    database.returnedCredential = {
      ...credential(2 * 60 * 60 * 1000),
      credential_version: 2,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          access_token: 'next-access-token',
          refresh_token: 'next-refresh-token',
          token_type: 'bearer',
          expires_in: 7200,
          scope: [
            'read:pullrequest:bitbucket-legacy',
            'pullrequest',
            'offline_access',
            'write:repository:bitbucket-legacy',
            'read:account:bitbucket-legacy',
            'admin:webhook:bitbucket-legacy',
            'read:email:bitbucket-legacy',
            'read:repository:bitbucket-legacy',
            'snippet',
          ].join(' '),
        })
      )
    );

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toMatchObject({ status: 'available' });

    expect(database.updates).toContainEqual(
      expect.objectContaining({
        scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      })
    );
  });

  it('marks terminal invalid_grant refresh failures as reconnect required', async () => {
    database.row = activeRow(-1);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    );

    await expect(service().getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
    expect(database.updates).toContainEqual(
      expect.objectContaining({ revocation_reason: 'refresh_token_rejected' })
    );
  });

  it('persists a refreshed credential after a single bounded token request', async () => {
    database.row = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    database.returnedCredential = {
      ...credential(2 * 60 * 60 * 1000),
      credential_version: 2,
      access_token_encrypted: encryptKeyedEnvelope(
        'next-access-token',
        scheme,
        { keyId: 'active', publicKeyPem },
        aad('access')
      ),
    };
    const depths: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        depths.push(database.depth);
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return Response.json({
          access_token: 'next-access-token',
          refresh_token: 'next-refresh-token',
          token_type: 'bearer',
          expires_in: 7200,
          scope: 'account repository repository:write pullrequest webhook',
        });
      })
    );

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toMatchObject({ status: 'available', token: 'next-access-token' });
    expect(depths).toEqual([0]);
    expect(database.depth).toBe(0);
  });

  it('classifies an unanswered token request as temporary unavailability', async () => {
    database.row = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      return controller.signal;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        const signal = init?.signal;
        if (!signal) {
          reject(new Error('missing signal'));
        } else if (signal.aborted) {
          reject(signal.reason);
        } else {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }
        return promise;
      })
    );

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(database.updates.filter(update => 'credential_version' in update)).toEqual([]);
    expect(database.updates.filter(update => 'scopes' in update)).toEqual([]);
  });

  it('accepts the concurrent winner when the credential version moves first', async () => {
    const candidate = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    const winner = {
      ...activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1),
      credential: {
        ...credential(2 * 60 * 60 * 1000),
        credential_version: 2,
        access_token_encrypted: encryptKeyedEnvelope(
          'winner-token',
          scheme,
          { keyId: 'active', publicKeyPem },
          aad('access')
        ),
      },
    };
    database.rows = [candidate, candidate, winner];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          access_token: 'next-access-token',
          refresh_token: 'next-refresh-token',
          token_type: 'bearer',
          expires_in: 7200,
          scope: 'account repository repository:write pullrequest webhook',
        })
      )
    );

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toMatchObject({ status: 'available', token: 'winner-token' });
    expect(database.updates.filter(update => 'credential_version' in update)).toEqual([]);
  });

  it('takes the lease only after re-reading the row it will exchange', async () => {
    // The claim can wait behind a holder that commits before releasing, so the
    // attempt re-reads the row after it holds the lease and answers from
    // storage when the generation already moved.
    const candidate = activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1);
    const winner = {
      ...activeRow(BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS - 1),
      credential: {
        ...credential(2 * 60 * 60 * 1000),
        credential_version: 2,
        access_token_encrypted: encryptKeyedEnvelope(
          'winner-token',
          scheme,
          { keyId: 'active', publicKeyPem },
          aad('access')
        ),
      },
    };
    database.rows = [candidate, candidate, winner];
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toMatchObject({ status: 'available', token: 'winner-token' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.updates.filter(update => 'credential_version' in update)).toEqual([]);
  });

  it('does not exchange the refresh token while another attempt holds the exchange lease', async () => {
    database.row = activeRow(-1);
    database.leaseDenied = true;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.updates).toEqual([]);
  });

  it('does not revoke when another attempt took over the exchange lease', async () => {
    database.row = activeRow(-1);
    database.releaseDenied = true;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    );

    await expect(
      service().getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(database.updates).toEqual([]);
  });
});

describe('BitbucketAuthorizationService KMS credentials', () => {
  beforeEach(() => {
    clearGitTokenKmsDekCache();
    database.rows = undefined;
    database.updates = [];
    database.returnedCredential = undefined;
    database.locks = 0;
    database.selects = 0;
    database.depth = 0;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.leaseReleases = 0;
    database.leaseClaims = 0;
    vi.restoreAllMocks();
  });

  async function kmsRow(
    kms: { seal(plaintext: string, aad: string): Promise<string> },
    options: { expiresInMs?: number; accessAad?: string } = {}
  ) {
    const row = activeRow(options.expiresInMs);
    const accessAad = options.accessAad ?? aad('access');
    return {
      ...row,
      credential: {
        ...row.credential,
        access_token_encrypted: await kms.seal('kms-access-token', accessAad),
        refresh_token_encrypted: await kms.seal('kms-refresh-token', aad('refresh')),
      },
    };
  }

  function kmsService(env: Record<string, unknown>) {
    return new BitbucketAuthorizationService({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      HYPERDRIVE: { connectionString: 'postgres://test' },
      BITBUCKET_CLIENT_ID: 'client-id',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKeyPem).toString('base64'),
      ...env,
    } as unknown as CloudflareEnv);
  }

  it('opens a KMS access token without loading the RSA key', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    database.row = await kmsRow(kms);

    await expect(
      kmsService({ KMS_GCP: kms.binding, STS: sts }).getAuthorization({ userId: 'user-1' })
    ).resolves.toMatchObject({ status: 'available', token: 'kms-access-token' });
    expect(reads).toEqual([]);
  });

  it('reuses an unwrapped KMS DEK across OAuth credential reads and re-authenticates warm hits', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const row = await kmsRow(kms);
    database.row = row;
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;
    const service = kmsService({ KMS_GCP: kms.binding, STS: sts });

    await expect(service.getAuthorization({ userId: 'user-1' })).resolves.toMatchObject({
      status: 'available',
      token: 'kms-access-token',
    });
    await expect(
      kmsService({ KMS_GCP: kms.binding, STS: sts }).getAuthorization({ userId: 'user-1' })
    ).resolves.toMatchObject({ status: 'available', token: 'kms-access-token' });
    expect(decrypts()).toBe(1);

    database.row = {
      ...row,
      credential: {
        ...row.credential,
        access_token_encrypted: tamperKmsEnvelope(row.credential.access_token_encrypted),
      },
    };
    await expect(service.getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
    expect(decrypts()).toBe(1);
    expect(reads).toEqual([]);
  });

  it('asks for a reconnect when a KMS row fails AAD or payload authentication, never trying RSA', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const service = kmsService({ KMS_GCP: kms.binding, STS: sts });

    database.row = await kmsRow(kms, { accessAad: aad('access', { type: 'user', id: 'user-2' }) });
    await expect(service.getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });

    const row = await kmsRow(kms);
    database.row = {
      ...row,
      credential: {
        ...row.credential,
        access_token_encrypted: tamperKmsEnvelope(row.credential.access_token_encrypted),
      },
    };
    await expect(service.getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'reconnect_required',
    });
    expect(reads).toEqual([]);
  });

  it('reports a missing binding, refused identity, or outage as temporarily unavailable', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    database.row = await kmsRow(kms);

    await expect(kmsService({ STS: sts }).getAuthorization({ userId: 'user-1' })).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
    for (const status of [403, 503]) {
      kms.failWith(status);
      await expect(
        kmsService({ KMS_GCP: kms.binding, STS: sts }).getAuthorization({ userId: 'user-1' })
      ).resolves.toEqual({ status: 'temporarily_unavailable' });
    }
    expect(reads).toEqual([]);
    expect(database.updates).toEqual([]);
  });

  it('gives back the exchange lease when a KMS refresh token is temporarily unreadable', async () => {
    const kms = fakeKmsBinding();
    database.row = await kmsRow(kms, { expiresInMs: -1 });
    // The pre-wrap succeeds; only the unwrap of the stored refresh token is unavailable.
    const decryptOutage = {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        (input instanceof Request ? input.url : String(input)).endsWith(':decrypt')
          ? Promise.resolve(new Response('{}', { status: 503, headers: { 'Retry-After': '0' } }))
          : kms.binding.fetch(input, init),
    };
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      kmsService({
        KMS_GCP: decryptOutage,
        STS: testSts({ BITBUCKET_CLIENT_SECRET: 'client-secret' }),
      }).getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(database.leaseReleases).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.updates).toEqual([]);
  });

  const noRsaWriterKey = {
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: undefined,
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: undefined,
  };

  function stubBitbucketRefresh() {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        access_token: 'next-access-token',
        refresh_token: 'next-refresh-token',
        token_type: 'bearer',
        expires_in: 7200,
        scope: 'account repository repository:write pullrequest webhook',
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('reads provider client values before opening the refresh-lease transaction', async () => {
    const kms = fakeKmsBinding();
    database.row = await kmsRow(kms, { expiresInMs: -1 });
    database.returnedCredential = {
      ...credential(2 * 60 * 60 * 1000),
      credential_version: 2,
      last_used_at: new Date().toISOString(),
    };
    stubBitbucketRefresh();
    const stsReadDepths: number[] = [];
    const baseSts = testSts({ BITBUCKET_CLIENT_SECRET: 'fixture-value' });
    const sts = {
      ...baseSts,
      getBundle: async (...args: Parameters<typeof baseSts.getBundle>) => {
        stsReadDepths.push(database.depth);
        return baseSts.getBundle(...args);
      },
    };

    await expect(
      kmsService({
        ...noRsaWriterKey,
        KMS_GCP: kms.binding,
        STS: sts,
      }).getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toMatchObject({ status: 'available', token: 'next-access-token' });
    expect(stsReadDepths).toEqual([0]);
  });

  it('does not claim a refresh lease when client configuration is missing', async () => {
    const kms = fakeKmsBinding();
    database.row = await kmsRow(kms, { expiresInMs: -1 });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      kmsService({
        KMS_GCP: kms.binding,
        BITBUCKET_CLIENT_ID: '',
        ...noRsaWriterKey,
        STS: testSts({ BITBUCKET_CLIENT_SECRET: 'fixture-value' }),
      }).getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(database.leaseClaims).toBe(0);
    expect(database.leaseReleases).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reuses the freshly refreshed KMS access token without a second decrypt or fence select', async () => {
    const kms = fakeKmsBinding();
    const row = await kmsRow(kms, { expiresInMs: -1 });
    database.row = row;
    database.returnedCredential = {
      ...credential(2 * 60 * 60 * 1000),
      credential_version: 2,
      last_used_at: new Date().toISOString(),
      access_token_encrypted: await kms.seal('stored-access-token', aad('access')),
      refresh_token_encrypted: await kms.seal('stored-refresh-token', aad('refresh')),
    };
    stubBitbucketRefresh();
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

    await expect(
      kmsService({
        ...noRsaWriterKey,
        KMS_GCP: kms.binding,
        STS: testSts({ BITBUCKET_CLIENT_SECRET: 'client-secret' }),
      }).getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
    ).resolves.toMatchObject({
      status: 'available',
      token: 'next-access-token',
      credentialId: 'credential-1',
      workspace: { slug: 'acme' },
    });
    expect(decrypts()).toBe(1);
    expect(database.selects).toBe(4);
  });

  it('seals a refreshed credential under scm-oauth that the KMS reader opens with no RSA key', async () => {
    const kms = fakeKmsBinding();
    database.row = await kmsRow(kms, { expiresInMs: -1 });
    stubBitbucketRefresh();

    await kmsService({
      ...noRsaWriterKey,
      KMS_GCP: kms.binding,
      STS: testSts({ BITBUCKET_CLIENT_SECRET: 'client-secret' }),
    }).getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS);

    const rotation = database.updates.find(update => 'access_token_encrypted' in update);
    const access = String(rotation?.access_token_encrypted);
    const refresh = String(rotation?.refresh_token_encrypted);
    expect(JSON.parse(access)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    expect(JSON.parse(refresh)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });

    const { sts, reads } = forbiddenSts();
    const row = activeRow();
    database.updates = [];
    database.row = {
      ...row,
      credential: {
        ...row.credential,
        access_token_encrypted: access,
        refresh_token_encrypted: refresh,
      },
    };
    await expect(
      kmsService({ ...noRsaWriterKey, KMS_GCP: kms.binding, STS: sts }).getAuthorization({
        userId: 'user-1',
      })
    ).resolves.toMatchObject({ status: 'available', token: 'next-access-token' });
    expect(reads).toEqual([]);
  });

  it.each([403, 503])(
    'never claims the lease or calls Bitbucket when the Cloud KMS pre-wrap fails with %s',
    async status => {
      const kms = fakeKmsBinding();
      database.row = await kmsRow(kms, { expiresInMs: -1 });
      kms.failWith(status, 'encrypt');
      const providerFetch = stubBitbucketRefresh();

      await expect(
        kmsService({
          KMS_GCP: kms.binding,
          STS: testSts({ BITBUCKET_CLIENT_SECRET: 'client-secret' }),
        }).getAuthorization({ userId: 'user-1' }, BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS)
      ).resolves.toEqual({ status: 'temporarily_unavailable' });
      expect(providerFetch).not.toHaveBeenCalled();
      // The pre-wrap runs before the lease, so a failure never claims one.
      expect(database.leaseClaims).toBe(0);
      expect(database.leaseReleases).toBe(0);
      expect(database.locks).toBe(0);
      expect(database.updates).toEqual([]);
    }
  );

  it('keeps the RSA writer where the KMS binding is absent', async () => {
    database.row = activeRow(-1);
    stubBitbucketRefresh();

    await service().getAuthorization(
      { userId: 'user-1' },
      BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS
    );

    const rotation = database.updates.find(update => 'access_token_encrypted' in update);
    expect(JSON.parse(String(rotation?.access_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
  });

  it.each<[string, number]>([
    ['access', 2 * 60 * 60 * 1000],
    ['refresh', -1],
  ])('rejects a legacy RSA %s token with Cloud KMS bound', async (_kind, expiresInMs) => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const providerFetch = vi.fn();
    vi.stubGlobal('fetch', providerFetch);
    database.row = activeRow(expiresInMs);

    await expect(
      kmsService({
        KMS_GCP: kms.binding,
        STS: sts,
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY:
          Buffer.from(privateKeyPem).toString('base64'),
      }).getAuthorization({ userId: 'user-1' })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(database.updates).toEqual([]);
  });
});
