import { testSts } from './sts-test-fixture';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  kilocode_users,
  oauth_refresh_exchange_leases,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';

const database = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  grantRows: [] as Array<Record<string, unknown>>,
  forgeGrantSelects: 0,
  tokenSelects: 0,
  updates: [] as Array<Record<string, unknown>>,
  updateConditions: [] as unknown[],
  grantUpdates: [] as Array<Record<string, unknown>>,
  grantUpdateConditions: [] as unknown[],
  updatedRow: undefined as Record<string, unknown> | undefined,
  // Test seam: lets a test store a newer credential generation, so a
  // conditional update matches no row and later reads see the stored row.
  updateLosesRace: false,
  rowAfterLostUpdate: undefined as Record<string, unknown> | undefined,
  deleted: false,
  deleteWinsRace: true,
  rowAfterDelete: undefined as Record<string, unknown> | undefined,
  lockExecutions: 0,
  depth: 0,
  leaseDenied: false,
  releaseDenied: false,
  leaseReleases: 0,
  leaseClaims: 0,
  leaseDurations: [] as number[],
  leases: new Map<string, { attemptId: string; expiresAt: number }>(),
  hasLiveDisconnectLease: (authorizationId = 'authorization_1') => {
    const lease = database.leases.get(authorizationId);
    return (
      lease !== undefined &&
      lease.attemptId.startsWith('github-disconnect:') &&
      lease.expiresAt > Date.now()
    );
  },
  accountBlocked: false,
  accountConditions: [] as unknown[],
  hasBlockedColumn: (value: unknown, seen = new Set<object>()): boolean => {
    if (!value || typeof value !== 'object' || seen.has(value as object)) return false;
    seen.add(value as object);
    const record = value as Record<string, unknown>;
    if (record.name === 'blocked_at' || record.name === 'blocked_reason') return true;
    return Object.values(record).some(entry => database.hasBlockedColumn(entry, seen));
  },
  // When set, successive `select().limit()` calls shift from this queue,
  // letting a test model a row that another request rotated between the
  // outer read and the post-lock re-read.
  selectSequence: undefined as Array<Record<string, unknown> | undefined> | undefined,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => {
    const transactionDb = {
      // Count GitHub grant locks only. Identity writers also take a per-user lock.
      execute: async (query: { queryChunks?: unknown[] }) => {
        if (
          (query.queryChunks ?? []).some(chunk =>
            String(chunk).startsWith('github-user-authorization:')
          )
        )
          database.lockExecutions += 1;
      },
      select: (selection?: unknown) => ({
        from: (table: unknown) => {
          let joinedTable: unknown;
          const selectTokenRows = () => {
            if (database.selectSequence && database.selectSequence.length > 0) {
              return [database.selectSequence.shift()].filter(Boolean) as Array<
                Record<string, unknown>
              >;
            }
            if (database.deleted && !database.deleteWinsRace) {
              return [database.rowAfterDelete].filter(Boolean) as Array<Record<string, unknown>>;
            }
            return [database.rows[0]].filter(Boolean) as Array<Record<string, unknown>>;
          };
          const selectRows = () => {
            if (
              database.accountBlocked &&
              table !== kilocode_users &&
              database.accountConditions.some(entry => database.hasBlockedColumn(entry))
            ) {
              return [];
            }
            if (table === user_github_app_tokens) {
              database.tokenSelects += 1;
            }
            if (table === kilocode_users) {
              if (database.accountBlocked) return [];
              const row: Record<string, unknown> = {
                blockedReason: null,
                deletionRequestedAt: null,
              };
              if (joinedTable === user_github_app_tokens && selection) {
                row.authorization = selectTokenRows()[0] ?? null;
              }
              return [row];
            }
            let rows: Array<Record<string, unknown>>;
            if (table === user_github_forge_grants) {
              database.forgeGrantSelects += 1;
              rows = database.grantRows;
            } else {
              rows = selectTokenRows();
            }
            if (joinedTable !== user_github_forge_grants || !selection) return rows;
            const projection = selection as Record<string, { name?: string; table?: unknown }>;
            return rows.map(row => {
              const grant = database.grantRows.find(
                candidate =>
                  (candidate.authorization_id === undefined ||
                    candidate.authorization_id === row.id) &&
                  (candidate.connection_generation === undefined ||
                    candidate.connection_generation === row.connection_generation)
              );
              const projected = { ...row };
              for (const [key, column] of Object.entries(projection)) {
                if (column?.name === 'grant_id') {
                  projected[key] = grant?.grant_id ?? null;
                }
              }
              return projected;
            });
          };
          const where = (condition?: unknown) => {
            if (table === kilocode_users && condition !== undefined) {
              database.accountConditions.push(condition);
            }
            return {
              limit: async () => selectRows(),
              for: async () => selectRows(),
            };
          };
          return {
            where,
            leftJoin: (table: unknown) => {
              joinedTable = table;
              return { where };
            },
          };
        },
      }),
      update: (table?: unknown) => ({
        set: (values: Record<string, unknown>) => {
          if (table === user_github_forge_grants) {
            database.grantUpdates.push(values);
            return {
              where: (condition?: unknown) => {
                database.grantUpdateConditions.push(condition);
                return {};
              },
            };
          }
          database.updates.push(values);
          return {
            where: (condition?: unknown) => {
              database.updateConditions.push(condition);
              return {
                returning: async () => {
                  if (database.updateLosesRace) {
                    const raced = database.rowAfterLostUpdate;
                    database.rows = raced ? [raced] : [];
                    if (!raced || !updateConditionMatches(condition, raced)) return [];
                    const updated = database.updatedRow ?? raced;
                    database.rows = [updated];
                    return [updated];
                  }
                  if (!database.updatedRow) return [];
                  database.rows = [database.updatedRow];
                  return [database.updatedRow];
                },
                then: undefined,
              };
            },
          };
        },
      }),
      delete: (table?: unknown) => ({
        where: (condition?: unknown) => ({
          returning: async () => {
            if (table === oauth_refresh_exchange_leases) {
              database.leaseReleases += 1;
              if (database.releaseDenied) return [];
              const values = conditionValues(condition);
              let released = false;
              for (const [tokenId, lease] of database.leases) {
                if (values.includes(lease.attemptId)) {
                  database.leases.delete(tokenId);
                  released = true;
                }
              }
              return released ? [{ id: 'lease_1' }] : [];
            }
            database.deleted = true;
            if (database.deleteWinsRace) {
              database.leases.clear();
              return [{ id: 'authorization_1' }];
            }
            return [];
          },
        }),
      }),
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              database.leaseClaims += 1;
              if (values.expires_at && typeof values.expires_at === 'object') {
                const [leaseMs] = new PgDialect().sqlToQuery(values.expires_at as never).params;
                if (typeof leaseMs === 'number') database.leaseDurations.push(leaseMs);
              }
              if (database.leaseDenied) return [];
              const tokenId =
                typeof values.user_github_app_token_id === 'string'
                  ? values.user_github_app_token_id
                  : '';
              const attemptId = typeof values.attempt_id === 'string' ? values.attempt_id : '';
              const existing = database.leases.get(tokenId);
              if (existing && existing.expiresAt > Date.now()) return [];
              database.leases.set(tokenId, {
                attemptId,
                expiresAt: Date.now() + 60_000,
              });
              return [{ attemptId }];
            },
          }),
          onConflictDoNothing: async () => undefined,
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
}));

import {
  clearGitHubKmsDekCache,
  GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS,
  GitHubAppCredentialLifecycle,
} from './github-app-credential-lifecycle.js';
import {
  GitHubUserAuthorizationService,
  clearGitHubRepoPushPermissionCache,
  createGitHubRepoPushPermissionCache,
  invalidateGitHubRepoPushPermissionCacheForAuthorization,
  type GitHubRepoPushPermissionCache,
  type GitHubRepoPushPermissionProbeResult,
} from './github-user-authorization-service.js';
import { fakeKmsBinding, forbiddenSts } from './kms-test-fixture';
import { LAST_USED_AT_FRESHNESS_MS } from './lib/last-used-at.js';
import { REFRESH_LEASE_SETTLE_MS } from './lib/oauth-refresh-lease.js';

const scheme = 'github-user-token-rsa-aes-256-gcm';
const expectedLeaseMs = 10_000 + REFRESH_LEASE_SETTLE_MS + GITHUB_LEASE_COMMIT_WAIT_BUDGET_MS;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const activePublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const activePrivateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const retiredPublicKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString();

function aad(kind: 'access' | 'refresh') {
  return `github-user-authorization:v1:user_1:standard:42:${kind}`;
}

function makeRow(
  publicKeyPem = activePublicKey,
  keyId = 'active',
  tokens: { access: string; refresh: string } = {
    access: 'access-token',
    refresh: 'refresh-token',
  }
) {
  const connectionGeneration: string | null = null;
  return {
    id: 'authorization_1',
    kilo_user_id: 'user_1',
    github_app_type: 'standard',
    credential_source: 'github_app',
    github_user_id: '42',
    github_login: 'octocat',
    access_token_encrypted: encryptKeyedEnvelope(
      tokens.access,
      scheme,
      { keyId, publicKeyPem },
      aad('access')
    ),
    access_token_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    refresh_token_encrypted: encryptKeyedEnvelope(
      tokens.refresh,
      scheme,
      { keyId, publicKeyPem },
      aad('refresh')
    ),
    refresh_token_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    connection_generation: connectionGeneration,
    credential_version: 1,
    revoked_at: null,
    revocation_reason: null,
    last_used_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

function conditionColumnNames(value: unknown, seen = new Set<object>()): string[] {
  if (!value || typeof value !== 'object' || seen.has(value as object)) return [];
  seen.add(value as object);
  const record = value as Record<string, unknown>;
  const own = typeof record.name === 'string' ? [record.name] : [];
  return [...own, ...Object.values(record).flatMap(entry => conditionColumnNames(entry, seen))];
}

function conditionValues(value: unknown, seen = new Set<object>()): unknown[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(entry => conditionValues(entry, seen));
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.name === 'string' && 'table' in record) return [];
    if (seen.has(value as object)) return [];
    seen.add(value as object);
    if (Array.isArray(record.queryChunks)) {
      return record.queryChunks.flatMap(entry => conditionValues(entry, seen));
    }
    if ('value' in record && !Array.isArray(record.value) && record.value !== undefined) {
      return [record.value];
    }
    return Object.values(record).flatMap(entry => conditionValues(entry, seen));
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return [value];
  }
  return [];
}

function conditionScalarText(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  return undefined;
}

