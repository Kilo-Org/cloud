import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { security_audit_log } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createCallerForUser, createSessionCallerForUser } from '@/routers/test-utils';
import {
  OFF_NETWORK_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { SecurityAuditLogAction } from '@/lib/security-agent/core/enums';
import { securityAuditLogRouter } from './security-audit-log-router';
import { exportSecurityAuditLogs, listSecurityAuditLogs } from './security-audit-log-shared';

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
    const caller = await createSessionCallerForUser(user.id);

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
    const caller = await createSessionCallerForUser(user.id);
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
      const caller = await createCallerForUser(admin.id, { headers: OFF_NETWORK_ADDRESS });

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
        const caller = await createSessionCallerForUser(admin.id, {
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
    const caller = await createCallerForUser(blockedAdmin.id);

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
    const caller = await createSessionCallerForUser(user.id);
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
    const caller = await createSessionCallerForUser(user.id);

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

    const personal = await createCallerForUser(user.id);
    await expect(personal.securityAuditLog.getSummary()).resolves.toMatchObject({
      totalEvents: 2,
    });
  });
});

describe('securityAuditLog fuzzy search', () => {
  afterEach(cleanupDbForTest);

  it('matches metadata, escapes wildcards, and bounds owner-scoped work', async () => {
    const viewer = await insertTestUser({ google_user_email: 'fuzzy-viewer@example.test' });
    const other = await insertTestUser({ google_user_email: 'fuzzy-other@example.test' });
    const baseEntry = {
      action: SecurityAuditLogAction.ConfigUpdated,
      resource_type: 'security_config',
    };

    await db.insert(security_audit_log).values([
      {
        ...baseEntry,
        owned_by_user_id: viewer.id,
        resource_id: 'null-metadata',
        metadata: null,
        created_at: '2026-01-01T00:00:07.000Z',
      },
      {
        ...baseEntry,
        owned_by_user_id: viewer.id,
        resource_id: 'literal-percent',
        metadata: { note: 'needle 100% complete' },
        created_at: '2026-01-01T00:00:06.000Z',
      },
      {
        ...baseEntry,
        owned_by_user_id: viewer.id,
        resource_id: 'percent-wildcard',
        metadata: { note: 'needle 100x complete' },
        created_at: '2026-01-01T00:00:05.000Z',
      },
      {
        ...baseEntry,
        owned_by_user_id: viewer.id,
        resource_id: 'literal-underscore',
        metadata: { note: 'needle 100_ complete' },
        created_at: '2026-01-01T00:00:04.000Z',
      },
      {
        ...baseEntry,
        owned_by_user_id: viewer.id,
        resource_id: 'underscore-wildcard',
        metadata: { note: 'needle 100Z complete' },
        created_at: '2026-01-01T00:00:03.000Z',
      },
      {
        ...baseEntry,
        owned_by_user_id: viewer.id,
        resource_id: 'mixed-case',
        metadata: { note: 'Needle Mixed Case' },
        created_at: '2026-01-01T00:00:02.000Z',
      },
      {
        ...baseEntry,
        owned_by_user_id: other.id,
        resource_id: 'other-account',
        metadata: { note: 'needle other account' },
        created_at: '2026-01-01T00:00:01.000Z',
      },
    ]);

    const caller = await createSessionCallerForUser(viewer.id);
    const allMatches = await caller.securityAuditLog.list({ fuzzySearch: 'needle' });
    expect(allMatches.logs.map(log => log.resource_id)).toEqual([
      'literal-percent',
      'percent-wildcard',
      'literal-underscore',
      'underscore-wildcard',
      'mixed-case',
    ]);
    expect(allMatches.hasNext).toBe(false);

    const escapedPercent = await caller.securityAuditLog.list({ fuzzySearch: '100%' });
    expect(escapedPercent.logs.map(log => log.resource_id)).toEqual(['literal-percent']);

    const escapedUnderscore = await caller.securityAuditLog.list({ fuzzySearch: '100_' });
    expect(escapedUnderscore.logs.map(log => log.resource_id)).toEqual(['literal-underscore']);

    const executeSpy = jest.spyOn(db, 'execute');
    const selectSpy = jest.spyOn(db, 'select');
    const structured = await listSecurityAuditLogs(
      { userId: viewer.id },
      { fuzzySearch: 'needle' },
      false
    );

    expect(structured.logs.map(log => log.resource_id)).toEqual([
      'literal-percent',
      'percent-wildcard',
      'literal-underscore',
      'underscore-wildcard',
      'mixed-case',
    ]);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(executeSpy.mock.calls[0]?.[0] as never);
    expect(query.sql).toContain('fuzzy_candidates AS MATERIALIZED');
    expect(query.sql).toContain('metadata IS NOT NULL');
    expect(query.sql).toContain('ILIKE');
    expect(query.sql).not.toContain('COALESCE');
    expect(query.params).toContain(5001);
    executeSpy.mockRestore();
    selectSpy.mockRestore();
  });

  it('advances the cursor past a truncated scan in both directions', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-window@example.test' });
    const baseTime = '2026-02-01T00:00:00.000Z';
    await db.execute(sql`
      INSERT INTO security_audit_log (
        owned_by_user_id, action, resource_type, resource_id, metadata, created_at
      )
      SELECT
        ${user.id}::text,
        ${SecurityAuditLogAction.ConfigUpdated}::text,
        'security_config',
        'window-' || g,
        CASE
          WHEN g = 1 THEN '{"note":"deep needle"}'::jsonb
          WHEN g = 5005 THEN '{"note":"newer needle"}'::jsonb
          ELSE NULL
        END,
        ${baseTime}::timestamptz + make_interval(secs => g)
      FROM generate_series(1, 5005) AS g
    `);

    const executeSpy = jest.spyOn(db, 'execute');
    const olderPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'deep needle' },
      false
    );
    expect(olderPage.logs).toEqual([]);
    expect(olderPage.hasNext).toBe(true);
    expect(olderPage.oldestTimestamp).toMatch(/^2026-02-01T00:00:05\.000000Z\|[0-9a-f-]{36}$/);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const olderQuery = new PgDialect().sqlToQuery(executeSpy.mock.calls[0]?.[0] as never);
    expect(olderQuery.sql).toContain('fuzzy_candidates AS MATERIALIZED');
    expect(olderQuery.sql).toContain('LIMIT');
    expect(olderQuery.params).toContain(5001);
    executeSpy.mockRestore();

    const olderNextPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'deep needle', before: olderPage.oldestTimestamp ?? undefined },
      false
    );
    expect(olderNextPage.logs.map(log => log.resource_id)).toEqual(['window-1']);
    expect(olderNextPage.hasNext).toBe(false);
    expect(olderNextPage.oldestTimestamp).toMatch(/^2026-02-01T00:00:01\.000000Z\|[0-9a-f-]{36}$/);

    const newerPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'newer needle', after: baseTime },
      false
    );
    expect(newerPage.logs).toEqual([]);
    expect(newerPage.hasNext).toBe(true);
    expect(newerPage.newestTimestamp).toMatch(/^2026-02-01T01:23:21\.000000Z\|[0-9a-f-]{36}$/);

    const newerNextPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'newer needle', after: newerPage.newestTimestamp ?? undefined },
      false
    );
    expect(newerNextPage.logs.map(log => log.resource_id)).toEqual(['window-5005']);
    expect(newerNextPage.hasNext).toBe(false);
    expect(newerNextPage.newestTimestamp).toMatch(/^2026-02-01T01:23:25\.000000Z\|[0-9a-f-]{36}$/);
  });

  it('preserves ties and previous-page state across empty truncated windows', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-ties@example.test' });
    const tiedTime = '2026-02-02T00:00:00.000000Z';
    await db.execute(sql`
      INSERT INTO security_audit_log (
        id, owned_by_user_id, action, resource_type, resource_id, metadata, created_at
      )
      SELECT
        ('00000000-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid,
        ${user.id}::text,
        ${SecurityAuditLogAction.ConfigUpdated}::text,
        'security_config',
        'tie-' || g,
        CASE WHEN g = 1 THEN '{"note":"tied needle"}'::jsonb ELSE NULL END,
        ${tiedTime}::timestamptz
      FROM generate_series(1, 10003) AS g
    `);

    const firstPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'tied needle' },
      false
    );
    expect(firstPage.logs).toEqual([]);
    expect(firstPage.hasNext).toBe(true);
    expect(firstPage.hasPrevious).toBe(false);
    expect(firstPage.oldestTimestamp).toMatch(/^2026-02-02T00:00:00\.000000Z\|/);

    const middlePage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'tied needle', before: firstPage.oldestTimestamp ?? undefined },
      false
    );
    expect(middlePage.logs).toEqual([]);
    expect(middlePage.hasNext).toBe(true);
    expect(middlePage.hasPrevious).toBe(true);

    const lastPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'tied needle', before: middlePage.oldestTimestamp ?? undefined },
      false
    );
    expect(lastPage.logs.map(log => log.resource_id)).toEqual(['tie-1']);
    expect(lastPage.hasNext).toBe(false);
    expect(lastPage.hasPrevious).toBe(true);
  });

  it('preserves microsecond timestamp precision at the scan boundary', async () => {
    const user = await insertTestUser({ google_user_email: 'fuzzy-micros@example.test' });
    const baseTime = '2026-02-03T00:00:00.000000Z';
    await db.execute(sql`
      INSERT INTO security_audit_log (
        id, owned_by_user_id, action, resource_type, resource_id, metadata, created_at
      )
      SELECT
        ('00000000-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid,
        ${user.id}::text,
        ${SecurityAuditLogAction.ConfigUpdated}::text,
        'security_config',
        'micro-' || g,
        CASE WHEN g = 1 THEN '{"note":"micro needle"}'::jsonb ELSE NULL END,
        ${baseTime}::timestamptz + (g * 100) * interval '1 microsecond'
      FROM generate_series(1, 5002) AS g
    `);

    const firstPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'micro needle' },
      false
    );
    expect(firstPage.logs).toEqual([]);
    expect(firstPage.hasNext).toBe(true);
    expect(firstPage.oldestTimestamp).toMatch(/^2026-02-03T00:00:00\.000200Z\|/);

    const nextPage = await listSecurityAuditLogs(
      { userId: user.id },
      { fuzzySearch: 'micro needle', before: firstPage.oldestTimestamp ?? undefined },
      false
    );
    expect(nextPage.logs.map(log => log.resource_id)).toEqual(['micro-1']);
    expect(nextPage.hasNext).toBe(false);
  });
});

