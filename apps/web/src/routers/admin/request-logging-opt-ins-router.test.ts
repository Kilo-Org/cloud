import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  admin_action_audit_logs,
  ai_gateway_request_logging_opt_ins,
  type User,
} from '@kilocode/db/schema';
import {
  getRequestLoggingOptIns,
  type RequestLoggingOptIn,
} from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminRequestLoggingOptInsRouter } from './request-logging-opt-ins-router';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ requestLoggingOptIns: adminRequestLoggingOptInsRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

const DAY_MS = 24 * 60 * 60 * 1000;

function futureIso(days: number) {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

const ONE_DAY_EXPIRY = futureIso(1);
const TWO_DAY_EXPIRY = futureIso(2);
const OVER_LIMIT_EXPIRY = futureIso(31);

let admin: User;
let nonAdmin: User;

function successAudits() {
  return db
    .select()
    .from(admin_action_audit_logs)
    .where(eq(admin_action_audit_logs.outcome, 'success'));
}

function makeOptIn(): RequestLoggingOptIn {
  return {
    id: crypto.randomUUID(),
    target_type: 'account',
    target_id: `oauth/request-logging/${crypto.randomUUID()}`,
    reason: 'Private support details for customer@example.com',
    added_by_email: 'original-opt-in-creator@example.com',
    added_at: new Date().toISOString(),
    errors_only: true,
  };
}

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    is_admin: true,
    can_export_api_request_logs: true,
    google_user_email: 'request-logging-admin@example.com',
    google_user_name: 'Request Logging Admin',
  });
  nonAdmin = await insertTestUser();
});