/** Evaluates the equality/IS NULL conjunctions this test's updates use. */
function updateConditionMatches(condition: unknown, row: Record<string, unknown>): boolean {
  if (!condition || typeof condition !== 'object') return true;
  const query = new PgDialect().sqlToQuery(condition as never);
  for (const clause of query.sql.split(/\s+and\s+/i)) {
    const qualified = clause.match(/"([^"]+)"\."([^"]+)"/);
    const name = qualified?.[2] ?? clause.match(/"([^"]+)"/)?.[1];
    if (!name) continue;
    if (/\bis\s+null\b/i.test(clause)) {
      if (row[name] !== null && row[name] !== undefined) return false;
      continue;
    }
    const parameter = clause.match(/\$(\d+)/);
    if (!parameter) continue;
    const expected = query.params[Number(parameter[1]) - 1];
    const actualValue = row[name];
    if (actualValue === null || actualValue === undefined) return false;
    if (conditionScalarText(actualValue) !== conditionScalarText(expected)) return false;
  }
  return true;
}

function makeService(
  extra: Record<string, unknown> = {},
  dependencies?: ConstructorParameters<typeof GitHubUserAuthorizationService>[2]
) {
  return new GitHubUserAuthorizationService(
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      HYPERDRIVE: { connectionString: 'postgres://test' },
      USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'active',
      USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY: Buffer.from(activePublicKey).toString('base64'),
      USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: Buffer.from(activePrivateKey).toString('base64'),
      STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'client-secret' }),
      GITHUB_APP_CLIENT_ID: 'client-id',
      ...extra,
    } as unknown as CloudflareEnv,
    undefined,
    dependencies
  );
}

describe('GitHubUserAuthorizationService envelope selection', () => {
  beforeEach(() => {
    database.rows = [makeRow()];
    database.tokenSelects = 0;
    database.updates = [];
    database.updatedRow = undefined;
    database.deleted = false;
    database.deleteWinsRace = true;
    database.rowAfterDelete = undefined;
    database.updateLosesRace = false;
    database.rowAfterLostUpdate = undefined;
    database.lockExecutions = 0;
    database.depth = 0;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.leaseReleases = 0;
    database.leaseClaims = 0;
    database.leases.clear();
    database.accountBlocked = false;
    database.accountConditions = [];
    vi.restoreAllMocks();
    clearGitHubRepoPushPermissionCache();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }))
    );
  });

  it('does not select authorization for a suspended account', async () => {
    database.accountBlocked = true;
    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    expect(result).toEqual({ selected: false, reason: 'no_user_authorization' });
    const names = database.accountConditions.flatMap(condition => conditionColumnNames(condition));
    expect(names).toContain('blocked_at');
    expect(names).toContain('blocked_reason');
  });

  it('selects an active-key credential scoped to the authorization and field', async () => {
    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'access-token' });
  });

  it('uses a bounded, manual-redirect probe for user authorization by default', async () => {
    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'access-token' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/repos/acme/repo',
      expect.objectContaining({
        redirect: 'manual',
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Authorization: 'Bearer access-token' }),
      })
    );
  });

  it('rejects a relocated repository whose full_name disagrees with the request', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ full_name: 'attacker/repo', permissions: { push: true } })
        )
    );

    await expect(
      makeService().selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
    expect(database.updates).toEqual([]);
  });

  it('accepts a matching repository full_name case-insensitively', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ full_name: 'Acme/Repo', permissions: { push: true } }))
    );

    await expect(
      makeService().selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toMatchObject({ selected: true, token: 'access-token' });
  });

  it.each(['acme', 'acme/repo/extra', '/repo', 'acme/', './repo', 'acme/..'])(
    'rejects invalid repository input %s before probing GitHub',
    async githubRepo => {
      await expect(
        makeService().selectUserAuthorization({ userId: 'user_1', githubRepo })
      ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['missing body', new Response(null, { status: 200 })],
    ['non-JSON body', new Response('not json', { status: 200 })],
  ])('fails closed on a %s', async (_label, response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    await expect(
      makeService().selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
    expect(database.updates).toEqual([]);
  });

  it.each([302, 403, 404, 503])(
    'rejects and cancels authorization probes returning %s',
    async status => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status }))
      );

      await expect(
        makeService().selectUserAuthorization({
          userId: 'user_1',
          githubRepo: 'acme/repo',
        })
      ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])(
    'revokes a GitHub-rejected token even when body cancellation rejects=%s',
    async cancellationRejects => {
      const cancel = vi.fn(() =>
        cancellationRejects ? Promise.reject(new Error('cancellation failed')) : Promise.resolve()
      );
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 401 }))
      );

      await expect(
        makeService().selectUserAuthorization({
          userId: 'user_1',
          githubRepo: 'acme/repo',
        })
      ).resolves.toEqual({ selected: false, reason: 'revoked' });
      expect(database.updates).toHaveLength(1);
      expect(database.updates[0]).toMatchObject({
        revoked_at: expect.any(String),
        revocation_reason: 'github_token_rejected',
      });
      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it('fails closed on oversized authorization metadata before accepting push access', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          full_name: 'acme/repo',
          permissions: { push: true },
          padding: 'x'.repeat(64 * 1024),
        })
      )
    );

    await expect(
      makeService().selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
    expect(database.updates).toEqual([]);
  });

  it('rejects authorization without repository push access', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: false } }))
    );

    await expect(
      makeService().selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
  });

  it('probes the repo through a configured GitHub API base override', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService({
      GITHUB_API_BASE_URL: 'http://127.0.0.1:4790/',
    }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'access-token' });
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:4790/repos/acme/repo');
  });

  it('keeps the real api.github.com probe when no base override is configured', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }));
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.github.com/repos/acme/repo');
  });

  it('keeps a user-token probe direct for an organization enrolled in the egress', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }));
    vi.stubGlobal('fetch', fetchMock);

    await makeService({
      GITHUB_EGRESS_ORIGIN: 'https://egress.example.com',
    }).selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.github.com/repos/acme/repo');
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('egress.example.com');
  });

  it('treats an empty base override as unset and keeps the real api.github.com probe', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }));
    vi.stubGlobal('fetch', fetchMock);

    // `.dev.vars.example` ships `GITHUB_API_BASE_URL=`, so a copied .dev.vars
    // sets the override to the empty string.
    const result = await makeService({ GITHUB_API_BASE_URL: '' }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'access-token' });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.github.com/repos/acme/repo');
  });

  it('rewrites refreshed credentials with the active envelope key', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: 'next-access-token',
            expires_in: 3600,
            refresh_token: 'next-refresh-token',
            refresh_token_expires_in: 7200,
          })
        )
        .mockResolvedValueOnce(
          Response.json({ full_name: 'acme/repo', permissions: { push: true } })
        )
    );

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(JSON.parse(String(database.updates[0].access_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
    expect(JSON.parse(String(database.updates[0].refresh_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
    expect(database.lockExecutions).toBe(1);
  });

  it('reloads the committed refreshed row and reuses its token without decrypting the access token', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.rows = [row];
    database.updatedRow = refreshedRow;
    database.tokenSelects = 0;
    const decryptSpy = vi.spyOn(
      GitHubAppCredentialLifecycle.prototype as unknown as {
        decryptCredential: (authorization: unknown, kind: string) => Promise<string>;
      },
      'decryptCredential'
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
      .mockResolvedValueOnce(
        Response.json({ full_name: 'acme/repo', permissions: { push: true } })
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'refreshed-access' });
    // outer read + two locked refresh reads + pre-commit read + post-refresh reload.
    expect(database.tokenSelects).toBe(5);
    expect(decryptSpy.mock.calls.filter(([, kind]) => kind === 'access')).toHaveLength(0);
    const repoProbe = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/repos/acme/repo')
    );
    expect(repoProbe).toBeDefined();
    expect(new Headers(repoProbe?.[1]?.headers).get('authorization')).toBe(
      ['Bearer', 'refreshed-access'].join(' ')
    );
  });

  it('does not reuse a refreshed token when the reloaded row has a newer credential version', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const newerRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'newer-access',
        refresh: 'newer-refresh',
      }),
      credential_version: 3,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    // outer read, two locked refresh reads, pre-commit read, then a newer row on reload.
    database.selectSequence = [row, row, row, row, newerRow];
    database.updatedRow = refreshedRow;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
      .mockResolvedValueOnce(
        Response.json({ full_name: 'acme/repo', permissions: { push: true } })
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'newer-access' });
    const repoProbe = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/repos/acme/repo')
    );
    expect(new Headers(repoProbe?.[1]?.headers).get('authorization')).toBe(
      ['Bearer', 'newer-access'].join(' ')
    );
  });

  it('does not return a refreshed token when the account becomes suspended during refresh', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.rows = [row];
    database.updatedRow = refreshedRow;
    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      database.accountBlocked = true;
      // The outer query already recorded its availability condition; only this
      // post-refresh check should see the newly suspended account.
      database.accountConditions = [];
      return Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toEqual({ selected: false, reason: 'no_user_authorization' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const names = database.accountConditions.flatMap(condition => conditionColumnNames(condition));
    expect(names).toContain('blocked_at');
    expect(names).toContain('blocked_reason');
  });

  it('classifies wrong-scope envelope material without exposing crypto details', async () => {
    const row = makeRow();
    row.access_token_encrypted = row.refresh_token_encrypted;
    database.rows = [row];

    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toEqual({ selected: false, reason: 'credential_unreadable' });
  });

  it('revokes the current generation when the refresh token is rejected during selection', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'bad_refresh_token' }))
    );

    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toEqual({ selected: false, reason: 'revoked' });
    expect(database.updates).toHaveLength(1);
    expect(database.updates[0]).toMatchObject({
      revoked_at: expect.any(String),
      revocation_reason: 'github_token_rejected',
    });
  });

  it('classifies an unknown envelope key id as unreadable', async () => {
    database.rows = [makeRow(retiredPublicKey, 'retired')];

    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toEqual({ selected: false, reason: 'credential_unreadable' });
  });

  it('rejects a legacy RSA access token when Cloud KMS is bound', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      makeService({ KMS_GCP: kms.binding, STS: sts }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'credential_unreadable' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(kms.calls).toEqual([]);
  });

  it('classifies missing private-key configuration separately', async () => {
    await expect(
      makeService({
        USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: undefined,
      }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'credential_configuration_error' });
  });

  it('classifies a non-RSA private key as configuration error', async () => {
    const ecKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });

    await expect(
      makeService({
        USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: Buffer.from(ecKey).toString('base64'),
      }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'credential_configuration_error' });
  });
});

