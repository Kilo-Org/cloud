import '@/tests/setup/mock-device-session-realtime';
import { afterEach, beforeAll, beforeEach, describe, test, expect } from '@jest/globals';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  admin_action_audit_logs,
  enrichment_data,
  kilo_pass_subscriptions,
  kilocode_users,
  internal_read_proxy_revocations,
  organization_sso_domains,
  passkey_credentials,
  session_step_up_proofs,
  transactional_email_log,
  modelStats,
  user_admin_notes,
  user_auth_provider,
} from '@kilocode/db/schema';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import {
  createDeletionInProgressBlockedReason,
  createRetiredInternalBotBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import type Stripe from 'stripe';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminRouter } from './admin-router';
import { endUtsBrowserSessionsOf } from '@/lib/auth/uts-sign-out-everywhere';
import { resetAdminNetworkConfigForTest } from '@kilocode/web-shared/lib/admin/admin-network';
import { getAllUserProviders } from '@/lib/user';
import { lockAndFindConflictingPrimaryMailbox } from '@kilocode/web-shared/lib/mailbox-claim';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import {
  resetAccountToMagicLink,
  SuperadminRecoveryForbiddenError,
} from '@/lib/user/account-recovery';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  openAiChatGptConnectorCacheGeneration,
  readOpenAiChatGptConnectorCache,
  writeOpenAiChatGptConnectorCache,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { insertTestModelStats } from '@/tests/helpers/model-stats.helper';

const testRouter = createTRPCRouter({ admin: adminRouter });
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@/lib/auth/uts-sign-out-everywhere', () => ({
  endUtsBrowserSessionsOf: jest.fn(async () => true),
  requiresUtsSignOutConfirmation: jest.fn(() => true),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionServingEnvironment: jest.fn(() => 'development'),
}));

const mockDeliverReadProxyRevocationRow = jest.fn<
  Promise<'delivered'>,
  [unknown, { deadlineMs?: number }?]
>(async () => 'delivered' as const);
const mockDrainPendingReadProxyRevocations = jest.fn<
  Promise<{ attempted: number; delivered: number; failed: number }>,
  [number?, { deadlineMs?: number }?]
>(async () => ({
  attempted: 0,
  delivered: 0,
  failed: 0,
}));
const mockAfterCallbacks: Array<() => Promise<void>> = [];

jest.mock('@/lib/internal-read-proxy/revocation-outbox', () => ({
  deliverReadProxyRevocationRow: (row: unknown, options?: { deadlineMs?: number }) =>
    mockDeliverReadProxyRevocationRow(row, options),
  drainPendingReadProxyRevocations: (limit?: number, options?: { deadlineMs?: number }) =>
    mockDrainPendingReadProxyRevocations(limit, options),
}));
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (callback: () => Promise<void>) => {
    mockAfterCallbacks.push(callback);
  },
}));

async function kiloPassAuditRows(targetUserId: string, outcome: 'success' | 'failure' = 'success') {
  const rows = await db
    .select()
    .from(admin_action_audit_logs)
    .where(eq(admin_action_audit_logs.action, 'kilo_pass.cancel_refund'));
  return rows.filter(row => row.target_id === targetUserId && row.outcome === outcome);
}

async function getBlockState(id: string) {
  return db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, id),
    columns: {
      blocked_reason: true,
      blocked_at: true,
      blocked_by_kilo_user_id: true,
      api_token_pepper: true,
    },
  });
}

let stripeClient: Stripe;
beforeAll(async () => {
  stripeClient = await getStripeClient();
});