describe('admin.requestLoggingOptIns', () => {
  it('requires admin access for list, create, and delete without changing state or auditing success', async () => {
    const existing = makeOptIn();
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: [existing] });
    const caller = await createSessionCallerForUser(nonAdmin.id);

    await expect(caller.admin.requestLoggingOptIns.list()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.admin.requestLoggingOptIns.create({
        target_type: 'account',
        target_id: nonAdmin.id,
        reason: 'Investigate errors',
        expires_at: futureIso(1),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.requestLoggingOptIns.delete({ id: existing.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await getRequestLoggingOptIns()).toEqual([existing]);
    expect(await successAudits()).toEqual([]);
  });

  it('requires API request log exporter permission for list, create, and delete without changing state or auditing success', async () => {
    const existing = makeOptIn();
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: [existing] });
    const basicAdmin = await insertTestUser({
      is_admin: true,
      google_user_email: 'basic-admin@example.com',
    });
    const caller = await createSessionCallerForUser(basicAdmin.id);

    await expect(caller.admin.requestLoggingOptIns.list()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.admin.requestLoggingOptIns.create({
        target_type: 'account',
        target_id: nonAdmin.id,
        reason: 'Investigate errors',
        expires_at: futureIso(1),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.requestLoggingOptIns.delete({ id: existing.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await getRequestLoggingOptIns()).toEqual([existing]);
    expect(await successAudits()).toEqual([]);
  });

  it('lists no opt-ins when the singleton is absent without auditing a write', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.admin.requestLoggingOptIns.list()).resolves.toEqual([]);
    expect(await successAudits()).toEqual([]);
  });

  it.each(['account', 'organization'] as const)(
    'creates and deletes an %s opt-in with safe actor-attributed audit records',
    async targetType => {
      const caller = await createSessionCallerForUser(admin.id);
      const targetId =
        targetType === 'account' ? 'oauth/request-logging-target' : crypto.randomUUID();
      const reason = 'Private support details for customer@example.com';
      const startsAt =
        targetType === 'organization'
          ? new Date(Date.now() + 60 * 60 * 1000).toISOString()
          : undefined;
      const expiresAt = futureIso(1);
      const created = await caller.admin.requestLoggingOptIns.create({
        target_type: targetType,
        target_id: ` ${targetId} `,
        reason: ` ${reason} `,
        errors_only: targetType === 'organization',
        ...(targetType === 'organization' ? { starts_at: startsAt } : {}),
        expires_at: expiresAt,
      });

      expect(created).toEqual({
        id: expect.any(String),
        target_type: targetType,
        target_id: targetId,
        reason,
        added_by_email: admin.google_user_email,
        added_at: expect.any(String),
        errors_only: targetType === 'organization',
        starts_at: startsAt,
        expires_at: expiresAt,
      });
      expect(await getRequestLoggingOptIns()).toEqual([created]);
      await expect(caller.admin.requestLoggingOptIns.list()).resolves.toEqual([created]);

      const metadata = {
        opt_in_id: created.id,
        errors_only: targetType === 'organization',
        starts_at: startsAt ?? null,
        expires_at: expiresAt,
      };
      const createAudits = await db.select().from(admin_action_audit_logs);
      expect(createAudits).toHaveLength(1);
      expect(createAudits[0]).toMatchObject({
        action: 'request_logging_opt_in.create',
        actor_id: admin.id,
        actor_email: admin.google_user_email,
        actor_name: admin.google_user_name,
        target_type: targetType === 'account' ? 'user' : 'organization',
        target_id: targetId,
        message: 'Enabled API request logging opt-in',
      });
      expect(createAudits[0]?.metadata).toEqual(metadata);

      const deletingAdmin = await insertTestUser({
        is_admin: true,
        can_export_api_request_logs: true,
        google_user_email: 'request-logging-deleting-admin@example.com',
        google_user_name: 'Deleting Admin',
      });
      const deletingCaller = await createSessionCallerForUser(deletingAdmin.id);
      await expect(
        deletingCaller.admin.requestLoggingOptIns.delete({ id: created.id })
      ).resolves.toEqual({ id: created.id });

      expect(await getRequestLoggingOptIns()).toEqual([]);
      const deleteAudits = await db
        .select()
        .from(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.action, 'request_logging_opt_in.delete'));
      expect(deleteAudits).toHaveLength(1);
      expect(deleteAudits[0]).toMatchObject({
        action: 'request_logging_opt_in.delete',
        actor_id: deletingAdmin.id,
        actor_email: deletingAdmin.google_user_email,
        actor_name: deletingAdmin.google_user_name,
        target_type: targetType === 'account' ? 'user' : 'organization',
        target_id: targetId,
        message: 'Deleted API request logging opt-in',
      });
      expect(deleteAudits[0]?.metadata).toEqual(metadata);
      expect(await db.select().from(admin_action_audit_logs)).toHaveLength(2);
    }
  );

  it('accepts an expiry near the 30-day limit', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const expiresAt = futureIso(29);

    const created = await caller.admin.requestLoggingOptIns.create({
      target_type: 'account',
      target_id: nonAdmin.id,
      reason: 'Investigate errors',
      expires_at: expiresAt,
    });

    expect(created.expires_at).toBe(expiresAt);
    expect(await getRequestLoggingOptIns()).toEqual([created]);
  });

  it('rejects a missing expiry without persisting an opt-in or success audit', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      // @ts-expect-error expires_at is required and rejected at runtime
      caller.admin.requestLoggingOptIns.create({
        target_type: 'account',
        target_id: nonAdmin.id,
        reason: 'Investigate errors',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(await db.select().from(ai_gateway_request_logging_opt_ins)).toEqual([]);
    expect(await successAudits()).toEqual([]);
  });

  it.each([
    ['invalid', 'not-a-date'],
    ['non-ISO', '2099-01-01'],
    ['past', '2020-01-01T00:00:00.000Z'],
    ['over the 30-day limit', OVER_LIMIT_EXPIRY],
  ])(
    'rejects an %s expiry without persisting an opt-in or success audit',
    async (_label, expiresAt) => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.requestLoggingOptIns.create({
          target_type: 'account',
          target_id: nonAdmin.id,
          reason: 'Investigate errors',
          expires_at: expiresAt,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(await db.select().from(ai_gateway_request_logging_opt_ins)).toEqual([]);
      expect(await successAudits()).toEqual([]);
    }
  );

  it.each([
    ['invalid', 'not-a-date', ONE_DAY_EXPIRY],
    ['non-ISO', '2099-01-01', ONE_DAY_EXPIRY],
    ['equal to the expiry', ONE_DAY_EXPIRY, ONE_DAY_EXPIRY],
    ['after the expiry', TWO_DAY_EXPIRY, ONE_DAY_EXPIRY],
  ])(
    'rejects a start %s without persisting an opt-in or success audit',
    async (_label, startsAt, expiresAt) => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.requestLoggingOptIns.create({
          target_type: 'account',
          target_id: nonAdmin.id,
          reason: 'Investigate errors',
          starts_at: startsAt,
          expires_at: expiresAt,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(await db.select().from(ai_gateway_request_logging_opt_ins)).toEqual([]);
      expect(await successAudits()).toEqual([]);
    }
  );

  it('rejects a duplicate with CONFLICT without changing state or auditing success', async () => {
    const existing = makeOptIn();
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: [existing] });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.requestLoggingOptIns.create({
        target_type: existing.target_type,
        target_id: existing.target_id,
        reason: 'A different investigation',
        errors_only: false,
        expires_at: futureIso(1),
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(await getRequestLoggingOptIns()).toEqual([existing]);
    expect(await successAudits()).toEqual([]);
  });

  it('rejects a full active list with BAD_REQUEST without changing state or auditing success', async () => {
    const existing = Array.from({ length: 10 }, () => makeOptIn());
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: existing });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.requestLoggingOptIns.create({
        target_type: 'account',
        target_id: nonAdmin.id,
        reason: 'Investigate errors',
        expires_at: futureIso(1),
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'The limit of 10 active or scheduled request logging opt-ins has been reached.',
    });

    expect(await getRequestLoggingOptIns()).toEqual(existing);
    expect(await successAudits()).toEqual([]);
  });

  it('lists and deletes legacy opt-ins without an expiry', async () => {
    const legacy = makeOptIn();
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: [legacy] });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(caller.admin.requestLoggingOptIns.list()).resolves.toEqual([legacy]);
    await expect(caller.admin.requestLoggingOptIns.delete({ id: legacy.id })).resolves.toEqual({
      id: legacy.id,
    });
    expect(await getRequestLoggingOptIns()).toEqual([]);
  });

  it.each([false, true])(
    'rejects a missing opt-in with NOT_FOUND without auditing success (singleton exists: %s)',
    async singletonExists => {
      const existing = singletonExists ? [makeOptIn()] : [];
      if (singletonExists) {
        await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: existing });
      }
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.requestLoggingOptIns.delete({ id: crypto.randomUUID() })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      expect(await getRequestLoggingOptIns()).toEqual(existing);
      expect(await successAudits()).toEqual([]);
    }
  );
});