describe('GitHubUserAuthorizationService disconnect', () => {
  beforeEach(() => {
    database.rows = [makeRow()];
    database.updates = [];
    database.updatedRow = undefined;
    database.deleted = false;
    database.deleteWinsRace = true;
    database.rowAfterDelete = undefined;
    database.updateLosesRace = false;
    database.rowAfterLostUpdate = undefined;
    database.lockExecutions = 0;
    database.depth = 0;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.leaseReleases = 0;
    database.leaseClaims = 0;
    database.leaseDurations = [];
    database.leases.clear();
    database.accountBlocked = false;
    database.accountConditions = [];
    vi.restoreAllMocks();
    clearGitHubRepoPushPermissionCache();
  });

  it('is idempotent when the local authorization is absent', async () => {
    database.rows = [];
    vi.stubGlobal('fetch', vi.fn());

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(database.deleted).toBe(false);
  });

  it('deletes an authorization already marked revoked without calling GitHub', async () => {
    database.rows = [{ ...makeRow(), revoked_at: new Date().toISOString() }];
    vi.stubGlobal('fetch', vi.fn());

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(database.deleted).toBe(true);
  });

  it('queues active grants for retirement when deleting the current authorization', async () => {
    database.rows = [{ ...makeRow(), revoked_at: new Date().toISOString() }];
    database.grantUpdates = [];
    database.grantUpdateConditions = [];
    vi.stubGlobal('fetch', vi.fn());

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(database.deleted).toBe(true);
    expect(database.grantUpdates).toEqual([{ next_retire_attempt_at: expect.anything() }]);
    const condition = new PgDialect().sqlToQuery(database.grantUpdateConditions[0] as never);
    expect(condition.sql).toContain(
      `"user_github_forge_grants"."next_retire_attempt_at" = 'infinity'::timestamptz`
    );
  });

  it('treats remote 404 as revoked and deletes the current credential generation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(database.lockExecutions).toBe(3);
    expect(database.deleted).toBe(true);
  });

  it('keeps a direct disconnect revocation outside Postgres transactions', async () => {
    const depths: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        depths.push(database.depth);
        return new Response(null, { status: 204 });
      })
    );

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(depths).toEqual([0]);
    expect(database.depth).toBe(0);
  });

  it('keeps every disconnect provider request outside Postgres transactions', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
    };
    const depths: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        depths.push(database.depth);
        return String(input).includes('/grant')
          ? new Response(null, { status: 204 })
          : Response.json({
              access_token: 'refreshed-access',
              expires_in: 3600,
              refresh_token: 'refreshed-refresh',
              refresh_token_expires_in: 7200,
            });
      })
    );

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(depths).toEqual([0, 0]);
    expect(database.depth).toBe(0);
  });

  it('holds a disconnect reservation during grant revocation and releases it afterward', async () => {
    const request = vi.fn(async (input: unknown) => {
      if (!String(input).includes('/grant')) throw new Error(`unexpected fetch: ${String(input)}`);
      expect(database.depth).toBe(0);
      expect(database.hasLiveDisconnectLease()).toBe(true);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', request);

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(request).toHaveBeenCalledTimes(1);
    expect(database.leaseClaims).toBe(1);
    expect(database.leaseReleases).toBe(1);
    expect(database.leaseDurations).toEqual([expectedLeaseMs]);
    expect(database.hasLiveDisconnectLease()).toBe(false);
    expect(database.deleted).toBe(true);
  });

  it('holds a reservation on the rotated grant during revocation after a disconnect refresh', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const request = vi.fn(async (input: unknown) => {
      if (!String(input).includes('/grant')) {
        expect(database.hasLiveDisconnectLease()).toBe(false);
        return Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        });
      }
      expect(database.depth).toBe(0);
      expect(database.hasLiveDisconnectLease()).toBe(true);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', request);

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(database.leaseClaims).toBe(2);
    expect(database.leaseReleases).toBe(2);
    expect(database.leaseDurations).toEqual([expectedLeaseMs, expectedLeaseMs]);
    expect(database.hasLiveDisconnectLease()).toBe(false);
    expect(database.deleted).toBe(true);
  });

  it('identifies grant revocation requests with the GitHub user agent', async () => {
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(request).toHaveBeenCalledWith(
      'https://api.github.com/applications/client-id/grant',
      expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': 'Kilo-Git-Token-Service' }),
      })
    );
  });

  it('gives both disconnect provider requests a deadline', async () => {
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(request).toHaveBeenCalledWith(
      'https://api.github.com/applications/client-id/grant',
      expect.objectContaining({ method: 'DELETE', signal: expect.any(AbortSignal) })
    );

    request.mockClear();
    request.mockResolvedValue(
      Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    database.deleted = false;
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(request).toHaveBeenCalledWith(
      'https://github.com/login/oauth/access_token',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('deletes an authorization after its access and refresh tokens expire', async () => {
    database.rows = [
      {
        ...makeRow(),
        access_token_expires_at: new Date(Date.now() - 2000).toISOString(),
        refresh_token_expires_at: new Date(Date.now() - 1000).toISOString(),
      },
    ];
    vi.stubGlobal('fetch', vi.fn());

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(database.deleted).toBe(true);
  });

  it('deletes an expired authorization when GitHub rejects its refresh token', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'bad_refresh_token' }))
    );

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(database.deleted).toBe(true);
  });

  it('persists refreshed credentials before revoking an expired grant', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);

    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ body: JSON.stringify({ access_token: 'refreshed-access' }) })
    );
    expect(database.lockExecutions).toBe(5);
    expect(JSON.parse(String(database.updates[0].access_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
    expect(JSON.parse(String(database.updates[0].refresh_token_encrypted))).toMatchObject({
      scheme,
      keyId: 'active',
    });
    expect(database.deleted).toBe(true);
  });

  it('retains the refreshed credential generation when subsequent revocation fails', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: 'refreshed-access',
            expires_in: 3600,
            refresh_token: 'refreshed-refresh',
            refresh_token_expires_in: 7200,
          })
        )
        .mockResolvedValueOnce(new Response(null, { status: 500 }))
    );

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('GitHub authorization revocation failed');
    expect(database.updates).toHaveLength(1);
    expect(database.rows[0]?.credential_version).toBe(2);
    expect(database.lockExecutions).toBe(4);
    expect(database.deleted).toBe(false);
  });

  it('retains the row when refresh for an expired credential fails', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('could not be revoked');
    expect(database.deleted).toBe(false);
  });

  it('retains an unexpired authorization after its refresh token expires', async () => {
    database.rows = [
      { ...makeRow(), refresh_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 422 }));
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('could not be revoked');
    expect(request).toHaveBeenCalledTimes(1);
    expect(database.deleted).toBe(false);
  });

  it('retains the row when rejected revocation is followed by transient refresh failure', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('could not be revoked');
    expect(request).toHaveBeenCalledTimes(2);
    expect(database.deleted).toBe(false);
  });

  it('rejects a disconnect when a reconnect commits a new generation before its commit read', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    const replacement = {
      ...makeRow(activePublicKey, 'active', {
        access: 'reconnected-access',
        refresh: 'reconnected-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const request = vi.fn(async (input: unknown) => {
      if (String(input).includes('/grant')) return new Response(null, { status: 204 });
      // A reconnect commits version 2 while the refresh request is in flight.
      database.rows = [replacement];
      return Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      });
    });
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe('https://github.com/login/oauth/access_token');
    expect(database.updates).toEqual([]);
    expect(database.deleted).toBe(false);
    expect(database.rows[0]?.credential_version).toBe(2);
  });

  it('rejects a disconnect when a reconnect commits before its conditional update', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    const replacement = {
      ...makeRow(activePublicKey, 'active', {
        access: 'reconnected-access',
        refresh: 'reconnected-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const request = vi.fn(async (input: unknown) => {
      if (String(input).includes('/grant')) return new Response(null, { status: 204 });
      // The commit transaction reads version 1, then a reconnect commits
      // version 2 before the conditional update runs.
      database.updateLosesRace = true;
      database.rowAfterLostUpdate = replacement;
      return Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      });
    });
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(request).toHaveBeenCalledTimes(1);
    expect(database.updates).toHaveLength(1);
    expect(conditionColumnNames(database.updateConditions[0])).toEqual(
      expect.arrayContaining(['credential_version', 'revoked_at'])
    );
    expect(database.deleted).toBe(false);
    expect(database.rows[0]?.credential_version).toBe(2);
  });

  it('reports a conflict when another exchange holds the lease during a disconnect refresh', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.leaseDenied = true;
    const request = vi.fn().mockResolvedValue(
      Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(request).not.toHaveBeenCalled();
    expect(database.updates).toEqual([]);
    expect(database.deleted).toBe(false);
  });

  it('reports a conflict when a live lease blocks the disconnect reservation', async () => {
    database.leaseDenied = true;
    const request = vi.fn();
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(request).not.toHaveBeenCalled();
    expect(database.deleted).toBe(false);
  });

  it('reports a conflict when a live lease blocks the post-refresh reservation', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const request = vi.fn(async (input: unknown) => {
      if (String(input).includes('/grant')) throw new Error('unexpected grant revocation');
      database.leaseDenied = true;
      return Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      });
    });
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(request).toHaveBeenCalledTimes(1);
    expect(database.deleted).toBe(false);
  });

  it('resolves the App secret before claiming the disconnect reservation', async () => {
    const claimsDuringSecretRead: number[] = [];
    let secretRead = false;
    const request = vi.fn(async () => {
      expect(database.leaseClaims).toBe(1);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', request);

    await makeService({
      WORKER_ENV: 'development',
      GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
      GITHUB_APP_CLIENT_SECRET: {
        get: async () => {
          secretRead = true;
          claimsDuringSecretRead.push(database.leaseClaims);
          return 'client-secret';
        },
      },
    }).disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(secretRead).toBe(true);
    expect(claimsDuringSecretRead).toEqual([0]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(database.deleted).toBe(true);
  });

  it('deletes an authorization revoked between validation and the refresh claim', async () => {
    const expired = {
      ...makeRow(),
      access_token_expires_at: new Date(Date.now() - 1000).toISOString(),
    };
    database.rows = [expired];
    const revoked = { ...expired, revoked_at: new Date().toISOString() };
    let mutated = false;
    const request = vi.fn();
    vi.stubGlobal('fetch', request);

    await expect(
      makeService({
        WORKER_ENV: 'development',
        GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
        GITHUB_APP_CLIENT_SECRET: {
          get: async () => {
            if (!mutated) {
              database.rows = [revoked];
              mutated = true;
            }
            return 'client-secret';
          },
        },
      }).disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).resolves.toBeUndefined();

    expect(mutated).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(database.deleted).toBe(true);
  });

  it('re-reads the current credential when the exchange lease changed hands', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.releaseDenied = true;
    const request = vi.fn().mockResolvedValue(
      Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    vi.stubGlobal('fetch', request);

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('could not be revoked');
    expect(database.updates).toEqual([]);
    expect(database.deleted).toBe(false);
  });

  it('honors the GITHUB_OAUTH_BASE_URL env seam for its disconnect token request', async () => {
    database.rows = [
      { ...makeRow(), access_token_expires_at: new Date(Date.now() - 1000).toISOString() },
    ];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);

    await makeService({
      GITHUB_OAUTH_BASE_URL: 'https://github.example.test///',
    }).disconnectUserAuthorization('user_1', {
      authorizationId: database.rows[0] ? 'authorization_1' : null,
      credentialVersion: database.rows[0] ? 1 : null,
    });

    expect(request.mock.calls[0]?.[0]).toBe('https://github.example.test/login/oauth/access_token');
    expect(request).toHaveBeenCalledTimes(2);
    expect(database.deleted).toBe(true);
  });

  it('returns successfully when another delete removes the already revoked row', async () => {
    database.deleteWinsRace = false;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).resolves.toBeUndefined();
  });

  it('retains the row when the conditional delete loses a reconnect race', async () => {
    database.deleteWinsRace = false;
    database.rowAfterDelete = { ...makeRow(), credential_version: 2 };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('changed during disconnect');
  });

  it('retains the row when remote revocation fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: database.rows[0] ? 'authorization_1' : null,
        credentialVersion: database.rows[0] ? 1 : null,
      })
    ).rejects.toThrow('GitHub authorization revocation failed');
    expect(database.deleted).toBe(false);
  });

  it('rejects a disconnect whose stated authorization id is not the stored one', async () => {
    vi.stubGlobal('fetch', vi.fn());

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_2',
        credentialVersion: 1,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(database.deleted).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a null precondition while an authorization is stored', async () => {
    vi.stubGlobal('fetch', vi.fn());

    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: null,
        credentialVersion: null,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(database.deleted).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('GitHubUserAuthorizationService.getUserAccessToken', () => {
  beforeEach(() => {
    database.rows = [makeRow()];
    database.grantRows = [];
    database.forgeGrantSelects = 0;
    database.tokenSelects = 0;
    database.updates = [];
    database.updateConditions = [];
    database.updatedRow = undefined;
    database.deleted = false;
    database.deleteWinsRace = true;
    database.rowAfterDelete = undefined;
    database.updateLosesRace = false;
    database.rowAfterLostUpdate = undefined;
    database.lockExecutions = 0;
    database.depth = 0;
    database.selectSequence = undefined;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.leaseClaims = 0;
    database.leaseReleases = 0;
    database.leaseDurations = [];
    database.leases.clear();
    database.accountBlocked = false;
    database.accountConditions = [];
    vi.restoreAllMocks();
    clearGitHubRepoPushPermissionCache();
  });

  it('accepts a concurrent refresh winner instead of failing when the generation moved under the lock', async () => {
    // A rotate arrives with the stale pair (v1). Between the outer read and
    // acquiring the lock, another request already rotated the grant to v2
    // (healthy). The post-lock version mismatch must resolve to the current
    // healthy credential, not a 503.
    const rowV1 = makeRow();
    const rowV2 = { ...makeRow(), credential_version: 2 };
    // reads: outer getUserAccessToken read (v1), post-lock re-read (v2),
    // final reload (v2).
    database.selectSequence = [rowV1, rowV2, rowV2];
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'authorization_1',
      staleCredentialVersion: 1,
    });

    expect(result).toMatchObject({
      connected: true,
      token: 'access-token',
      authorizationId: 'authorization_1',
      credentialVersion: 2,
    });
    // No OAuth refresh happened (the winner already did it) and nothing was revoked.
    expect(fetch).not.toHaveBeenCalled();
    expect(database.updates).toHaveLength(0);
  });

  it('skips re-decrypting the refreshed access token when the reloaded row matches the committed generation', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.updatedRow = refreshedRow;
    const decryptSpy = vi.spyOn(
      GitHubAppCredentialLifecycle.prototype as unknown as {
        decryptCredential: (authorization: unknown, kind: string) => Promise<string>;
      },
      'decryptCredential'
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
    );

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toMatchObject({
      connected: true,
      token: 'refreshed-access',
      credentialVersion: 2,
    });
    // outer read + two locked refresh reads + pre-commit read + post-refresh reload.
    expect(database.tokenSelects).toBe(5);
    expect(decryptSpy.mock.calls.filter(([, kind]) => kind === 'access')).toHaveLength(0);
  });

  it('does not release a token to a suspended account (STS)', async () => {
    database.accountBlocked = true;
    vi.stubGlobal('fetch', vi.fn());
    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });
    expect(result).toEqual({ connected: false, reason: 'not_connected' });
    const names = database.accountConditions.flatMap(condition => conditionColumnNames(condition));
    expect(names).toContain('blocked_at');
    expect(names).toContain('blocked_reason');
  });

  it('does not release a token to a suspended account (UTS grant-bound)', async () => {
    database.accountBlocked = true;
    vi.stubGlobal('fetch', vi.fn());
    const result = await makeService().getUserAccessToken(
      'user_1',
      { op: 'fetch' },
      { grantId: 'grant_1' }
    );
    expect(result).toBe('grant_not_bound');
  });

  it('returns not_connected when no authorization row exists', async () => {
    database.rows = [];
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toEqual({ connected: false, reason: 'not_connected' });
    expect(fetch).not.toHaveBeenCalled();
    expect(database.updates).toHaveLength(0);
  });

  it('refuses the STS release when the live generation carries a grant row', async () => {
    vi.stubGlobal('fetch', vi.fn());
    database.rows = [{ ...makeRow(), connection_generation: 'generation_1' }];
    database.grantRows = [
      {
        grant_id: 'grant_1',
        authorization_id: 'authorization_1',
        connection_generation: 'generation_1',
      },
    ];

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toBe('grant_not_bound');
    expect(fetch).not.toHaveBeenCalled();
    expect(database.updates).toHaveLength(0);
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('releases the STS token when the live generation has no grant row', async () => {
    vi.stubGlobal('fetch', vi.fn());
    database.rows = [{ ...makeRow(), connection_generation: 'generation_1' }];

    await expect(
      makeService().getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({ connected: true, token: 'access-token' });
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('releases the STS token when connection generation is null', async () => {
    vi.stubGlobal('fetch', vi.fn());
    database.rows = [makeRow()];
    database.grantRows = [
      {
        grant_id: 'grant_1',
        authorization_id: 'authorization_1',
        connection_generation: 'generation_1',
      },
    ];

    await expect(
      makeService().getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({ connected: true, token: 'access-token' });
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('releases the STS token for a retired grant bound to another generation', async () => {
    vi.stubGlobal('fetch', vi.fn());
    database.rows = [{ ...makeRow(), connection_generation: 'generation_2' }];
    database.grantRows = [
      {
        grant_id: 'grant_1',
        authorization_id: 'authorization_1',
        connection_generation: 'generation_1',
      },
    ];

    await expect(
      makeService().getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({ connected: true, token: 'access-token' });
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('refuses a live bound grant before checking revocation', async () => {
    vi.stubGlobal('fetch', vi.fn());
    database.rows = [
      {
        ...makeRow(),
        connection_generation: 'generation_1',
        revoked_at: new Date().toISOString(),
      },
    ];
    database.grantRows = [
      {
        grant_id: 'grant_1',
        authorization_id: 'authorization_1',
        connection_generation: 'generation_1',
      },
    ];

    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).resolves.toBe(
      'grant_not_bound'
    );
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('refuses the STS release when a reconnect binds a grant during the refresh', async () => {
    const row = { ...makeRow(), connection_generation: 'generation_refresh' };
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      connection_generation: 'generation_refresh',
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.updatedRow = refreshedRow;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // A reconnect commits while the provider exchange is in flight.
        database.grantRows = [
          {
            grant_id: 'grant_during_refresh',
            authorization_id: 'authorization_1',
            connection_generation: 'generation_refresh',
          },
        ];
        return Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        });
      })
    );

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toBe('grant_not_bound');
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('invalidates the cache and returns not_connected for a revoked post-refresh row before grant binding', async () => {
    const repoPushPermissionCache = createGitHubRepoPushPermissionCache();
    repoPushPermissionCache.set('revoked-probe', 'authorization_1');
    const row = { ...makeRow(), connection_generation: 'generation_refresh' };
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      connection_generation: 'generation_refresh',
      credential_version: 2,
      revoked_at: new Date().toISOString(),
    };
    database.selectSequence = [row, row, row, row];
    database.updatedRow = refreshedRow;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // A reconnect binds a grant while the provider exchange is in flight.
        database.grantRows = [
          {
            grant_id: 'grant_1',
            authorization_id: 'authorization_1',
            connection_generation: 'generation_refresh',
          },
        ];
        return Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        });
      })
    );

    await expect(
      makeService({}, { repoPushPermissionCache }).getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toEqual({ connected: false, reason: 'not_connected' });
    expect(repoPushPermissionCache.get('revoked-probe')).toBe(false);
    expect(database.forgeGrantSelects).toBe(0);
  });

  it('returns revoked when the existing row is already revoked', async () => {
    database.rows = [{ ...makeRow(), revoked_at: new Date().toISOString() }];
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toEqual({ connected: false, reason: 'revoked' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns the current credential for fetch without refreshing when outside the buffer', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toMatchObject({
      connected: true,
      token: 'access-token',
      githubLogin: 'octocat',
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(database.lockExecutions).toBe(0);
  });

  it('does not refresh a credential that expires just beyond the five-minute safety margin', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() + 6 * 60 * 1000).toISOString();
    database.rows = [row];
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result).toMatchObject({
      connected: true,
      token: 'access-token',
      credentialVersion: 1,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(database.lockExecutions).toBe(0);
  });

  it('refreshes the credential when fetch finds the access token inside the expiry buffer', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.updatedRow = refreshedRow;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
    );

    const result = await makeService().getUserAccessToken('user_1', { op: 'fetch' });

    expect(result.connected).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      'https://github.com/login/oauth/access_token',
      expect.objectContaining({ method: 'POST' })
    );
    expect(database.lockExecutions).toBe(1);
  });

  it('resolves the STS client secret before opening the refresh transaction', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const sts = testSts({ GITHUB_APP_CLIENT_SECRET: 'client-secret' });
    const reads: Array<{ depth: number; leaseClaims: number }> = [];
    const trackedSts = {
      ...sts,
      getBundle: async (...args: Parameters<typeof sts.getBundle>) => {
        reads.push({ depth: database.depth, leaseClaims: database.leaseClaims });
        return sts.getBundle(...args);
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        })
      )
    );

    await expect(
      makeService({ STS: trackedSts }).getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({ connected: true, token: 'refreshed-access' });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(read => read.depth === 0)).toBe(true);
    expect(reads.every(read => read.leaseClaims === 0)).toBe(true);
    expect(database.leaseClaims).toBe(1);
  });

  it('preserves revoked outcomes without claiming a lease when GitHub app credentials are missing', async () => {
    const row = {
      ...makeRow(),
      access_token_expires_at: new Date(Date.now() - 1000).toISOString(),
      revoked_at: new Date().toISOString(),
    };
    database.rows = [row];
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      makeService({ GITHUB_APP_CLIENT_ID: undefined }).getUserAccessToken('user_1', {
        op: 'fetch',
      })
    ).resolves.toEqual({ connected: false, reason: 'revoked' });
    expect(database.leaseClaims).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('persists a refreshed authorization after a single bounded token request', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    const depths: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        depths.push(database.depth);
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return Response.json({
          access_token: 'refreshed-access',
          expires_in: 3600,
          refresh_token: 'refreshed-refresh',
          refresh_token_expires_in: 7200,
        });
      })
    );

    await expect(
      makeService().getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({ connected: true, token: 'refreshed-access' });
    expect(depths).toEqual([0]);
    expect(database.depth).toBe(0);
  });

  it('classifies an unanswered token request as temporary unavailability', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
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

    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).rejects.toThrow(
      'temporarily_unavailable'
    );
    expect(database.updates.filter(update => 'credential_version' in update)).toEqual([]);
  });

  it('strips multiple trailing slashes from the configured OAuth base URL', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.updatedRow = refreshedRow;
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await makeService({ GITHUB_OAUTH_BASE_URL: 'https://github.test///' }).getUserAccessToken(
      'user_1',
      { op: 'fetch' }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://github.test/login/oauth/access_token',
      expect.anything()
    );
  });

  it('honors the GITHUB_OAUTH_BASE_URL env seam for the refresh request', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.updatedRow = refreshedRow;
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await makeService({ GITHUB_OAUTH_BASE_URL: 'https://github.test/' }).getUserAccessToken(
      'user_1',
      { op: 'fetch' }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://github.test/login/oauth/access_token',
      expect.anything()
    );
  });

  it('refreshes with force when rotate matches the current authorization and version', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    database.rows = [row];
    const refreshedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'refreshed-access',
        refresh: 'refreshed-refresh',
      }),
      credential_version: 2,
      access_token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
    };
    database.updatedRow = refreshedRow;
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        access_token: 'refreshed-access',
        expires_in: 3600,
        refresh_token: 'refreshed-refresh',
        refresh_token_expires_in: 7200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'authorization_1',
      staleCredentialVersion: 1,
    });

    expect(result.connected).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(database.lockExecutions).toBe(1);
  });

  it('returns the current credential without refreshing when rotate carries a stale id', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'old_authorization',
      staleCredentialVersion: 1,
    });

    expect(result.connected).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.lockExecutions).toBe(0);
  });

  it('returns the current credential without refreshing when rotate carries a stale credential version', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'authorization_1',
      staleCredentialVersion: 99,
    });

    expect(result.connected).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not touch a fresh credential after a disconnect-then-reconnect rotates the id back to version 1', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const newRow = {
      ...makeRow(),
      id: 'authorization_2',
      credential_version: 1,
    };
    database.rows = [newRow];

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'authorization_1',
      staleCredentialVersion: 7,
    });

    expect(result).toMatchObject({
      connected: true,
      authorizationId: 'authorization_2',
      credentialVersion: 1,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.lockExecutions).toBe(0);
  });

  it('revokes the matching generation when reportRejected receives the current id and version', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'reportRejected',
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(result).toEqual({ connected: false, reason: 'revoked' });
    expect(database.updates).toHaveLength(1);
    expect(database.updates[0]).toMatchObject({
      revocation_reason: 'github_token_rejected',
    });
    expect(typeof database.updates[0].revoked_at).toBe('string');
  });

  it('queues active grants for retirement when revoking the current generation', async () => {
    database.grantUpdates = [];
    database.grantUpdateConditions = [];
    database.updatedRow = { ...makeRow(), revoked_at: new Date().toISOString() };
    vi.stubGlobal('fetch', vi.fn());

    await makeService().getUserAccessToken('user_1', {
      op: 'reportRejected',
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(database.grantUpdates).toEqual([{ next_retire_attempt_at: expect.anything() }]);
    const condition = new PgDialect().sqlToQuery(database.grantUpdateConditions[0] as never);
    expect(condition.sql).toContain(
      `"user_github_forge_grants"."next_retire_attempt_at" = 'infinity'::timestamptz`
    );
  });

  it('does not queue grant retirement when revocation loses to a concurrent reconnect', async () => {
    const replacement = { ...makeRow(), credential_version: 2 };
    database.grantUpdates = [];
    database.grantUpdateConditions = [];
    database.updateLosesRace = true;
    database.rowAfterLostUpdate = replacement;
    vi.stubGlobal('fetch', vi.fn());

    await makeService().getUserAccessToken('user_1', {
      op: 'reportRejected',
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(database.updates).toHaveLength(1);
    expect(database.grantUpdates).toEqual([]);
    expect(database.grantUpdateConditions).toEqual([]);
    expect(database.rows[0]).toEqual(replacement);
  });

  it('does not queue grant retirement when revocation loses to a concurrent revocation', async () => {
    const replacement = { ...makeRow(), revoked_at: new Date().toISOString() };
    database.grantUpdates = [];
    database.grantUpdateConditions = [];
    database.updateLosesRace = true;
    database.rowAfterLostUpdate = replacement;
    vi.stubGlobal('fetch', vi.fn());

    await makeService().getUserAccessToken('user_1', {
      op: 'reportRejected',
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(database.updates).toHaveLength(1);
    expect(database.grantUpdates).toEqual([]);
    expect(database.grantUpdateConditions).toEqual([]);
    expect(database.rows[0]).toEqual(replacement);
  });

  it('returns the current credential when reportRejected carries a stale id or version', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'reportRejected',
      authorizationId: 'old_authorization',
      credentialVersion: 1,
    });

    expect(result.connected).toBe(true);
    expect(database.updates).toHaveLength(0);
  });

  it('revokes on terminal_rejection when the refresh grant is rejected by GitHub', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    database.rows = [row];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'bad_refresh_token' }))
    );

    const result = await makeService().getUserAccessToken('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'authorization_1',
      staleCredentialVersion: 1,
    });

    expect(result).toEqual({ connected: false, reason: 'revoked' });
    expect(database.updates).toHaveLength(1);
    expect(database.updates[0]).toMatchObject({ revocation_reason: 'github_token_rejected' });
  });

  it('does not revoke when the refresh attempt fails transiently', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).rejects.toThrow(
      'temporarily_unavailable'
    );
    expect(database.updates).toHaveLength(0);
  });

  it('takes the lease only after re-reading the row it will exchange', async () => {
    // The claim can wait behind a holder that commits before releasing, so the
    // attempt re-reads the row after it holds the lease and answers from
    // storage when the generation already moved.
    const rowV1 = makeRow();
    rowV1.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    const rowV2 = { ...makeRow(), credential_version: 2 };
    // reads: outer getUserAccessToken read (v1), refresh decision (v1), re-read
    // under the lease (v2), final reload after the refresh (v2).
    database.selectSequence = [rowV1, rowV1, rowV2, rowV2];
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      makeService().getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({ connected: true, token: 'access-token', credentialVersion: 2 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.updates).toEqual([]);
    expect(database.leaseDurations).toEqual([expectedLeaseMs]);
  });

  it('does not exchange the refresh token while another attempt holds the exchange lease', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    database.leaseDenied = true;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).rejects.toThrow(
      'temporarily_unavailable'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(database.updates).toEqual([]);
  });

  it('does not revoke when another attempt took over the exchange lease', async () => {
    const row = makeRow();
    row.access_token_expires_at = new Date(Date.now() - 1000).toISOString();
    database.rows = [row];
    database.releaseDenied = true;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'bad_refresh_token' }))
    );

    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).rejects.toThrow(
      'temporarily_unavailable'
    );
    expect(database.updates).toEqual([]);
  });
});