describe('admin.users.updateBlockStatus', () => {
  test('blocking a user rotates the api_token_pepper', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.users.updateBlockStatus({
      userId: user.id,
      blocked_reason: 'manual admin block',
    });
    expect(result).toEqual({ success: true });

    const after = await getBlockState(user.id);
    expect(after?.blocked_reason).toBe('manual admin block');
    expect(after?.blocked_by_kilo_user_id).toBe(admin.id);
    expect(after?.blocked_at).not.toBeNull();
    expect(after?.api_token_pepper).toEqual(expect.any(String));
    expect(after?.api_token_pepper).not.toBe('initial-pepper');
  });

  test('unblocking clears block fields and leaves the pepper untouched', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({
      api_token_pepper: 'blocked-pepper',
      blocked_reason: 'previously blocked',
      blocked_at: new Date().toISOString(),
    });

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.users.updateBlockStatus({
      userId: user.id,
      blocked_reason: null,
    });
    expect(result).toEqual({ success: true });

    const after = await getBlockState(user.id);
    expect(after?.blocked_reason).toBeNull();
    expect(after?.blocked_at).toBeNull();
    expect(after?.blocked_by_kilo_user_id).toBeNull();
    // Unblock must not rotate the pepper (it is not a revocation event).
    expect(after?.api_token_pepper).toBe('blocked-pepper');
  });

  test('refuses to block a superadmin account', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'super-pepper',
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.updateBlockStatus({
        userId: superadmin.id,
        blocked_reason: 'abuse',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const after = await getBlockState(superadmin.id);
    expect(after?.blocked_reason).toBeNull();
    expect(after?.blocked_at).toBeNull();
    expect(after?.api_token_pepper).toBe('super-pepper');
  });

  test('refuses to block with a reserved account-deletion prefix', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.updateBlockStatus({
        userId: user.id,
        blocked_reason: createDeletionInProgressBlockedReason(new Date()),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const after = await getBlockState(user.id);
    expect(after?.blocked_reason).toBeNull();
    expect(after?.api_token_pepper).toBe('initial-pepper');
  });

  test('blocking an already-blocked user preserves the original block and pepper', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({
      api_token_pepper: 'first-block-pepper',
      blocked_reason: 'first reason',
      blocked_at: new Date().toISOString(),
    });

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.updateBlockStatus({
      userId: user.id,
      blocked_reason: 'second reason',
    });

    const after = await getBlockState(user.id);
    // Existing block is never overwritten; the original reason and pepper stand.
    expect(after?.blocked_reason).toBe('first reason');
    expect(after?.api_token_pepper).toBe('first-block-pepper');
  });

  test('unblocking a deletion-in-progress user is refused and leaves fields intact', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = new Date().toISOString();
    const blockedReason = createDeletionInProgressBlockedReason(new Date(blockedAt));
    const user = await insertTestUser({
      api_token_pepper: 'deleting-pepper',
      blocked_reason: blockedReason,
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.updateBlockStatus({
        userId: user.id,
        blocked_reason: null,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const after = await getBlockState(user.id);
    expect(after?.blocked_reason).toBe(blockedReason);
    expect(after?.blocked_at).not.toBeNull();
    expect(after?.blocked_by_kilo_user_id).toBe(admin.id);
    expect(after?.api_token_pepper).toBe('deleting-pepper');
  });

  test('unblocking a soft-deleted user is refused and leaves fields intact', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = new Date().toISOString();
    const blockedReason = createSoftDeletedBlockedReason(new Date(blockedAt));
    const user = await insertTestUser({
      api_token_pepper: 'deleted-pepper',
      blocked_reason: blockedReason,
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.updateBlockStatus({
        userId: user.id,
        blocked_reason: null,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const after = await getBlockState(user.id);
    expect(after?.blocked_reason).toBe(blockedReason);
    expect(after?.blocked_at).not.toBeNull();
    expect(after?.blocked_by_kilo_user_id).toBe(admin.id);
    expect(after?.api_token_pepper).toBe('deleted-pepper');
  });
});

async function getAdminActionAudits(actorId: string) {
  return db
    .select()
    .from(admin_action_audit_logs)
    .where(eq(admin_action_audit_logs.actor_id, actorId));
}

describe('admin action audit logging', () => {
  test('unblocking records who lifted the block and the block it replaced', async () => {
    const blocker = await insertTestUser({ is_admin: true });
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = new Date().toISOString();
    const user = await insertTestUser({
      blocked_reason: 'abuse',
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: blocker.id,
    });

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.updateBlockStatus({ userId: user.id, blocked_reason: null });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'user.unblock',
      target_type: 'user',
      target_id: user.id,
      metadata: {
        previousBlockedReason: 'abuse',
        previousBlockedByKiloUserId: blocker.id,
      },
    });
    expect(audits[0]?.metadata?.previousBlockedAt).toEqual(expect.any(String));
  });

  test('blocking and no-op unblocks record whether they changed the user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.updateBlockStatus({ userId: user.id, blocked_reason: null });
    await caller.admin.users.updateBlockStatus({ userId: user.id, blocked_reason: 'abuse' });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'user.unblock',
          target_id: user.id,
          metadata: expect.objectContaining({ changed: false }),
        }),
        expect.objectContaining({
          action: 'user.block',
          target_id: user.id,
          metadata: { changed: true },
        }),
      ])
    );
  });

  test('a timestamp-only block is unchanged in the manual block audit', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ blocked_at: '2025-01-01T00:00:00.000Z' });
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.users.updateBlockStatus({ userId: user.id, blocked_reason: 'abuse' });

    expect(await getAdminActionAudits(admin.id)).toMatchObject([
      { action: 'user.block', target_id: user.id, metadata: { changed: false } },
    ]);
  });

  test('unblocking a timestamp-only block invalidates the cached connector result', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ blocked_at: '2025-01-01T00:00:00.000Z' });
    writeOpenAiChatGptConnectorCache(user.id, true, openAiChatGptConnectorCacheGeneration());
    expect(readOpenAiChatGptConnectorCache(user.id)).toBe(true);

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.updateBlockStatus({ userId: user.id, blocked_reason: null });

    expect(readOpenAiChatGptConnectorCache(user.id)).toBeNull();
  });

  test('bulk unblock records one audit row per unblocked user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = '2026-01-15T12:00:00.000Z';
    const users = await Promise.all(
      [0, 1].map(() =>
        insertTestUser({
          blocked_reason: 'bulk spam wave',
          blocked_at: blockedAt,
          blocked_by_kilo_user_id: admin.id,
        })
      )
    );

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.bulkBlock.unblockRecentBlock({
      blocked_reason: 'bulk spam wave',
      date: '2026-01-15',
      blocked_by_kilo_user_id: admin.id,
    });
    expect(result).toEqual({ updatedCount: 2 });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits.map(audit => audit.target_id).sort()).toEqual(users.map(u => u.id).sort());
    expect(audits.every(audit => audit.action === 'user.unblock')).toBe(true);
  });

  test('bulk unblock skips blocked admin and superadmin accounts', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = '2026-01-15T12:00:00.000Z';
    const blockedAdmin = await insertTestUser({
      is_admin: true,
      blocked_reason: 'bulk spam wave',
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });
    const blockedSuperadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      blocked_reason: 'bulk spam wave',
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });
    const regular = await insertTestUser({
      blocked_reason: 'bulk spam wave',
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.bulkBlock.unblockRecentBlock({
      blocked_reason: 'bulk spam wave',
      date: '2026-01-15',
      blocked_by_kilo_user_id: admin.id,
    });
    expect(result).toEqual({ updatedCount: 1 });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits.map(audit => audit.target_id)).toEqual([regular.id]);
    const blockedAdminState = await getBlockState(blockedAdmin.id);
    expect(blockedAdminState).toMatchObject({
      blocked_reason: 'bulk spam wave',
      blocked_by_kilo_user_id: admin.id,
    });
    expect(new Date(blockedAdminState!.blocked_at!).toISOString()).toBe(blockedAt);
    const blockedSuperadminState = await getBlockState(blockedSuperadmin.id);
    expect(blockedSuperadminState).toMatchObject({
      blocked_reason: 'bulk spam wave',
      blocked_by_kilo_user_id: admin.id,
    });
    expect(new Date(blockedSuperadminState!.blocked_at!).toISOString()).toBe(blockedAt);
    expect(await getBlockState(regular.id)).toMatchObject({
      blocked_reason: null,
      blocked_at: null,
      blocked_by_kilo_user_id: null,
    });
  });

  test('bulk unblock of only admin accounts records one summary row', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = '2026-01-15T12:00:00.000Z';
    await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      blocked_reason: 'only privileged wave',
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.bulkBlock.unblockRecentBlock({
      blocked_reason: 'only privileged wave',
      date: '2026-01-15',
      blocked_by_kilo_user_id: admin.id,
    });
    expect(result).toEqual({ updatedCount: 0 });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits).toEqual([
      expect.objectContaining({
        action: 'user.unblock',
        outcome: 'success',
        target_type: null,
        target_id: null,
        message: 'Unblocked users via bulk unblock: no users affected',
        metadata: expect.objectContaining({ previousBlockedReason: 'only privileged wave' }),
      }),
    ]);
  });

  test('a bulk unblock that matches no users records one summary row', async () => {
    const admin = await insertTestUser({ is_admin: true });

    const caller = await createSessionCallerForUser(admin.id);
    const result = await caller.admin.bulkBlock.unblockRecentBlock({
      blocked_reason: 'no such wave',
      date: '2026-01-15',
      blocked_by_kilo_user_id: admin.id,
    });
    expect(result).toEqual({ updatedCount: 0 });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits).toEqual([
      expect.objectContaining({
        action: 'user.unblock',
        outcome: 'success',
        target_type: null,
        target_id: null,
        message: 'Unblocked users via bulk unblock: no users affected',
        metadata: expect.objectContaining({ previousBlockedReason: 'no such wave' }),
      }),
    ]);
  });

  test.each([
    ['soft-deleted', createSoftDeletedBlockedReason(new Date('2026-01-15T12:00:00.000Z'))],
    [
      'deletion-in-progress',
      createDeletionInProgressBlockedReason(new Date('2026-01-15T12:00:00.000Z')),
    ],
    [
      'retired internal bot',
      createRetiredInternalBotBlockedReason('legacy', new Date('2026-01-15T12:00:00.000Z')),
    ],
    ['service-account-deleted', 'service-account-deleted'],
  ])('bulk unblock refuses %s block reasons with a failure audit row', async (_label, reason) => {
    const admin = await insertTestUser({ is_admin: true });
    const blockedAt = '2026-01-15T12:00:00.000Z';
    const user = await insertTestUser({
      blocked_reason: reason,
      blocked_at: blockedAt,
      blocked_by_kilo_user_id: admin.id,
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.bulkBlock.unblockRecentBlock({
        blocked_reason: reason,
        date: '2026-01-15',
        blocked_by_kilo_user_id: admin.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await getBlockState(user.id)).toMatchObject({
      blocked_reason: reason,
      blocked_by_kilo_user_id: admin.id,
    });
    expect(await getAdminActionAudits(admin.id)).toEqual([
      expect.objectContaining({
        action: 'user.unblock',
        outcome: 'failure',
        metadata: expect.objectContaining({
          bulk: true,
          previousBlockedReason: reason,
          previousBlockedDate: '2026-01-15',
          previousBlockedByKiloUserId: admin.id,
          errorCode: 'FORBIDDEN',
        }),
      }),
    ]);
  });

  test('a refused unblock records a failure row under user.unblock', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({
      blocked_reason: createSoftDeletedBlockedReason(new Date()),
      blocked_at: new Date().toISOString(),
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.updateBlockStatus({ userId: user.id, blocked_reason: null })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await getAdminActionAudits(admin.id)).toEqual([
      expect.objectContaining({
        action: 'user.unblock',
        outcome: 'failure',
        target_id: user.id,
        metadata: { blocking: false, errorCode: 'FORBIDDEN' },
      }),
    ]);
  });

  test('API key reset and session sign-out are recorded against the target user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.resetAPIKey({ userId: user.id });
    await caller.admin.users.signOutBrowserSessions({ userId: user.id });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits.map(audit => audit.action).sort()).toEqual([
      'user.api_key.reset',
      'user.browser_sessions.revoke',
    ]);
    expect(audits.every(audit => audit.target_id === user.id)).toBe(true);

    // Each action sent the account owner one notice, and the admin none.
    const notices = await db
      .select({
        userId: transactional_email_log.user_id,
        key: transactional_email_log.idempotency_key,
      })
      .from(transactional_email_log)
      .where(eq(transactional_email_log.email_type, 'security_notice'));
    const forUser = notices.filter(notice => notice.userId === user.id);
    expect(forUser.map(notice => notice.key?.split(':')[0]).sort()).toEqual([
      'api_key_reset',
      'browser_sessions_revoked',
    ]);
    expect(notices.some(notice => notice.userId === admin.id)).toBe(false);
    // The outbox rows reference the user; a later suite in this worker that
    // deletes every user would hit them.
    await deleteTransactionalEmailLogForUsers([user.id]);
  });

  test('an unconfirmed UTS browser sign-out leaves the pepper and the success audit untouched', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createSessionCallerForUser(admin.id);
    jest.mocked(endUtsBrowserSessionsOf).mockResolvedValueOnce(false);

    await expect(
      caller.admin.users.signOutBrowserSessions({ userId: user.id })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updated?.web_session_pepper).toBe('pepper-before-sign-out');
    // The completion row and its message are written only after the withdrawal is confirmed.
    const audits = await getAdminActionAudits(admin.id);
    expect(audits.filter(audit => audit.outcome === 'success')).toEqual([]);
  });

  test('keys staff sign-outs by the target primary pepper so a retry republishes the same batch', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createSessionCallerForUser(admin.id);
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);

    // UTS committed the batch but its publication failed: the pepper and the success audit stay.
    endSessions.mockResolvedValueOnce(false);
    await expect(
      caller.admin.users.signOutBrowserSessions({ userId: user.id })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    const untouched = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(untouched?.web_session_pepper).toBe('pepper-before-sign-out');
    expect((await getAdminActionAudits(admin.id)).filter(row => row.outcome === 'success')).toEqual(
      []
    );

    // The retry names the exact batch the first attempt committed, so UTS republishes it.
    await caller.admin.users.signOutBrowserSessions({ userId: user.id });
    const rotated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(rotated?.web_session_pepper).not.toBe('pepper-before-sign-out');

    // The pepper rotated, so a later staff sign-out names its own batch instead of replaying one
    // that already ended.
    await caller.admin.users.signOutBrowserSessions({ userId: user.id });
    const endedSessions = endSessions.mock.calls.map(call => call[2]);
    expect(endedSessions).toEqual([
      `staff:${admin.id}:pepper:pepper-before-sign-out`,
      `staff:${admin.id}:pepper:pepper-before-sign-out`,
      `staff:${admin.id}:pepper:${rotated?.web_session_pepper}`,
    ]);
    expect(
      (await getAdminActionAudits(admin.id)).filter(row => row.outcome === 'success')
    ).toHaveLength(2);
  });

  test('reuses one attempt id for a retry and gives a separate staff confirmation its own batch', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createSessionCallerForUser(admin.id);
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const attemptA = '00000000-0000-4000-8000-00000000000a';
    const attemptB = '00000000-0000-4000-8000-00000000000b';

    // Two staff confirmations fail to publish while the target's pepper stays unchanged.
    endSessions.mockResolvedValueOnce(false);
    await expect(
      caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptA })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    endSessions.mockResolvedValueOnce(false);
    await expect(
      caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptB })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(
      (await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) }))
        ?.web_session_pepper
    ).toBe('pepper-before-sign-out');

    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptA });
    const endedSessions = endSessions.mock.calls.map(call => call[2]);
    expect(endedSessions).toEqual([
      `staff:${admin.id}:attempt:${attemptA}`,
      `staff:${admin.id}:attempt:${attemptB}`,
      `staff:${admin.id}:attempt:${attemptA}`,
    ]);
    expect(endedSessions[2]).toBe(endedSessions[0]);
    expect(endedSessions[1]).not.toBe(endedSessions[0]);
  });

  test('replays a staff attempt id without rotating the pepper again or sending a second notice', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createSessionCallerForUser(admin.id);
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const attemptA = '00000000-0000-4000-8000-00000000000a';
    const attemptB = '00000000-0000-4000-8000-00000000000b';
    const pepper = async () =>
      (
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
          columns: { web_session_pepper: true },
        })
      )?.web_session_pepper;
    const notices = async () =>
      (
        await db
          .select({ id: transactional_email_log.id })
          .from(transactional_email_log)
          .where(
            and(
              eq(transactional_email_log.user_id, user.id),
              eq(transactional_email_log.email_type, 'security_notice')
            )
          )
      ).length;

    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptA });
    const rotated = await pepper();
    expect(rotated).not.toBe('pepper-before-sign-out');
    expect(await notices()).toBe(1);

    // The response was lost, so staff retry the same confirmation: the durable Web receipt
    // short-circuits before calling UTS (even if UTS is unavailable), keeps the target's pepper,
    // and sends no second notice.
    endSessions.mockResolvedValue(false);
    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptA });
    expect(endSessions).toHaveBeenCalledTimes(1);
    expect(await pepper()).toBe(rotated);
    expect(await notices()).toBe(1);

    // A separate staff confirmation calls UTS, rotates, and notices again.
    endSessions.mockResolvedValue(true);
    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptB });
    expect(endSessions).toHaveBeenCalledTimes(2);
    expect(await pepper()).not.toBe(rotated);
    expect(await notices()).toBe(2);
    await deleteTransactionalEmailLogForUsers([user.id]);
  });

  test('leaves a session created after a later staff attempt alive when an earlier attempt retries', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ web_session_pepper: 'pepper-before-sign-out' });
    const caller = await createSessionCallerForUser(admin.id);
    const endSessions = jest.mocked(endUtsBrowserSessionsOf);
    endSessions.mockReset();
    endSessions.mockResolvedValue(true);
    const attemptA = '00000000-0000-4000-8000-00000000000a';
    const attemptB = '00000000-0000-4000-8000-00000000000b';
    const pepper = async () =>
      (
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
          columns: { web_session_pepper: true },
        })
      )?.web_session_pepper;
    const notices = async () =>
      (
        await db
          .select({ id: transactional_email_log.id })
          .from(transactional_email_log)
          .where(
            and(
              eq(transactional_email_log.user_id, user.id),
              eq(transactional_email_log.email_type, 'security_notice')
            )
          )
      ).length;

    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptA });
    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptB });
    const pepperAfterB = await pepper();
    expect(pepperAfterB).not.toBe('pepper-before-sign-out');
    expect(await notices()).toBe(2);

    // A fresh sign-in after B owns a new step-up proof bound to the pepper B installed.
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: user.id,
        credential_id: `attempt-retry-${crypto.randomUUID()}`,
        public_key: 'unused',
      })
      .returning({ id: passkey_credentials.id });
    if (!credential) throw new Error('Failed to insert test passkey credential');
    const [proof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('attempt-retry-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credential.id,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      .returning({ id: session_step_up_proofs.id });
    if (!proof) throw new Error('Failed to insert test step-up proof');

    // A's response was lost; the delayed retry must not rotate B's pepper, revoke the new proof,
    // or send the owner a third notice.
    await caller.admin.users.signOutBrowserSessions({ userId: user.id, attemptId: attemptA });
    expect(await pepper()).toBe(pepperAfterB);
    const [storedProof] = await db
      .select({ revokedAt: session_step_up_proofs.revoked_at })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof.id));
    expect(storedProof?.revokedAt).toBeNull();
    expect(await notices()).toBe(2);
    await deleteTransactionalEmailLogForUsers([user.id]);
  });

  test('balance recompute is recorded against the target user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.recomputeBalances({ userId: user.id, dryRun: false });

    const audits = await getAdminActionAudits(admin.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'user.balance.recompute',
      outcome: 'success',
      actor_id: admin.id,
      target_type: 'user',
      target_id: user.id,
      message: 'admin.users.recomputeBalances',
      metadata: { dryRun: false },
    });
  });
});

