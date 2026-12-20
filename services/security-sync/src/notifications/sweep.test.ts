import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { BundleBinding } from '@kilocode/secrets-client';
import { getWorkerDb } from '@kilocode/db/client';
import { ServiceTokenError, type MintBinding } from '@kilocode/service-token-client';
import { STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH } from '@kilocode/sts-contracts';
import { resolveNotificationRecipientUserIdsForOwners } from './recipients.js';
import { dispatchNotification, runSecurityNotificationSweep } from './sweep.js';
import { supersededSecurityFindingResultSchema } from '../security-finding-supersession.js';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ waitUntil: vi.fn() }));

function createStagedRecoveryDb(
  config: Record<string, unknown> = { new_finding_notifications_enabled: true },
  stagedRows = [
    {
      notificationId: 'notification-1',
      findingId: '11111111-1111-4111-8111-111111111111',
      recipientUserId: 'user-1',
      kind: 'new_finding',
      status: 'staged',
      attemptCount: 0,
      ownedByOrganizationId: null,
      ownedByUserId: 'user-1',
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    },
  ],
  supersededRows: Array<Record<string, unknown>> = [
    {
      findingId: '11111111-1111-4111-8111-111111111111',
      wasInserted: false,
      previousStatus: 'open',
      previousSeverity: 'high',
      effectiveStatus: 'ignored',
      effectiveSeverity: 'high',
      findingCreatedAt: '2026-06-01T10:00:00.000Z',
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      source: 'dependabot',
      sourceId: '42',
      repoFullName: 'acme/api',
      title: 'Prototype Pollution in lodash',
      packageName: 'lodash',
      packageEcosystem: 'npm',
      manifestPath: 'package.json',
      patchedVersion: '4.17.21',
      ghsaId: 'GHSA-xxxx-yyyy-zzzz',
      cveId: null,
      cweIds: null,
      cvssScore: null,
      dependabotHtmlUrl: null,
      firstDetectedAt: '2026-06-01T10:00:00.000Z',
      fixedAt: null,
      slaDueAt: '2026-06-08T10:00:00.000Z',
      canonicalFindingId: '22222222-2222-4222-8222-222222222222',
    },
  ]
) {
  const operations: string[] = [];
  const dialect = new PgDialect();
  const canonicalizeQueries: Array<{ sql: string; params: unknown[] }> = [];
  const auditValues: Array<Record<string, unknown>> = [];
  let updateCount = 0;
  let selectCount = 0;
  let selectRowsCount = 0;
  let executeCount = 0;

  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => ({
          returning: async () => {
            updateCount++;
            if (updateCount === 1) {
              operations.push('recover-stuck-claims');
              return [];
            }
            operations.push(values.status === 'pending' ? 'publish-staged' : 'update');
            const rendered = dialect.sqlToQuery(condition as never);
            const ids = rendered.params.filter(
              param => typeof param === 'string' && param.startsWith('notification-')
            );
            return ids.length > 0 ? ids.map(id => ({ id })) : [{ id: 'notification-1' }];
          },
        }),
      }),
    }),
    transaction: async <T>(callback: (tx: unknown) => Promise<T>) => {
      const tx = {
        execute: async (query: unknown) => {
          operations.push('canonicalize');
          canonicalizeQueries.push(dialect.sqlToQuery(query as never));
          return { rows: supersededRows };
        },
        insert: () => ({
          values: (values: Record<string, unknown>) => {
            operations.push(`insert-audit:${String(values.action)}`);
            auditValues.push(values);
            return {
              onConflictDoNothing: () => ({
                returning: async () => [{ id: 'audit-1' }],
              }),
            };
          },
        }),
      };
      return callback(tx);
    },
    select: (fields?: Record<string, unknown>) => {
      if (fields && 'id' in fields) {
        return {
          from: () => ({
            where: async () => [{ id: 'user-1' }],
          }),
        };
      }
      selectCount++;
      if (selectCount === 1) {
        return {
          from: () => ({
            where: async () => [
              {
                ownedByOrganizationId: null,
                ownedByUserId: 'user-1',
                isEnabled: true,
                config,
              },
            ],
          }),
        };
      }

      return {
        from: () => ({
          innerJoin() {
            return this;
          },
          where() {
            return this;
          },
          orderBy() {
            return this;
          },
          limit: async () => {
            selectRowsCount++;
            if (selectRowsCount === 1) {
              return stagedRows;
            }
            return [];
          },
        }),
      };
    },
    execute: async () => {
      executeCount++;
      operations.push(`load-backlog-observability:${executeCount}`);
      return { rows: [] };
    },
  };

  return { db, operations, canonicalizeQueries, auditValues };
}

