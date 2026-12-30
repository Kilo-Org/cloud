import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { and, eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { security_audit_log } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, createSessionCallerForRouter } from '@/routers/router-test-caller';
import {
  OFF_NETWORK_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { SecurityAuditLogAction } from '@/lib/security-agent/core/enums';
import { securityAuditLogRouter } from './security-audit-log-router';

const testRouter = createTRPCRouter({ securityAuditLog: securityAuditLogRouter });

const STAFF_ACTOR = {
  actor_id: 'staff-actor',
  actor_email: 'engineer@kilocode.ai',
  actor_name: 'Staff Engineer',
};

const CUSTOMER_ACTOR = {
  actor_id: 'customer-actor',
  actor_email: 'owner@example.test',
  actor_name: 'Customer Owner',
};

const MASKED_ACTOR = {
  actor_id: '00000000-0000-0000-0000-000000000000',
  actor_email: 'admin@kilocode.ai',
  actor_name: 'Kilo Admin',
};

const CSV_HEADER =
  'id,timestamp,action,actor_id,actor_email,actor_name,resource_type,resource_id,before_state,after_state,metadata';

afterEach(() => {
  jest.restoreAllMocks();
});

async function seedPersonalAuditEntries(kiloUserId: string) {
  await db.insert(security_audit_log).values([
    {
      owned_by_user_id: kiloUserId,
      action: SecurityAuditLogAction.ConfigUpdated,
      resource_type: 'security_config',
      resource_id: 'staff-resource',
      ...STAFF_ACTOR,
    },
    {
      owned_by_user_id: kiloUserId,
      action: SecurityAuditLogAction.ConfigUpdated,
      resource_type: 'security_config',
      resource_id: 'customer-resource',
      ...CUSTOMER_ACTOR,
    },
  ]);
}

type ListedLog = {
  resource_id: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
};

function actorsByResource(logs: ListedLog[]) {
  return Object.fromEntries(
    logs.map(log => [
      log.resource_id,
      { actor_id: log.actor_id, actor_email: log.actor_email, actor_name: log.actor_name },
    ])
  );
}

function exportedActorsByResource(data: string) {
  return actorsByResource(JSON.parse(data) as ListedLog[]);
}

async function insertUserWithEntries(overrides: Parameters<typeof insertTestUser>[0]) {
  const user = await insertTestUser(overrides);
  await seedPersonalAuditEntries(user.id);
  return user;
}

describe('securityAuditLog shows an account its own log with staff actors masked', () => {
  afterEach(cleanupDbForTest);

  it('masks staff actors for an account without the platform admin flag', async () => {
    const user = await insertUserWithEntries({ google_user_email: 'engineer-viewer@kilocode.ai' });
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    const { logs } = await caller.securityAuditLog.list({});
    const actors = actorsByResource(logs);
    expect(actors['staff-resource']).toEqual(MASKED_ACTOR);
    expect(actors['customer-resource']).toEqual(CUSTOMER_ACTOR);

    const exported = await caller.securityAuditLog.export({ format: 'json' });
    expect(exportedActorsByResource(exported.data)['staff-resource']).toEqual(MASKED_ACTOR);

    const csv = await caller.securityAuditLog.export({ format: 'csv' });
    expect(csv.data).toContain('"admin@kilocode.ai"');
    expect(csv.data).not.toContain('"engineer@kilocode.ai"');
  });

  it('never confirms a masked staff address through the actor filter', async () => {
    const user = await insertUserWithEntries({ google_user_email: 'filter-viewer@example.test' });
    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const resources = async (actorEmail: string) =>
      (await caller.securityAuditLog.list({ actorEmail })).logs.map(log => log.resource_id);

    expect(await resources(STAFF_ACTOR.actor_email)).toEqual([]);
    expect(await resources(MASKED_ACTOR.actor_email)).toEqual(['staff-resource']);
    expect(await resources(CUSTOMER_ACTOR.actor_email)).toEqual(['customer-resource']);
  });

  it('masks staff actors for a staff bearer caller without running the guard', async () => {
    const admin = await insertUserWithEntries({
      google_user_email: 'administrator-bearer@example.test',
      is_admin: true,
    });

    await withEnforcedAdminNetwork(async () => {
      // Off the admin network, so a guard run would refuse.
      const caller = await createCallerForRouter(testRouter, admin.id, {
        headers: OFF_NETWORK_ADDRESS,
      });

      const { logs } = await caller.securityAuditLog.list({});
      expect(actorsByResource(logs)['staff-resource']).toEqual(MASKED_ACTOR);

      const exported = await caller.securityAuditLog.export({ format: 'json' });
      expect(exportedActorsByResource(exported.data)['staff-resource']).toEqual(MASKED_ACTOR);
    });
  });

  it('serves a staff browser session its masked log off-network and without a proof', async () => {
    const admin = await insertUserWithEntries({
      google_user_email: 'administrator@example.test',
      is_admin: true,
    });

    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const caller = await createSessionCallerForRouter(testRouter, admin.id, {
          headers: OFF_NETWORK_ADDRESS,
        });

        const { logs } = await caller.securityAuditLog.list({});
        const actors = actorsByResource(logs);
        expect(actors['staff-resource']).toEqual(MASKED_ACTOR);
        expect(actors['customer-resource']).toEqual(CUSTOMER_ACTOR);

        const exported = await caller.securityAuditLog.export({ format: 'json' });
        expect(exportedActorsByResource(exported.data)['staff-resource']).toEqual(MASKED_ACTOR);

        const csv = await caller.securityAuditLog.export({ format: 'csv' });
        expect(csv.data).toContain('"admin@kilocode.ai"');
        expect(csv.data).not.toContain('"engineer@kilocode.ai"');
      })
    );
  });

  it('masks staff actors for a blocked admin', async () => {
    const blockedAdmin = await insertUserWithEntries({
      google_user_email: 'blocked-administrator@example.test',
      is_admin: true,
      blocked_reason: 'blocked for test',
    });
    const caller = await createCallerForRouter(testRouter, blockedAdmin.id);

    const { logs } = await caller.securityAuditLog.list({});
    const actors = actorsByResource(logs);
    expect(actors['staff-resource']).toEqual(MASKED_ACTOR);
    expect(actors['customer-resource']).toEqual(CUSTOMER_ACTOR);

    const exported = await caller.securityAuditLog.export({ format: 'json' });
    expect(exportedActorsByResource(exported.data)['staff-resource']).toEqual(MASKED_ACTOR);
  });
});

