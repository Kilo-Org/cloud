import { afterEach, describe, expect, it } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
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