describe('resolveNotificationRecipientUserIdsForOwners', () => {
  it('batches organization membership lookup across enabled organization owners', async () => {
    const dialect = new PgDialect();
    const queries: RenderedQuery[] = [];
    const db = {
      select: () => ({
        from: () => {
          const query = {
            innerJoin() {
              return query;
            },
            where: async (condition: unknown) => {
              queries.push(dialect.sqlToQuery(condition as never));
              return [
                { organizationId: 'org-1', userId: 'user-1' },
                { organizationId: 'org-1', userId: 'user-1' },
                { organizationId: 'org-2', userId: 'user-2' },
              ];
            },
          };
          return query;
        },
      }),
    };

    const recipients = await resolveNotificationRecipientUserIdsForOwners(db as never, [
      { organizationId: 'org-1' },
      { organizationId: 'org-2' },
      { organizationId: 'org-empty' },
    ]);

    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain('organization_memberships');
    expect(queries[0]!.params).toEqual(expect.arrayContaining(['org-1', 'org-2', 'org-empty']));
    expect([...(recipients.get('org:org-1') ?? [])]).toEqual(['user-1']);
    expect([...(recipients.get('org:org-2') ?? [])]).toEqual(['user-2']);
    expect([...(recipients.get('org:org-empty') ?? [])]).toEqual([]);
  });

  it('filters blocked users and soft-deleted organization memberships', async () => {
    const dialect = new PgDialect();
    const queries: Array<{ fields: string[]; query: RenderedQuery }> = [];
    const db = {
      select: (fields: Record<string, unknown>) => ({
        from: () => {
          const query = {
            innerJoin() {
              return query;
            },
            where: async (condition: unknown) => {
              queries.push({
                fields: Object.keys(fields),
                query: dialect.sqlToQuery(condition as never),
              });
              if ('id' in fields) return [{ id: 'user-3' }];
              return [{ organizationId: 'org-1', userId: 'user-1' }];
            },
          };
          return query;
        },
      }),
    };

    const recipients = await resolveNotificationRecipientUserIdsForOwners(db as never, [
      { userId: 'user-3' },
      { userId: 'user-blocked' },
      { organizationId: 'org-1' },
    ]);

    const userQuery = queries.find(entry => entry.fields.includes('id'));
    const organizationQuery = queries.find(entry => entry.fields.includes('organizationId'));
    expect(userQuery).toBeDefined();
    expect(userQuery!.query.sql).toMatch(/"kilocode_users"\."blocked_at" is null/i);
    expect(userQuery!.query.sql).toMatch(/"kilocode_users"\."blocked_reason" is null/i);
    expect(organizationQuery).toBeDefined();
    expect(organizationQuery!.query.sql).toMatch(/"organizations"\."deleted_at" is null/i);
    expect(organizationQuery!.query.sql).toMatch(/"kilocode_users"\."blocked_at" is null/i);
    expect(organizationQuery!.query.sql).toMatch(/"kilocode_users"\."blocked_reason" is null/i);
    expect([...(recipients.get('user:user-3') ?? [])]).toEqual(['user-3']);
    expect([...(recipients.get('user:user-blocked') ?? [])]).toEqual([]);
    expect([...(recipients.get('org:org-1') ?? [])]).toEqual(['user-1']);
  });
});

describe('runSecurityNotificationSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('skips without Hyperdrive binding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runSecurityNotificationSweep({});

    expect(result).toMatchObject({
      recovered: 0,
      stagedRecovered: 0,
      cancelled: 0,
      materialized: 0,
      processed: 0,
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[security-notifications] HYPERDRIVE not bound; skipping');
  });

  it('cancels staged New-finding Notifications when they are disabled by default', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, operations } = createStagedRecoveryDb({});
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({ stagedRecovered: 0, cancelled: 1 });
    expect(operations.slice(0, 4)).toEqual([
      'recover-stuck-claims',
      'canonicalize',
      'insert-audit:security.finding.superseded',
      'update',
    ]);
  });

  it('canonicalizes owner-scoped duplicate findings before publishing staged notifications', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, operations } = createStagedRecoveryDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({ stagedRecovered: 1, cancelled: 0 });
    expect(operations.slice(0, 4)).toEqual([
      'recover-stuck-claims',
      'canonicalize',
      'insert-audit:security.finding.superseded',
      'publish-staged',
    ]);
  });

  it('canonicalizes all staged repositories for an owner in one transaction', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stagedBase = {
      recipientUserId: 'user-1',
      kind: 'new_finding' as const,
      status: 'staged' as const,
      attemptCount: 0,
      ownedByOrganizationId: null,
      ownedByUserId: 'user-1',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const supersededBase = {
      wasInserted: false,
      previousStatus: 'open',
      previousSeverity: 'high',
      effectiveStatus: 'ignored',
      effectiveSeverity: 'high',
      findingCreatedAt: '2026-06-01T10:00:00.000Z',
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      source: 'dependabot',
      sourceId: '42',
      title: 'Prototype Pollution in lodash',
      packageName: 'lodash',
      packageEcosystem: 'npm',
      manifestPath: 'package.json',
      patchedVersion: '4.17.21',
      ghsaId: 'GHSA-xxxx-yyyy-zzzz',
      cveId: null,
      cweIds: null,
      cvssScore: null,
      dependabotHtmlUrl: null,
      firstDetectedAt: '2026-06-01T10:00:00.000Z',
      fixedAt: null,
      slaDueAt: '2026-06-08T10:00:00.000Z',
      canonicalFindingId: '22222222-2222-4222-8222-222222222222',
    };
    const { db, operations } = createStagedRecoveryDb(
      { new_finding_notifications_enabled: true },
      [
        {
          ...stagedBase,
          notificationId: 'notification-1',
          findingId: '11111111-1111-4111-8111-111111111111',
          repoFullName: 'acme/api',
        },
        {
          ...stagedBase,
          notificationId: 'notification-2',
          findingId: '33333333-3333-4333-8333-333333333333',
          repoFullName: 'acme/web',
        },
      ],
      [
        {
          ...supersededBase,
          findingId: '11111111-1111-4111-8111-111111111111',
          repoFullName: 'acme/api',
        },
        {
          ...supersededBase,
          findingId: '33333333-3333-4333-8333-333333333333',
          repoFullName: 'acme/web',
        },
      ]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({ stagedRecovered: 2, cancelled: 0 });
    expect(operations.filter(op => op === 'canonicalize')).toHaveLength(1);
    const auditInserts = operations.filter(op => op === 'insert-audit:security.finding.superseded');
    expect(auditInserts).toHaveLength(2);
    expect(operations.filter(op => op === 'publish-staged')).toHaveLength(1);
  });

  it('partitions canonicalization by repository identity and normalizes Date timestamps', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const createdAt = new Date('2026-06-01T10:00:00.000Z');
    const firstDetectedAt = new Date('2026-06-01T10:00:00.000Z');
    const fixedAt = new Date('2026-06-02T10:00:00.000Z');
    const slaDueAt = new Date('2026-06-08T10:00:00.000Z');
    const supersededRow = {
      findingId: '11111111-1111-4111-8111-111111111111',
      wasInserted: false,
      previousStatus: 'open',
      previousSeverity: 'high',
      effectiveStatus: 'ignored',
      effectiveSeverity: 'high',
      findingCreatedAt: createdAt,
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      source: 'dependabot',
      sourceId: '42',
      repoFullName: 'acme/api',
      title: 'Prototype Pollution in lodash',
      packageName: 'lodash',
      packageEcosystem: 'npm',
      manifestPath: 'package.json',
      patchedVersion: '4.17.21',
      ghsaId: 'GHSA-xxxx-yyyy-zzzz',
      cveId: null,
      cweIds: null,
      cvssScore: null,
      dependabotHtmlUrl: null,
      firstDetectedAt,
      fixedAt,
      slaDueAt,
      canonicalFindingId: '22222222-2222-4222-8222-222222222222',
    };
    const { db, canonicalizeQueries, auditValues } = createStagedRecoveryDb(
      { new_finding_notifications_enabled: true },
      undefined,
      [supersededRow]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(canonicalizeQueries).toHaveLength(1);
    const partitionClauses = canonicalizeQueries[0]!.sql.match(/PARTITION BY[^)]*\)/gi) ?? [];
    expect(partitionClauses).toHaveLength(2);
    for (const clause of partitionClauses) {
      expect(clause).toMatch(/provider_repository_id/);
    }

    const parsed = supersededSecurityFindingResultSchema.parse(supersededRow);
    expect(parsed.findingCreatedAt).toBe('2026-06-01T10:00:00.000Z');
    expect(parsed.firstDetectedAt).toBe('2026-06-01T10:00:00.000Z');
    expect(parsed.fixedAt).toBe('2026-06-02T10:00:00.000Z');
    expect(parsed.slaDueAt).toBe('2026-06-08T10:00:00.000Z');

    const audit = auditValues.find(
      values => String(values.action) === 'security.finding.superseded'
    );
    expect(audit).toBeDefined();
    expect((audit!.finding_snapshot as Record<string, unknown>).first_detected_at).toBe(
      '2026-06-01T10:00:00.000Z'
    );
  });
});