describe('securityAuditLog enforces personal tenant scope', () => {
  afterEach(cleanupDbForTest);

  it('rejects organization-bound credentials on every procedure without writing export entries', async () => {
    const user = await insertUserWithEntries({
      google_user_email: 'scoped-viewer@example.test',
    });
    const organizationId = crypto.randomUUID();
    const invocations: Array<[string, unknown]> = [
      ['list', {}],
      ['getActionTypes', undefined],
      ['getSummary', undefined],
      ['export', { format: 'json' }],
    ];

    for (const scope of [
      { signedOrganizationId: organizationId },
      { utsSignedOrganizationId: organizationId },
    ]) {
      const caller = securityAuditLogRouter.createCaller({ user, ...scope }) as unknown as Record<
        string,
        (input?: unknown) => Promise<unknown>
      >;
      for (const [name, input] of invocations) {
        const invoke = caller[name];
        if (!invoke) throw new Error(`Missing procedure ${name}`);
        await expect(invoke(input)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }

      await new Promise(resolve => setTimeout(resolve, 100));
      const exported = await db
        .select({ id: security_audit_log.id })
        .from(security_audit_log)
        .where(
          and(
            eq(security_audit_log.owned_by_user_id, user.id),
            eq(security_audit_log.action, SecurityAuditLogAction.AuditLogExported)
          )
        );
      expect(exported).toHaveLength(0);
    }
  });

  it('records an audit entry for a successful export', async () => {
    const user = await insertUserWithEntries({
      google_user_email: 'export-auditor@example.test',
      google_user_name: 'Export Auditor',
    });
    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const startTime = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const endTime = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    await caller.securityAuditLog.export({ format: 'json', startTime, endTime });

    let entries: Array<{
      owned_by_user_id: string | null;
      actor_id: string | null;
      actor_email: string | null;
      actor_name: string | null;
      resource_type: string;
      resource_id: string;
      metadata: unknown;
    }> = [];
    for (let attempt = 0; attempt < 100 && entries.length === 0; attempt++) {
      entries = await db
        .select({
          owned_by_user_id: security_audit_log.owned_by_user_id,
          actor_id: security_audit_log.actor_id,
          actor_email: security_audit_log.actor_email,
          actor_name: security_audit_log.actor_name,
          resource_type: security_audit_log.resource_type,
          resource_id: security_audit_log.resource_id,
          metadata: security_audit_log.metadata,
        })
        .from(security_audit_log)
        .where(
          and(
            eq(security_audit_log.owned_by_user_id, user.id),
            eq(security_audit_log.action, SecurityAuditLogAction.AuditLogExported)
          )
        );
      if (entries.length === 0) await new Promise(resolve => setTimeout(resolve, 25));
    }

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      owned_by_user_id: user.id,
      actor_id: user.id,
      actor_email: 'export-auditor@example.test',
      actor_name: 'Export Auditor',
      resource_type: 'audit_log',
      resource_id: user.id,
      metadata: { format: 'json', rowCount: 2, startTime, endTime },
    });
  });

  it('writes each exported CSV cell as literal text and leaves JSON unchanged', async () => {
    const user = await insertTestUser({ google_user_email: 'csv-export@example.test' });
    await db.insert(security_audit_log).values({
      owned_by_user_id: user.id,
      action: SecurityAuditLogAction.ConfigUpdated,
      resource_type: 'security_config',
      resource_id: '=2+2',
      actor_id: 'actor-1',
      actor_email: '+analyst@example.test',
      actor_name: '=SUM(A1)',
      metadata: { value: '=2+2' },
    });
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    const csv = await caller.securityAuditLog.export({ format: 'csv' });
    const rows = csv.data.split('\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain(`"'=SUM(A1)"`);
    expect(rows[1]).toContain(`"'+analyst@example.test"`);
    expect(rows[1]).toContain(`"'=2+2"`);
    expect(rows[1]).toContain('"{""value"":""=2+2""}"');

    const json = await caller.securityAuditLog.export({ format: 'json' });
    const entries = JSON.parse(json.data) as {
      action: string;
      actor_email: string;
      actor_name: string;
      resource_id: string;
    }[];
    const entry = entries.find(row => row.action === SecurityAuditLogAction.ConfigUpdated);
    expect(entry?.actor_email).toBe('+analyst@example.test');
    expect(entry?.actor_name).toBe('=SUM(A1)');
    expect(entry?.resource_id).toBe('=2+2');
  });

  it('allows unbound personal and personal-only UTS credentials', async () => {
    const user = await insertUserWithEntries({
      google_user_email: 'personal-viewer@example.test',
    });

    const personalOnly = securityAuditLogRouter.createCaller({
      user,
      utsPersonalScopeOnly: true,
    });
    const { logs } = await personalOnly.list({});
    expect(actorsByResource(logs)['staff-resource']).toEqual(MASKED_ACTOR);

    const personal = await createCallerForRouter(testRouter, user.id);
    await expect(personal.securityAuditLog.getSummary()).resolves.toMatchObject({
      totalEvents: 2,
    });
  });
});

