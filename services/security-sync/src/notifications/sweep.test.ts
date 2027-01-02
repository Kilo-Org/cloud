import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { BundleBinding } from '@kilocode/secrets-client';
import { getWorkerDb } from '@kilocode/db/client';
import { ServiceTokenError, type MintBinding } from '@kilocode/service-token-client';
import { STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH } from '@kilocode/sts-contracts';
import {
  SECURITY_NOTIFICATION_ORG_OWNER_KEY_PREFIX,
  SECURITY_NOTIFICATION_USER_OWNER_KEY_PREFIX,
  organizationNotificationOwnerKey,
  resolveNotificationRecipientUserIds,
  resolveNotificationRecipientUserIdsForOwners,
  securityNotificationOwnerKey,
  userNotificationOwnerKey,
} from './recipients.js';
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
  ],
  pendingCount = 0,
  ownerStates: Array<Record<string, unknown>> = [
    {
      ownedByOrganizationId: null,
      ownedByUserId: 'user-1',
      isEnabled: true,
      config,
    },
  ],
  supersededRowsForQuery?: (query: RenderedQuery) => Array<Record<string, unknown>>
) {
  const operations: string[] = [];
  const dialect = new PgDialect();
  const canonicalizeQueries: Array<{ sql: string; params: unknown[] }> = [];
  const countQueries: RenderedQuery[] = [];
  const auditValues: Array<Record<string, unknown>> = [];
  const auditBatchSizes: number[] = [];
  const publishUpdates: RenderedQuery[] = [];
  const transactions: string[] = [];
  let updateCount = 0;
  let selectCount = 0;
  let selectRowsCount = 0;
  let executeCount = 0;

  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          const rendered = dialect.sqlToQuery(condition as never);
          return {
            returning: async () => {
              updateCount++;
              if (updateCount === 1) {
                operations.push('recover-stuck-claims');
                return [];
              }
              if (values.status === 'pending') {
                operations.push('publish-staged');
                publishUpdates.push(rendered);
                return stagedRows
                  .filter(row => rendered.params.includes(String(row.notificationId)))
                  .map(row => ({ id: String(row.notificationId) }));
              }
              operations.push('update');
              if (values.status === 'cancelled') {
                return stagedRows
                  .filter(row => rendered.params.includes(String(row.notificationId)))
                  .map(row => ({ id: String(row.notificationId) }));
              }
              return [{ id: 'notification-1' }];
            },
          };
        },
      }),
    }),
    transaction: async <T>(callback: (tx: unknown) => Promise<T>) => {
      transactions.push('canonicalize');
      const tx = {
        execute: async (query: unknown) => {
          operations.push('canonicalize');
          const rendered = dialect.sqlToQuery(query as never);
          canonicalizeQueries.push(rendered);
          return {
            rows: supersededRowsForQuery ? supersededRowsForQuery(rendered) : supersededRows,
          };
        },
        insert: () => ({
          values: (values: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const rows = Array.isArray(values) ? values : [values];
            operations.push(`insert-audit:${String(rows[0]?.action)}`);
            auditValues.push(...rows);
            auditBatchSizes.push(rows.length);
            return {
              onConflictDoNothing: () => ({
                returning: async () => rows.map((_, index) => ({ id: `audit-${index + 1}` })),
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
            where: async () =>
              ownerStates.flatMap(state =>
                state.isEnabled === true && typeof state.ownedByUserId === 'string'
                  ? [{ id: state.ownedByUserId }]
                  : []
              ),
          }),
        };
      }
      selectCount++;
      if (selectCount === 1) {
        return {
          from: () => ({
            where: async () => ownerStates,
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
    execute: async (query: unknown) => {
      const rendered = dialect.sqlToQuery(query as never);
      if (/SELECT count\(\*\)::int AS count/i.test(rendered.sql)) {
        countQueries.push(rendered);
        return { rows: [{ count: pendingCount }] };
      }
      executeCount++;
      operations.push(`load-backlog-observability:${executeCount}`);
      return { rows: [] };
    },
  };

  return {
    db,
    operations,
    canonicalizeQueries,
    auditValues,
    auditBatchSizes,
    publishUpdates,
    transactions,
    countQueries,
  };
}

function createPendingSweepDb(options: {
  ownerStates: Array<Record<string, unknown>>;
  stagedRows?: Array<Record<string, unknown>>;
  pendingRows?: Array<Record<string, unknown>>;
  backlogRows?: Array<Record<string, unknown>>;
}) {
  const dialect = new PgDialect();
  const observabilityQueries: RenderedQuery[] = [];
  const cancellationUpdates: Array<{
    values: Record<string, unknown>;
    where: RenderedQuery;
  }> = [];
  let notificationSelectionCount = 0;

  const enabledUserIds = options.ownerStates.flatMap(state => {
    if (state.isEnabled !== true || typeof state.ownedByUserId !== 'string') return [];
    return [state.ownedByUserId];
  });

  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          const rendered = dialect.sqlToQuery(condition as never);
          const pendingRows = options.pendingRows ?? [];
          if (values.status === 'cancelled') {
            cancellationUpdates.push({ values, where: rendered });
          }
          return {
            returning: async () => {
              if (values.status !== 'cancelled') return [];
              return pendingRows
                .filter(row => rendered.params.includes(String(row.notificationId)))
                .map(row => ({ id: String(row.notificationId) }));
            },
          };
        },
      }),
    }),
    select: (fields?: Record<string, unknown>) => {
      if (fields && 'isEnabled' in fields) {
        return {
          from: () => ({
            where: async () => options.ownerStates,
          }),
        };
      }
      if (fields && 'id' in fields) {
        return {
          from: () => ({
            where: async () => enabledUserIds.map(id => ({ id })),
          }),
        };
      }
      if (fields && 'userId' in fields) {
        return {
          from: () => ({
            where: async () => [],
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
            const index = notificationSelectionCount++;
            if (index === 0) return options.stagedRows ?? [];
            if (index === 1) return options.pendingRows ?? [];
            return [];
          },
        }),
      };
    },
    execute: async (query: unknown) => {
      const rendered = dialect.sqlToQuery(query as never);
      if (/SELECT count\(\*\)::int AS count/i.test(rendered.sql)) {
        return { rows: [{ count: 0 }] };
      }
      if (/GROUP BY kind, status/i.test(rendered.sql)) {
        observabilityQueries.push(rendered);
        return { rows: options.backlogRows ?? [] };
      }
      return { rows: [] };
    },
  };

  return { db, observabilityQueries, cancellationUpdates };
}