// Synthetic fixture values only. Each source holds a different value, so a dispatch that read the
// wrong source, or fell back to it, sends a header the test refuses.
const STORE_SECRET = 'store-internal-fixture-0123456789abcdef';
const BUNDLE_SECRET = 'bundle-internal-fixture-0123456789abcdef';

type BundleResult = Awaited<ReturnType<BundleBinding['getBundle']>>;

function okBundle(secrets: Record<string, string>): BundleResult {
  return {
    status: 'ok',
    workload: 'cloudflare-security-sync',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing: [],
  };
}

/**
 * One enabled user owner with one due, eligible New-finding Notification. Records each update so a
 * test can see whether dispatch claimed the row.
 */
function createSourceDispatchDb() {
  const operations: string[] = [];
  let updateCount = 0;
  let rowSelectCount = 0;
  const pendingRow = {
    notificationId: 'notification-1',
    findingId: '11111111-1111-4111-8111-111111111111',
    recipientUserId: 'user-1',
    kind: 'new_finding',
    status: 'pending',
    attemptCount: 0,
    ownedByOrganizationId: null,
    ownedByUserId: 'user-1',
    repoFullName: 'acme/api',
    findingStatus: 'open',
    severity: 'critical',
    slaDueAt: null,
    ignoredReason: null,
  };
  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            updateCount++;
            if (updateCount === 1) {
              operations.push('recover-stuck-claims');
              return [];
            }
            operations.push(`update:${String(values.status)}`);
            return [{ id: 'notification-1' }];
          },
          then: (resolve: (value: unknown) => void) => {
            operations.push(`update:${String(values.status)}`);
            resolve(undefined);
          },
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => {
        if (fields && 'id' in fields) {
          return {
            where: async () => [{ id: 'user-1' }],
          };
        }
        return {
          // loadOwnerConfigStates awaits `where` directly.
          where() {
            return Object.assign(
              Promise.resolve([
                {
                  ownedByOrganizationId: null,
                  ownedByUserId: 'user-1',
                  isEnabled: true,
                  config: { new_finding_notifications_enabled: true },
                },
              ]),
              { orderBy: () => ({ limit: async () => rows() }) }
            );
          },
          innerJoin() {
            return this;
          },
        };
      },
    }),
    execute: async () => ({ rows: [] }),
  };
  // Staged recovery, then pending cancellation, then the due-row selection that dispatch reads.
  function rows() {
    rowSelectCount++;
    return rowSelectCount === 3 ? [pendingRow] : [];
  }
  return { db, operations };
}

/**
 * The real `STS` binding serves both bundle reads and token mints. Outside production and the
 * local stack the dispatch sends the legacy secret, so a test that sees a mint has the wrong path.
 */