describe('admin.users.releaseEmailAddress', () => {
  test.each([false, true])(
    'releases a rowless duplicate with normalized email stored: %s and preserves the retained account',
    async hasNormalizedEmail => {
      const email = `Retained.${crypto.randomUUID()}@example.com`;
      const normalizedEmail = email.toLowerCase();
      const admin = await insertTestUser({ is_admin: true });
      const retained = await insertTestUser({
        id: crypto.randomUUID(),
        google_user_email: email,
        normalized_email: normalizedEmail,
        hosted_domain: hosted_domain_specials.email,
      });
      const duplicate = await insertTestUser({
        id: hasNormalizedEmail ? crypto.randomUUID() : 'rowless-email-account',
        google_user_email: email.toUpperCase(),
        normalized_email: hasNormalizedEmail ? normalizedEmail : null,
        email_domain: 'example.com',
        hosted_domain: hosted_domain_specials.email,
        api_token_pepper: 'unchanged-key',
      });

      await expect(getAllUserProviders(normalizedEmail)).resolves.toEqual({
        kind: 'ambiguous',
      });

      const caller = await createSessionCallerForUser(admin.id);
      await expect(
        caller.admin.users.releaseEmailAddress({
          userId: duplicate.id,
          expectedEmail: duplicate.google_user_email,
        })
      ).resolves.toEqual({ success: true });

      const released = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, duplicate.id),
      });
      expect(released).toBeDefined();
      if (!released) throw new Error('Released user not found');
      expect(released).toEqual({
        ...duplicate,
        google_user_email: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@released\.invalid$/
        ),
        normalized_email: null,
        email_domain: 'released.invalid',
        updated_at: expect.any(String),
      });
      await expect(
        db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, retained.id) })
      ).resolves.toEqual(retained);
      await expect(getAllUserProviders(normalizedEmail)).resolves.toMatchObject({
        kind: 'found',
        user: { kiloUserId: retained.id },
      });
    }
  );

  test('refuses a duplicate with a linked provider without changing its email', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const duplicate = await insertTestUser({
      google_user_email: 'linked-duplicate@example.com',
      normalized_email: 'linked-duplicate@example.com',
    });
    await insertTestUser({ normalized_email: 'linked-duplicate@example.com' });
    await db.insert(user_auth_provider).values({
      kilo_user_id: duplicate.id,
      provider: 'google',
      provider_account_id: `google-${duplicate.id}`,
      email: duplicate.google_user_email,
      avatar_url: '',
      hosted_domain: null,
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: duplicate.id,
        expectedEmail: duplicate.google_user_email,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/linked provider/),
    });

    await expect(
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, duplicate.id) })
    ).resolves.toMatchObject({ google_user_email: 'linked-duplicate@example.com' });
  });

  test('rejects a stale confirmation without changing the account', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const duplicate = await insertTestUser({
      google_user_email: 'stale-original@example.com',
      normalized_email: 'stale-original@example.com',
    });
    await insertTestUser({ normalized_email: 'stale-current@example.com' });
    await db
      .update(kilocode_users)
      .set({
        google_user_email: 'stale-current@example.com',
        normalized_email: 'stale-current@example.com',
      })
      .where(eq(kilocode_users.id, duplicate.id));

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: duplicate.id,
        expectedEmail: 'stale-original@example.com',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/changed/) });

    await expect(
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, duplicate.id) })
    ).resolves.toMatchObject({
      google_user_email: 'stale-current@example.com',
      normalized_email: 'stale-current@example.com',
    });
  });

  test('refuses an account with a non-email inferred login method', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const duplicate = await insertTestUser({
      google_user_email: 'inferred-google@example.com',
      normalized_email: 'inferred-google@example.com',
      hosted_domain: hosted_domain_specials.non_workspace_google_account,
    });
    await insertTestUser({ normalized_email: 'inferred-google@example.com' });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: duplicate.id,
        expectedEmail: duplicate.google_user_email,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/inferred email/),
    });
  });

  test('requires a current cross-account email conflict', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser({
      hosted_domain: hosted_domain_specials.email,
      normalized_email: 'no-conflict@example.com',
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: target.id,
        expectedEmail: target.google_user_email,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/does not conflict/),
    });

    await expect(
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, target.id) })
    ).resolves.toMatchObject({ google_user_email: target.google_user_email });
  });

  test('blocks a release behind the primary-mailbox advisory lock held by a claim', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const email = `Locked.Release.${crypto.randomUUID()}@example.com`;
    const normalizedEmail = normalizeEmail(email);
    await insertTestUser({
      google_user_email: email,
      normalized_email: normalizedEmail,
      hosted_domain: hosted_domain_specials.email,
    });
    const duplicate = await insertTestUser({
      id: crypto.randomUUID(),
      google_user_email: email.toUpperCase(),
      normalized_email: normalizedEmail,
      email_domain: 'example.com',
      hosted_domain: hosted_domain_specials.email,
    });
    const caller = await createSessionCallerForUser(admin.id);

    let signalAcquired!: () => void;
    const acquired = new Promise<void>(resolve => {
      signalAcquired = resolve;
    });
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>(resolve => {
      releaseHolder = resolve;
    });
    const holder = db.transaction(async tx => {
      await lockAndFindConflictingPrimaryMailbox(tx, email, normalizedEmail);
      signalAcquired();
      await holderGate;
    });

    await acquired;
    const release = caller.admin.users.releaseEmailAddress({
      userId: duplicate.id,
      expectedEmail: duplicate.google_user_email,
    });
    let outcome: string;
    try {
      outcome = await Promise.race([
        release.then(
          () => 'settled',
          () => 'settled'
        ),
        new Promise<string>(resolve => setTimeout(() => resolve('blocked'), 500)),
      ]);
      expect(outcome).toBe('blocked');
    } finally {
      releaseHolder();
      await holder;
    }
    await expect(release).resolves.toEqual({ success: true });
  });

  test('serializes simultaneous releases for the same normalized email', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const first = await insertTestUser({
      id: crypto.randomUUID(),
      google_user_email: 'First.Candidate@gmail.com',
      normalized_email: 'firstcandidate@gmail.com',
      hosted_domain: hosted_domain_specials.email,
    });
    const second = await insertTestUser({
      id: crypto.randomUUID(),
      google_user_email: 'FIRSTCANDIDATE@gmail.com',
      normalized_email: 'firstcandidate@gmail.com',
      hosted_domain: hosted_domain_specials.email,
    });
    const caller = await createSessionCallerForUser(admin.id);
    const results = await Promise.allSettled([
      caller.admin.users.releaseEmailAddress({
        userId: first.id,
        expectedEmail: first.google_user_email,
      }),
      caller.admin.users.releaseEmailAddress({
        userId: second.id,
        expectedEmail: second.google_user_email,
      }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: 'BAD_REQUEST' });
    const candidates = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.normalized_email, 'firstcandidate@gmail.com'));
    expect(candidates).toHaveLength(1);
    expect([first.id, second.id]).toContain(candidates[0]?.id);
  });

  test('refuses self-targeting and missing users', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: admin.id,
        expectedEmail: admin.google_user_email,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/own email/) });
    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: 'missing-release-email-user',
        expectedEmail: 'missing@example.com',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'User not found' });
  });

  test.each([
    ['deleting', createDeletionInProgressBlockedReason(new Date())],
    ['deleted', createSoftDeletedBlockedReason(new Date())],
  ])('refuses a %s user', async (_state, blocked_reason) => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser({
      google_user_email: `release-${crypto.randomUUID()}@example.com`,
      hosted_domain: hosted_domain_specials.email,
      blocked_reason,
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: target.id,
        expectedEmail: target.google_user_email,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/deleted or deleting/),
    });
  });

  test('refuses an already released email address', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser({
      google_user_email: `${crypto.randomUUID()}@released.invalid`,
      normalized_email: null,
      email_domain: 'released.invalid',
      hosted_domain: hosted_domain_specials.email,
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: target.id,
        expectedEmail: target.google_user_email,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'Email address is already released' });
  });

  test('refuses an email address managed by organization SSO', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organization = await createOrganization(
      `Release email SSO ${crypto.randomUUID()}`,
      admin.id
    );
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: 'sso-release.example.com',
    });
    const target = await insertTestUser({
      google_user_email: 'member@sso-release.example.com',
      normalized_email: 'member@sso-release.example.com',
      hosted_domain: hosted_domain_specials.email,
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: target.id,
        expectedEmail: target.google_user_email,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/organization SSO/),
    });
  });

  test('requires admin access', async () => {
    const nonAdmin = await insertTestUser({ is_admin: false });
    const target = await insertTestUser();
    const caller = await createSessionCallerForUser(nonAdmin.id);

    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: target.id,
        expectedEmail: target.google_user_email,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Admin access required' });
  });
});

