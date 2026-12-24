import '@/tests/setup/mock-device-session-realtime';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  return {
    ...actual,
    runHeldWebAuthorityMutation: jest.fn(
      (mutation: Parameters<typeof actual.runHeldWebAuthorityMutation>[0]) =>
        actual.runHeldWebAuthorityMutation(mutation, {
          ready: async () => true,
          command: async (action, request) => ({
            outcome: action === 'prepare' ? 'prepared' : 'committed',
            intent_id: request.intent_id,
            batch_digest: 'b'.repeat(64),
            applied_count: 0,
          }),
          cancel: async () => null,
          effect: async () => true,
        })
    ),
  };
});

import { closeBlockedAccounts } from '@/lib/auth/device-session-realtime';
import { describe, test, expect } from '@jest/globals';
import { bulkBlockUsers, unblockBulkBlockedUsers } from '@/lib/abuse/bulkBlock';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  device_sessions,
  kilocode_users,
  support_access_grant_events,
  support_access_grants,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { count, eq, inArray } from 'drizzle-orm';

const holdEnvKeys = [
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'UTS_WEB_AUTHORITY_HOLD',
] as const;

async function withHoldEnv<T>(work: () => Promise<T>, enabled = true): Promise<T> {
  const saved = Object.fromEntries(holdEnvKeys.map(key => [key, process.env[key]])) as Record<
    (typeof holdEnvKeys)[number],
    string | undefined
  >;
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
  process.env.VERCEL_ENV = 'development';
  process.env.UTS_WEB_AUTHORITY_HOLD = enabled ? 'on' : 'off';
  try {
    return await work();
  } finally {
    for (const key of holdEnvKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else (process.env as Record<string, string | undefined>)[key] = saved[key];
    }
  }
}

async function cleanupHoldFixtures(ids: string[]) {
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
}