describe('securityAuditLog bounded fuzzy search and chunked exports', () => {
  afterEach(cleanupDbForTest);

  it('fuzzy search matches literal wildcard characters and ignores null metadata', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-escape@example.test' });
    await db.insert(security_audit_log).values([
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'percent-match',
        metadata: { note: '100% done' },
      },
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'percent-decoy',
        metadata: { note: '1000 done' },
      },
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'underscore-match',
        metadata: { note: 'foo_bar' },
      },
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'underscore-decoy',
        metadata: { note: 'fooXbar' },
      },
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'backslash-match',
        metadata: { note: 'a\\b' },
      },
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'null-metadata',
        metadata: null,
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    const percent = await caller.securityAuditLog.list({ fuzzySearch: '100%' });
    expect(percent.logs.map(log => log.resource_id)).toEqual(['percent-match']);

    const underscore = await caller.securityAuditLog.list({ fuzzySearch: 'foo_bar' });
    expect(underscore.logs.map(log => log.resource_id)).toEqual(['underscore-match']);

    const backslash = await caller.securityAuditLog.list({ fuzzySearch: '\\' });
    expect(backslash.logs.map(log => log.resource_id)).toEqual(['backslash-match']);

    const unmatched = await caller.securityAuditLog.list({ fuzzySearch: 'not-present' });
    expect(unmatched.logs).toEqual([]);
  });

  it('bounds fuzzy search with a materialized candidate window and window-edge cursor', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-window@example.test' });
    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const dialect = new PgDialect();

    const scanSpy = jest.spyOn(db, 'execute');
    await caller.securityAuditLog.list({ fuzzySearch: 'needle' });
    expect(scanSpy).toHaveBeenCalledTimes(1);
    const scanQuery = scanSpy.mock.calls[0]?.[0] as SQL;
    const compiled = dialect.sqlToQuery(scanQuery);
    expect(compiled.sql).toContain('candidates AS MATERIALIZED');
    expect(compiled.sql).toContain('windowed AS MATERIALIZED');
    expect(compiled.sql).toMatch(/metadata IS NOT NULL/i);
    expect(compiled.sql).toMatch(/ILIKE/i);
    expect(compiled.sql).not.toMatch(/COALESCE\(\s*"?security_audit_log"?\."?metadata"?::text/i);
    expect(compiled.sql).toMatch(/ORDER BY created_at DESC, id DESC/i);
    // Keep the candidate ID projection a text array so the raw scan result is
    // independent of how drivers decode PostgreSQL's uuid[] type.
    expect(compiled.sql).toMatch(
      /array_agg\(matched\.id::text\s+ORDER BY matched\.created_at DESC, matched\.id DESC\)/i
    );
    expect(compiled.sql).toContain('ARRAY[]::text[]');
    expect(compiled.params).toContain(5_001);
    expect(compiled.params).toContain(5_000);
    expect(compiled.params).toContain(101);
    scanSpy.mockRestore();

    const minId = '00000000-0000-4000-8000-000000000001';
    const maxId = '00000000-0000-4000-8000-000000000002';
    const selectSpy = jest.spyOn(db, 'select');
    const executeSpy = jest
      .spyOn(db, 'execute')
      .mockResolvedValueOnce({
        rows: [
          {
            scanned_count: 5_000,
            min_created_at: '2026-01-01 00:00:00.123456+00',
            min_id: minId,
            max_created_at: '2026-02-01 00:00:00.654321+00',
            max_id: maxId,
            matched_ids: [],
          },
        ],
      } as never)
      .mockResolvedValue({
        rows: [
          {
            scanned_count: 5_001,
            min_created_at: '2026-01-01 00:00:00.123456+00',
            min_id: minId,
            max_created_at: '2026-02-01 00:00:00.654321+00',
            max_id: maxId,
            matched_ids: [],
          },
        ],
      } as never);

    const exactWindow = await caller.securityAuditLog.list({ fuzzySearch: 'needle' });
    expect(exactWindow.logs).toEqual([]);
    expect(exactWindow.hasNext).toBe(false);
    expect(exactWindow.hasPrevious).toBe(false);
    expect(exactWindow.oldestTimestamp).toBeNull();
    expect(selectSpy).not.toHaveBeenCalled();

    const olderWindow = await caller.securityAuditLog.list({ fuzzySearch: 'needle' });
    expect(olderWindow.logs).toEqual([]);
    expect(olderWindow.hasNext).toBe(true);
    expect(olderWindow.hasPrevious).toBe(false);
    expect(olderWindow.oldestTimestamp).toBe(`2026-01-01T00:00:00.123456Z|${minId}`);
    expect(selectSpy).not.toHaveBeenCalled();

    const newerWindow = await caller.securityAuditLog.list({
      fuzzySearch: 'needle',
      after: '2026-01-15T00:00:00.000Z',
    });
    expect(newerWindow.logs).toEqual([]);
    expect(newerWindow.hasNext).toBe(true);
    expect(newerWindow.hasPrevious).toBe(true);
    expect(newerWindow.newestTimestamp).toBe(`2026-02-01T00:00:00.654321Z|${maxId}`);
    expect(executeSpy).toHaveBeenCalledTimes(3);

    const beforeWindow = await caller.securityAuditLog.list({
      fuzzySearch: 'needle',
      before: '2026-01-15T00:00:00.000Z',
    });
    expect(beforeWindow.logs).toEqual([]);
    expect(beforeWindow.hasNext).toBe(true);
    expect(beforeWindow.hasPrevious).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(4);
  });

  it('keeps fuzzy search scoped to the owner and masks staff actors', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-owner@example.test' });
    const other = await insertTestUser({ google_user_email: 'fuzzy-other@example.test' });
    await db.insert(security_audit_log).values([
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'own-staff',
        ...STAFF_ACTOR,
        metadata: { note: 'needle-scoped' },
      },
      {
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'own-customer',
        ...CUSTOMER_ACTOR,
        metadata: { note: 'needle-scoped' },
      },
      {
        owned_by_user_id: other.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: 'other-owner',
        ...CUSTOMER_ACTOR,
        metadata: { note: 'needle-scoped' },
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    const result = await caller.securityAuditLog.list({ fuzzySearch: 'needle-scoped' });
    expect(result.logs.map(log => log.resource_id).sort()).toEqual(['own-customer', 'own-staff']);
    const actors = actorsByResource(result.logs);
    expect(actors['own-staff']).toEqual(MASKED_ACTOR);
    expect(actors['own-customer']).toEqual(CUSTOMER_ACTOR);
  });

  it('paginates fuzzy search across tied timestamps with a composite cursor', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-ties@example.test' });
    const createdAt = '2026-03-01T00:00:00.000Z';
    await db.insert(security_audit_log).values(
      Array.from({ length: 105 }, (_, index) => ({
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: `tie-${index}`,
        actor_id: CUSTOMER_ACTOR.actor_id,
        actor_email: CUSTOMER_ACTOR.actor_email,
        actor_name: CUSTOMER_ACTOR.actor_name,
        metadata: { note: 'needle-tie' },
        created_at: createdAt,
      }))
    );
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    const first = await caller.securityAuditLog.list({ fuzzySearch: 'needle-tie' });
    expect(first.logs).toHaveLength(100);
    expect(first.hasNext).toBe(true);
    expect(first.oldestTimestamp).toMatch(/\|/);

    const second = await caller.securityAuditLog.list({
      fuzzySearch: 'needle-tie',
      before: first.oldestTimestamp ?? undefined,
    });
    expect(second.logs).toHaveLength(5);
    expect(second.hasNext).toBe(false);
    expect(second.hasPrevious).toBe(true);

    const allIds = [...first.logs, ...second.logs].map(log => log.id);
    expect(new Set(allIds).size).toBe(105);
  });

  it('orders fuzzy results newest-first for both paging directions', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-order@example.test' });
    await db.insert(security_audit_log).values(
      ['first', 'second', 'third'].map((resourceId, index) => ({
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: resourceId,
        ...CUSTOMER_ACTOR,
        metadata: { note: 'needle-order' },
        created_at: `2026-04-0${index + 1}T00:00:00.000Z`,
      }))
    );
    const caller = await createSessionCallerForRouter(testRouter, user.id);

    const newest = await caller.securityAuditLog.list({ fuzzySearch: 'needle-order' });
    expect(newest.logs.map(log => log.resource_id)).toEqual(['third', 'second', 'first']);

    const newer = await caller.securityAuditLog.list({
      fuzzySearch: 'needle-order',
      after: newest.oldestTimestamp ?? undefined,
    });
    expect(newer.logs.map(log => log.resource_id)).toEqual(['third', 'second']);
    expect(newer.hasPrevious).toBe(true);
  });

  it('exports compact JSON and header-only CSV for empty results', async () => {
    const emptyJsonUser = await insertTestUser({ google_user_email: 'empty-json@example.test' });
    const emptyJsonCaller = await createSessionCallerForRouter(testRouter, emptyJsonUser.id);
    const emptyJson = await emptyJsonCaller.securityAuditLog.export({ format: 'json' });
    expect(emptyJson.data).toBe('[]');
    expect(emptyJson.rowCount).toBe(0);

    const emptyCsvUser = await insertTestUser({ google_user_email: 'empty-csv@example.test' });
    const emptyCsvCaller = await createSessionCallerForRouter(testRouter, emptyCsvUser.id);
    const emptyCsv = await emptyCsvCaller.securityAuditLog.export({ format: 'csv' });
    expect(emptyCsv.data).toBe(CSV_HEADER);
    expect(emptyCsv.rowCount).toBe(0);

    const user = await insertUserWithEntries({
      google_user_email: 'compact-export@example.test',
    });
    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const compact = await caller.securityAuditLog.export({ format: 'json' });
    expect(compact.rowCount).toBe(2);
    expect(compact.data).not.toContain('\n  ');
    expect(compact.data).not.toContain('cursor_created_at');
    expect(compact.data.split('\n')).toHaveLength(1);
    const parsed = JSON.parse(compact.data) as ListedLog[];
    expect(parsed).toHaveLength(2);
    expect(actorsByResource(parsed)['staff-resource']).toEqual(MASKED_ACTOR);
  });

  it('chunks exports by keyset across tied timestamps without duplicates or skipped rows', async () => {
    const user = await insertTestUser({ google_user_email: 'chunked-export@example.test' });
    const createdAt = '2026-01-01T00:00:00.000Z';
    const rows = Array.from({ length: 1_100 }, (_, index) => ({
      owned_by_user_id: user.id,
      action: SecurityAuditLogAction.ConfigUpdated,
      resource_type: 'security_config',
      resource_id: `tied-${index}`,
      actor_id: CUSTOMER_ACTOR.actor_id,
      actor_email: CUSTOMER_ACTOR.actor_email,
      actor_name: CUSTOMER_ACTOR.actor_name,
      created_at: createdAt,
    }));
    await db.insert(security_audit_log).values(rows);

    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const selectSpy = jest.spyOn(db, 'select');
    const exported = await caller.securityAuditLog.export({ format: 'json' });
    expect(selectSpy).toHaveBeenCalledTimes(3);

    expect(exported.rowCount).toBe(1_100);
    const parsed = JSON.parse(exported.data) as Array<{ id: string; created_at: string }>;
    expect(parsed).toHaveLength(1_100);
    expect(new Set(parsed.map(row => row.id)).size).toBe(1_100);
    expect(new Set(parsed.map(row => new Date(row.created_at).toISOString()))).toEqual(
      new Set([createdAt])
    );
  });

  it('stitches multi-batch CSV exports with one header and no cursor columns', async () => {
    const user = await insertTestUser({ google_user_email: 'chunked-csv@example.test' });
    const createdAt = '2026-01-02T00:00:00.000Z';
    await db.insert(security_audit_log).values(
      Array.from({ length: 600 }, (_, index) => ({
        owned_by_user_id: user.id,
        action: SecurityAuditLogAction.ConfigUpdated,
        resource_type: 'security_config',
        resource_id: `csv-${index}`,
        ...CUSTOMER_ACTOR,
        created_at: createdAt,
      }))
    );

    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const selectSpy = jest.spyOn(db, 'select');
    const exported = await caller.securityAuditLog.export({ format: 'csv' });
    expect(selectSpy).toHaveBeenCalledTimes(2);
    expect(exported.rowCount).toBe(600);
    expect(exported.format).toBe('csv');

    const lines = exported.data.split('\n');
    expect(lines).toHaveLength(601);
    expect(lines.filter(line => line === CSV_HEADER)).toHaveLength(1);
    expect(exported.data).not.toContain('cursor_created_at');
    expect(new Set(lines.slice(1).map(line => line.split(',')[0])).size).toBe(600);
  });

  it('caps exports at the maximum row count across batches', async () => {
    const user = await insertTestUser({ google_user_email: 'capped-export@example.test' });
    const caller = await createSessionCallerForRouter(testRouter, user.id);
    const makeRow = (index: number) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      action: SecurityAuditLogAction.ConfigUpdated,
      actor_id: CUSTOMER_ACTOR.actor_id,
      actor_email: CUSTOMER_ACTOR.actor_email,
      actor_name: CUSTOMER_ACTOR.actor_name,
      resource_type: 'security_config',
      resource_id: `capped-${index}`,
      before_state: null,
      after_state: null,
      metadata: null,
      created_at: '2026-01-03T00:00:00.000Z',
      cursor_created_at: '2026-01-03T00:00:00.000000Z',
    });
    let nextIndex = 0;
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(() => {
      const query = {
        from: () => query,
        where: () => query,
        orderBy: () => query,
        limit: (limit: number) => {
          const rows = Array.from({ length: limit }, (_, offset) => makeRow(nextIndex + offset));
          nextIndex += rows.length;
          return Promise.resolve(rows);
        },
      };
      return query as never;
    });

    const exported = await caller.securityAuditLog.export({ format: 'csv' });
    expect(selectSpy).toHaveBeenCalledTimes(20);
    expect(exported.rowCount).toBe(10_000);
    expect(exported.data.split('\n')).toHaveLength(10_001);
  });
});