function sourceDispatchEnv(source: string | undefined, getBundle?: BundleBinding['getBundle']) {
  const storeGet = vi.fn(async () => STORE_SECRET);
  const mintTokens = vi.fn<MintBinding['mintTokens']>();
  const env = {
    ...(source === undefined ? {} : { SECRETS_SOURCE: source }),
    HYPERDRIVE: { connectionString: 'postgres://worker' },
    BACKEND_API_URL: 'https://web.test',
    INTERNAL_API_SECRET: { get: storeGet },
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-sync-test-broker-key',
    ...(getBundle === undefined
      ? {}
      : {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: { getBundle, mintTokens },
        }),
  };
  return { env, storeGet, mintTokens };
}

describe('runSecurityNotificationSweep secrets source', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(Response.json({ outcome: 'sent' }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function sentHeader(): string | null {
    const init = fetchMock.mock.calls[0]?.[1];
    return new Headers(init?.headers).get('X-Internal-Secret');
  }

  it.each([undefined, 'secrets-store'])(
    'dispatches with the Secrets Store value and reads no bundle (SECRETS_SOURCE %j)',
    async source => {
      const { db, operations } = createSourceDispatchDb();
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      const getBundle = vi.fn<BundleBinding['getBundle']>(async () =>
        okBundle({ INTERNAL_API_SECRET: BUNDLE_SECRET })
      );
      const { env, storeGet, mintTokens } = sourceDispatchEnv(source, getBundle);

      const result = await runSecurityNotificationSweep(env);

      expect(result).toMatchObject({ processed: 1, sent: 1 });
      expect(sentHeader()).toBe(STORE_SECRET);
      expect(storeGet).toHaveBeenCalledOnce();
      expect(getBundle).not.toHaveBeenCalled();
      expect(mintTokens).not.toHaveBeenCalled();
      expect(operations).toEqual(['recover-stuck-claims', 'update:sending', 'update:sent']);
    }
  );

  it('skips dispatch under sts without reading either source', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, operations } = createSourceDispatchDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const getBundle = vi.fn<BundleBinding['getBundle']>();
    const { env, storeGet } = sourceDispatchEnv('sts', getBundle);

    const result = await runSecurityNotificationSweep(env);

    expect(result).toMatchObject({ processed: 0, sent: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storeGet).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(operations).toEqual(['recover-stuck-claims']);
    expect(warn).toHaveBeenCalledWith(
      '[security-notifications] BACKEND_API_URL or app credential missing; skipping dispatch'
    );
  });

  it('pins the dispatch credential to STS in production', async () => {
    const { db } = createSourceDispatchDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const secret = vi.fn(async () => STORE_SECRET);
    const mintTokens = vi.fn<MintBinding['mintTokens']>(async request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'sts-dispatch-token',
        jti: 'jti-dispatch',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://app.kilo.ai',
      SECRETS_SOURCE: 'secrets-store',
      ENVIRONMENT: 'production',
      INTERNAL_API_SECRET: { get: secret },
      STS: { mintTokens },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-sync-test-broker-key',
    });

    expect(result).toMatchObject({ processed: 1, sent: 1 });
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer sts-dispatch-token');
    expect(headers.has('X-Internal-Secret')).toBe(false);
    expect(mintTokens).toHaveBeenCalledOnce();
    expect(secret).not.toHaveBeenCalled();
  });

  it('skips dispatch and reads neither source on a malformed SECRETS_SOURCE', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db } = createSourceDispatchDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const getBundle = vi.fn<BundleBinding['getBundle']>();
    const { env, storeGet } = sourceDispatchEnv('STS', getBundle);

    const result = await runSecurityNotificationSweep(env);

    expect(result).toMatchObject({ processed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storeGet).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[security-notifications] SECRETS_SOURCE is malformed; skipping dispatch read'
    );
  });
});

describe('dispatchNotification', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('presents the credential header it is given and reads the endpoint outcome', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ outcome: 'sent' }));

    const outcome = await dispatchNotification(
      'https://app.kilo.ai',
      { kind: 'ready', header: 'authorization', value: 'Bearer sts-token' },
      'notification-1'
    );

    expect(outcome).toEqual({ outcome: 'sent' });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://app.kilo.ai/api/internal/security-agent/notifications');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer sts-token');
    expect(headers.has('X-Internal-Secret')).toBe(false);
  });
});

/**
 * A database with one due, eligible pending notification. `claim` counts the claims of the
 * dispatch phase (`status: 'sending'`), `update` the outcome writes after a dispatch (sent, or a
 * failure that spends an attempt).
 */
function createDispatchDb() {
  const claim = vi.fn();
  const update = vi.fn();
  const pendingRow = {
    notificationId: 'notification-1',
    findingId: '11111111-1111-4111-8111-111111111111',
    recipientUserId: 'user-1',
    kind: 'new_finding',
    status: 'pending',
    attemptCount: 0,
    ownedByOrganizationId: null,
    ownedByUserId: 'user-1',
    repoFullName: 'acme/api',
    findingStatus: 'open',
    severity: 'high',
    slaDueAt: null,
    ignoredReason: null,
  };
  let selectCount = 0;
  let limitCount = 0;

  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          if (values.status === 'sending') claim(values);
          else if (values.status === 'sent' || 'attempt_count' in values) update(values);
          return {
            returning: async () => (values.status === 'sending' ? [{ id: 'notification-1' }] : []),
          };
        },
      }),
    }),
    select: (fields?: Record<string, unknown>) => {
      if (fields && 'id' in fields) {
        return {
          from: () => ({
            where: async () => [{ id: 'user-1' }],
          }),
        };
      }
      selectCount++;
      if (selectCount === 1) {
        return {
          from: () => ({
            where: async () => [
              {
                ownedByOrganizationId: null,
                ownedByUserId: 'user-1',
                isEnabled: true,
                config: { new_finding_notifications_enabled: true },
              },
            ],
          }),
        };
      }
      return {
        from() {
          return this;
        },
        innerJoin() {
          return this;
        },
        where() {
          return this;
        },
        orderBy() {
          return this;
        },
        // No staged rows; the pending row is eligible, then due.
        limit: async () => (++limitCount === 1 ? [] : [pendingRow]),
      };
    },
    execute: async () => ({ rows: [] }),
  };

  return { db, claim, update };
}