describe('bulkBlockUsers (integration)', () => {
  test('blocks 2 via id and 2 via email only when there is no nonsense; with nonsense none are blocked', async () => {
    // Arrange: create 4 users
    const admin = await insertTestUser({ is_admin: true });
    const uById1 = await insertTestUser({ api_token_pepper: 'pepper-1' });
    const uById2 = await insertTestUser({ api_token_pepper: 'pepper-2' });

    const unique1 = `bulkblock-${Date.now()}-${Math.random()}`;
    const unique2 = `bulkblock-${Date.now()}-${Math.random()}`;
    const uByEmail1 = await insertTestUser({
      google_user_email: `${unique1}@example.com`,
      api_token_pepper: 'pepper-3',
    });
    const uByEmail2 = await insertTestUser({
      google_user_email: `${unique2}@example.com`,
      api_token_pepper: 'pepper-4',
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: uByEmail1.id, user_agent: 'BulkBlockTest/1.0' })
      .returning({ id: device_sessions.id });

    const ids = [uById1.id, uById2.id];
    const emails = [uByEmail1.google_user_email, uByEmail2.google_user_email];

    const nonsense = 'non-existent-user@example.com';

    // Case A: include nonsense identifier - expect failure and no users blocked
    const reasonA = 'test-reason-A';
    const resA = await bulkBlockUsers([...ids, ...emails, nonsense], reasonA, admin.id);
    expect(resA.success).toBe(false);
    if (!resA.success) {
      // Should surface at least one error about users not found
      expect(resA.error).toMatch(/not found/);
      // Should suggest valid ids to keep
      expect(resA.foundIds.sort()).toEqual(
        [uById1.id, uById2.id, uByEmail1.id, uByEmail2.id].sort()
      );
    }

    // Verify none of the four users were blocked
    const rowsA = await db
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
        blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
      })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [uById1.id, uById2.id, uByEmail1.id, uByEmail2.id]));

    for (const r of rowsA) {
      expect(r.blocked_reason).toBeNull();
      expect(r.blocked_at).toBeNull();
      expect(r.blocked_by_kilo_user_id).toBeNull();
    }

    // Case B: exclude nonsense - expect success and exactly 4 users blocked
    const reasonB = 'test-reason-B';
    const beforeBlock = Date.now();
    const resB = await bulkBlockUsers([...ids, ...emails], reasonB, admin.id);
    expect(resB.success).toBe(true);
    expect(closeBlockedAccounts).toHaveBeenLastCalledWith(
      expect.arrayContaining([uById1.id, uById2.id, uByEmail1.id, uByEmail2.id]),
      undefined
    );
    if (resB.success) {
      expect(resB.updatedCount).toBe(4);
    }

    // Verify all four users are now blocked with reasonB
    const rowsB = await db
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
        blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
        api_token_pepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [uById1.id, uById2.id, uByEmail1.id, uByEmail2.id]));

    for (const row of rowsB) {
      expect(row.blocked_reason).toBe(reasonB);
      expect(row.blocked_by_kilo_user_id).toBe(admin.id);
      expect(row.blocked_at).not.toBeNull();
      if (row.blocked_at) {
        expect(new Date(row.blocked_at).getTime()).toBeGreaterThanOrEqual(beforeBlock);
      }
    }

    // Each blocked user's pepper is rotated to a fresh, distinct value so their
    // existing API tokens are revoked across every pepper-checking service.
    const rotatedPeppers = rowsB.map(r => r.api_token_pepper);
    for (const pepper of rotatedPeppers) {
      expect(pepper).toEqual(expect.any(String));
    }
    expect(new Set(rotatedPeppers).size).toBe(4);
    expect(rotatedPeppers).not.toContain('pepper-1');
    expect(rotatedPeppers).not.toContain('pepper-2');
    expect(rotatedPeppers).not.toContain('pepper-3');
    expect(rotatedPeppers).not.toContain('pepper-4');
    expect(
      await db.query.device_sessions.findFirst({ where: eq(device_sessions.id, session.id) })
    ).toMatchObject({ revoked_at: expect.any(String), revoked_reason: 'user_blocked' });
  });

  test('skips both types of existing block without changing either group', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const alreadyBlocked = await insertTestUser({
      blocked_at: '2025-01-01T00:00:00.000Z',
      api_token_pepper: 'initial-pepper',
    });
    const reasonOnly = await insertTestUser({ blocked_reason: 'existing reason' });
    const unblocked = await insertTestUser();

    const result = await bulkBlockUsers(
      [alreadyBlocked.id, reasonOnly.id, unblocked.id],
      'new group',
      admin.id
    );

    expect(result).toEqual({
      success: true,
      updatedCount: 1,
      alreadyBlockedCount: 2,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, alreadyBlocked.id) })
    ).toMatchObject({
      blocked_at: alreadyBlocked.blocked_at,
      blocked_reason: null,
      blocked_by_kilo_user_id: null,
      api_token_pepper: 'initial-pepper',
    });
    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, unblocked.id) })
    ).toMatchObject({ blocked_reason: 'new group', blocked_by_kilo_user_id: admin.id });
    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, reasonOnly.id) })
    ).toMatchObject({
      blocked_at: null,
      blocked_reason: 'existing reason',
      api_token_pepper: reasonOnly.api_token_pepper,
    });
  });

  test('commits and reports batches of up to 1,000 while preserving one unblock group', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const ids = Array.from({ length: 2000 }, () => crypto.randomUUID());
    await db.insert(kilocode_users).values(
      ids.map(id => ({
        id,
        google_user_email: `${id}@example.com`,
        google_user_name: 'Bulk Block Test',
        google_user_image_url: '',
        stripe_customer_id: `fixture-${id}`,
      }))
    );
    const reason = `bulk-batch-${crypto.randomUUID()}`;
    const committedCounts: number[] = [];
    const reportedIds: string[] = [];
    const batchSizes: number[] = [];

    jest
      .mocked(closeBlockedAccounts)
      .mockResolvedValueOnce({ 'session-ingest': 3, 'event-service': 2 })
      .mockResolvedValueOnce({ 'session-ingest': 4, 'event-service': 9 });
    const result = await bulkBlockUsers(ids, reason, admin.id, async blockedIds => {
      batchSizes.push(blockedIds.length);
      reportedIds.push(...blockedIds);
      // A separate DB read in the callback can only see committed blocks.
      const [{ total }] = await db
        .select({ total: count() })
        .from(kilocode_users)
        .where(eq(kilocode_users.blocked_reason, reason));
      committedCounts.push(total);
    });

    expect(result).toEqual({
      success: true,
      updatedCount: 2000,
      alreadyBlockedCount: 0,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 7, 'event-service': 11 },
    });
    expect({ batchSizes, committedCounts }).toEqual({
      batchSizes: [1000, 1000],
      committedCounts: [1000, 2000],
    });
    expect(reportedIds.sort()).toEqual(ids.sort());
    const timestamps = await db
      .selectDistinct({ blockedAt: kilocode_users.blocked_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.blocked_reason, reason));
    expect(timestamps).toHaveLength(1);
    const [{ blockedAt }] = timestamps;
    if (!blockedAt) throw new Error('Expected a shared block timestamp');
    const unblocked = await unblockBulkBlockedUsers(reason, blockedAt.slice(0, 10), admin.id);
    expect(unblocked.updatedCount).toBe(2000);
  }, 30_000);

  test('unblocks a grouped bulk block by reason, date, and admin only', async () => {
    const targetDate = '2026-01-15';
    const reason = `test-unblock-${Date.now()}-${Math.random()}`;
    const otherReason = `${reason}-other`;

    const admin = await insertTestUser({ is_admin: true });
    const otherAdmin = await insertTestUser({ is_admin: true });
    const targetUser1 = await insertTestUser();
    const targetUser2 = await insertTestUser();
    const otherReasonUser = await insertTestUser();
    const otherDateUser = await insertTestUser();
    const otherAdminUser = await insertTestUser();

    await db
      .update(kilocode_users)
      .set({
        blocked_reason: reason,
        blocked_at: `${targetDate}T12:00:00.000Z`,
        blocked_by_kilo_user_id: admin.id,
      })
      .where(inArray(kilocode_users.id, [targetUser1.id, targetUser2.id]));

    await db
      .update(kilocode_users)
      .set({
        blocked_reason: otherReason,
        blocked_at: `${targetDate}T12:00:00.000Z`,
        blocked_by_kilo_user_id: admin.id,
      })
      .where(inArray(kilocode_users.id, [otherReasonUser.id]));

    await db
      .update(kilocode_users)
      .set({
        blocked_reason: reason,
        blocked_at: '2026-01-16T12:00:00.000Z',
        blocked_by_kilo_user_id: admin.id,
      })
      .where(inArray(kilocode_users.id, [otherDateUser.id]));

    await db
      .update(kilocode_users)
      .set({
        blocked_reason: reason,
        blocked_at: `${targetDate}T12:00:00.000Z`,
        blocked_by_kilo_user_id: otherAdmin.id,
      })
      .where(inArray(kilocode_users.id, [otherAdminUser.id]));

    const result = await unblockBulkBlockedUsers(reason, targetDate, admin.id);

    expect(result.updatedCount).toBe(2);
    expect([...result.unblockedUserIds].sort()).toEqual([targetUser1.id, targetUser2.id].sort());

    const rows = await db
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
        blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
      })
      .from(kilocode_users)
      .where(
        inArray(kilocode_users.id, [
          targetUser1.id,
          targetUser2.id,
          otherReasonUser.id,
          otherDateUser.id,
          otherAdminUser.id,
        ])
      );

    const usersById = new Map(rows.map(r => [r.id, r]));
    expect(usersById.get(targetUser1.id)?.blocked_reason).toBeNull();
    expect(usersById.get(targetUser1.id)?.blocked_at).toBeNull();
    expect(usersById.get(targetUser1.id)?.blocked_by_kilo_user_id).toBeNull();
    expect(usersById.get(targetUser2.id)?.blocked_reason).toBeNull();
    expect(usersById.get(targetUser2.id)?.blocked_at).toBeNull();
    expect(usersById.get(targetUser2.id)?.blocked_by_kilo_user_id).toBeNull();
    expect(usersById.get(otherReasonUser.id)?.blocked_reason).toBe(otherReason);
    expect(usersById.get(otherDateUser.id)?.blocked_reason).toBe(reason);
    expect(usersById.get(otherAdminUser.id)?.blocked_reason).toBe(reason);
    expect(usersById.get(otherAdminUser.id)?.blocked_by_kilo_user_id).toBe(otherAdmin.id);
  });

  test('does not unblock admin or superadmin accounts in a block group', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const targetDate = '2026-01-15';
    const reason = `test-admin-unblock-${Date.now()}-${Math.random()}`;
    const platformAdmin = await insertTestUser({
      is_admin: true,
      blocked_reason: reason,
      blocked_at: `${targetDate}T12:00:00.000Z`,
      blocked_by_kilo_user_id: admin.id,
    });
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      blocked_reason: reason,
      blocked_at: `${targetDate}T12:00:00.000Z`,
      blocked_by_kilo_user_id: admin.id,
    });
    const regular = await insertTestUser({
      blocked_reason: reason,
      blocked_at: `${targetDate}T12:00:00.000Z`,
      blocked_by_kilo_user_id: admin.id,
    });

    const result = await unblockBulkBlockedUsers(reason, targetDate, admin.id);

    expect(result).toEqual({ updatedCount: 1, unblockedUserIds: [regular.id] });
    for (const privileged of [platformAdmin, superadmin]) {
      const row = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, privileged.id),
      });
      expect(row).toMatchObject({
        blocked_reason: reason,
        blocked_by_kilo_user_id: admin.id,
      });
      expect(new Date(row!.blocked_at!).toISOString()).toBe(`${targetDate}T12:00:00.000Z`);
    }
    const regularRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, regular.id),
    });
    expect(regularRow).toMatchObject({
      blocked_reason: null,
      blocked_at: null,
      blocked_by_kilo_user_id: null,
    });
  });

  test('never unblocks a retired internal bot regardless of account-copy mode', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const targetDate = '2026-12-12';
    const retiredReason = 'retired-internal-bot at 2026-12-12T12:00:00.000Z: legacy KWF';
    const bot = await insertTestUser({
      id: `bot-internal-retired-${crypto.randomUUID().slice(0, 8)}`,
      is_bot: true,
      blocked_reason: retiredReason,
      blocked_at: `${targetDate}T12:00:00.000Z`,
      blocked_by_kilo_user_id: admin.id,
    });

    const result = await unblockBulkBlockedUsers(retiredReason, targetDate, admin.id);

    expect(result).toEqual({ updatedCount: 0, unblockedUserIds: [] });
    const row = await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, bot.id) });
    expect(row?.blocked_reason).toBe(retiredReason);
    expect(row?.blocked_at).not.toBeNull();
  });

  test('revokes open support access grants for bulk-blocked users only', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const targetA = await insertTestUser();
    const targetB = await insertTestUser();
    const other = await insertTestUser();
    const owner = await insertTestUser();
    const orgA = await createTestOrganization(
      `bulk-block-support-a-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const orgB = await createTestOrganization(
      `bulk-block-support-b-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const orgOther = await createTestOrganization(
      `bulk-block-support-other-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const now = new Date();
    const [grantA, grantB, otherGrant] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: targetA.id,
          organization_id: orgA.id,
          action_class: 'support_read',
          status: 'active',
          reason: 'bulk block active support grant',
          requested_duration_seconds: 1800,
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        },
        {
          actor_kilo_user_id: targetB.id,
          organization_id: orgB.id,
          action_class: 'support_read',
          status: 'pending',
          reason: 'bulk block pending support grant',
          requested_duration_seconds: 1800,
          request_expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        },
        {
          actor_kilo_user_id: other.id,
          organization_id: orgOther.id,
          action_class: 'support_read',
          status: 'active',
          reason: 'unrelated user support grant',
          requested_duration_seconds: 1800,
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        },
      ])
      .returning();

    const result = await bulkBlockUsers(
      [targetA.id, targetB.id],
      `bulk support block ${crypto.randomUUID()}`,
      admin.id
    );

    expect(result).toMatchObject({ success: true, updatedCount: 2 });
    const grants = await db
      .select()
      .from(support_access_grants)
      .where(inArray(support_access_grants.id, [grantA!.id, grantB!.id, otherGrant!.id]));
    const byId = new Map(grants.map(grant => [grant.id, grant]));
    for (const id of [grantA!.id, grantB!.id]) {
      expect(byId.get(id)).toMatchObject({
        status: 'revoked',
        revoked_at: expect.any(String),
        revoked_by_kilo_user_id: admin.id,
        request_expires_at: null,
      });
      expect(byId.get(id)?.revoke_reason).toBeTruthy();
    }
    expect(byId.get(otherGrant!.id)).toMatchObject({
      status: 'active',
      revoked_at: null,
      revoke_reason: null,
    });
    const events = await db
      .select()
      .from(support_access_grant_events)
      .where(inArray(support_access_grant_events.grant_id, [grantA!.id, grantB!.id]));
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          grant_id: grantA!.id,
          event_type: 'revoked',
          performed_by_kilo_user_id: admin.id,
        }),
        expect.objectContaining({
          grant_id: grantB!.id,
          event_type: 'revoked',
          performed_by_kilo_user_id: admin.id,
        }),
      ])
    );
  });

  test('refuses to bulk-block when any target is a superadmin', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'super-pepper',
      web_session_pepper: 'super-web-pepper',
    });
    const regular = await insertTestUser({ api_token_pepper: 'regular-pepper' });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: superadmin.id, user_agent: 'BulkBlockTest/1.0' })
      .returning({ id: device_sessions.id });

    const byId = await bulkBlockUsers([superadmin.id, regular.id], 'group', admin.id);
    expect(byId).toEqual({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: [regular.id],
      forbiddenSuperadmin: true,
    });

    const byEmail = await bulkBlockUsers(
      [superadmin.google_user_email, regular.id],
      'group',
      admin.id
    );
    expect(byEmail).toEqual({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: [regular.id],
      forbiddenSuperadmin: true,
    });

    const bySuperadminActor = await bulkBlockUsers(
      [superadmin.id, regular.id],
      'group',
      superadmin.id
    );
    expect(bySuperadminActor).toEqual({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: [regular.id],
      forbiddenSuperadmin: true,
    });

    const alreadyBlockedSuperadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      blocked_reason: 'prior block',
      blocked_at: new Date().toISOString(),
    });
    const withAlreadyBlockedSuperadmin = await bulkBlockUsers(
      [alreadyBlockedSuperadmin.id, regular.id],
      'group',
      admin.id
    );
    expect(withAlreadyBlockedSuperadmin).toEqual({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: [regular.id],
      forbiddenSuperadmin: true,
    });

    const superadminRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, superadmin.id),
    });
    expect(superadminRow).toMatchObject({
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: 'super-pepper',
      web_session_pepper: 'super-web-pepper',
    });
    expect(
      await db.query.device_sessions.findFirst({ where: eq(device_sessions.id, session.id) })
    ).toMatchObject({ revoked_at: null });
    const regularRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, regular.id),
    });
    expect(regularRow).toMatchObject({
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: 'regular-pepper',
    });
  });

  test('skips a target promoted to superadmin between lookup and batch update', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const promoted = await insertTestUser({
      is_admin: true,
      api_token_pepper: 'promoted-pepper',
      web_session_pepper: 'promoted-web-pepper',
    });
    const [promotedSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: promoted.id, user_agent: 'BulkBlockPromotionTest/1.0' })
      .returning({ id: device_sessions.id });
    const regular = await insertTestUser();
    const commitTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      await db
        .update(kilocode_users)
        .set({ is_admin: true, is_super_admin: true })
        .where(eq(kilocode_users.id, promoted.id));
      return commitTransaction(run);
    });
    const blockedIds: string[] = [];
    try {
      const result = await bulkBlockUsers(
        [promoted.id, regular.id],
        'concurrent promotion',
        admin.id,
        async ids => {
          blockedIds.push(...ids);
        }
      );
      expect(result).toEqual({
        success: true,
        updatedCount: 1,
        alreadyBlockedCount: 0,
        skippedCount: 1,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      });
    } finally {
      transaction.mockRestore();
    }
    expect(blockedIds).toEqual([regular.id]);
    const promotedRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, promoted.id),
    });
    expect(promotedRow).toMatchObject({
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: 'promoted-pepper',
      web_session_pepper: 'promoted-web-pepper',
    });
    expect(
      await db.query.device_sessions.findFirst({
        where: eq(device_sessions.id, promotedSession.id),
      })
    ).toMatchObject({ revoked_at: null });
  });

  test('refuses to bulk-block with a reserved account-deletion prefix', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const result = await bulkBlockUsers(
      [target.id],
      createDeletionInProgressBlockedReason(new Date()),
      admin.id
    );

    expect(result).toEqual({
      success: false,
      error: 'Block reason prefix is reserved for account deletion',
      foundIds: [],
    });
    const row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
    });
    expect(row?.blocked_reason).toBeNull();
    expect(row?.api_token_pepper).toBe('initial-pepper');
  });

  test('refuses to bulk-block with the reserved internal-bot retirement prefix', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser();

    const result = await bulkBlockUsers(
      [target.id],
      'retired-internal-bot at 2026-12-12T12:00:00.000Z',
      admin.id
    );

    expect(result).toEqual({
      success: false,
      error: 'Block reason prefix is reserved for internal bot retirement',
      foundIds: [],
    });
    const row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
    });
    expect(row?.blocked_reason).toBeNull();
  });

  test('blocks a mixed hold-enrolled and regular batch and invalidates device session caches', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const heldUser = await insertTestUser({ api_token_pepper: 'bulk-held-pepper' });
    const regularUser = await insertTestUser({ api_token_pepper: 'bulk-regular-pepper' });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: heldUser.id,
      source_version: 40,
      hold_required: true,
    });
    const [heldSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: heldUser.id, user_agent: 'BulkHeld/1.0' })
      .returning({ id: device_sessions.id });
    const [regularSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: regularUser.id, user_agent: 'BulkRegular/1.0' })
      .returning({ id: device_sessions.id });
    resetDeviceSessionCacheForTest();
    expect(await isDeviceSessionActive(heldSession!.id, heldUser.id, async () => true)).toBe(true);
    expect(await isDeviceSessionActive(regularSession!.id, regularUser.id, async () => true)).toBe(
      true
    );
    try {
      const result = await withHoldEnv(() =>
        bulkBlockUsers([heldUser.id, regularUser.id], 'mixed bulk block', admin.id)
      );
      expect(result).toMatchObject({ success: true, updatedCount: 2 });
      for (const user of [heldUser, regularUser]) {
        const row = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
        });
        expect(row?.blocked_reason).toBe('mixed bulk block');
        expect(row?.api_token_pepper).not.toBe(user.api_token_pepper);
      }
      expect(await isDeviceSessionActive(heldSession!.id, heldUser.id, async () => false)).toBe(
        false
      );
      expect(
        await isDeviceSessionActive(regularSession!.id, regularUser.id, async () => false)
      ).toBe(false);
    } finally {
      await cleanupHoldFixtures([heldUser.id, regularUser.id]);
    }
  });

  test('closes sockets for committed non-hold users when a later held user fails', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const heldUser = await insertTestUser({ api_token_pepper: 'failure-held-pepper' });
    const regularUser = await insertTestUser({ api_token_pepper: 'failure-regular-pepper' });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: heldUser.id,
      source_version: 40,
      hold_required: true,
    });
    const close = jest.mocked(closeBlockedAccounts);
    close.mockClear();
    try {
      const result = await withHoldEnv(
        () => bulkBlockUsers([regularUser.id, heldUser.id], 'mixed failure block', admin.id),
        false
      );
      expect(result.success).toBe(false);
      expect(close).toHaveBeenCalledWith([regularUser.id], undefined);
      const regularRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, regularUser.id),
      });
      const heldRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, heldUser.id),
      });
      expect(regularRow?.blocked_reason).toBe('mixed failure block');
      expect(heldRow?.blocked_reason).toBeNull();
    } finally {
      await cleanupHoldFixtures([heldUser.id, regularUser.id]);
    }
  });
});