describe('securityAuditLog chunked export', () => {
  afterEach(cleanupDbForTest);

  it('exports every tied-timestamp row across chunks and emits compact JSON', async () => {
    const user = await insertTestUser({ google_user_email: 'chunk-export@example.test' });
    const tiedTime = '2026-03-01T12:00:00.000Z';
    const endTime = '2026-03-02T00:00:00.000Z';
    await db.execute(sql`
      INSERT INTO security_audit_log (
        owned_by_user_id, action, resource_type, resource_id, metadata, created_at
      )
      SELECT
        ${user.id}::text,
        ${SecurityAuditLogAction.ConfigUpdated}::text,
        'security_config',
        'chunk-' || g,
        jsonb_build_object('index', g),
        ${tiedTime}::timestamptz
      FROM generate_series(1, 520) AS g
    `);

    const actor = {
      id: user.id,
      google_user_email: user.google_user_email,
      google_user_name: user.google_user_name,
    };

    const selectSpy = jest.spyOn(db, 'select');
    const jsonExport = await exportSecurityAuditLogs({
      owner: { userId: user.id },
      input: { format: 'json', endTime },
      callerReadsStaffActors: false,
      actor,
    });
    expect(selectSpy).toHaveBeenCalledTimes(2);
    selectSpy.mockRestore();

    expect(jsonExport.rowCount).toBe(520);
    expect(jsonExport.data).not.toContain('\n');
    expect(jsonExport.data).toBe(JSON.stringify(JSON.parse(jsonExport.data)));
    const jsonIds = (JSON.parse(jsonExport.data) as Array<{ resource_id: string }>).map(
      log => log.resource_id
    );
    expect(new Set(jsonIds).size).toBe(520);
    expect(jsonIds.sort()).toEqual(
      Array.from({ length: 520 }, (_, index) => `chunk-${index + 1}`).sort()
    );

    const csvExport = await exportSecurityAuditLogs({
      owner: { userId: user.id },
      input: { format: 'csv', endTime },
      callerReadsStaffActors: false,
      actor,
    });
    expect(csvExport.rowCount).toBe(520);
    const csvLines = csvExport.data.split('\n');
    expect(csvLines).toHaveLength(521);
    expect(csvLines[0]).toBe(
      'id,timestamp,action,actor_id,actor_email,actor_name,resource_type,resource_id,before_state,after_state,metadata'
    );
    const csvIds = csvLines.slice(1).map(line => /"(chunk-\d+)"/.exec(line)?.[1]);
    expect(csvIds.every(Boolean)).toBe(true);
    expect(new Set(csvIds).size).toBe(520);
    expect(csvIds.sort()).toEqual(
      Array.from({ length: 520 }, (_, index) => `chunk-${index + 1}`).sort()
    );

    let auditEntries: Array<{ metadata: unknown }> = [];
    for (let attempt = 0; attempt < 100 && auditEntries.length < 2; attempt++) {
      auditEntries = await db
        .select({ metadata: security_audit_log.metadata })
        .from(security_audit_log)
        .where(
          and(
            eq(security_audit_log.owned_by_user_id, user.id),
            eq(security_audit_log.action, SecurityAuditLogAction.AuditLogExported)
          )
        );
      if (auditEntries.length < 2) await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(auditEntries).toHaveLength(2);
    expect(
      auditEntries
        .map(entry => (entry.metadata as { rowCount?: number }).rowCount)
        .sort((left, right) => (left ?? 0) - (right ?? 0))
    ).toEqual([520, 520]);
  });
});