describe('runSecurityNotificationSweep dispatch credential', () => {
  const dispatchEnv = {
    HYPERDRIVE: { connectionString: 'postgres://worker' },
    BACKEND_API_URL: 'https://app.kilo.ai',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  it('reads the legacy secret once for the tick and dispatches with it', async () => {
    const { db, claim, update } = createDispatchDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const secret = vi.fn(async () => 'internal-secret');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ outcome: 'sent' }));

    const result = await runSecurityNotificationSweep({
      ...dispatchEnv,
      INTERNAL_API_SECRET: { get: secret },
    });

    expect(result).toMatchObject({ processed: 1, sent: 1 });
    expect(secret).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get('X-Internal-Secret')).toBe('internal-secret');
    expect(headers.has('authorization')).toBe(false);
  });

  it('skips the dispatch phase, claiming nothing, when the legacy secret is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, claim, update } = createDispatchDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const result = await runSecurityNotificationSweep(dispatchEnv);

    expect(result).toMatchObject({ processed: 0, sent: 0, retried: 0, failed: 0 });
    expect(claim).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[security-notifications] BACKEND_API_URL or app credential missing; skipping dispatch'
    );
  });

  it('claims and updates nothing when the STS binding throws a retryable ServiceTokenError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, claim, update } = createDispatchDb();
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const secret = vi.fn(async () => 'internal-secret');
    const mintTokens = vi.fn(async () => {
      throw new ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 5 },
        STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH
      );
    });

    const result = await runSecurityNotificationSweep({
      ...dispatchEnv,
      ENVIRONMENT: 'production',
      INTERNAL_API_SECRET: { get: secret },
      STS: { mintTokens },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-sync-test-broker-key',
    });

    expect(mintTokens).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ processed: 0, sent: 0, retried: 0, failed: 0 });
    expect(claim).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(secret).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[security-notifications] BACKEND_API_URL or app credential missing; skipping dispatch'
    );
  });
});

type RenderedQuery = { sql: string; params: unknown[] };

function slaConfig(overrides: Record<string, unknown> = {}) {
  return {
    sla_enabled: true,
    sla_notifications_enabled: true,
    sla_notification_min_severity: 'high',
    sla_notification_warning_days: 3,
    new_finding_notifications_enabled: false,
    new_finding_notification_min_severity: 'high',
    ...overrides,
  };
}

function createSlaMaterializationDb(options: {
  states: Array<Record<string, unknown>>;
  organizationRecipients?: string[];
  userRecipients?: string[];
  candidateRowsByQuery?: Array<Array<Record<string, unknown>>>;
  ineligiblePendingRows?: Array<Record<string, unknown>>;
  pendingDueRows?: Array<Record<string, unknown>>;
  reactivatedIds?: string[];
  insertResult?: (values: Array<Record<string, unknown>>) => Array<{ id: string }>;
}) {
  const dialect = new PgDialect();
  const candidateQueries: RenderedQuery[] = [];
  const allExecuteQueries: RenderedQuery[] = [];
  const orderByQueries: RenderedQuery[] = [];
  const reactivationUpdates: Array<{ values: Record<string, unknown>; where: RenderedQuery }> = [];
  const cancellationUpdates: Array<{ values: Record<string, unknown>; where: RenderedQuery }> = [];
  const insertBatches: Array<Array<Record<string, unknown>>> = [];
  let notificationLimitCount = 0;

  const notificationSelection = () => {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: (...expressions: unknown[]) => {
        for (const expression of expressions) {
          if (expression && typeof expression === 'object' && 'queryChunks' in expression) {
            orderByQueries.push(dialect.sqlToQuery(expression as never));
          }
        }
        return chain;
      },
      limit: async () => {
        const index = notificationLimitCount++;
        if (index === 0) return [];
        if (index === 1) return options.ineligiblePendingRows ?? [];
        return options.pendingDueRows ?? [];
      },
    };
    return chain;
  };

  const db = {
    select: (fields?: Record<string, unknown>) => {
      if (fields && 'isEnabled' in fields) {
        return {
          from: () => ({
            where: async () => options.states,
          }),
        };
      }
      if (fields && 'id' in fields) {
        return {
          from: () => ({
            where: async () =>
              (options.userRecipients ?? ['user-1']).map(id => ({
                id,
              })),
          }),
        };
      }
      if (fields && 'userId' in fields) {
        const query = {
          innerJoin: () => query,
          where: async () =>
            (options.organizationRecipients ?? []).map(userId => ({
              organizationId: 'org-1',
              userId,
            })),
        };
        return { from: () => query };
      }
      return notificationSelection();
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          const isReactivation =
            values.status === 'pending' && 'attempt_count' in values && 'sent_at' in values;
          const isCancellation = values.status === 'cancelled';
          const isClaim = values.status === 'sending';
          const isRecoverStuck =
            values.status === 'pending' && !('attempt_count' in values) && !('sent_at' in values);
          if (isReactivation) {
            reactivationUpdates.push({
              values,
              where: dialect.sqlToQuery(condition as never),
            });
          }
          if (isCancellation) {
            cancellationUpdates.push({
              values,
              where: dialect.sqlToQuery(condition as never),
            });
          }
          return {
            returning: async () => {
              if (isRecoverStuck) return [];
              if (isReactivation) {
                return (options.reactivatedIds ?? []).map(id => ({ id }));
              }
              if (isCancellation) {
                const rendered = dialect.sqlToQuery(condition as never);
                const ids = rendered.params.filter(
                  param => typeof param === 'string' && param.startsWith('notification-')
                );
                return ids.map(id => ({ id }));
              }
              if (isClaim) {
                const rendered = dialect.sqlToQuery(condition as never);
                return (options.pendingDueRows ?? [])
                  .filter(row => rendered.params.includes(String(row.notificationId)))
                  .map(row => ({ id: String(row.notificationId) }));
              }
              return [];
            },
            then: (resolve: (value: unknown) => void) => resolve(undefined),
          };
        },
      }),
    }),
    insert: () => ({
      values: (values: Array<Record<string, unknown>>) => {
        insertBatches.push(values);
        return {
          onConflictDoNothing: () => ({
            returning: async () => (options.insertResult ? options.insertResult(values) : []),
          }),
        };
      },
    }),
    execute: async (query: unknown) => {
      const rendered = dialect.sqlToQuery(query as never);
      allExecuteQueries.push(rendered);
      if (/FROM\s+"?security_findings"?(?:\s|$)/.test(rendered.sql)) {
        const index = candidateQueries.length;
        candidateQueries.push(rendered);
        return { rows: options.candidateRowsByQuery?.[index] ?? [] };
      }
      return { rows: [] };
    },
  };

  return {
    db,
    candidateQueries,
    allExecuteQueries,
    orderByQueries,
    reactivationUpdates,
    cancellationUpdates,
    insertBatches,
  };
}