describe('provided credential lifecycle', () => {
  beforeEach(() => {
    database.rows = [
      {
        ...makeRow(),
        credential_source: 'provided_token',
        access_token_expires_at: null,
        refresh_token_encrypted: null,
        refresh_token_expires_at: null,
      },
    ];
    database.updates = [];
    database.updatedRow = undefined;
    database.deleted = false;
    database.deleteWinsRace = true;
    database.selectSequence = undefined;
    database.leases.clear();
    database.accountBlocked = false;
    database.accountConditions = [];
    vi.restoreAllMocks();
    clearGitHubRepoPushPermissionCache();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }))
    );
  });

  it('returns unknown expiry and no refresh support without a provider request', async () => {
    await expect(
      makeService().getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toMatchObject({
      connected: true,
      token: 'access-token',
      expiresAtEpochMs: null,
      credentialSource: 'provided_token',
      refreshSupported: false,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([null, 60_000])(
    'uses the common repository decision without App refresh headroom: %s',
    async expiresIn => {
      database.rows[0].access_token_expires_at =
        expiresIn === null ? null : new Date(Date.now() + expiresIn).toISOString();
      await expect(
        makeService().selectUserAuthorization({
          userId: 'user_1',
          githubRepo: 'acme/repo',
        })
      ).resolves.toMatchObject({ selected: true, token: 'access-token' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/acme/repo',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer access-token' }),
        })
      );
    }
  );

  it('makes a known expired credential unavailable without trying refresh', async () => {
    database.rows[0].access_token_expires_at = new Date(Date.now() - 1).toISOString();
    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).resolves.toEqual({
      connected: false,
      reason: 'revoked',
    });
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toEqual({ selected: false, reason: 'revoked' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([403, 404, 429, 500])(
    'does not reject the identity for repository HTTP %s',
    async status => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }));
      await expect(
        makeService().selectUserAuthorization({
          userId: 'user_1',
          githubRepo: 'acme/repo',
        })
      ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
      expect(database.updates).toEqual([]);
    }
  );

  it('rejects only a matching generation on a definitive 401 without refreshing', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toEqual({ selected: false, reason: 'revoked' });
    expect(database.updates).toEqual([
      expect.objectContaining({ revocation_reason: 'github_token_rejected' }),
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a matching rotate request from an older reader without App refresh', async () => {
    await expect(
      makeService().getUserAccessToken('user_1', {
        op: 'rotate',
        staleAuthorizationId: 'authorization_1',
        staleCredentialVersion: 1,
      })
    ).resolves.toEqual({ connected: false, reason: 'revoked' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not reject a replacement when an older request reports 401', async () => {
    database.rows[0].credential_version = 2;
    await expect(
      makeService().getUserAccessToken('user_1', {
        op: 'reportRejected',
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).resolves.toMatchObject({ connected: true, credentialVersion: 2 });
    expect(database.updates).toEqual([]);
  });

  it('disconnects a provided credential without any provider grant request', async () => {
    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });
    expect(database.deleted).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a stale disconnect before deletion or provider revocation', async () => {
    database.rows[0].credential_version = 2;
    await expect(
      makeService().disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).rejects.toThrow('github_identity_conflict');
    expect(database.deleted).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('GitHubUserAuthorizationService KMS refresh writer', () => {
  const TOKEN_URL = 'https://github.com/login/oauth/access_token';

  beforeEach(() => {
    database.rows = [];
    database.updates = [];
    database.updatedRow = undefined;
    database.deleted = false;
    database.deleteWinsRace = true;
    database.rowAfterDelete = undefined;
    database.updateLosesRace = false;
    database.rowAfterLostUpdate = undefined;
    database.selectSequence = undefined;
    database.lockExecutions = 0;
    database.depth = 0;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.leaseReleases = 0;
    database.leaseClaims = 0;
    database.leases.clear();
    database.accountBlocked = false;
    database.accountConditions = [];
    vi.restoreAllMocks();
    clearGitHubRepoPushPermissionCache();
    clearGitHubKmsDekCache();
  });

  function providerFetch() {
    return vi.fn(async (input: unknown) =>
      String(input) === TOKEN_URL
        ? Response.json({
            access_token: 'next-access-token',
            expires_in: 3600,
            refresh_token: 'next-refresh-token',
            refresh_token_expires_in: 7200,
          })
        : Response.json({ full_name: 'acme/repo', permissions: { push: true } })
    );
  }

  const tokenRequests = (fetchMock: ReturnType<typeof providerFetch>) =>
    fetchMock.mock.calls.filter(([input]) => String(input) === TOKEN_URL);

  it('reuses an unwrapped KMS DEK across per-request services for an unchanged row', async () => {
    const kms = fakeKmsBinding();
    database.rows = [
      {
        ...makeRow(),
        access_token_encrypted: await kms.seal('access-payload', aad('access')),
        refresh_token_encrypted: await kms.seal('refresh-payload', aad('refresh')),
      },
    ];
    const fetchMock = providerFetch();
    vi.stubGlobal('fetch', fetchMock);
    const env = { KMS_GCP: kms.binding };

    await expect(
      makeService(env).selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toMatchObject({ selected: true, token: 'access-payload' });
    await expect(
      makeService(env).selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toMatchObject({ selected: true, token: 'access-payload' });

    expect(kms.calls.filter(call => call.url.endsWith(':decrypt'))).toHaveLength(1);
  });

  it.each([403, 503])(
    'never claims the lease or spends the refresh token when the Cloud KMS pre-wrap fails with %s',
    async status => {
      const kms = fakeKmsBinding();
      database.rows = [await kmsSealedRow(kms)];
      kms.failWith(status, 'encrypt');
      const fetchMock = providerFetch();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        makeService({ KMS_GCP: kms.binding }).selectUserAuthorization({
          userId: 'user_1',
          githubRepo: 'acme/repo',
        })
      ).resolves.toEqual({ selected: false, reason: 'refresh_failed' });
      expect(tokenRequests(fetchMock)).toEqual([]);
      // The pre-wrap runs before the lease, so a failure never claims one.
      expect(database.leaseClaims).toBe(0);
      expect(database.leaseReleases).toBe(0);
      expect(database.updates).toEqual([]);
    }
  );

  it('wraps both DEKs before the exchange and seals the refresh with no KMS call under the lock', async () => {
    const kms = fakeKmsBinding();
    database.rows = [await kmsSealedRow(kms)];
    const { binding, counts } = countingBinding(kms);
    const callsBefore = kms.calls.length;
    let kmsCallsAtExchange = -1;
    const base = providerFetch();
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input) === TOKEN_URL) kmsCallsAtExchange = kms.calls.length - callsBefore;
      return base(input);
    });
    vi.stubGlobal('fetch', fetchMock);

    await makeService({ KMS_GCP: binding }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(kmsCallsAtExchange).toBe(3);
    expect(counts.inTransaction).toBe(0);
    expect(JSON.parse(String(database.updates[0].access_token_encrypted))).toMatchObject({
      scheme: 'gcp-kms-aes-256-gcm',
    });
    expect(JSON.parse(String(database.updates[0].refresh_token_encrypted))).toMatchObject({
      scheme: 'gcp-kms-aes-256-gcm',
    });
  });

  it('wraps the disconnect refresh before its transaction and makes no KMS call inside it', async () => {
    const kms = fakeKmsBinding();
    const row = await kmsSealedRow(kms);
    database.rows = [row];
    database.updatedRow = { ...row, credential_version: 2 };
    const { binding, counts } = countingBinding(kms);
    const callsBefore = kms.calls.length;
    let kmsCallsAtExchange = -1;
    const base = providerFetch();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        if (String(input) === TOKEN_URL) kmsCallsAtExchange = kms.calls.length - callsBefore;
        return String(input).includes('/grant') ? new Response(null, { status: 204 }) : base(input);
      })
    );
    await makeService({ KMS_GCP: binding }).disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    expect(kmsCallsAtExchange).toBe(4);
    expect(counts.inTransaction).toBe(0);
    expect(JSON.parse(String(database.updates[0].access_token_encrypted))).toMatchObject({
      scheme: 'gcp-kms-aes-256-gcm',
    });
  });

  /** An expired grant whose access and refresh tokens are both stored as KMS envelopes. */
  async function kmsSealedRow(kms: { seal(plaintext: string, aad: string): Promise<string> }) {
    return {
      ...makeRow(),
      access_token_encrypted: await kms.seal('kms-access-token', aad('access')),
      refresh_token_encrypted: await kms.seal('kms-refresh-token', aad('refresh')),
      access_token_expires_at: new Date(Date.now() - 1000).toISOString(),
    };
  }

  /** Forwards to the fake Cloud KMS and counts every call made inside a transaction. */
  function countingBinding(kms: { binding: { fetch: typeof fetch } }) {
    const counts = { inTransaction: 0 };
    const binding = {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        if (database.depth > 0) counts.inTransaction += 1;
        return kms.binding.fetch(input, init);
      },
    };
    return { binding, counts };
  }

  it('refreshes a KMS-stored grant with every KMS call before the lease and none in a transaction', async () => {
    const kms = fakeKmsBinding();
    database.rows = [await kmsSealedRow(kms)];
    const { binding, counts } = countingBinding(kms);
    const callsBefore = kms.calls.length;
    let kmsCallsAtExchange = -1;
    let exchangedRefreshToken: unknown;
    const base = providerFetch();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        if (String(input) === TOKEN_URL) {
          kmsCallsAtExchange = kms.calls.length - callsBefore;
          // The test's own request body, built by `requestAuthorizationRefresh`.
          const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
            refresh_token: string;
          };
          exchangedRefreshToken = body.refresh_token;
        }
        return base(input);
      })
    );

    await makeService({ KMS_GCP: binding }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(exchangedRefreshToken).toBe('kms-refresh-token');
    // Two wraps and one unwrap of the stored refresh token, all before the lease.
    expect(kmsCallsAtExchange).toBe(3);
    expect(counts.inTransaction).toBe(0);
  });

  it('disconnects a KMS-stored grant with every KMS call before its transactions', async () => {
    const kms = fakeKmsBinding();
    const row = await kmsSealedRow(kms);
    database.rows = [row];
    database.updatedRow = { ...row, credential_version: 2 };
    const { binding, counts } = countingBinding(kms);
    const callsBefore = kms.calls.length;
    const revokedTokens: unknown[] = [];
    const base = providerFetch();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        if (!String(input).includes('/grant')) return base(input);
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
          access_token: string;
        };
        revokedTokens.push(body.access_token);
        return new Response(null, { status: 204 });
      })
    );

    await makeService({ KMS_GCP: binding }).disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });

    // Two wraps and two unwraps (access and refresh), all before the first transaction;
    // the revocation uses the access token the refresh returned.
    expect(kms.calls.length - callsBefore).toBe(4);
    expect(counts.inTransaction).toBe(0);
    expect(revokedTokens).toEqual(['next-access-token']);
    expect(database.deleted).toBe(true);
  });

  it('fails a disconnect as retryable before GitHub rotates the grant when Cloud KMS is down', async () => {
    const kms = fakeKmsBinding();
    database.rows = [await kmsSealedRow(kms)];
    kms.failWith(503);
    const fetchMock = providerFetch();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      makeService({ KMS_GCP: kms.binding }).disconnectUserAuthorization('user_1', {
        authorizationId: 'authorization_1',
        credentialVersion: 1,
      })
    ).rejects.toMatchObject({ name: 'GitHubCredentialTemporaryError' });
    expect(tokenRequests(fetchMock)).toEqual([]);
    expect(database.leaseClaims).toBe(0);
    expect(database.updates).toEqual([]);
    expect(database.deleted).toBe(false);
  });
});