describe('resolveNotificationRecipientUserIdsForOwners', () => {
  it('builds owner keys from the shared prefix constants', () => {
    expect(SECURITY_NOTIFICATION_ORG_OWNER_KEY_PREFIX).toBe('org:');
    expect(SECURITY_NOTIFICATION_USER_OWNER_KEY_PREFIX).toBe('user:');
    expect(organizationNotificationOwnerKey('org-1')).toBe('org:org-1');
    expect(userNotificationOwnerKey('user-1')).toBe('user:user-1');
    expect(securityNotificationOwnerKey({ organizationId: 'org-1' })).toBe('org:org-1');
    expect(securityNotificationOwnerKey({ userId: 'user-1' })).toBe('user:user-1');
  });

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
    expect(userQuery!.query.sql).toMatch(
      /"kilocode_users"\."blocked_reason" is null or "kilocode_users"\."blocked_reason" = ''/i
    );
    expect(organizationQuery).toBeDefined();
    expect(organizationQuery!.query.sql).toMatch(/"organizations"\."deleted_at" is null/i);
    expect(organizationQuery!.query.sql).toMatch(/"kilocode_users"\."blocked_at" is null/i);
    expect(organizationQuery!.query.sql).toMatch(/"kilocode_users"\."blocked_reason" is null/i);
    expect(organizationQuery!.query.sql).toMatch(
      /"kilocode_users"\."blocked_reason" is null or "kilocode_users"\."blocked_reason" = ''/i
    );
    expect([...(recipients.get('user:user-3') ?? [])]).toEqual(['user-3']);
    expect([...(recipients.get('user:user-blocked') ?? [])]).toEqual([]);
    expect([...(recipients.get('org:org-1') ?? [])]).toEqual(['user-1']);
  });

  it('resolves single-owner recipients through the same eligibility query', async () => {
    const dialect = new PgDialect();
    const queries: RenderedQuery[] = [];
    const db = {
      select: (fields: Record<string, unknown>) => ({
        from: () => {
          const query = {
            innerJoin() {
              return query;
            },
            where: async (condition: unknown) => {
              const rendered = dialect.sqlToQuery(condition as never);
              queries.push(rendered);
              if ('id' in fields) {
                return rendered.params[0] === 'user-1' ? [{ id: 'user-1' }] : [];
              }
              return rendered.params.includes('org-1')
                ? [{ organizationId: 'org-1', userId: 'user-1' }]
                : [];
            },
          };
          return query;
        },
      }),
    };

    await expect(
      resolveNotificationRecipientUserIds(db as never, { userId: 'user-1' })
    ).resolves.toEqual(['user-1']);
    await expect(
      resolveNotificationRecipientUserIds(db as never, { userId: 'user-blocked' })
    ).resolves.toEqual([]);
    await expect(
      resolveNotificationRecipientUserIds(db as never, { organizationId: 'org-1' })
    ).resolves.toEqual(['user-1']);
    await expect(
      resolveNotificationRecipientUserIds(db as never, { organizationId: 'org-deleted' })
    ).resolves.toEqual([]);

    const userQuery = queries.find(query => /"kilocode_users"\."id" in \(/.test(query.sql));
    const organizationQuery = queries.find(query => query.sql.includes('organization_memberships'));
    expect(userQuery).toBeDefined();
    expect(userQuery!.sql).toMatch(/"kilocode_users"\."blocked_at" is null/i);
    expect(userQuery!.sql).toMatch(/"kilocode_users"\."blocked_reason" is null/i);
    expect(userQuery!.sql).toMatch(
      /"kilocode_users"\."blocked_reason" is null or "kilocode_users"\."blocked_reason" = ''/i
    );
    expect(organizationQuery).toBeDefined();
    expect(organizationQuery!.sql).toMatch(/"organization_memberships"\."role" = \$2/i);
    expect(organizationQuery!.sql).toMatch(/"organizations"\."deleted_at" is null/i);
    expect(organizationQuery!.sql).toMatch(/"kilocode_users"\."blocked_at" is null/i);
    expect(organizationQuery!.sql).toMatch(/"kilocode_users"\."blocked_reason" is null/i);
    expect(organizationQuery!.sql).toMatch(
      /"kilocode_users"\."blocked_reason" is null or "kilocode_users"\."blocked_reason" = ''/i
    );
  });
});