describe('SLA notification materialization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('filters actionable SLA candidates by minimum severity and notification state in SQL', async () => {
    const { db, candidateQueries } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      candidateRowsByQuery: [[]],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    const candidateQuery = candidateQueries[0]!;
    expect(candidateQuery.sql).toMatch(/AND \(n\.id IS NULL OR n\.status = 'cancelled'\)/);
    expect(candidateQuery.sql).toMatch(
      /CASE\s+WHEN "security_findings"\."severity" = 'critical' THEN 0/
    );
    expect(candidateQuery.sql).toMatch(/"security_findings"\."severity" = 'low' THEN 3/);
    expect(candidateQuery.sql).toMatch(/END <= o\.minimum_severity_rank/);
    expect(candidateQuery.sql).toMatch(
      /COALESCE\("security_findings"\."ignored_reason", ''\) NOT LIKE 'superseded:%'/
    );
    expect(candidateQuery.sql).toMatch(/"security_findings"\."sla_due_at" IS NOT NULL/);
    expect(candidateQuery.sql).toMatch(/interval '1 day'/);
    expect(candidateQuery.sql).toMatch(/LIMIT \$\d+/);
    expect(candidateQuery.sql).toMatch(/jsonb_to_recordset/);
    expect(candidateQuery.sql).toMatch(/CROSS JOIN LATERAL/);
    expect(candidateQuery.sql).toMatch(
      /"security_findings"\."owned_by_organization_id" = o\.organization_id/
    );
    expect(candidateQuery.sql).toMatch(/"security_findings"\."owned_by_user_id" = o\.user_id/);
    expect(candidateQuery.sql).not.toMatch(/owned_by_user_id"::uuid/);
    const ownersJson = candidateQuery.params.find(
      param => typeof param === 'string' && param.includes('"owner_order"')
    );
    expect(ownersJson).toBeDefined();
    expect(JSON.parse(ownersJson as string)).toEqual([
      expect.objectContaining({
        owner_order: 0,
        owner_type: 'user',
        user_id: 'user-1',
        minimum_severity_rank: 1,
        warning_days: 3,
        recipient_ids: ['user-1'],
      }),
    ]);
    expect(candidateQuery.params).toContain(251);
    expect(candidateQuery.params).toContain(1005);
  });

  it('batches SLA reactivation and insertion per owner', async () => {
    const dueAt = '2026-06-01T00:00:00.000Z';
    const warningDueAt = '2026-06-05T00:00:00.000Z';
    const { db, reactivationUpdates, insertBatches } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: 'org-1',
          ownedByUserId: null,
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      organizationRecipients: ['user-1', 'user-2'],
      candidateRowsByQuery: [
        [
          {
            ownerOrder: 0,
            findingId: 'finding-1',
            recipientUserId: 'user-1',
            kind: 'sla_breach',
            notificationId: 'cancelled-1',
            slaDueAt: dueAt,
          },
          {
            ownerOrder: 0,
            findingId: 'finding-1',
            recipientUserId: 'user-2',
            kind: 'sla_breach',
            notificationId: null,
            slaDueAt: dueAt,
          },
          {
            ownerOrder: 0,
            findingId: 'finding-2',
            recipientUserId: 'user-1',
            kind: 'sla_warning',
            notificationId: 'cancelled-2',
            slaDueAt: warningDueAt,
          },
          {
            ownerOrder: 0,
            findingId: 'finding-2',
            recipientUserId: 'user-2',
            kind: 'sla_warning',
            notificationId: null,
            slaDueAt: warningDueAt,
          },
        ],
      ],
      reactivatedIds: ['cancelled-1', 'cancelled-2'],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({
      materialized: 2,
      reactivated: 2,
      materializationCapReached: false,
    });
    expect(reactivationUpdates).toHaveLength(1);
    expect(reactivationUpdates[0]!.where.params).toEqual(
      expect.arrayContaining(['cancelled-1', 'cancelled-2', 'cancelled'])
    );
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(2);
    expect(insertBatches[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          finding_id: 'finding-1',
          recipient_user_id: 'user-2',
          kind: 'sla_breach',
          status: 'pending',
        }),
        expect.objectContaining({
          finding_id: 'finding-2',
          recipient_user_id: 'user-2',
          kind: 'sla_warning',
          status: 'pending',
        }),
      ])
    );
    expect(result.oldestEligibleSlaCandidateAgeMsByKind).toMatchObject({
      sla_breach: expect.any(Number),
      sla_warning: expect.any(Number),
    });
  });

  it('advances the materialization cap on no-op batches and still dispatches pending rows', async () => {
    const noopCandidates = Array.from({ length: 502 }, (_, index) => ({
      ownerOrder: index % 2,
      findingId: `finding-${index}`,
      recipientUserId: 'user-1',
      kind: 'sla_breach',
      notificationId: null,
      slaDueAt: '2026-01-01T00:00:00.000Z',
    }));
    const pendingRow = {
      notificationId: 'notification-1',
      findingId: '11111111-1111-4111-8111-111111111111',
      recipientUserId: 'user-1',
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      ownedByOrganizationId: null,
      ownedByUserId: 'user-1',
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'critical',
      slaDueAt: null,
      ignoredReason: null,
    };
    const { db, candidateQueries, insertBatches } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-2',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
      ],
      userRecipients: ['user-1', 'user-2'],
      candidateRowsByQuery: [noopCandidates],
      pendingDueRows: [pendingRow],
      insertResult: () => [],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ outcome: 'sent' }));

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(500);
    expect(result).toMatchObject({
      materialized: 0,
      reactivated: 0,
      materializationCapReached: true,
      processed: 1,
      sent: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds per-owner materialization and continues to remaining owners after overflow', async () => {
    const overflowCandidatesFor = (ownerOrder: number) =>
      Array.from({ length: 251 }, (_, index) => ({
        ownerOrder,
        findingId: `finding-${ownerOrder}-${index}`,
        recipientUserId: 'user-1',
        kind: 'sla_breach',
        notificationId: null,
        slaDueAt: '2026-01-01T00:00:00.000Z',
      }));
    const overflowCandidates = [...overflowCandidatesFor(0), ...overflowCandidatesFor(1)];
    const { db, candidateQueries, insertBatches } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig(),
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-2',
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      userRecipients: ['user-1', 'user-2'],
      candidateRowsByQuery: [overflowCandidates],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(candidateQueries[0]!.params).toContain(251);
    expect(candidateQueries[0]!.params).toContain(1005);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(500);
    expect(result).toMatchObject({
      materialized: 500,
      materializationCapReached: true,
    });
  });

  it('does not let idle owners shrink an active owner materialization cap', async () => {
    const ownerCount = 500;
    const overflowCandidates = Array.from({ length: 251 }, (_, index) => ({
      ownerOrder: 0,
      findingId: `finding-${index}`,
      recipientUserId: 'user-0',
      kind: 'sla_breach',
      notificationId: null,
      slaDueAt: '2026-01-01T00:00:00.000Z',
    }));
    const userIds = Array.from({ length: ownerCount }, (_, index) => `user-${index}`);
    const { db, candidateQueries, insertBatches } = createSlaMaterializationDb({
      states: userIds.map(userId => ({
        ownedByOrganizationId: null,
        ownedByUserId: userId,
        isEnabled: true,
        config: slaConfig(),
      })),
      userRecipients: userIds,
      candidateRowsByQuery: [overflowCandidates],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'stub-connection' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(candidateQueries[0]!.params).toContain(251);
    expect(candidateQueries[0]!.params).toContain(1005);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(250);
    expect(result).toMatchObject({
      materialized: 250,
      materializationCapReached: true,
    });
  });

  it('partitions due pending selection by owner rank', async () => {
    const pendingRow = {
      notificationId: 'notification-1',
      findingId: '11111111-1111-4111-8111-111111111111',
      recipientUserId: 'user-1',
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      ownedByOrganizationId: null,
      ownedByUserId: 'user-1',
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const { db, orderByQueries } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
      ],
      pendingDueRows: [pendingRow],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ outcome: 'sent' }));

    await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    const rankOrder = orderByQueries.find(query => /row_number\(\) over/i.test(query.sql));
    expect(rankOrder).toBeDefined();
    expect(rankOrder!.sql).toMatch(/partition by/i);
    expect(rankOrder!.sql).toMatch(/COALESCE\('org:' \|\|/);
  });

  it('enforces a per-owner dispatch cap while dispatching other owners', async () => {
    const rowFor = (ownerUserId: string, index: number) => ({
      notificationId: `notification-${ownerUserId}-${index}`,
      findingId: `finding-${ownerUserId}-${index}`,
      recipientUserId: ownerUserId,
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      ownedByOrganizationId: null,
      ownedByUserId: ownerUserId,
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    });
    const pendingDueRows = [
      ...Array.from({ length: 26 }, (_, index) => rowFor('user-1', index)),
      ...Array.from({ length: 3 }, (_, index) => rowFor('user-2', index)),
    ];
    const { db } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-2',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
      ],
      userRecipients: ['user-1', 'user-2'],
      pendingDueRows,
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ outcome: 'sent' }));

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    expect(result).toMatchObject({
      processed: 28,
      sent: 28,
      dispatchCapReached: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(28);
  });

  it('detects single-owner overflow from LIMIT owner cap + 1', async () => {
    const overflowCandidates = Array.from({ length: 1001 }, (_, index) => ({
      ownerOrder: 0,
      findingId: `finding-${index}`,
      recipientUserId: 'user-1',
      kind: 'sla_breach',
      notificationId: null,
      slaDueAt: '2026-01-01T00:00:00.000Z',
    }));
    const { db, candidateQueries, insertBatches } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      candidateRowsByQuery: [overflowCandidates],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(candidateQueries[0]!.params).toContain(251);
    expect(candidateQueries[0]!.params).toContain(1005);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(250);
    expect(result).toMatchObject({
      materialized: 250,
      materializationCapReached: true,
    });
  });

  it('batches SLA candidate discovery, reactivation, and insertion across owners', async () => {
    const { db, candidateQueries, reactivationUpdates, insertBatches } = createSlaMaterializationDb(
      {
        states: [
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-1',
            isEnabled: true,
            config: slaConfig(),
          },
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-2',
            isEnabled: true,
            config: slaConfig(),
          },
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-3',
            isEnabled: true,
            config: slaConfig(),
          },
        ],
        userRecipients: ['user-1', 'user-2', 'user-3'],
        candidateRowsByQuery: [
          [
            {
              ownerOrder: 0,
              findingId: 'finding-1',
              recipientUserId: 'user-1',
              kind: 'sla_breach',
              notificationId: 'cancelled-1',
              slaDueAt: '2026-06-01T00:00:00.000Z',
            },
            {
              ownerOrder: 0,
              findingId: 'finding-2',
              recipientUserId: 'user-1',
              kind: 'sla_warning',
              notificationId: null,
              slaDueAt: '2026-06-05T00:00:00.000Z',
            },
            {
              ownerOrder: 1,
              findingId: 'finding-3',
              recipientUserId: 'user-2',
              kind: 'sla_breach',
              notificationId: 'cancelled-2',
              slaDueAt: '2026-06-01T00:00:00.000Z',
            },
            {
              ownerOrder: 1,
              findingId: 'finding-4',
              recipientUserId: 'user-2',
              kind: 'sla_warning',
              notificationId: null,
              slaDueAt: '2026-06-05T00:00:00.000Z',
            },
            {
              ownerOrder: 2,
              findingId: 'finding-5',
              recipientUserId: 'user-3',
              kind: 'sla_warning',
              notificationId: null,
              slaDueAt: '2026-06-05T00:00:00.000Z',
            },
          ],
        ],
        reactivatedIds: ['cancelled-1', 'cancelled-2'],
        insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
      }
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    const ownersJson = candidateQueries[0]!.params.find(
      param => typeof param === 'string' && param.includes('"owner_order"')
    );
    expect(JSON.parse(ownersJson as string)).toHaveLength(3);
    expect(reactivationUpdates).toHaveLength(1);
    expect(reactivationUpdates[0]!.where.params).toEqual(
      expect.arrayContaining(['cancelled-1', 'cancelled-2', 'cancelled'])
    );
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(3);
    expect(result).toMatchObject({ materialized: 3, reactivated: 2 });
  });

  it('cancels ineligible pending notifications with one update per cancellation reason', async () => {
    const baseRow = {
      findingId: '11111111-1111-4111-8111-111111111111',
      recipientUserId: 'user-1',
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const { db, cancellationUpdates } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      userRecipients: ['user-1'],
      ineligiblePendingRows: [
        {
          ...baseRow,
          notificationId: 'notification-disabled-1',
          ownedByOrganizationId: null,
          ownedByUserId: 'user-unknown-1',
        },
        {
          ...baseRow,
          notificationId: 'notification-disabled-2',
          ownedByOrganizationId: null,
          ownedByUserId: 'user-unknown-2',
        },
        {
          ...baseRow,
          notificationId: 'notification-ineligible',
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
        },
      ],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(cancellationUpdates).toHaveLength(2);
    const disabledUpdate = cancellationUpdates.find(
      update => update.values.error_message === 'security_agent_disabled'
    );
    expect(disabledUpdate).toBeDefined();
    expect(disabledUpdate!.where.params).toEqual(
      expect.arrayContaining(['notification-disabled-1', 'notification-disabled-2'])
    );
    const ineligibleUpdate = cancellationUpdates.find(
      update => update.values.error_message === 'finding_ineligible'
    );
    expect(ineligibleUpdate).toBeDefined();
    expect(ineligibleUpdate!.where.params).toContain('notification-ineligible');
    expect(result.cancelled).toBe(3);
  });

  it('loads backlog observability from active notification statuses only', async () => {
    const { db, allExecuteQueries } = createSlaMaterializationDb({ states: [] });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(allExecuteQueries).toHaveLength(1);
    const backlogQuery = allExecuteQueries[0]!;
    expect(backlogQuery.sql).toMatch(/WHERE status = 'staged'/);
    expect(backlogQuery.sql).toMatch(/WHERE status = 'pending'/);
    expect(backlogQuery.sql).toMatch(/WHERE status = 'sending'/);
    expect(backlogQuery.sql).toMatch(/UNION ALL/);
    expect(backlogQuery.sql).not.toMatch(/status = 'sent'/);
    expect(backlogQuery.sql).not.toMatch(/status = 'failed'/);
    expect(backlogQuery.sql).not.toMatch(/status = 'cancelled'/);
  });
});