describe('GitHubUserAuthorizationService repository push-permission cache', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearGitHubRepoPushPermissionCache();
    database.rows = [makeRow()];
    database.grantRows = [];
    database.forgeGrantSelects = 0;
    database.updates = [];
    database.updateConditions = [];
    database.updatedRow = undefined;
    database.deleted = false;
    database.deleteWinsRace = true;
    database.rowAfterDelete = undefined;
    database.updateLosesRace = false;
    database.rowAfterLostUpdate = undefined;
    database.lockExecutions = 0;
    database.depth = 0;
    database.selectSequence = undefined;
    database.leaseDenied = false;
    database.releaseDenied = false;
    database.leaseReleases = 0;
    database.leaseClaims = 0;
    database.leases.clear();
    database.accountBlocked = false;
    database.accountConditions = [];
  });

  function pushAccessFetch() {
    return vi.fn(async () =>
      Response.json({ full_name: 'acme/repo', permissions: { push: true } })
    );
  }

  it('reuses a verified push permission across service instances while still updating use metadata', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    const first = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    const second = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(first).toMatchObject({ selected: true, token: 'access-token' });
    expect(second).toMatchObject({ selected: true, token: 'access-token' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(database.updates).toHaveLength(2);
    expect(database.updates[1]).toMatchObject({ last_used_at: expect.any(String) });
    expect(database.updateConditions).toHaveLength(2);
    expect(conditionColumnNames(database.updateConditions[1])).toEqual(
      expect.arrayContaining(['id', 'last_used_at'])
    );
  });

  it('skips the last_used_at update while authorization usage is fresh', async () => {
    database.rows = [{ ...makeRow(), last_used_at: new Date(Date.now() - 60_000).toISOString() }];
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }))
    );

    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(result).toMatchObject({ selected: true, token: 'access-token' });
    expect(database.updates).toHaveLength(0);
    expect(database.updateConditions).toEqual([]);
  });

  it('updates stale last_used_at metadata', async () => {
    database.rows = [
      { ...makeRow(), last_used_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() },
    ];
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(Response.json({ full_name: 'acme/repo', permissions: { push: true } }))
    );

    const startedAt = Date.now();
    const result = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    const finishedAt = Date.now();

    expect(result).toMatchObject({ selected: true, token: 'access-token' });
    expect(database.updates).toHaveLength(1);
    expect(database.updates[0]).toMatchObject({ last_used_at: expect.any(String) });
    expect(database.updateConditions).toHaveLength(1);
    const condition = database.updateConditions[0];
    expect(conditionColumnNames(condition)).toEqual(expect.arrayContaining(['id', 'last_used_at']));
    const values = conditionValues(condition);
    expect(values).toContain('authorization_1');
    const staleCutoff = values.find(
      value =>
        typeof value === 'string' &&
        value !== 'authorization_1' &&
        Number.isFinite(Date.parse(value))
    );
    expect(staleCutoff).toEqual(expect.any(String));
    expect(Date.parse(staleCutoff as string)).toBeGreaterThanOrEqual(
      startedAt - LAST_USED_AT_FRESHNESS_MS
    );
    expect(Date.parse(staleCutoff as string)).toBeLessThanOrEqual(
      finishedAt - LAST_USED_AT_FRESHNESS_MS
    );
  });

  it('normalizes owner/repo case in the cache key', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'ACME/Repo' })
    ).resolves.toMatchObject({ selected: true, token: 'access-token' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isolates entries across credential version, connection generation, and base URL changes', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].credential_version = 2;
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].connection_generation = 'generation_2';
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    await makeService({ GITHUB_API_BASE_URL: 'https://github.example' }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('isolates entries across authorization id, GitHub user id, and credential source', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].id = 'authorization_2';
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].github_user_id = '43';
    database.rows[0].access_token_encrypted = encryptKeyedEnvelope(
      'access-token',
      scheme,
      { keyId: 'active', publicKeyPem: activePublicKey },
      'github-user-authorization:v1:user_1:standard:43:access'
    );
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].credential_source = 'provided_token';
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('never caches negative, failed, or malformed probes', async () => {
    const malformedProbes: Array<() => Response> = [
      () =>
        new Response('not-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      () =>
        Response.json({
          full_name: 'acme/repo',
          permissions: { push: true },
          padding: 'x'.repeat(70 * 1024),
        }),
      () => Response.json({ full_name: 'acme/repo', permissions: {} }),
      () => Response.json({ full_name: 'other/repo', permissions: { push: true } }),
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ full_name: 'acme/repo', permissions: { push: false } })
      )
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error('network down'));
    for (const probe of malformedProbes) {
      fetchMock.mockResolvedValueOnce(probe()).mockResolvedValueOnce(probe());
    }
    fetchMock
      .mockResolvedValueOnce(Response.json({ full_name: 'acme/repo', permissions: { push: true } }))
      .mockResolvedValueOnce(
        Response.json({ full_name: 'acme/repo', permissions: { push: true } })
      );
    vi.stubGlobal('fetch', fetchMock);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
      ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
    }
    for (let probe = 0; probe < malformedProbes.length; probe += 1) {
      for (let repeat = 0; repeat < 2; repeat += 1) {
        await expect(
          makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
        ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
      }
    }
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toMatchObject({ selected: true, token: 'access-token' });
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toMatchObject({ selected: true, token: 'access-token' });
    expect(fetchMock).toHaveBeenCalledTimes(3 + malformedProbes.length * 2 + 1);
  });

  it('lets a custom cache TTL expire entries before reusing them', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);
    const repoPushPermissionCache = createGitHubRepoPushPermissionCache({ ttlMs: 0 });

    await makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    await makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds the default cache to 1,000 entries with a 60-second TTL', () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const cache = createGitHubRepoPushPermissionCache();

      for (let index = 0; index < 1_000; index += 1) {
        cache.set(`key:${index}`, 'authorization_1');
      }
      cache.set('key:1000', 'authorization_1');
      expect(cache.get('key:0')).toBe(false);
      expect(cache.get('key:1')).toBe(true);
      expect(cache.get('key:1000')).toBe(true);

      now = 1_000 + 59_999;
      expect(cache.get('key:1000')).toBe(true);
      now = 1_000 + 60_000;
      expect(cache.get('key:1000')).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('uses insertion-based TTL and LRU eviction in the cache implementation', () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const ttlCache = createGitHubRepoPushPermissionCache({ ttlMs: 100 });
      ttlCache.set('key', 'authorization_1');
      now = 1_050;
      expect(ttlCache.get('key')).toBe(true);
      now = 1_100;
      expect(ttlCache.get('key')).toBe(false);

      const lruCache = createGitHubRepoPushPermissionCache({ maxEntries: 2, ttlMs: 1_000 });
      lruCache.set('a', 'authorization_1');
      lruCache.set('b', 'authorization_1');
      expect(lruCache.get('a')).toBe(true);
      lruCache.set('c', 'authorization_1');
      expect(lruCache.get('a')).toBe(true);
      expect(lruCache.get('b')).toBe(false);
      expect(lruCache.get('c')).toBe(true);

      const clampedCache = createGitHubRepoPushPermissionCache({ maxEntries: 0, ttlMs: 1_000 });
      clampedCache.set('key', 'authorization_1');
      expect(clampedCache.get('key')).toBe(true);

      const scopedCache = createGitHubRepoPushPermissionCache({ ttlMs: 1_000 });
      scopedCache.set('a', 'authorization_1');
      scopedCache.set('b', 'authorization_2');
      scopedCache.invalidateAuthorization('authorization_1');
      expect(scopedCache.get('a')).toBe(false);
      expect(scopedCache.get('b')).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns validated probed repository metadata and reuses it from cache', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: 101,
        node_id: 'R_repo',
        full_name: 'acme/repo',
        permissions: { push: true },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    const second = await makeService().selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });

    expect(first).toMatchObject({
      selected: true,
      repository: { id: 101, nodeId: 'R_repo' },
    });
    expect(second).toMatchObject({
      selected: true,
      repository: { id: 101, nodeId: 'R_repo' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed probed repository metadata without caching it', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          id: '101',
          node_id: 'R_repo',
          full_name: 'acme/repo',
          permissions: { push: true },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          id: 101,
          node_id: '',
          full_name: 'acme/repo',
          permissions: { push: true },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          id: 101,
          node_id: 'R_repo',
          full_name: 'acme/repo',
          permissions: { push: true },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
      ).resolves.toEqual({ selected: false, reason: 'insufficient_user_access' });
    }
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toMatchObject({
      selected: true,
      repository: { id: 101, nodeId: 'R_repo' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached entries on disconnect', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);
    database.rows[0].credential_source = 'provided_token';
    database.rows[0].access_token_expires_at = null;
    database.rows[0].refresh_token_encrypted = null;
    database.rows[0].refresh_token_expires_at = null;

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    await makeService().disconnectUserAuthorization('user_1', {
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached entries on revocation and explicit helper invalidation', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    await makeService().getUserAccessToken('user_1', {
      op: 'reportRejected',
      authorizationId: 'authorization_1',
      credentialVersion: 1,
    });
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    invalidateGitHubRepoPushPermissionCacheForAuthorization('authorization_1');
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached entries when an expired provided token is observed', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);
    database.rows[0].credential_source = 'provided_token';
    database.rows[0].access_token_expires_at = new Date(Date.now() + 60_000).toISOString();
    database.rows[0].refresh_token_encrypted = null;
    database.rows[0].refresh_token_expires_at = null;

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].access_token_expires_at = new Date(Date.now() - 1).toISOString();
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toEqual({ selected: false, reason: 'revoked' });
    database.rows[0].access_token_expires_at = new Date(Date.now() + 60_000).toISOString();
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached entries when revocation or expiration is observed by token release', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].revoked_at = new Date().toISOString();
    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).resolves.toEqual({
      connected: false,
      reason: 'revoked',
    });
    database.rows[0].revoked_at = null;
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    database.rows[0].credential_source = 'provided_token';
    database.rows[0].access_token_expires_at = new Date(Date.now() + 60_000).toISOString();
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].access_token_expires_at = new Date(Date.now() - 1).toISOString();
    await expect(makeService().getUserAccessToken('user_1', { op: 'fetch' })).resolves.toEqual({
      connected: false,
      reason: 'revoked',
    });
    database.rows[0].access_token_expires_at = new Date(Date.now() + 60_000).toISOString();
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('invalidates cached entries when selection observes a revoked row', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);

    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });
    database.rows[0].revoked_at = new Date().toISOString();
    await expect(
      makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' })
    ).resolves.toEqual({ selected: false, reason: 'revoked' });
    database.rows[0].revoked_at = null;
    await makeService().selectUserAuthorization({ userId: 'user_1', githubRepo: 'acme/repo' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('invalidates a probe cached concurrently while a refreshed row is revoked', async () => {
    const fetchMock = vi.fn(async (input: unknown) =>
      String(input).includes('/login/oauth/access_token')
        ? Response.json({
            access_token: 'next-access-token',
            expires_in: 3600,
            refresh_token: 'next-refresh-token',
            refresh_token_expires_in: 7200,
          })
        : Response.json({ full_name: 'acme/repo', permissions: { push: true } })
    );
    vi.stubGlobal('fetch', fetchMock);
    const inner = createGitHubRepoPushPermissionCache();
    let invalidations = 0;
    const repoPushPermissionCache = {
      ...inner,
      invalidateAuthorization(authorizationId: string) {
        invalidations += 1;
        inner.invalidateAuthorization(authorizationId);
        if (invalidations === 1) {
          // Model a concurrent request caching a positive probe after the
          // refresh invalidation and before the post-refresh reload.
          inner.set('concurrent-probe-key', authorizationId);
        }
      },
    };

    await makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    database.updatedRow = {
      ...makeRow(activePublicKey, 'active', {
        access: 'next-access-token',
        refresh: 'next-refresh-token',
      }),
      credential_version: 2,
      revoked_at: new Date().toISOString(),
    };
    database.rows[0].access_token_expires_at = new Date(Date.now() - 1_000).toISOString();

    await expect(
      makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'no_user_authorization' });

    expect(invalidations).toBe(2);
    expect(repoPushPermissionCache.get('concurrent-probe-key')).toBe(false);
  });

  it('invalidates cached entries when a refresh succeeds', async () => {
    const fetchMock = vi.fn(async (input: unknown) =>
      String(input).includes('/login/oauth/access_token')
        ? Response.json({
            access_token: 'next-access-token',
            expires_in: 3600,
            refresh_token: 'next-refresh-token',
            refresh_token_expires_in: 7200,
          })
        : Response.json({ full_name: 'acme/repo', permissions: { push: true } })
    );
    vi.stubGlobal('fetch', fetchMock);
    const inner = createGitHubRepoPushPermissionCache();
    const invalidated: string[] = [];
    const repoPushPermissionCache = {
      ...inner,
      invalidateAuthorization(authorizationId: string) {
        invalidated.push(authorizationId);
        inner.invalidateAuthorization(authorizationId);
      },
    };

    await makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    const refreshedRow = makeRow(activePublicKey, 'active', {
      access: 'next-access-token',
      refresh: 'next-refresh-token',
    });
    refreshedRow.credential_version = 2;
    database.updatedRow = refreshedRow;
    database.rows[0].access_token_expires_at = new Date(Date.now() - 1_000).toISOString();

    await expect(
      makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toMatchObject({ selected: true, token: 'next-access-token' });

    expect(invalidated).toContain('authorization_1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached entries when a post-refresh reload observes a deleted row during selection', async () => {
    const repoPushPermissionCache = createGitHubRepoPushPermissionCache();
    repoPushPermissionCache.set('probe-key', 'authorization_1');
    const expiringRow = {
      ...makeRow(),
      access_token_expires_at: new Date(Date.now() - 1_000).toISOString(),
    };
    const concurrentlyRotatedRow = {
      ...makeRow(),
      credential_version: 2,
    };
    database.selectSequence = [expiringRow, concurrentlyRotatedRow, undefined];

    await expect(
      makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'no_user_authorization' });

    expect(repoPushPermissionCache.get('probe-key')).toBe(false);
  });

  it('invalidates cached entries when a post-refresh reload observes a revoked or missing row during token release', async () => {
    const repoPushPermissionCache = createGitHubRepoPushPermissionCache();
    const expiringRow = {
      ...makeRow(),
      access_token_expires_at: new Date(Date.now() - 1_000).toISOString(),
    };
    const concurrentlyRotatedRow = {
      ...makeRow(),
      credential_version: 2,
    };

    repoPushPermissionCache.set('revoked-probe', 'authorization_1');
    database.selectSequence = [
      expiringRow,
      concurrentlyRotatedRow,
      { ...concurrentlyRotatedRow, revoked_at: new Date().toISOString() },
    ];
    await expect(
      makeService({}, { repoPushPermissionCache }).getUserAccessToken('user_1', { op: 'fetch' })
    ).resolves.toEqual({ connected: false, reason: 'not_connected' });
    expect(repoPushPermissionCache.get('revoked-probe')).toBe(false);

    repoPushPermissionCache.set('unbound-probe', 'authorization_1');
    database.selectSequence = [expiringRow, concurrentlyRotatedRow, undefined];
    await expect(
      makeService({}, { repoPushPermissionCache }).getUserAccessToken(
        'user_1',
        { op: 'fetch' },
        { grantId: 'grant_1' }
      )
    ).resolves.toBe('grant_not_bound');
    expect(repoPushPermissionCache.get('unbound-probe')).toBe(false);
  });

  it('invalidates cached entries when refresh observes a deleted row under the lock', async () => {
    const repoPushPermissionCache = createGitHubRepoPushPermissionCache();
    repoPushPermissionCache.set('deleted-probe', 'authorization_1');
    const expiringRow = {
      ...makeRow(),
      access_token_expires_at: new Date(Date.now() - 1_000).toISOString(),
    };
    database.selectSequence = [expiringRow, undefined];

    await expect(
      makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toEqual({ selected: false, reason: 'refresh_failed' });

    expect(repoPushPermissionCache.get('deleted-probe')).toBe(false);
  });

  function requireGetOrProbe(cache: GitHubRepoPushPermissionCache) {
    const getOrProbe = cache.getOrProbe;
    if (!getOrProbe) throw new Error('expected getOrProbe');
    return getOrProbe;
  }

  function trackedCache() {
    const inner = createGitHubRepoPushPermissionCache();
    const innerGetOrProbe = requireGetOrProbe(inner);
    let getOrProbeCalls = 0;
    const repoPushPermissionCache: GitHubRepoPushPermissionCache = {
      ...inner,
      getOrProbe(key, authorizationId, probe) {
        getOrProbeCalls += 1;
        return innerGetOrProbe(key, authorizationId, probe);
      },
    };
    return {
      repoPushPermissionCache,
      getOrProbeCalls: () => getOrProbeCalls,
    };
  }

  it('coalesces concurrent push-permission misses into one upstream probe', async () => {
    const gate = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);
    const { repoPushPermissionCache, getOrProbeCalls } = trackedCache();

    const first = makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const second = makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'ACME/Repo',
    });
    await vi.waitFor(() => expect(getOrProbeCalls()).toBe(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    gate.resolve(
      Response.json({
        id: 101,
        node_id: 'R_repo',
        full_name: 'acme/repo',
        permissions: { push: true },
      })
    );
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ selected: true, repository: { id: 101, nodeId: 'R_repo' } }),
      expect.objectContaining({ selected: true, repository: { id: 101, nodeId: 'R_repo' } }),
    ]);
    await makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent negative probes without caching them', async () => {
    const gate = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);
    const { repoPushPermissionCache, getOrProbeCalls } = trackedCache();

    const first = makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const second = makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    await vi.waitFor(() => expect(getOrProbeCalls()).toBe(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    gate.resolve(Response.json({ full_name: 'acme/repo', permissions: { push: false } }));
    await expect(Promise.all([first, second])).resolves.toEqual([
      { selected: false, reason: 'insufficient_user_access' },
      { selected: false, reason: 'insufficient_user_access' },
    ]);

    const retryFetch = pushAccessFetch();
    vi.stubGlobal('fetch', retryFetch);
    await expect(
      makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toMatchObject({ selected: true, token: 'access-token' });
    expect(retryFetch).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent 401 probes into one revocation update', async () => {
    const gate = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);
    const { repoPushPermissionCache, getOrProbeCalls } = trackedCache();

    const first = makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const second = makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
      userId: 'user_1',
      githubRepo: 'acme/repo',
    });
    await vi.waitFor(() => expect(getOrProbeCalls()).toBe(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    gate.resolve(new Response(null, { status: 401 }));
    await expect(Promise.all([first, second])).resolves.toEqual([
      { selected: false, reason: 'revoked' },
      { selected: false, reason: 'revoked' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(database.updates).toHaveLength(1);
    expect(database.updates[0]).toMatchObject({ revocation_reason: 'github_token_rejected' });
  });

  it('falls back to legacy cache methods without getOrProbe', async () => {
    const fetchMock = pushAccessFetch();
    vi.stubGlobal('fetch', fetchMock);
    const cached: Array<{ key: string; authorizationId: string }> = [];
    const repoPushPermissionCache: GitHubRepoPushPermissionCache = {
      get: () => false,
      getRepository: () => undefined,
      set: (key, authorizationId) => cached.push({ key, authorizationId }),
      invalidateAuthorization: () => {},
      clear: () => {},
    };

    await expect(
      makeService({}, { repoPushPermissionCache }).selectUserAuthorization({
        userId: 'user_1',
        githubRepo: 'acme/repo',
      })
    ).resolves.toMatchObject({ selected: true, token: 'access-token' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached).toHaveLength(1);
    expect(cached[0]).toMatchObject({ authorizationId: 'authorization_1' });
  });

  it('invalidates in-flight probes without letting stale results populate the cache', async () => {
    const cache = createGitHubRepoPushPermissionCache({ ttlMs: 1_000 });
    const getOrProbe = requireGetOrProbe(cache);
    const staleGate = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    let staleCalls = 0;
    const stale = getOrProbe('key', 'authorization_1', () => {
      staleCalls += 1;
      return staleGate.promise;
    });
    await vi.waitFor(() => expect(staleCalls).toBe(1));

    cache.invalidateAuthorization('authorization_1');
    const freshGate = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    let freshCalls = 0;
    const fresh = getOrProbe('key', 'authorization_1', () => {
      freshCalls += 1;
      return freshGate.promise;
    });
    await vi.waitFor(() => expect(freshCalls).toBe(1));

    staleGate.resolve({ ok: true, repository: { id: 1, nodeId: 'old' } });
    await stale;
    expect(cache.get('key')).toBe(false);

    freshGate.resolve({ ok: true, repository: { id: 2, nodeId: 'new' } });
    await fresh;
    expect(cache.getRepository('key')).toEqual({ id: 2, nodeId: 'new' });
  });

  it('bounds in-flight probes without evicting active entries and never caches overflow probes', async () => {
    const cache = createGitHubRepoPushPermissionCache({ maxEntries: 1, ttlMs: 1_000 });
    const getOrProbe = requireGetOrProbe(cache);
    const gateA = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    const gateB = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    let callsA = 0;
    let callsB = 0;

    const probeA = getOrProbe('a', 'authorization_1', () => {
      callsA += 1;
      return gateA.promise;
    });
    await vi.waitFor(() => expect(callsA).toBe(1));
    const probeB = getOrProbe('b', 'authorization_1', () => {
      callsB += 1;
      return gateB.promise;
    });
    await vi.waitFor(() => expect(callsB).toBe(1));
    expect(callsA).toBe(1);

    const coalescedA = getOrProbe('a', 'authorization_1', () => {
      callsA += 1;
      return gateA.promise;
    });
    await Promise.resolve();
    expect(callsA).toBe(1);

    gateB.resolve({ ok: true, repository: { id: 2, nodeId: 'b' } });
    await probeB;
    expect(cache.get('b')).toBe(false);

    cache.clear();
    gateA.resolve({ ok: true, repository: { id: 1, nodeId: 'a' } });
    await Promise.all([probeA, coalescedA]);
    expect(cache.get('a')).toBe(false);
  });

  it('runs probes uncoalesced when the same key is in flight for another authorization', async () => {
    const cache = createGitHubRepoPushPermissionCache({ maxEntries: 4, ttlMs: 1_000 });
    const getOrProbe = requireGetOrProbe(cache);
    const gateA = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    const gateB = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    let callsA = 0;
    let callsB = 0;

    const probeA = getOrProbe('key', 'authorization_1', () => {
      callsA += 1;
      return gateA.promise;
    });
    await vi.waitFor(() => expect(callsA).toBe(1));
    const probeB = getOrProbe('key', 'authorization_2', () => {
      callsB += 1;
      return gateB.promise;
    });
    await vi.waitFor(() => expect(callsB).toBe(1));
    expect(callsA).toBe(1);

    gateB.resolve({ ok: true, repository: { id: 2, nodeId: 'b' } });
    await probeB;
    expect(cache.get('key')).toBe(false);

    gateA.resolve({ ok: true, repository: { id: 1, nodeId: 'a' } });
    await probeA;
    expect(cache.getRepository('key')).toEqual({ id: 1, nodeId: 'a' });
  });

  it('cleans up rejected and synchronously throwing probes so later callers retry', async () => {
    const cache = createGitHubRepoPushPermissionCache();
    const getOrProbe = requireGetOrProbe(cache);
    let rejectCalls = 0;

    await expect(
      getOrProbe('reject', 'authorization_1', async () => {
        rejectCalls += 1;
        throw new Error('upstream failed');
      })
    ).rejects.toThrow('upstream failed');
    await expect(
      getOrProbe('reject', 'authorization_1', async () => {
        rejectCalls += 1;
        return { ok: true };
      })
    ).resolves.toEqual({ ok: true });
    expect(rejectCalls).toBe(2);

    let syncCalls = 0;
    await expect(
      getOrProbe('sync', 'authorization_1', () => {
        syncCalls += 1;
        throw new Error('synchronous failure');
      })
    ).rejects.toThrow('synchronous failure');
    await expect(
      getOrProbe('sync', 'authorization_1', async () => {
        syncCalls += 1;
        return { ok: true };
      })
    ).resolves.toEqual({ ok: true });
    expect(syncCalls).toBe(2);
  });

  it('coalesces concurrent probes with a zero TTL without retaining results', async () => {
    const cache = createGitHubRepoPushPermissionCache({ ttlMs: 0 });
    const getOrProbe = requireGetOrProbe(cache);
    const gate = Promise.withResolvers<GitHubRepoPushPermissionProbeResult>();
    let calls = 0;

    const first = getOrProbe('key', 'authorization_1', () => {
      calls += 1;
      return gate.promise;
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = getOrProbe('key', 'authorization_1', () => {
      calls += 1;
      return gate.promise;
    });
    await Promise.resolve();
    expect(calls).toBe(1);

    gate.resolve({ ok: true, repository: { id: 1, nodeId: 'r' } });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, repository: { id: 1, nodeId: 'r' } },
      { ok: true, repository: { id: 1, nodeId: 'r' } },
    ]);
    expect(cache.get('key')).toBe(false);

    let retryCalls = 0;
    await expect(
      getOrProbe('key', 'authorization_1', async () => {
        retryCalls += 1;
        return { ok: true };
      })
    ).resolves.toEqual({ ok: true });
    expect(retryCalls).toBe(1);
  });
});