describe('runSecurityNotificationSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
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
    const { db, operations, transactions } = createStagedRecoveryDb({});
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({ stagedRecovered: 0, cancelled: 1 });
    expect(operations.slice(0, 2)).toEqual(['recover-stuck-claims', 'update']);
    expect(operations).not.toContain('canonicalize');
    expect(operations).not.toContain('publish-staged');
    expect(transactions).toHaveLength(0);
  });

  it('loads backlog observability from active notification statuses only', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T10:00:00.000Z'));
    const { db, observabilityQueries } = createPendingSweepDb({
      ownerStates: [],
      backlogRows: [
        {
          kind: 'new_finding',
          status: 'staged',
          count: 2,
          oldestCreatedAt: '2026-06-01T09:00:00.000Z',
        },
        {
          kind: 'sla_warning',
          status: 'pending',
          count: 1,
          oldestCreatedAt: '2026-06-01T09:30:00.000Z',
        },
        {
          kind: 'sla_breach',
          status: 'sending',
          count: 3,
          oldestCreatedAt: '2026-06-01T08:00:00.000Z',
        },
      ],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(observabilityQueries).toHaveLength(1);
    expect(observabilityQueries[0]!.sql).toMatch(
      /FROM security_finding_notifications\s+WHERE status IN \('staged', 'pending', 'sending'\)\s+GROUP BY kind, status/i
    );
    expect(result.countsByKindAndStatus).toEqual([
      { kind: 'new_finding', status: 'staged', count: 2 },
      { kind: 'sla_warning', status: 'pending', count: 1 },
      { kind: 'sla_breach', status: 'sending', count: 3 },
    ]);
    expect(result.oldestStagedAgeMsByKind).toEqual({ new_finding: 3_600_000 });
    expect(result.oldestPendingAgeMsByKind).toEqual({ sla_warning: 1_800_000 });
  });

  it('batches ineligible pending cancellations by reason instead of per row', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pendingBase = {
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      ownedByOrganizationId: null,
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const { db, cancellationUpdates } = createPendingSweepDb({
      ownerStates: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-ineligible-1',
          isEnabled: true,
          config: { new_finding_notifications_enabled: false },
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-ineligible-2',
          isEnabled: true,
          config: { new_finding_notifications_enabled: false },
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-disabled-1',
          isEnabled: false,
          config: {},
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-disabled-2',
          isEnabled: false,
          config: {},
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-malformed',
          isEnabled: true,
          config: { new_finding_notifications_enabled: 'invalid' },
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-eligible',
          isEnabled: true,
          config: { new_finding_notifications_enabled: true },
        },
      ],
      pendingRows: [
        {
          ...pendingBase,
          notificationId: 'notification-ineligible-1',
          findingId: 'finding-ineligible-1',
          recipientUserId: 'user-ineligible-1',
          ownedByUserId: 'user-ineligible-1',
        },
        {
          ...pendingBase,
          notificationId: 'notification-disabled-1',
          findingId: 'finding-disabled-1',
          recipientUserId: 'user-disabled-1',
          ownedByUserId: 'user-disabled-1',
        },
        {
          ...pendingBase,
          notificationId: 'notification-malformed',
          findingId: 'finding-malformed',
          recipientUserId: 'user-malformed',
          ownedByUserId: 'user-malformed',
        },
        {
          ...pendingBase,
          notificationId: 'notification-eligible',
          findingId: 'finding-eligible',
          recipientUserId: 'user-eligible',
          ownedByUserId: 'user-eligible',
        },
        {
          ...pendingBase,
          notificationId: 'notification-ineligible-2',
          findingId: 'finding-ineligible-2',
          recipientUserId: 'user-ineligible-2',
          ownedByUserId: 'user-ineligible-2',
        },
        {
          ...pendingBase,
          notificationId: 'notification-disabled-2',
          findingId: 'finding-disabled-2',
          recipientUserId: 'user-disabled-2',
          ownedByUserId: 'user-disabled-2',
        },
      ],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(cancellationUpdates).toHaveLength(2);
    expect(result.cancelled).toBe(4);
    const updatesByReason = new Map(
      cancellationUpdates.map(update => [String(update.values.error_message), update])
    );
    expect([...updatesByReason.keys()].sort()).toEqual([
      'finding_ineligible',
      'security_agent_disabled',
    ]);
    for (const update of cancellationUpdates) {
      expect(update.where.sql).toMatch(
        /"security_finding_notifications"\."status" in \(\$\d+,\s*\$\d+,\s*\$\d+\)/
      );
      expect(update.where.params).toEqual(expect.arrayContaining(['staged', 'pending', 'sending']));
    }
    expect(updatesByReason.get('finding_ineligible')!.where.params).toEqual(
      expect.arrayContaining(['notification-ineligible-1', 'notification-ineligible-2'])
    );
    expect(updatesByReason.get('finding_ineligible')!.where.params).not.toContain(
      'notification-eligible'
    );
    expect(updatesByReason.get('security_agent_disabled')!.where.params).toEqual(
      expect.arrayContaining(['notification-disabled-1', 'notification-disabled-2'])
    );
    expect(updatesByReason.get('security_agent_disabled')!.where.params).not.toContain(
      'notification-malformed'
    );
  });

  it('keeps the legacy finding_ineligible cancellation reason for unauthorized recipients and ownerless rows', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pendingBase = {
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      ownedByOrganizationId: null,
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const { db, cancellationUpdates } = createPendingSweepDb({
      ownerStates: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: { new_finding_notifications_enabled: true },
        },
      ],
      pendingRows: [
        {
          ...pendingBase,
          notificationId: 'notification-unauthorized',
          findingId: 'finding-unauthorized',
          recipientUserId: 'other-user',
          ownedByUserId: 'user-1',
        },
        {
          ...pendingBase,
          notificationId: 'notification-ownerless',
          findingId: 'finding-ownerless',
          recipientUserId: 'user-1',
          ownedByUserId: null,
        },
      ],
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'test' },
    });

    expect(result.cancelled).toBe(2);
    expect(cancellationUpdates).toHaveLength(1);
    expect(cancellationUpdates[0]!.values.error_message).toBe('finding_ineligible');
    expect(cancellationUpdates[0]!.where.params).toEqual(
      expect.arrayContaining(['notification-unauthorized', 'notification-ownerless'])
    );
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
    const { db, operations, publishUpdates } = createStagedRecoveryDb(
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
    expect(auditInserts).toHaveLength(1);
    expect(operations.filter(op => op === 'publish-staged')).toHaveLength(1);
    expect(publishUpdates).toHaveLength(1);
    expect(publishUpdates[0]!.params).toEqual(
      expect.arrayContaining(['notification-1', 'notification-2', 'staged'])
    );
  });

  it('canonicalizes enabled owners in one transaction and batches cross-owner audits', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stagedBase = {
      recipientUserId: 'user-1',
      kind: 'new_finding' as const,
      status: 'staged' as const,
      attemptCount: 0,
      ownedByOrganizationId: null,
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const supersededRow = (owner: string, repo: string, index: number) => {
      const suffix = String(index).padStart(12, '0');
      return {
        findingId: `00000000-0000-4000-8000-${suffix}`,
        wasInserted: false,
        previousStatus: 'open',
        previousSeverity: 'high',
        effectiveStatus: 'ignored',
        effectiveSeverity: 'high',
        findingCreatedAt: '2026-06-01T10:00:00.000Z',
        ownedByUserId: owner,
        ownedByOrganizationId: null,
        source: 'dependabot',
        sourceId: String(1000 + index),
        repoFullName: repo,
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
        canonicalFindingId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      };
    };
    const { db, operations, auditBatchSizes, publishUpdates, transactions } =
      createStagedRecoveryDb(
        { new_finding_notifications_enabled: true },
        [
          {
            ...stagedBase,
            notificationId: 'notification-1',
            findingId: '00000000-0000-4000-8000-000000000001',
            ownedByUserId: 'user-1',
            repoFullName: 'acme/api',
          },
          {
            ...stagedBase,
            notificationId: 'notification-2',
            findingId: '00000000-0000-4000-8000-000000000002',
            ownedByUserId: 'user-1',
            repoFullName: 'acme/web',
          },
          {
            ...stagedBase,
            notificationId: 'notification-3',
            findingId: '00000000-0000-4000-8000-000000000003',
            recipientUserId: 'user-2',
            ownedByUserId: 'user-2',
            repoFullName: 'acme/api',
          },
        ],
        [],
        0,
        [
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-1',
            isEnabled: true,
            config: { new_finding_notifications_enabled: true },
          },
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-2',
            isEnabled: true,
            config: { new_finding_notifications_enabled: true },
          },
        ],
        query => {
          if (query.params.includes('user-1')) {
            return Array.from({ length: 300 }, (_, index) =>
              supersededRow('user-1', 'acme/api', index + 1)
            );
          }
          return Array.from({ length: 201 }, (_, index) =>
            supersededRow('user-2', 'acme/api', index + 301)
          );
        }
      );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({ stagedRecovered: 3, cancelled: 0 });
    expect(transactions).toHaveLength(1);
    expect(operations.filter(op => op === 'canonicalize')).toHaveLength(2);
    expect(auditBatchSizes).toEqual([500, 1]);
    expect(operations.filter(op => op === 'publish-staged')).toHaveLength(1);
    expect(publishUpdates[0]!.params).toEqual(
      expect.arrayContaining(['notification-1', 'notification-2', 'notification-3', 'staged'])
    );
  });

  it('counts only due pending rows for enabled owner configs when sizing admission', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, countQueries } = createStagedRecoveryDb(
      { new_finding_notifications_enabled: true },
      undefined,
      undefined,
      0,
      [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: { new_finding_notifications_enabled: true },
        },
        {
          ownedByOrganizationId: 'org-malformed',
          ownedByUserId: null,
          isEnabled: true,
          config: { new_finding_notifications_enabled: 'invalid' },
        },
        {
          ownedByOrganizationId: 'org-disabled',
          ownedByUserId: null,
          isEnabled: false,
          config: {},
        },
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-disabled',
          isEnabled: false,
          config: {},
        },
      ]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(countQueries).toHaveLength(1);
    const { sql, params } = countQueries[0]!;
    expect(sql).toMatch(/INNER JOIN\s+security_findings/i);
    expect(sql).toMatch(/security_finding_notifications\.status = 'pending'/);
    expect(sql).toMatch(/security_finding_notifications\.next_attempt_at <= now\(\)/);
    expect(sql).toMatch(/"security_findings"\."owned_by_user_id"\s*=\s*ANY\(/i);
    expect(sql).not.toMatch(/IS NOT NULL/);
    const flatParams = params.flat();
    expect(params).toContainEqual(['user-1']);
    expect(flatParams).not.toContain('org-malformed');
    expect(flatParams).not.toContain('org-disabled');
    expect(flatParams).not.toContain('user-disabled');
    expect(warn).toHaveBeenCalledWith(
      '[security-notifications] malformed owner policy',
      expect.objectContaining({ ownerType: 'org' })
    );
  });

  it('leaves staged notifications staged when the pending backlog fills admission headroom', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db, operations, transactions } = createStagedRecoveryDb(
      { new_finding_notifications_enabled: true },
      undefined,
      undefined,
      250
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(result).toMatchObject({ stagedRecovered: 0, cancelled: 0 });
    expect(operations.filter(op => op === 'publish-staged')).toHaveLength(0);
    expect(operations).not.toContain('canonicalize');
    expect(transactions).toHaveLength(0);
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

  it('treats a response whose HTTP status disagrees with its outcome as unexpected', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json(
        { outcome: 'retryable_failure', reason: 'provider_unavailable' },
        { status: 200 }
      )
    );

    const outcome = await dispatchNotification(
      'https://app.kilo.ai',
      { kind: 'ready', header: 'authorization', value: 'Bearer sts-token' },
      'notification-1'
    );

    expect(outcome).toEqual({ outcome: 'retryable_failure', reason: 'unexpected_response' });
  });

  it('accepts a retryable failure only with the shared 503 status', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json(
        { outcome: 'retryable_failure', reason: 'provider_unavailable' },
        { status: 503 }
      )
    );

    const outcome = await dispatchNotification(
      'https://app.kilo.ai',
      { kind: 'ready', header: 'authorization', value: 'Bearer sts-token' },
      'notification-1'
    );

    expect(outcome).toEqual({ outcome: 'retryable_failure', reason: 'provider_unavailable' });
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
  pendingDueRows?: Array<Record<string, unknown>>;
  pendingCount?: number;
  reactivatedIds?: string[];
  insertResult?: (values: Array<Record<string, unknown>>) => Array<{ id: string }>;
  failedSettleFailureNotificationId?: string;
}) {
  const dialect = new PgDialect();
  const candidateQueries: RenderedQuery[] = [];
  const orderByQueries: RenderedQuery[] = [];
  const reactivationUpdates: Array<{ values: Record<string, unknown>; where: RenderedQuery }> = [];
  const insertBatches: Array<Array<Record<string, unknown>>> = [];
  const claimUpdates: RenderedQuery[] = [];
  const terminalUpdates: Array<{ values: Record<string, unknown>; where: RenderedQuery }> = [];
  const cancellationUpdates: Array<{ values: Record<string, unknown>; where: RenderedQuery }> = [];
  const executeQueries: RenderedQuery[] = [];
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
        if (index === 1) return [];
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
          const rendered = dialect.sqlToQuery(condition as never);
          const isReactivation =
            values.status === 'pending' && 'attempt_count' in values && 'sent_at' in values;
          const isClaim = values.status === 'sending';
          const isRecoverStuck =
            values.status === 'pending' && !('attempt_count' in values) && !('sent_at' in values);
          if (isReactivation) {
            reactivationUpdates.push({ values, where: rendered });
          }
          if (isClaim) claimUpdates.push(rendered);
          if (values.status === 'cancelled') {
            cancellationUpdates.push({ values, where: rendered });
          }
          if (
            values.status === 'sent' ||
            (values.status === 'pending' &&
              'error_message' in values &&
              values.error_message !== null)
          ) {
            terminalUpdates.push({ values, where: rendered });
          }
          return {
            returning: async () => {
              if (isRecoverStuck) return [];
              if (isReactivation) {
                return (options.reactivatedIds ?? []).map(id => ({ id }));
              }
              if (isClaim) {
                return (options.pendingDueRows ?? [])
                  .filter(row => rendered.params.includes(String(row.notificationId)))
                  .map(row => ({ id: String(row.notificationId) }));
              }
              if (values.status === 'cancelled') {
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
      executeQueries.push(rendered);
      if (/SELECT count\(\*\)::int AS count/i.test(rendered.sql)) {
        return { rows: [{ count: options.pendingCount ?? 0 }] };
      }
      if (/WITH\s+org_owners\b/i.test(rendered.sql)) {
        const index = candidateQueries.length;
        candidateQueries.push(rendered);
        return {
          rows: (options.candidateRowsByQuery?.[index] ?? []).map(row => ({
            ownerPosition: 0,
            ...row,
          })),
        };
      }
      if (
        options.failedSettleFailureNotificationId &&
        rendered.sql.includes('AS failed(') &&
        rendered.params.some(
          param =>
            Array.isArray(param) &&
            param.map(String).includes(options.failedSettleFailureNotificationId!)
        )
      ) {
        throw new Error('synthetic settle failure');
      }
      return { rows: [] };
    },
  };

  return {
    db,
    candidateQueries,
    orderByQueries,
    reactivationUpdates,
    insertBatches,
    claimUpdates,
    terminalUpdates,
    cancellationUpdates,
    executeQueries,
  };
}

async function flushMicrotasks(turns = 500): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe('SLA notification materialization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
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
    expect(candidateQuery.sql).toMatch(/END <= ordered_owner\.min_severity_rank/);
    expect(candidateQuery.sql).not.toMatch(/END\)\s*IS NOT NULL/);
    expect(candidateQuery.sql).toMatch(
      /"security_findings"\."sla_due_at" <= \(.*?::timestamptz \+ ordered_owner\.warning_days \* interval '1 day'\)/
    );
    expect(candidateQuery.sql).toMatch(
      /WHEN "security_findings"\."sla_due_at" IS NULL THEN NULL\s+WHEN "security_findings"\."sla_due_at" <= .*?::timestamptz THEN 'sla_breach'\s+WHEN "security_findings"\."sla_due_at" <= [\s\S]*?interval '1 day'[\s\S]*? THEN 'sla_warning'/
    );
    expect(candidateQuery.sql).toMatch(
      /array_agg\(org_owner\.recipient_user_id ORDER BY org_owner\.recipient_user_id\) AS recipient_user_ids/
    );
    expect(candidateQuery.sql).toMatch(
      /array_agg\(user_owner\.recipient_user_id ORDER BY user_owner\.recipient_user_id\) AS recipient_user_ids/
    );
    expect(candidateQuery.sql).toMatch(
      /n\.kind = CASE[\s\S]*?THEN 'sla_breach'[\s\S]*?THEN 'sla_warning'/
    );
    expect(candidateQuery.sql).toMatch(
      /COALESCE\("security_findings"\."ignored_reason", ''\) NOT LIKE \$\d+/
    );
    expect(candidateQuery.sql).toMatch(
      /FROM unnest\([\s\S]*\) AS org_owner\(owner_position, organization_id, recipient_user_id, warning_days, min_severity_rank\)/
    );
    expect(candidateQuery.sql).toMatch(
      /FROM unnest\([\s\S]*\) AS user_owner\(owner_position, user_id, recipient_user_id, warning_days, min_severity_rank\)/
    );
    expect(candidateQuery.sql).toMatch(
      /"security_findings"\."owned_by_organization_id" = ordered_owner\.organization_id/
    );
    expect(candidateQuery.sql).toMatch(
      /"security_findings"\."owned_by_user_id" = ordered_owner\.user_id/
    );
    expect(candidateQuery.sql).not.toMatch(/ROW_NUMBER\(\)/);
    expect(candidateQuery.sql).toMatch(
      /CROSS JOIN LATERAL \([\s\S]*?ORDER BY branch\.sla_due_at, branch\.finding_id, branch\.recipient_user_id\s+LIMIT \$\d+/
    );
    expect(candidateQuery.params).toContain('superseded:%');
    expect(candidateQuery.sql).toMatch(/"security_findings"\."sla_due_at" IS NOT NULL/);
    expect(candidateQuery.sql).toMatch(/interval '1 day'/);
    expect(candidateQuery.params).toContainEqual([3]);
    expect(candidateQuery.params).toContainEqual([1]);
    expect(candidateQuery.sql).toMatch(/LIMIT \$\d+/);
    expect(candidateQuery.params).toContainEqual(['user-1']);
    expect(candidateQuery.params).toContain(251);
  });

  it('queries every eligible owner in one ordered query and stops once the admission budget fills', async () => {
    const ownerCount = 120;
    const userIds = Array.from({ length: ownerCount }, (_, index) => `user-${index}`);
    const { db, candidateQueries, insertBatches } = createSlaMaterializationDb({
      states: userIds.map(userId => ({
        ownedByOrganizationId: null,
        ownedByUserId: userId,
        isEnabled: true,
        config: slaConfig(),
      })),
      userRecipients: userIds,
      pendingCount: 249,
      candidateRowsByQuery: [
        [
          {
            findingId: 'finding-0',
            recipientUserId: 'user-0',
            kind: 'sla_breach',
            notificationId: null,
            slaDueAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      ],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'stub-connection' },
    });

    expect(candidateQueries).toHaveLength(1);
    const userOwnerPositions = candidateQueries[0]!.params[5];
    expect(Array.isArray(userOwnerPositions)).toBe(true);
    expect((userOwnerPositions as number[]).length).toBe(ownerCount);
    expect(candidateQueries[0]!.params).toContain(2);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(1);
    expect(result).toMatchObject({
      materialized: 1,
      materializationCapReached: true,
    });
  });

  it('queries every eligible owner in one ordered query when no candidates consume the budget', async () => {
    const ownerCount = 120;
    const userIds = Array.from({ length: ownerCount }, (_, index) => `user-${index}`);
    const { db, candidateQueries } = createSlaMaterializationDb({
      states: userIds.map(userId => ({
        ownedByOrganizationId: null,
        ownedByUserId: userId,
        isEnabled: true,
        config: slaConfig(),
      })),
      userRecipients: userIds,
      pendingCount: 249,
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'stub-connection' },
    });

    expect(candidateQueries).toHaveLength(1);
    const ownerPositions = candidateQueries[0]!.params[5];
    expect(Array.isArray(ownerPositions)).toBe(true);
    expect((ownerPositions as number[]).length).toBe(ownerCount);
    expect(result).toMatchObject({
      materialized: 0,
      materializationCapReached: false,
    });
  });

  it('stops SLA admission at the pending backlog cap while dispatch drains pending rows', async () => {
    const ownerCount = 20;
    const userIds = Array.from({ length: ownerCount }, (_, index) => `user-${index}`);
    const rowFor = (ownerUserId: string, index: number) => ({
      notificationId: `notification-${index}`,
      findingId: `finding-${index}`,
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
    const pendingDueRows = Array.from({ length: 251 }, (_, index) =>
      rowFor(userIds[index % ownerCount]!, index)
    );
    const candidates = Array.from({ length: 20 }, (_, index) => ({
      findingId: `sla-finding-${index}`,
      recipientUserId: 'user-0',
      kind: 'sla_breach',
      notificationId: null,
      slaDueAt: '2026-01-01T00:00:00.000Z',
    }));
    const { db, candidateQueries, insertBatches } = createSlaMaterializationDb({
      states: userIds.map(userId => ({
        ownedByOrganizationId: null,
        ownedByUserId: userId,
        isEnabled: true,
        config: slaConfig({ new_finding_notifications_enabled: true }),
      })),
      userRecipients: userIds,
      pendingCount: 250,
      pendingDueRows,
      candidateRowsByQuery: [candidates],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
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

    expect(candidateQueries).toHaveLength(0);
    expect(insertBatches).toHaveLength(0);
    expect(result).toMatchObject({
      materialized: 0,
      reactivated: 0,
      materializationCapReached: true,
      processed: 250,
      sent: 250,
      dispatchCapReached: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(250);
  });

  it('admits SLA notifications only into remaining pending backlog headroom', async () => {
    const candidates = Array.from({ length: 20 }, (_, index) => ({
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
      pendingCount: 245,
      candidateRowsByQuery: [candidates],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(candidateQueries[0]!.params).toContain(6);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(5);
    expect(result).toMatchObject({
      materialized: 5,
      reactivated: 0,
      materializationCapReached: true,
    });
  });

  it('batches SLA reactivation and insertion', async () => {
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
            findingId: 'finding-1',
            recipientUserId: 'user-1',
            kind: 'sla_breach',
            notificationId: 'cancelled-1',
            slaDueAt: dueAt,
          },
          {
            findingId: 'finding-1',
            recipientUserId: 'user-2',
            kind: 'sla_breach',
            notificationId: null,
            slaDueAt: dueAt,
          },
          {
            findingId: 'finding-2',
            recipientUserId: 'user-1',
            kind: 'sla_warning',
            notificationId: 'cancelled-2',
            slaDueAt: warningDueAt,
          },
          {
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

  it('batches SLA selection, reactivation, and insertion across rotated org and user owners', async () => {
    let fixedNowMs = Date.UTC(2026, 5, 1, 13, 0, 0);
    if (Math.floor(fixedNowMs / 3_600_000) % 2 !== 1) fixedNowMs += 3_600_000;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(fixedNowMs));
    const orgWarningDays = 2;
    const userWarningDays = 5;
    const orgDueAt = new Date(fixedNowMs + 12 * 60 * 60 * 1000).toISOString();
    const orgBreachDueAt = new Date(fixedNowMs - 24 * 60 * 60 * 1000).toISOString();
    const userDueAt = new Date(fixedNowMs + 3 * 24 * 60 * 60 * 1000).toISOString();
    const userBreachDueAt = new Date(fixedNowMs - 36 * 60 * 60 * 1000).toISOString();
    const { db, candidateQueries, reactivationUpdates, insertBatches } = createSlaMaterializationDb(
      {
        states: [
          {
            ownedByOrganizationId: 'org-1',
            ownedByUserId: null,
            isEnabled: true,
            config: slaConfig({
              sla_notification_warning_days: orgWarningDays,
              sla_notification_min_severity: 'low',
            }),
          },
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-1',
            isEnabled: true,
            config: slaConfig({
              sla_notification_warning_days: userWarningDays,
              sla_notification_min_severity: 'medium',
            }),
          },
        ],
        organizationRecipients: ['org-user-1', 'org-user-2'],
        userRecipients: ['user-1'],
        candidateRowsByQuery: [
          [
            {
              ownerPosition: 0,
              findingId: 'user-finding-warning',
              recipientUserId: 'user-1',
              kind: 'sla_warning',
              notificationId: 'cancelled-user',
              slaDueAt: userDueAt,
            },
            {
              ownerPosition: 0,
              findingId: 'user-finding-breach',
              recipientUserId: 'user-1',
              kind: 'sla_breach',
              notificationId: null,
              slaDueAt: userBreachDueAt,
            },
            {
              ownerPosition: 1,
              findingId: 'org-finding-breach',
              recipientUserId: 'org-user-1',
              kind: 'sla_breach',
              notificationId: 'cancelled-org',
              slaDueAt: orgBreachDueAt,
            },
            {
              ownerPosition: 1,
              findingId: 'org-finding-warning',
              recipientUserId: 'org-user-2',
              kind: 'sla_warning',
              notificationId: null,
              slaDueAt: orgDueAt,
            },
          ],
        ],
        reactivatedIds: ['cancelled-user', 'cancelled-org'],
        insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
      }
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    const candidateQuery = candidateQueries[0]!;
    expect(candidateQuery.sql).not.toMatch(/ROW_NUMBER\(\)/);
    expect(candidateQuery.sql).toMatch(/CROSS JOIN LATERAL \(/);
    expect(candidateQuery.sql).toMatch(/LIMIT \$\d+/);
    expect(candidateQuery.params.slice(0, 10)).toEqual([
      [1, 1],
      ['org-1', 'org-1'],
      ['org-user-1', 'org-user-2'],
      [orgWarningDays, orgWarningDays],
      [3, 3],
      [0],
      ['user-1'],
      ['user-1'],
      [userWarningDays],
      [2],
    ]);
    expect(reactivationUpdates).toHaveLength(1);
    expect(reactivationUpdates[0]!.where.params).toEqual(
      expect.arrayContaining(['cancelled-user', 'cancelled-org', 'cancelled'])
    );
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(2);
    expect(insertBatches[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          finding_id: 'user-finding-breach',
          recipient_user_id: 'user-1',
          kind: 'sla_breach',
        }),
        expect.objectContaining({
          finding_id: 'org-finding-warning',
          recipient_user_id: 'org-user-2',
          kind: 'sla_warning',
        }),
      ])
    );
    expect(result).toMatchObject({
      materialized: 2,
      reactivated: 2,
      materializationCapReached: false,
    });
    expect(result.oldestEligibleSlaCandidateAgeMsByKind).toEqual({
      sla_breach: 36 * 60 * 60 * 1000,
      sla_warning: 48 * 60 * 60 * 1000,
    });
  });

  it('enforces per-owner and global materialization caps across batched owners', async () => {
    const rowsForOwner = (ownerPosition: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ownerPosition,
        findingId: `finding-${ownerPosition}-${index}`,
        recipientUserId: `user-${ownerPosition}`,
        kind: 'sla_breach' as const,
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
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-2',
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      userRecipients: ['user-1', 'user-2'],
      pendingCount: 247,
      candidateRowsByQuery: [[...rowsForOwner(0, 2), ...rowsForOwner(1, 2)]],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(candidateQueries[0]!.params).toContain(4);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(3);
    expect(result).toMatchObject({
      materialized: 3,
      reactivated: 0,
      materializationCapReached: true,
    });
  });

  it('advances the materialization cap on no-op batches and still dispatches pending rows', async () => {
    const noopCandidates = Array.from({ length: 1000 }, (_, index) => ({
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
      candidateRowsByQuery: [noopCandidates, []],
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
    expect(insertBatches[0]).toHaveLength(250);
    expect(result).toMatchObject({
      materialized: 0,
      reactivated: 0,
      materializationCapReached: true,
      processed: 1,
      sent: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops materialization once an owner overflow consumes the global backlog cap', async () => {
    const overflowCandidates = Array.from({ length: 251 }, (_, index) => ({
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
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-2',
          isEnabled: true,
          config: slaConfig(),
        },
      ],
      userRecipients: ['user-1', 'user-2'],
      candidateRowsByQuery: [overflowCandidates, overflowCandidates],
      insertResult: values => values.map((_, index) => ({ id: `inserted-${index}` })),
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
    });

    expect(candidateQueries).toHaveLength(1);
    expect(candidateQueries[0]!.params).toContain(251);
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(250);
    expect(result).toMatchObject({
      materialized: 250,
      materializationCapReached: true,
    });
  });

  it('does not let idle owners shrink an active owner materialization cap', async () => {
    const ownerCount = 500;
    const overflowCandidates = Array.from({ length: 251 }, (_, index) => ({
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

    expect(candidateQueries[0]!.params).toContain(251);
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
    expect(rankOrder!.sql).toContain("'user:' ||");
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
    expect(insertBatches).toHaveLength(1);
    expect(insertBatches[0]).toHaveLength(250);
    expect(result).toMatchObject({
      materialized: 250,
      materializationCapReached: true,
    });
  });

  it('starts the next pending row as soon as a slot frees without waiting for slower siblings', async () => {
    const pendingDueRows = Array.from({ length: 15 }, (_, index) => ({
      notificationId: `notification-${index}`,
      findingId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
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
    }));
    const { db } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
      ],
      userRecipients: ['user-1'],
      pendingDueRows,
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const started: string[] = [];
    let resolveSlow!: (response: Response) => void;
    const slowResponse = new Promise<Response>(resolve => {
      resolveSlow = resolve;
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const { notificationId } = JSON.parse(init?.body as string) as { notificationId: string };
      started.push(notificationId);
      if (notificationId === 'notification-0') return slowResponse;
      return Promise.resolve(Response.json({ outcome: 'sent' }));
    });

    const sweepPromise = runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    await flushMicrotasks();
    const startedWhileSlowPending = [...started];
    resolveSlow(Response.json({ outcome: 'sent' }));

    const result = await sweepPromise;
    expect(startedWhileSlowPending).toContain('notification-10');
    expect(startedWhileSlowPending).toHaveLength(15);
    expect(startedWhileSlowPending).toEqual(pendingDueRows.map(row => row.notificationId));
    expect(result).toMatchObject({ processed: 15, sent: 15 });
    expect(fetchMock).toHaveBeenCalledTimes(15);
  });

  it('bounds peak in-flight dispatch concurrency to ten', async () => {
    const pendingDueRows = Array.from({ length: 15 }, (_, index) => ({
      notificationId: `notification-${index}`,
      findingId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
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
    }));
    const { db } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
      ],
      userRecipients: ['user-1'],
      pendingDueRows,
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const started: string[] = [];
    const responses = new Map<string, { promise: Promise<Response>; resolve: () => void }>();
    let inFlight = 0;
    let peakInFlight = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const { notificationId } = JSON.parse(init?.body as string) as { notificationId: string };
      started.push(notificationId);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      let resolve!: () => void;
      let settled = false;
      const promise = new Promise<Response>(done => {
        resolve = () => {
          if (settled) return;
          settled = true;
          inFlight -= 1;
          done(Response.json({ outcome: 'sent' }));
        };
      });
      responses.set(notificationId, { promise, resolve });
      return promise;
    });

    const sweepPromise = runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    await flushMicrotasks();
    expect(started).toHaveLength(10);
    expect(inFlight).toBe(10);
    expect(peakInFlight).toBe(10);

    responses.get('notification-0')!.resolve();
    await flushMicrotasks();
    expect(started).toHaveLength(11);
    expect(started[10]).toBe('notification-10');
    expect(peakInFlight).toBe(10);

    while (started.length < pendingDueRows.length) {
      for (const response of responses.values()) response.resolve();
      await flushMicrotasks();
    }
    for (const response of responses.values()) response.resolve();
    const result = await sweepPromise;
    expect(result).toMatchObject({ processed: 15, sent: 15 });
    expect(peakInFlight).toBe(10);
  });

  it('isolates a rejected row and keeps draining sibling dispatches', async () => {
    const pendingDueRows = Array.from({ length: 12 }, (_, index) => ({
      notificationId: `notification-${index}`,
      findingId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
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
    }));
    const { db } = createSlaMaterializationDb({
      states: [
        {
          ownedByOrganizationId: null,
          ownedByUserId: 'user-1',
          isEnabled: true,
          config: slaConfig({ new_finding_notifications_enabled: true }),
        },
      ],
      userRecipients: ['user-1'],
      pendingDueRows,
      failedSettleFailureNotificationId: 'notification-0',
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { notificationId } = JSON.parse(init?.body as string) as { notificationId: string };
      if (notificationId === 'notification-0') {
        return Response.json(
          { outcome: 'permanent_failure', reason: 'no_usable_email' },
          { status: 422 }
        );
      }
      return Response.json({ outcome: 'sent' });
    });

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    expect(result).toMatchObject({ processed: 12, sent: 11, failed: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(12);
    expect(errorSpy).toHaveBeenCalledWith('[security-notifications] dispatch settle rejected', {
      errorType: 'Error',
    });
  });

  it('batches pre-dispatch cancellations, claims, and sent updates', async () => {
    const pendingBase = {
      findingId: '11111111-1111-4111-8111-111111111111',
      kind: 'new_finding',
      status: 'pending',
      attemptCount: 0,
      ownedByOrganizationId: null,
      repoFullName: 'acme/api',
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
    };
    const pendingDueRows = [
      {
        ...pendingBase,
        notificationId: 'notification-eligible-1',
        recipientUserId: 'user-1',
        ownedByUserId: 'user-1',
      },
      {
        ...pendingBase,
        notificationId: 'notification-eligible-2',
        recipientUserId: 'user-1',
        ownedByUserId: 'user-1',
      },
      {
        ...pendingBase,
        notificationId: 'notification-cancelled',
        recipientUserId: 'user-2',
        ownedByUserId: 'user-2',
      },
    ];
    const { db, claimUpdates, terminalUpdates, cancellationUpdates } = createSlaMaterializationDb({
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
          isEnabled: false,
          config: {},
        },
      ],
      userRecipients: ['user-1'],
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

    expect(result).toMatchObject({ processed: 2, sent: 2, cancelled: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancellationUpdates).toHaveLength(1);
    expect(cancellationUpdates[0]!.where.params).toEqual(
      expect.arrayContaining(['notification-cancelled', 'staged', 'pending', 'sending'])
    );
    expect(cancellationUpdates[0]!.where.params).not.toContain('notification-eligible-1');
    expect(claimUpdates).toHaveLength(1);
    expect(claimUpdates[0]!.params).toEqual(
      expect.arrayContaining(['notification-eligible-1', 'notification-eligible-2'])
    );
    expect(claimUpdates[0]!.params).not.toContain('notification-cancelled');
    expect(terminalUpdates).toHaveLength(1);
    expect(terminalUpdates[0]!.values.status).toBe('sent');
    expect(terminalUpdates[0]!.where.params).toEqual(
      expect.arrayContaining(['notification-eligible-1', 'notification-eligible-2'])
    );
  });

  it('settles deferred, cancelled, retried, and failed outcomes in batched updates', async () => {
    const pendingBase = {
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
    const pendingDueRows = [
      { ...pendingBase, notificationId: 'notification-deferred' },
      { ...pendingBase, notificationId: 'notification-cancelled' },
      { ...pendingBase, notificationId: 'notification-retried' },
      { ...pendingBase, notificationId: 'notification-failed' },
    ];
    const { db, terminalUpdates, cancellationUpdates, executeQueries } = createSlaMaterializationDb(
      {
        states: [
          {
            ownedByOrganizationId: null,
            ownedByUserId: 'user-1',
            isEnabled: true,
            config: slaConfig({ new_finding_notifications_enabled: true }),
          },
        ],
        userRecipients: ['user-1'],
        pendingDueRows,
      }
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { notificationId } = JSON.parse(init?.body as string) as { notificationId: string };
      switch (notificationId) {
        case 'notification-deferred':
          return Response.json({
            outcome: 'deferred',
            reason: 'invalid_notification_config',
          });
        case 'notification-cancelled':
          return Response.json({ outcome: 'cancelled', reason: 'not_sending' });
        case 'notification-retried':
          return Response.json(
            { outcome: 'retryable_failure', reason: 'provider_unavailable' },
            { status: 503 }
          );
        default:
          return Response.json(
            { outcome: 'permanent_failure', reason: 'no_usable_email' },
            { status: 422 }
          );
      }
    });

    const result = await runSecurityNotificationSweep({
      HYPERDRIVE: { connectionString: 'postgres://worker' },
      BACKEND_API_URL: 'https://web.test',
      INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    });

    expect(result).toMatchObject({
      processed: 4,
      sent: 0,
      deferred: 1,
      cancelled: 1,
      retried: 1,
      failed: 1,
    });
    expect(terminalUpdates).toHaveLength(1);
    expect(terminalUpdates[0]!.values).toMatchObject({
      status: 'pending',
      error_message: 'invalid_notification_config',
    });
    expect(terminalUpdates[0]!.where.params).toContain('notification-deferred');
    expect(cancellationUpdates).toHaveLength(1);
    expect(cancellationUpdates[0]!.where.params).toContain('notification-cancelled');
    const failedQuery = executeQueries.filter(query => query.sql.includes('AS failed('));
    const retriedQuery = executeQueries.filter(query => query.sql.includes('AS retried('));
    expect(failedQuery).toHaveLength(1);
    expect(retriedQuery).toHaveLength(1);
    expect(
      failedQuery[0]!.params.some(
        param => Array.isArray(param) && param.includes('notification-failed')
      )
    ).toBe(true);
    expect(
      retriedQuery[0]!.params.some(
        param => Array.isArray(param) && param.includes('notification-retried')
      )
    ).toBe(true);
  });
});