describe('admin.cancelAndRefundKiloPass', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function insertActiveKiloPass(kiloUserId: string, stripeSubscriptionId: string) {
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: kiloUserId,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 1,
      started_at: new Date().toISOString(),
      ended_at: null,
      next_yearly_issue_at: null,
    });
  }

  test('refuses a platform admin who is not a superadmin', async () => {
    const platformAdmin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser();
    await insertActiveKiloPass(target.id, `sub_guard_${crypto.randomUUID()}`);

    const caller = await createSessionCallerForUser(platformAdmin.id);
    await expect(
      caller.admin.users.cancelAndRefundKiloPass({ userId: target.id, reason: 'policy' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Superadmin access required' });

    const [subRow] = await db
      .select()
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.kilo_user_id, target.id));
    expect(subRow?.status).toBe('active');
    expect(await kiloPassAuditRows(target.id)).toEqual([]);
  });

  test('a superadmin cancels and refunds, and the refund is attributed', async () => {
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser();
    const subscriptionId = `sub_refund_${crypto.randomUUID()}`;
    await insertActiveKiloPass(target.id, subscriptionId);

    jest.spyOn(stripeClient.subscriptions, 'cancel').mockResolvedValue({} as never);
    jest.spyOn(stripeClient.invoices, 'list').mockResolvedValue({
      data: [{ id: 'in_admin_router' }],
    } as never);
    jest.spyOn(stripeClient.invoicePayments, 'list').mockResolvedValue({
      data: [{ payment: { payment_intent: 'pi_admin_router' } }],
    } as never);
    jest.spyOn(stripeClient.refunds, 'create').mockResolvedValue({ amount: 1900 } as never);

    const caller = await createSessionCallerForUser(superadmin.id);
    const result = await caller.admin.users.cancelAndRefundKiloPass({
      userId: target.id,
      reason: 'chargeback reported by victim@example.com',
    });

    expect(result).toEqual({
      success: true,
      refundedAmountCents: 1900,
      balanceResetAmountUsd: null,
      alreadyBlocked: false,
      blockOutcome: 'blocked',
    });

    const audits = await kiloPassAuditRows(target.id);
    expect(audits).toEqual([
      expect.objectContaining({
        actor_id: superadmin.id,
        target_type: 'user',
        target_id: target.id,
        message: 'Cancelled Kilo Pass and refunded the latest payment',
        metadata: expect.objectContaining({ reason: 'chargeback reported by [redacted-email]' }),
      }),
    ]);
    expect(JSON.stringify(audits[0]?.metadata)).not.toContain('example.com');

    // The block reason and the admin note hold the same text an admin can read,
    // so they carry the same replaced address.
    const blockState = await getBlockState(target.id);
    expect(blockState?.blocked_reason).toBe('chargeback reported by [redacted-email]');
    const notes = await db
      .select()
      .from(user_admin_notes)
      .where(eq(user_admin_notes.kilo_user_id, target.id));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note_content).toContain('Reason: chargeback reported by [redacted-email]');
    expect(notes[0]?.note_content).not.toContain('victim@example.com');
  });

  test('a cancellation with no refundable payment is recorded as such', async () => {
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser();
    await insertActiveKiloPass(target.id, `sub_no_invoice_${crypto.randomUUID()}`);

    jest.spyOn(stripeClient.subscriptions, 'cancel').mockResolvedValue({} as never);
    jest.spyOn(stripeClient.invoices, 'list').mockResolvedValue({ data: [] } as never);

    const caller = await createSessionCallerForUser(superadmin.id);
    const result = await caller.admin.users.cancelAndRefundKiloPass({
      userId: target.id,
      reason: 'policy',
    });
    expect(result).toEqual({
      success: true,
      refundedAmountCents: null,
      balanceResetAmountUsd: null,
      alreadyBlocked: false,
      blockOutcome: 'blocked',
    });

    const audits = await kiloPassAuditRows(target.id);
    expect(audits).toEqual([
      expect.objectContaining({
        actor_id: superadmin.id,
        message: 'Cancelled Kilo Pass with no refundable payment',
      }),
    ]);
  });

  test('does not block a superadmin target and records the outcome', async () => {
    const actor = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser({ is_admin: true, is_super_admin: true });
    await insertActiveKiloPass(target.id, `sub_target_super_${crypto.randomUUID()}`);

    jest.spyOn(stripeClient.subscriptions, 'cancel').mockResolvedValue({} as never);
    jest.spyOn(stripeClient.invoices, 'list').mockResolvedValue({ data: [] } as never);

    const caller = await createSessionCallerForUser(actor.id);
    const result = await caller.admin.users.cancelAndRefundKiloPass({
      userId: target.id,
      reason: 'policy',
    });

    expect(result).toEqual({
      success: true,
      refundedAmountCents: null,
      balanceResetAmountUsd: null,
      alreadyBlocked: false,
      blockOutcome: 'superadmin_not_blocked',
    });

    const blockState = await getBlockState(target.id);
    expect(blockState?.blocked_reason).toBeNull();
    expect(blockState?.blocked_at).toBeNull();
    const notes = await db
      .select()
      .from(user_admin_notes)
      .where(eq(user_admin_notes.kilo_user_id, target.id));
    expect(notes[0]?.note_content).toContain('Account is a superadmin and was not blocked.');

    const audits = await kiloPassAuditRows(target.id);
    expect(audits).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({
          alreadyBlocked: false,
          blockOutcome: 'superadmin_not_blocked',
        }),
      }),
    ]);
  });

  test('refuses a reserved account-deletion prefix before calling Stripe', async () => {
    const actor = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser();
    const subscriptionId = `sub_reserved_${crypto.randomUUID()}`;
    await insertActiveKiloPass(target.id, subscriptionId);

    const cancelMock = jest
      .spyOn(stripeClient.subscriptions, 'cancel')
      .mockResolvedValue({} as never);
    const refundMock = jest
      .spyOn(stripeClient.refunds, 'create')
      .mockResolvedValue({ amount: 1900 } as never);

    const caller = await createSessionCallerForUser(actor.id);
    await expect(
      caller.admin.users.cancelAndRefundKiloPass({
        userId: target.id,
        reason: createDeletionInProgressBlockedReason(new Date()),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(cancelMock).not.toHaveBeenCalled();
    expect(refundMock).not.toHaveBeenCalled();
    const [subRow] = await db
      .select()
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, subscriptionId));
    expect(subRow?.status).toBe('active');
    expect(await getBlockState(target.id)).toEqual({
      blocked_reason: null,
      blocked_at: null,
      blocked_by_kilo_user_id: null,
      api_token_pepper: target.api_token_pepper,
    });
  });

  test('a refund that fails after the subscription was cancelled records only a failure row', async () => {
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser();
    await insertActiveKiloPass(target.id, `sub_fail_${crypto.randomUUID()}`);

    jest.spyOn(stripeClient.subscriptions, 'cancel').mockResolvedValue({} as never);
    jest.spyOn(stripeClient.invoices, 'list').mockResolvedValue({
      data: [{ id: 'in_admin_router_fail' }],
    } as never);
    jest.spyOn(stripeClient.invoicePayments, 'list').mockResolvedValue({
      data: [{ payment: { payment_intent: 'pi_admin_router_fail' } }],
    } as never);
    jest.spyOn(stripeClient.refunds, 'create').mockRejectedValue(new Error('Stripe boom'));

    const caller = await createSessionCallerForUser(superadmin.id);
    await expect(
      caller.admin.users.cancelAndRefundKiloPass({ userId: target.id, reason: 'chargeback' })
    ).rejects.toThrow('Stripe boom');

    expect(await kiloPassAuditRows(target.id)).toEqual([]);
    expect(await kiloPassAuditRows(target.id, 'failure')).toEqual([
      expect.objectContaining({
        actor_id: superadmin.id,
        target_id: target.id,
        // tRPC wraps an error that is not a TRPCError, so its code is the one the client sees.
        metadata: { reason: 'chargeback', errorCode: 'INTERNAL_SERVER_ERROR' },
      }),
    ]);
  });

  test('rejects a reason longer than the bounded length', async () => {
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });

    const caller = await createSessionCallerForUser(superadmin.id);
    await expect(
      caller.admin.users.cancelAndRefundKiloPass({
        userId: 'length-bound-target',
        reason: 'x'.repeat(501),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(await kiloPassAuditRows('length-bound-target')).toEqual([]);
    // The input never parsed, so the failure row names no target.
    const [failure] = await getAdminActionAudits(superadmin.id);
    expect(failure).toMatchObject({
      action: 'kilo_pass.cancel_refund',
      outcome: 'failure',
      target_type: null,
      target_id: null,
      metadata: { errorCode: 'BAD_REQUEST' },
    });
  });
});

describe('admin.syncProviders manual sync', () => {
  // Setting VERCEL_ENV makes the admin network check enforce, which refuses
  // every admin outside Vercel, so these callers act as Vercel requests from an
  // allowed address.
  const originalVercel = process.env.VERCEL;
  const originalVercelEnv = process.env.VERCEL_ENV;
  const originalNetworks = process.env.ADMIN_ALLOWED_NETWORKS;
  const allowedAddress = { 'x-vercel-forwarded-for': '203.0.113.7' };

  beforeEach(() => {
    process.env.VERCEL = '1';
    process.env.ADMIN_ALLOWED_NETWORKS = '203.0.113.0/24';
    resetAdminNetworkConfigForTest();
  });

  afterEach(() => {
    const env: Record<string, string | undefined> = process.env;
    for (const [key, value] of [
      ['VERCEL', originalVercel],
      ['VERCEL_ENV', originalVercelEnv],
      ['ADMIN_ALLOWED_NETWORKS', originalNetworks],
    ] as const) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    resetAdminNetworkConfigForTest();
  });

  test('is disabled in production', async () => {
    process.env.VERCEL_ENV = 'production';
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id, { headers: allowedAddress });

    await expect(caller.admin.syncProviders.getManualSyncEnabled()).resolves.toBe(false);
    await expect(caller.admin.syncProviders.triggerSync()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.admin.syncProviders.triggerDirectByokSync()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.admin.syncProviders.triggerMetadataCacheRefresh()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test.each(['preview', 'development'])('is enabled when VERCEL_ENV is %s', async vercelEnv => {
    process.env.VERCEL_ENV = vercelEnv;
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id, { headers: allowedAddress });

    await expect(caller.admin.syncProviders.getManualSyncEnabled()).resolves.toBe(true);
  });
});

describe('admin.modelStats.list', () => {
  const searchPrefix = `model-stats-list-${crypto.randomUUID()}`;
  const createdIds: string[] = [];

  afterEach(async () => {
    if (createdIds.length > 0) {
      await db.delete(modelStats).where(inArray(modelStats.id, createdIds));
      createdIds.length = 0;
    }
  });

  test('returns only rendered columns with pagination and lastUpdated independent of page offset', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const older = await insertTestModelStats({
      name: `${searchPrefix} A`,
      openrouterId: `${searchPrefix}-a`,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      openrouterData: {
        id: `${searchPrefix}-a`,
        name: 'wide blob',
        description: 'x'.repeat(10_000),
      } as never,
    });
    const newer = await insertTestModelStats({
      name: `${searchPrefix} B`,
      openrouterId: `${searchPrefix}-b`,
      isActive: true,
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    });
    createdIds.push(older.id, newer.id);

    const firstPage = await caller.admin.modelStats.list({
      page: 1,
      limit: 1,
      sortBy: 'name',
      sortOrder: 'asc',
      search: searchPrefix,
    });

    expect(firstPage.models).toHaveLength(1);
    expect(firstPage.models[0]!.name).toBe(`${searchPrefix} A`);
    expect(Object.keys(firstPage.models[0]!).sort()).toEqual([
      'aaSlug',
      'codingIndex',
      'createdAt',
      'id',
      'isActive',
      'isFeatured',
      'isStealth',
      'name',
      'openrouterId',
      'slug',
      'updatedAt',
    ]);
    expect(firstPage.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(firstPage.lastUpdated).not.toBeNull();

    const outOfRange = await caller.admin.modelStats.list({
      page: 5,
      limit: 1,
      sortBy: 'name',
      sortOrder: 'asc',
      search: searchPrefix,
    });

    expect(outOfRange.models).toEqual([]);
    expect(outOfRange.pagination).toEqual({ page: 5, limit: 1, total: 2, totalPages: 2 });
    expect(outOfRange.lastUpdated).toBe(firstPage.lastUpdated);
  });

  test('preserves search, isActive filtering, and sorting', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const active = await insertTestModelStats({
      name: `${searchPrefix} Active`,
      openrouterId: `${searchPrefix}-active`,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const inactive = await insertTestModelStats({
      name: `${searchPrefix} Inactive`,
      openrouterId: `${searchPrefix}-inactive`,
      isActive: false,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    createdIds.push(active.id, inactive.id);

    const activeOnly = await caller.admin.modelStats.list({
      page: 1,
      limit: 10,
      sortBy: 'createdAt',
      sortOrder: 'desc',
      search: searchPrefix,
      isActive: 'true',
    });

    expect(activeOnly.models.map(model => model.id)).toEqual([active.id]);
    expect(activeOnly.pagination.total).toBe(1);

    const all = await caller.admin.modelStats.list({
      page: 1,
      limit: 10,
      sortBy: 'createdAt',
      sortOrder: 'desc',
      search: searchPrefix,
    });

    expect(all.models.map(model => model.id)).toEqual([inactive.id, active.id]);
    expect(all.pagination.total).toBe(2);
  });

  test('returns zero total and null lastUpdated when no rows match', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);

    const result = await caller.admin.modelStats.list({
      page: 1,
      limit: 10,
      sortBy: 'name',
      sortOrder: 'asc',
      search: `${searchPrefix}-missing`,
    });

    expect(result.models).toEqual([]);
    expect(result.pagination).toEqual({ page: 1, limit: 10, total: 0, totalPages: 0 });
    expect(result.lastUpdated).toBeNull();
  });
});

describe('admin.modelStats.triggerSync', () => {
  test('preserves summary fields returned by the sync endpoint', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const summary = {
      success: true,
      duration: '42ms',
      newModels: 2,
      updatedModels: 3,
      totalProcessed: 5,
      newModelIds: ['model-a', 'model-b'],
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(Response.json(summary, { status: 200 }));

    try {
      await expect(caller.admin.modelStats.triggerSync()).resolves.toEqual(summary);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('admin.users.addNote', () => {
  test('returns the note author without credential or token columns', async () => {
    const appStoreAccountToken = crypto.randomUUID();
    const admin = await insertTestUser({
      is_admin: true,
      google_user_name: 'Note Author',
      api_token_pepper: 'add-note-api-pepper',
      web_session_pepper: 'add-note-web-pepper',
      app_store_account_token: appStoreAccountToken,
    });
    const target = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    const note = await caller.admin.users.addNote({
      kilo_user_id: target.id,
      noteContent: 'checked billing history',
    });

    expect(note.admin_kilo_user).toEqual({
      id: admin.id,
      google_user_name: 'Note Author',
      google_user_email: admin.google_user_email,
    });
    const serialized = JSON.stringify(note);
    expect(serialized).not.toContain('add-note-api-pepper');
    expect(serialized).not.toContain('add-note-web-pepper');
    expect(serialized).not.toContain(appStoreAccountToken);
  });
});

describe('admin.users.deleteNote step-up binding', () => {
  const webSessionId = 'delete-note-web-session';

  beforeEach(() => {
    setAdminStepUpEnabledForTest(true);
  });
  afterEach(() => {
    setAdminStepUpEnabledForTest(undefined);
  });

  async function insertNote(adminId: string, ownerId: string) {
    const [note] = await db
      .insert(user_admin_notes)
      .values({ kilo_user_id: ownerId, note_content: 'note', admin_kilo_user_id: adminId })
      .returning({ id: user_admin_notes.id });
    return note!.id;
  }

  /** A proof minted for deleting one note: the hash the guard computes for that request. */
  async function insertDeleteNoteProof(adminId: string, noteId: string) {
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: adminId,
        credential_id: `delete-note-${crypto.randomUUID()}`,
        public_key: 'unused-public-key',
      })
      .returning();
    const verifiedAt = new Date();
    const [proof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: adminId,
        session_id_hash: hashWebSessionId(webSessionId),
        method: 'webauthn_uv',
        passkey_credential_id: credential!.id,
        purpose: 'operation',
        action_binding_hash: hashStepUpBinding('sensitive_write', {
          surface: 'trpc',
          route: 'admin.users.deleteNote',
          method: 'mutation',
          target: { kind: 'none', id: noteId },
        }),
        verified_at: verifiedAt.toISOString(),
        expires_at: new Date(verifiedAt.getTime() + 5 * 60_000).toISOString(),
      })
      .returning({ id: session_step_up_proofs.id });
    return proof!.id;
  }

  async function proofConsumedAt(proofId: string) {
    const [row] = await db
      .select({ consumedAt: session_step_up_proofs.consumed_at })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proofId));
    return row?.consumedAt ?? null;
  }

  async function noteExists(noteId: string) {
    const rows = await db
      .select({ id: user_admin_notes.id })
      .from(user_admin_notes)
      .where(eq(user_admin_notes.id, noteId));
    return rows.length === 1;
  }

  async function stepUpRefusal(promise: Promise<unknown>) {
    const error = await promise.then(
      () => null,
      (rejection: unknown) => rejection
    );
    return error instanceof TRPCError && error.cause instanceof StepUpRequiredError
      ? error.cause
      : null;
  }

  async function deleteNoteAuditRows(actorId: string) {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.action, 'user.note.delete'),
          eq(admin_action_audit_logs.actor_id, actorId)
        )
      );
  }

  test('admits a proof bound to the note it deletes once, and audits the note owner', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const owner = await insertTestUser();
    const noteId = await insertNote(admin.id, owner.id);
    const proofId = await insertDeleteNoteProof(admin.id, noteId);
    const caller = await createSessionCallerForUser(admin.id, { webSessionId });

    await expect(caller.admin.users.deleteNote({ note_id: noteId })).resolves.toEqual({
      success: true,
    });
    expect(await noteExists(noteId)).toBe(false);
    expect(await proofConsumedAt(proofId)).not.toBeNull();
    expect(await deleteNoteAuditRows(admin.id)).toEqual([
      expect.objectContaining({
        outcome: 'success',
        actor_id: admin.id,
        target_type: 'user',
        target_id: owner.id,
        metadata: expect.objectContaining({ noteId }),
      }),
    ]);

    const replay = await stepUpRefusal(caller.admin.users.deleteNote({ note_id: noteId }));
    expect(replay?.code).toBe('MFA_REQUIRED');
  });

  test('refuses a proof bound to another note without spending it', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const owner = await insertTestUser();
    const noteA = await insertNote(admin.id, owner.id);
    const noteB = await insertNote(admin.id, owner.id);
    const proofA = await insertDeleteNoteProof(admin.id, noteA);
    const caller = await createSessionCallerForUser(admin.id, { webSessionId });

    const cause = await stepUpRefusal(caller.admin.users.deleteNote({ note_id: noteB }));
    expect(cause?.code).toBe('MFA_REQUIRED');
    expect(cause?.binding).toMatchObject({
      actionClass: 'sensitive_write',
      route: 'admin.users.deleteNote',
      targetKind: 'none',
      targetId: noteB,
    });
    expect(await noteExists(noteB)).toBe(true);
    expect(await proofConsumedAt(proofA)).toBeNull();
    expect(await deleteNoteAuditRows(admin.id)).toEqual([
      expect.objectContaining({ outcome: 'failure', target_type: null, target_id: null }),
    ]);

    await expect(caller.admin.users.deleteNote({ note_id: noteA })).resolves.toEqual({
      success: true,
    });
    expect(await noteExists(noteB)).toBe(true);
  });
});

test('CI bot provisioning requires step-up', async () => {
  setAdminStepUpEnabledForTest(true);
  try {
    const admin = await insertTestUser({ is_admin: true });
    await db.insert(passkey_credentials).values({
      kilo_user_id: admin.id,
      credential_id: `ci-bot-step-up-${crypto.randomUUID()}`,
      public_key: 'unused-public-key',
    });
    const caller = await createSessionCallerForUser(admin.id, { webSessionId: 'ci-bot-step-up' });

    await expect(caller.admin.internalBotUsers.provisionCiBots({})).rejects.toMatchObject({
      cause: expect.objectContaining({
        code: 'MFA_REQUIRED',
        binding: expect.objectContaining({
          actionClass: 'sensitive_write',
          route: 'admin.internalBotUsers.provisionCiBots',
          // The proof binds the requested limits and overwrite flag (here
          // the empty request) as a digest, never an unbound target.
          targetKind: 'none',
          targetId: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      }),
    });
  } finally {
    setAdminStepUpEnabledForTest(undefined);
  }
});

test('internal bot ensure binds step-up to the bot key and writes no bot row before eligibility', async () => {
  const botRows = () =>
    db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, 'bot-internal-bouncer-watch'));
  const admin = await insertTestUser({ is_admin: true });
  const before = await botRows();

  setAdminStepUpEnabledForTest(true);
  try {
    const [credential] = await db

      .insert(passkey_credentials)
      .values({
        kilo_user_id: admin.id,
        credential_id: `internal-bot-step-up-${crypto.randomUUID()}`,
        public_key: 'unused-public-key',
      })
      .returning({ id: passkey_credentials.id });
    if (!credential) throw new Error('test credential not created');
    const webSessionId = 'internal-bot-step-up';
    const stepUpCaller = await createSessionCallerForUser(admin.id, { webSessionId });
    for (const bot of ['bouncer-watch', 'benchmark'] as const) {
      await expect(
        stepUpCaller.admin.internalBotUsers.ensureInternalBot({ bot })
      ).rejects.toMatchObject({
        cause: expect.objectContaining({
          code: 'MFA_REQUIRED',
          binding: expect.objectContaining({
            actionClass: 'sensitive_write',
            route: 'admin.internalBotUsers.ensureInternalBot',
            targetKind: 'none',
            targetId: bot,
          }),
        }),
      });
    }
    const verifiedAt = new Date();
    await db.insert(session_step_up_proofs).values({
      kilo_user_id: admin.id,
      session_id_hash: hashWebSessionId(webSessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credential.id,
      purpose: 'operation',
      action_binding_hash: hashStepUpBinding('sensitive_write', {
        surface: 'trpc',
        route: 'admin.internalBotUsers.ensureInternalBot',
        method: 'mutation',
        target: { kind: 'none', id: 'benchmark' },
      }),
      verified_at: verifiedAt.toISOString(),
      expires_at: new Date(verifiedAt.getTime() + 5 * 60_000).toISOString(),
    });
    await expect(
      stepUpCaller.admin.internalBotUsers.ensureInternalBot({ bot: 'bouncer-watch' })
    ).rejects.toMatchObject({ cause: expect.objectContaining({ code: 'MFA_REQUIRED' }) });
    await expect(
      stepUpCaller.admin.internalBotUsers.ensureInternalBot({ bot: 'benchmark' })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Internal bot is not eligible in Cloud',
    });
    expect(await botRows()).toEqual(before);
  } finally {
    setAdminStepUpEnabledForTest(undefined);
  }
});

test('internal bot ensure requires both an admin session and enabled admin step-up', async () => {
  setAdminStepUpEnabledForTest(false);
  try {
    const user = await insertTestUser();
    const caller = await createSessionCallerForUser(user.id);
    await expect(
      caller.admin.internalBotUsers.ensureInternalBot({ bot: 'benchmark' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const admin = await insertTestUser({ is_admin: true });
    const adminCaller = await createSessionCallerForUser(admin.id);
    await expect(
      adminCaller.admin.internalBotUsers.ensureInternalBot({ bot: 'benchmark' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Admin step-up must be enabled',
    });
  } finally {
    setAdminStepUpEnabledForTest(undefined);
  }
});

describe('admin.users read-proxy revocation delivery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDeliverReadProxyRevocationRow.mockResolvedValue('delivered');
    mockDrainPendingReadProxyRevocations.mockResolvedValue({
      attempted: 0,
      delivered: 0,
      failed: 0,
    });
    mockAfterCallbacks.length = 0;
  });

  async function runAfterCallbacks() {
    const callbacks = [...mockAfterCallbacks];
    mockAfterCallbacks.length = 0;
    for (const callback of callbacks) {
      await callback();
    }
  }

  async function revocationRowsFor(userId: string) {
    return db
      .select()
      .from(internal_read_proxy_revocations)
      .where(eq(internal_read_proxy_revocations.user_id, userId));
  }

  test('demotion delivers the exact inserted revocation row via after(), not a backlog drain', async () => {
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
    });
    const caller = await createSessionCallerForUser(superadmin.id);

    const before = Date.now();
    const result = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: false,
    });
    expect(result.changed).toBe(true);

    const rows = await revocationRowsFor(target.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: target.id,
      target_generation: 2,
      reason: 'admin_demoted',
    });
    expect(mockDeliverReadProxyRevocationRow).not.toHaveBeenCalled();

    await runAfterCallbacks();

    expect(mockDrainPendingReadProxyRevocations).not.toHaveBeenCalled();
    expect(mockDeliverReadProxyRevocationRow).toHaveBeenCalledTimes(1);
    const [rowArg, optionsArg] = mockDeliverReadProxyRevocationRow.mock.calls[0] ?? [];
    expect(rowArg).toEqual({
      id: rows[0]?.id,
      user_id: target.id,
      target_generation: 2,
      reason: 'admin_demoted',
    });
    expect(optionsArg?.deadlineMs).toBeGreaterThanOrEqual(before + 8_000);
    expect(optionsArg?.deadlineMs).toBeLessThanOrEqual(Date.now() + 8_000);
  });

  test('permission removal delivers the exact inserted revocation row via after(), not a backlog drain', async () => {
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const target = await insertTestUser({
      is_admin: true,
      can_use_internal_read_proxy: true,
    });
    const caller = await createSessionCallerForUser(superadmin.id);

    const result = await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canUseInternalReadProxy: false },
    });
    expect(result.changed).toBe(true);

    const rows = await revocationRowsFor(target.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: target.id,
      target_generation: 2,
      reason: 'permission_revoked',
    });
    expect(mockDeliverReadProxyRevocationRow).not.toHaveBeenCalled();

    await runAfterCallbacks();

    expect(mockDrainPendingReadProxyRevocations).not.toHaveBeenCalled();
    expect(mockDeliverReadProxyRevocationRow).toHaveBeenCalledTimes(1);
    const [rowArg] = mockDeliverReadProxyRevocationRow.mock.calls[0] ?? [];
    expect(rowArg).toEqual({
      id: rows[0]?.id,
      user_id: target.id,
      target_generation: 2,
      reason: 'permission_revoked',
    });
  });
});

describe('superadmin credential-reset protection', () => {
  test('ordinary admin cannot reset credentials, sessions, or email of a superadmin account', async () => {
    const ordinaryAdmin = await insertTestUser({ is_admin: true, is_super_admin: false });
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'super-api-pepper',
      web_session_pepper: 'super-web-pepper',
      google_user_email: `super-${crypto.randomUUID()}@example.com`,
    });
    await db.insert(user_auth_provider).values({
      kilo_user_id: superadmin.id,
      provider: 'google',
      provider_account_id: `google-${crypto.randomUUID()}`,
      email: superadmin.google_user_email,
      avatar_url: '',
    });

    const caller = await createSessionCallerForUser(ordinaryAdmin.id);

    await expect(caller.admin.users.resetAPIKey({ userId: superadmin.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.admin.users.signOutBrowserSessions({ userId: superadmin.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.users.resetToMagicLinkLogin({ userId: superadmin.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.users.releaseEmailAddress({
        userId: superadmin.id,
        expectedEmail: superadmin.google_user_email,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const unchanged = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, superadmin.id),
    });
    expect(unchanged?.api_token_pepper).toBe('super-api-pepper');
    expect(unchanged?.web_session_pepper).toBe('super-web-pepper');
    expect(unchanged?.google_user_email).toBe(superadmin.google_user_email);
    const providers = await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, superadmin.id));
    expect(providers.map(provider => provider.provider)).toContain('google');
  });

  test('resetAccountToMagicLink helper rejects a superadmin target unless allowSuperadmin is true', async () => {
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'helper-api-pepper',
      web_session_pepper: 'helper-web-pepper',
    });

    await expect(resetAccountToMagicLink(superadmin.id)).rejects.toBeInstanceOf(
      SuperadminRecoveryForbiddenError
    );

    const unchanged = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, superadmin.id),
    });
    expect(unchanged?.api_token_pepper).toBe('helper-api-pepper');
    expect(unchanged?.web_session_pepper).toBe('helper-web-pepper');
  });

  test('superadmin can reset API key, browser sessions, and login method of a superadmin account', async () => {
    const actorSuperadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const targetSuperadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'before-api-pepper',
      web_session_pepper: 'before-web-pepper',
      google_user_email: `target-super-${crypto.randomUUID()}@example.com`,
    });

    const caller = await createSessionCallerForUser(actorSuperadmin.id);

    try {
      await expect(
        caller.admin.users.resetAPIKey({ userId: targetSuperadmin.id })
      ).resolves.toMatchObject({ success: true });
      await expect(
        caller.admin.users.signOutBrowserSessions({ userId: targetSuperadmin.id })
      ).resolves.toMatchObject({ success: true });
      await expect(
        caller.admin.users.resetToMagicLinkLogin({ userId: targetSuperadmin.id })
      ).resolves.toMatchObject({ success: true });

      const updated = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, targetSuperadmin.id),
      });
      expect(updated?.api_token_pepper).not.toBe('before-api-pepper');
      expect(updated?.web_session_pepper).not.toBe('before-web-pepper');
    } finally {
      await deleteTransactionalEmailLogForUsers([targetSuperadmin.id]);
    }
  });

  test('signOutBrowserSessions rechecks superadmin status under row lock before ending UTS sessions', async () => {
    const ordinaryAdmin = await insertTestUser({ is_admin: true, is_super_admin: false });
    const target = await insertTestUser({
      is_admin: true,
      is_super_admin: false,
      web_session_pepper: 'before-concurrent-promotion',
    });

    jest.mocked(endUtsBrowserSessionsOf).mockClear();

    // Hold a concurrent transaction locking the target row FOR UPDATE so the
    // pre-read succeeds while is_super_admin is still false, then wait until
    // signOutBrowserSessions is blocked on our transaction's row lock before
    // promoting the target and committing.
    const locked = Promise.withResolvers<number>();
    const gate = Promise.withResolvers<void>();

    const promotionTx = db.transaction(async tx => {
      const pidResult = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, target.id))
        .for('update');
      locked.resolve(pidResult.rows[0]!.pid);
      await gate.promise;
      await tx
        .update(kilocode_users)
        .set({ is_super_admin: true })
        .where(eq(kilocode_users.id, target.id));
    });

    const holderPid = await locked.promise;

    const caller = await createSessionCallerForUser(ordinaryAdmin.id);
    const signOutPromise = caller.admin.users.signOutBrowserSessions({ userId: target.id });

    // Deterministically wait until Postgres reports signOutBrowserSessions is
    // blocked on holderPid's row lock (proving the pre-read already passed).
    for (;;) {
      const waiting = await db.execute<{ waiting: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity
          WHERE pid <> ${holderPid}
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
        ) AS waiting
      `);
      if (waiting.rows[0]?.waiting) break;
    }
    gate.resolve();
    await promotionTx;

    await expect(signOutPromise).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(endUtsBrowserSessionsOf).not.toHaveBeenCalled();

    const unchanged = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
    });
    expect(unchanged?.web_session_pepper).toBe('before-concurrent-promotion');
  });
});

describe('admin.enrichmentData.upsert', () => {
  test('inserts omitted fields as null with timestamps', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    const result = await caller.admin.enrichmentData.upsert({
      user_id: user.id,
      github_enrichment_data: { login: 'octocat' },
    });

    expect(result.success).toBe(true);
    expect(result.data.user_id).toBe(user.id);
    expect(result.data.github_enrichment_data).toEqual({ login: 'octocat' });
    expect(result.data.linkedin_enrichment_data).toBeNull();
    expect(result.data.clay_enrichment_data).toBeNull();
    expect(result.data.created_at).toEqual(expect.any(String));
    expect(result.data.updated_at).toEqual(expect.any(String));
  });

  test('partially updates fields, clears explicit nulls, preserves id/created_at, and refreshes updated_at', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    const initial = await caller.admin.enrichmentData.upsert({
      user_id: user.id,
      github_enrichment_data: { login: 'octocat' },
      linkedin_enrichment_data: { headline: 'engineer' },
      clay_enrichment_data: { company: 'acme' },
    });

    await db
      .update(enrichment_data)
      .set({
        created_at: '2000-01-01T00:00:00.000Z',
        updated_at: '2000-01-01T00:00:00.000Z',
      })
      .where(eq(enrichment_data.user_id, user.id));

    const updated = await caller.admin.enrichmentData.upsert({
      user_id: user.id,
      linkedin_enrichment_data: null,
    });

    expect(updated.data.id).toBe(initial.data.id);
    expect(new Date(updated.data.created_at).getTime()).toBe(
      new Date('2000-01-01T00:00:00.000Z').getTime()
    );
    expect(updated.data.github_enrichment_data).toEqual({ login: 'octocat' });
    expect(updated.data.linkedin_enrichment_data).toBeNull();
    expect(updated.data.clay_enrichment_data).toEqual({ company: 'acme' });
    expect(new Date(updated.data.updated_at).getTime()).toBeGreaterThan(
      new Date('2000-01-01T00:00:00.000Z').getTime()
    );
  });

  test('all-omitted update still executes and refreshes updated_at', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    const initial = await caller.admin.enrichmentData.upsert({
      user_id: user.id,
      github_enrichment_data: { login: 'octocat' },
      clay_enrichment_data: { company: 'acme' },
    });
    await db
      .update(enrichment_data)
      .set({ updated_at: '2000-01-01T00:00:00.000Z' })
      .where(eq(enrichment_data.user_id, user.id));

    const updated = await caller.admin.enrichmentData.upsert({ user_id: user.id });

    expect(updated.data.id).toBe(initial.data.id);
    expect(updated.data.github_enrichment_data).toEqual({ login: 'octocat' });
    expect(updated.data.linkedin_enrichment_data).toBeNull();
    expect(updated.data.clay_enrichment_data).toEqual({ company: 'acme' });
    expect(new Date(updated.data.updated_at).getTime()).toBeGreaterThan(
      new Date('2000-01-01T00:00:00.000Z').getTime()
    );
  });

  test('maps a nonexistent user foreign-key violation to NOT_FOUND', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.enrichmentData.upsert({
        user_id: crypto.randomUUID(),
        github_enrichment_data: { login: 'ghost' },
      })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'User not found',
    });
  });

  test('concurrent first-time upserts with disjoint fields both succeed and merge', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    const [first, second] = await Promise.all([
      caller.admin.enrichmentData.upsert({
        user_id: user.id,
        github_enrichment_data: { login: 'octocat' },
      }),
      caller.admin.enrichmentData.upsert({
        user_id: user.id,
        linkedin_enrichment_data: { headline: 'engineer' },
      }),
    ]);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);

    const rows = await db
      .select()
      .from(enrichment_data)
      .where(eq(enrichment_data.user_id, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.github_enrichment_data).toEqual({ login: 'octocat' });
    expect(rows[0]?.linkedin_enrichment_data).toEqual({ headline: 'engineer' });
    expect(rows[0]?.clay_enrichment_data).toBeNull();
  });
});
