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

import { describe, test, expect, beforeEach } from '@jest/globals';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  app_shell_handoff_tokens,
  kilocode_users,
  support_access_grant_events,
  support_access_grants,
  device_auth_requests,
  device_sessions,
  device_refresh_tokens,
  native_attested_keys,
  passkey_credentials,
  session_step_up_proofs,
  user_activity_tokens,
  user_admin_notes,
  user_push_tokens,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  createDeletionInProgressBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { runHeldWebAuthorityMutation } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';

import {
  closeBlockedAccounts,
  scheduleDeviceSessionRealtimeClose,
} from '@/lib/auth/device-session-realtime';
import {
  blockUser,
  blockUsers,
  blockUsersAndCloseSockets,
  runWithUserBlock,
} from '@/lib/user/block';
import { consumeAppShellHandoff, createAppShellHandoff } from '@/lib/app-shell/handoff-token';

const scheduleClose = jest.mocked(scheduleDeviceSessionRealtimeClose);
const holdEnvKeys = [
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'UTS_WEB_AUTHORITY_HOLD',
] as const;

async function withHoldEnv<T>(work: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(holdEnvKeys.map(key => [key, process.env[key]])) as Record<
    (typeof holdEnvKeys)[number],
    string | undefined
  >;
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
  process.env.VERCEL_ENV = 'development';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  try {
    return await work();
  } finally {
    for (const key of holdEnvKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else (process.env as Record<string, string | undefined>)[key] = saved[key];
    }
  }
}

async function withCopyOffEnv<T>(work: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(holdEnvKeys.map(key => [key, process.env[key]])) as Record<
    (typeof holdEnvKeys)[number],
    string | undefined
  >;
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_TARGET_ENV = 'preview';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'off';
  try {
    return await work();
  } finally {
    for (const key of holdEnvKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else (process.env as Record<string, string | undefined>)[key] = saved[key];
    }
  }
}

function wrapTransactionBeforeUpdate(
  tx: DrizzleTransaction,
  beforeUpdate: () => Promise<void>
): DrizzleTransaction {
  let triggered = false;
  const trigger = async () => {
    if (triggered) return;
    triggered = true;
    await beforeUpdate();
  };
  const wrapBuilder = <Builder extends object>(builder: Builder): Builder =>
    new Proxy(builder, {
      get(target, prop) {
        if (prop === 'then') {
          return (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => {
            const run = async () => {
              await trigger();
              const value = await (target as PromiseLike<unknown>);
              return onFulfilled ? onFulfilled(value) : value;
            };
            return onRejected ? run().catch(onRejected) : run();
          };
        }
        if (prop === 'execute') {
          return async () => {
            await trigger();
            return await (target as { execute: () => Promise<unknown> }).execute();
          };
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result: unknown = value.apply(target, args);
            return result && typeof result === 'object' && 'then' in result
              ? wrapBuilder(result as object)
              : result;
          };
        }
        return value;
      },
    }) as Builder;
  return new Proxy(tx, {
    get(target, prop) {
      if (prop === 'update') {
        return (...args: unknown[]) => {
          const builder = (target.update as (...a: unknown[]) => object)(...args);
          return wrapBuilder(builder);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as DrizzleTransaction;
}

function wrapDatabaseTransactions(
  wrapTx: (tx: DrizzleTransaction) => DrizzleTransaction
): typeof db {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'transaction') {
        return (work: (tx: DrizzleTransaction) => Promise<unknown>) =>
          target.transaction(tx => work(wrapTx(tx)));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as typeof db;
}

async function cleanupHoldFixtures(ids: string[]) {
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
}

async function getUser(id: string) {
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

it('does not dispatch a bulk close when the write rolls back', async () => {
  const close = jest.mocked(closeBlockedAccounts);
  close.mockClear();
  await expect(
    blockUsersAndCloseSockets({ where: sql`1 / 0 = 0`, reason: 'test-block' })
  ).rejects.toThrow();
  expect(close).not.toHaveBeenCalled();
});

describe('blockUser (integration)', () => {
  beforeEach(() => {
    scheduleClose.mockClear();
  });

  test('blocks an unblocked user and rotates the api_token_pepper', async () => {
    const actor = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const didBlock = await blockUser({
      kiloUserId: user.id,
      reason: 'manual block',
      blockedByKiloUserId: actor.id,
    });

    expect(didBlock).toBe(true);

    expect(scheduleClose).toHaveBeenCalledWith({ kiloUserId: user.id });

    const after = await getUser(user.id);
    expect(after?.blocked_reason).toBe('manual block');
    expect(after?.blocked_at).not.toBeNull();
    expect(after?.blocked_by_kilo_user_id).toBe(actor.id);
    expect(after?.api_token_pepper).toEqual(expect.any(String));
    expect(after?.api_token_pepper).not.toBe('initial-pepper');
  });

  test('does not block a superadmin and leaves block columns and peppers untouched', async () => {
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'super-pepper',
      web_session_pepper: 'super-web-pepper',
    });

    const didBlock = await blockUser({ kiloUserId: superadmin.id, reason: 'attempt' });

    expect(didBlock).toBe(false);
    expect(scheduleClose).not.toHaveBeenCalled();
    const after = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, superadmin.id),
      columns: {
        blocked_reason: true,
        blocked_at: true,
        blocked_by_kilo_user_id: true,
        api_token_pepper: true,
        web_session_pepper: true,
      },
    });
    expect(after).toEqual({
      blocked_reason: null,
      blocked_at: null,
      blocked_by_kilo_user_id: null,
      api_token_pepper: 'super-pepper',
      web_session_pepper: 'super-web-pepper',
    });
  });

  test.each([
    ['deletion-in-progress', createDeletionInProgressBlockedReason(new Date())],
    ['soft-deleted', createSoftDeletedBlockedReason(new Date())],
    ['leading whitespace', `  ${createDeletionInProgressBlockedReason(new Date())}`],
    ['reserved prefix with trailing whitespace only', 'soft-deleted at '],
  ])(
    'rejects a reserved account-deletion block reason without mutating state (%s)',
    async (_label, reason) => {
      const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

      await expect(blockUser({ kiloUserId: user.id, reason })).rejects.toThrow(/reserved/);

      const after = await getUser(user.id);
      expect(after?.blocked_reason).toBeNull();
      expect(after?.blocked_at).toBeNull();
      expect(after?.api_token_pepper).toBe('initial-pepper');
    }
  );

  test('does not block a held superadmin and leaves block columns and peppers untouched', async () => {
    const superadmin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      api_token_pepper: 'held-super-pepper',
      web_session_pepper: 'held-super-web-pepper',
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: superadmin.id,
      source_version: 40,
      hold_required: true,
    });

    const didBlock = await blockUser({ kiloUserId: superadmin.id, reason: 'attempt' });

    expect(didBlock).toBe(false);
    expect(scheduleClose).not.toHaveBeenCalled();
    const after = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, superadmin.id),
      columns: {
        blocked_reason: true,
        blocked_at: true,
        blocked_by_kilo_user_id: true,
        api_token_pepper: true,
        web_session_pepper: true,
      },
    });
    expect(after).toEqual({
      blocked_reason: null,
      blocked_at: null,
      blocked_by_kilo_user_id: null,
      api_token_pepper: 'held-super-pepper',
      web_session_pepper: 'held-super-web-pepper',
    });
  });

  test('defaults blocked_by_kilo_user_id to null when no actor is given', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'autoban' });

    expect(didBlock).toBe(true);
    const after = await getUser(user.id);
    expect(after?.blocked_reason).toBe('autoban');
    expect(after?.blocked_by_kilo_user_id).toBeNull();
    expect(after?.api_token_pepper).not.toBe('initial-pepper');
  });

  test('does not overwrite an existing block and leaves the pepper untouched', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'already blocked' })
      .where(eq(kilocode_users.id, user.id));

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'second reason' });

    expect(didBlock).toBe(false);
    const after = await getUser(user.id);
    expect(after?.blocked_reason).toBe('already blocked');
    expect(after?.api_token_pepper).toBe('initial-pepper');
  });

  test('preserves an existing block recorded only by timestamp', async () => {
    const originalActor = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({
      blocked_at: '2025-01-01T00:00:00.000Z',
      blocked_by_kilo_user_id: originalActor.id,
      api_token_pepper: 'initial-pepper',
    });

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'new reason' });

    expect(didBlock).toBe(false);
    expect(await getUser(user.id)).toEqual({
      blocked_at: user.blocked_at,
      blocked_reason: null,
      blocked_by_kilo_user_id: originalActor.id,
      api_token_pepper: 'initial-pepper',
    });
  });

  test('returns false for a non-existent user', async () => {
    const didBlock = await blockUser({ kiloUserId: 'does-not-exist', reason: 'nope' });
    expect(didBlock).toBe(false);
  });

  test('runs inside a provided transaction', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    await db.transaction(async tx => {
      const didBlock = await blockUser({
        kiloUserId: user.id,
        reason: 'tx block',
        dbOrTx: tx,
      });
      expect(didBlock).toBe(true);
    });

    expect(scheduleClose).not.toHaveBeenCalled();

    const after = await getUser(user.id);
    expect(after?.blocked_reason).toBe('tx block');
    expect(after?.api_token_pepper).not.toBe('initial-pepper');
  });

  test('rolls back the block (and pepper rotation) when the transaction throws', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    await expect(
      db.transaction(async tx => {
        await blockUser({ kiloUserId: user.id, reason: 'tx block', dbOrTx: tx });
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(scheduleClose).not.toHaveBeenCalled();

    const after = await getUser(user.id);
    expect(after?.blocked_reason).toBeNull();
    expect(after?.api_token_pepper).toBe('initial-pepper');
  });

  test('denies pending and approved device auth requests for a blocked user', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    // Insert a pending request
    const [pendingReq] = await db
      .insert(device_auth_requests)
      .values({
        code: 'PENDING-BLOCK',
        kilo_user_id: user.id,
        status: 'pending',
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      })
      .returning({ id: device_auth_requests.id });

    // Insert an approved request
    const [approvedReq] = await db
      .insert(device_auth_requests)
      .values({
        code: 'APPROVED-BLOCK',
        kilo_user_id: user.id,
        status: 'approved',
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      })
      .returning({ id: device_auth_requests.id });

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'device block' });

    expect(didBlock).toBe(true);

    const pending = await db.query.device_auth_requests.findFirst({
      where: eq(device_auth_requests.id, pendingReq.id),
    });
    const approved = await db.query.device_auth_requests.findFirst({
      where: eq(device_auth_requests.id, approvedReq.id),
    });

    expect(pending?.status).toBe('denied');
    expect(approved?.status).toBe('denied');
  });

  test('revokes device sessions and deletes unconsumed refresh tokens for a blocked user', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    // Create a device session
    const [session] = await db
      .insert(device_sessions)
      .values({
        kilo_user_id: user.id,
        user_agent: 'BlockTest/1.0',
      })
      .returning({ id: device_sessions.id });

    // Create an unconsumed refresh token
    const tokenHash = 'block-test-token-hash';
    await db.insert(device_refresh_tokens).values({
      token_hash: tokenHash,
      device_session_id: session.id,
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'device block' });

    expect(didBlock).toBe(true);

    // Session should be revoked
    const afterSession = await db.query.device_sessions.findFirst({
      where: eq(device_sessions.id, session.id),
    });
    expect(afterSession?.revoked_at).not.toBeNull();
    expect(afterSession?.revoked_reason).toBe('user_blocked');

    // Refresh token should be deleted
    const afterToken = await db.query.device_refresh_tokens.findFirst({
      where: eq(device_refresh_tokens.token_hash, tokenHash),
    });
    expect(afterToken).toBeUndefined();
  });

  test('deletes legacy push and activity tokens for a blocked user but keeps UTS rows', async () => {
    const actor = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const legacyPush = `block-legacy-push-${crypto.randomUUID()}`;
    const utsPush = `block-uts-push-${crypto.randomUUID()}`;
    const legacyActivity = `block-legacy-activity-${crypto.randomUUID()}`;
    const utsActivity = `block-uts-activity-${crypto.randomUUID()}`;
    const grantWidget = `block-grant-widget-${crypto.randomUUID()}`;
    const retiredWidget = `block-retired-widget-${crypto.randomUUID()}`;

    await db.insert(user_push_tokens).values([
      { user_id: user.id, token: legacyPush, platform: 'ios' },
      { user_id: user.id, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
    ]);
    await db.insert(user_activity_tokens).values([
      { user_id: user.id, token: legacyActivity, kind: 'ios_activity', platform: 'ios' },
      {
        user_id: user.id,
        token: utsActivity,
        kind: 'ios_session_activity',
        platform: 'ios',
        uts_sid: 'uts-session',
      },
      {
        user_id: user.id,
        token: grantWidget,
        kind: 'ios_widget',
        platform: 'ios',
        grant_id: 'grant',
      },
      {
        user_id: user.id,
        token: retiredWidget,
        kind: 'ios_widget',
        platform: 'ios',
        retired_at: new Date().toISOString(),
        operation_sequence: 2,
      },
    ]);

    await expect(
      blockUser({ kiloUserId: user.id, reason: 'blocked', blockedByKiloUserId: actor.id })
    ).resolves.toBe(true);

    const pushes = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, user.id));
    expect(pushes.map(row => row.token)).toEqual([utsPush]);

    const activities = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, user.id));
    expect(activities.map(row => row.token).sort()).toEqual(
      [utsActivity, grantWidget, retiredWidget].sort()
    );
  });

  test('deletes native attested keys for a blocked user', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    // Insert a native attested key
    await db.insert(native_attested_keys).values({
      key_id: 'test-key-block',
      kilo_user_id: user.id,
      platform: 'ios',
      public_key: 'base64pubkey',
      sign_count: 0,
      attested_at: new Date().toISOString(),
    });

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'device block' });

    expect(didBlock).toBe(true);

    const afterKey = await db.query.native_attested_keys.findFirst({
      where: eq(native_attested_keys.key_id, 'test-key-block'),
    });
    expect(afterKey).toBeUndefined();
  });

  test('deletes unconsumed app-shell hand-off tokens and keeps consumed ones', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });
    const spent = await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/github-app',
      utsSessionId: 'uts-session-1',
    });
    await expect(
      consumeAppShellHandoff(spent, async () => ({ userId: user.id, sessionId: 'uts-session-1' }))
    ).resolves.not.toBeNull();
    const pending = await createAppShellHandoff({
      userId: user.id,
      targetPath: '/app-shell/connected-accounts',
      utsSessionId: 'uts-session-1',
    });

    const didBlock = await blockUser({ kiloUserId: user.id, reason: 'hand-off block' });

    expect(didBlock).toBe(true);
    await expect(
      consumeAppShellHandoff(pending, async () => ({ userId: user.id, sessionId: 'uts-session-1' }))
    ).resolves.toBeNull();
    const remaining = await db
      .select({
        targetPath: app_shell_handoff_tokens.target_path,
        consumedAt: app_shell_handoff_tokens.consumed_at,
      })
      .from(app_shell_handoff_tokens)
      .where(eq(app_shell_handoff_tokens.kilo_user_id, user.id));
    expect(remaining).toEqual([
      { targetPath: '/app-shell/github-app', consumedAt: expect.any(String) },
    ]);
  });

  test('does not revoke an already-revoked session', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const [session] = await db
      .insert(device_sessions)
      .values({
        kilo_user_id: user.id,
        revoked_at: new Date(Date.now() - 60_000).toISOString(),
        revoked_reason: 'manual_revoke',
      })
      .returning({ id: device_sessions.id });

    await blockUser({ kiloUserId: user.id, reason: 'device block' });

    const after = await db.query.device_sessions.findFirst({
      where: eq(device_sessions.id, session.id),
    });
    expect(after?.revoked_reason).toBe('manual_revoke');
  });

  test('rolls back device row invalidation when the transaction throws', async () => {
    const user = await insertTestUser({ api_token_pepper: 'initial-pepper' });

    const [session] = await db
      .insert(device_sessions)
      .values({
        kilo_user_id: user.id,
        user_agent: 'RollbackTest/1.0',
      })
      .returning({ id: device_sessions.id });

    const [request] = await db
      .insert(device_auth_requests)
      .values({
        code: 'ROLLBACK-BLOCK',
        kilo_user_id: user.id,
        status: 'pending',
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      })
      .returning({ id: device_auth_requests.id });

    await expect(
      db.transaction(async tx => {
        await blockUser({ kiloUserId: user.id, reason: 'tx block', dbOrTx: tx });
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    // User should still be unblocked
    const afterUser = await getUser(user.id);
    expect(afterUser?.blocked_reason).toBeNull();
    expect(afterUser?.api_token_pepper).toBe('initial-pepper');

    // Session should still be active
    const afterSession = await db.query.device_sessions.findFirst({
      where: eq(device_sessions.id, session.id),
    });
    expect(afterSession?.revoked_at).toBeNull();

    // Request should still be pending
    const afterRequest = await db.query.device_auth_requests.findFirst({
      where: eq(device_auth_requests.id, request.id),
    });
    expect(afterRequest?.status).toBe('pending');
  });

  test('revokes open support access grants and records events when blocking a user', async () => {
    const actor = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const owner = await insertTestUser();
    const activeOrg = await createTestOrganization(
      `block-support-active-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const pendingOrg = await createTestOrganization(
      `block-support-pending-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const closedOrg = await createTestOrganization(
      `block-support-closed-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const unrelatedOrg = await createTestOrganization(
      `block-support-unrelated-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const now = new Date();
    const [activeGrant, pendingGrant, closedGrant, unrelatedGrant] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: user.id,
          organization_id: activeOrg.id,
          action_class: 'support_read',
          status: 'active',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        },
        {
          actor_kilo_user_id: user.id,
          organization_id: pendingOrg.id,
          action_class: 'support_read',
          status: 'pending',
          reason: 'investigating another customer report',
          requested_duration_seconds: 1800,
          request_expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        },
        {
          actor_kilo_user_id: user.id,
          organization_id: closedOrg.id,
          action_class: 'support_read',
          status: 'expired',
          reason: 'previously expired support access',
          requested_duration_seconds: 1800,
          issued_at: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
          expires_at: new Date(now.getTime() - 30 * 60 * 1000).toISOString(),
        },
        {
          actor_kilo_user_id: otherUser.id,
          organization_id: unrelatedOrg.id,
          action_class: 'support_read',
          status: 'active',
          reason: 'unrelated user support access',
          requested_duration_seconds: 1800,
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        },
      ])
      .returning();

    await expect(
      blockUser({ kiloUserId: user.id, reason: 'blocked', blockedByKiloUserId: actor.id })
    ).resolves.toBe(true);

    const grants = await db
      .select()
      .from(support_access_grants)
      .where(
        inArray(support_access_grants.id, [
          activeGrant!.id,
          pendingGrant!.id,
          closedGrant!.id,
          unrelatedGrant!.id,
        ])
      );
    const byId = new Map(grants.map(grant => [grant.id, grant]));
    for (const id of [activeGrant!.id, pendingGrant!.id]) {
      expect(byId.get(id)).toMatchObject({
        status: 'revoked',
        revoked_at: expect.any(String),
        revoked_by_kilo_user_id: actor.id,
        revoke_reason: 'actor account blocked',
        request_expires_at: null,
      });
    }
    expect(byId.get(closedGrant!.id)).toMatchObject({
      status: 'expired',
      revoked_at: null,
      revoke_reason: null,
    });
    expect(byId.get(unrelatedGrant!.id)).toMatchObject({
      status: 'active',
      revoked_at: null,
      revoke_reason: null,
    });

    const events = await db
      .select()
      .from(support_access_grant_events)
      .where(eq(support_access_grant_events.grant_id, activeGrant!.id));
    expect(events).toEqual([
      expect.objectContaining({
        event_type: 'revoked',
        performed_by_kilo_user_id: actor.id,
        organization_id: activeGrant!.organization_id,
        action_class: 'support_read',
      }),
    ]);
    const pendingEvents = await db
      .select()
      .from(support_access_grant_events)
      .where(eq(support_access_grant_events.grant_id, pendingGrant!.id));
    expect(pendingEvents).toEqual([expect.objectContaining({ event_type: 'revoked' })]);
    const closedEvents = await db
      .select()
      .from(support_access_grant_events)
      .where(eq(support_access_grant_events.grant_id, closedGrant!.id));
    expect(closedEvents).toEqual([]);
  });

  test('rolls back support access grant revocation with the block transaction', async () => {
    const actor = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      `block-support-rollback-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const now = new Date();
    const [grant] = await db
      .insert(support_access_grants)
      .values({
        actor_kilo_user_id: user.id,
        organization_id: organization.id,
        action_class: 'support_read',
        status: 'active',
        reason: 'rollback support grant fixture',
        requested_duration_seconds: 1800,
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
      })
      .returning();

    await expect(
      db.transaction(async tx => {
        await blockUser({
          kiloUserId: user.id,
          reason: 'tx block',
          blockedByKiloUserId: actor.id,
          dbOrTx: tx,
        });
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    const [stored] = await db
      .select()
      .from(support_access_grants)
      .where(eq(support_access_grants.id, grant!.id));
    expect(stored).toMatchObject({
      status: 'active',
      revoked_at: null,
      revoked_by_kilo_user_id: null,
      revoke_reason: null,
    });
    const events = await db
      .select()
      .from(support_access_grant_events)
      .where(eq(support_access_grant_events.grant_id, grant!.id));
    expect(events).toEqual([]);
  });

  test('revokes live step-up proofs in the same transaction', async () => {
    const user = await insertTestUser();
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: user.id,
        credential_id: `block-credential-${crypto.randomUUID()}`,
        public_key: 'unused',
      })
      .returning();
    const [proof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('block-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credential!.id,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      .returning();

    await blockUser({ kiloUserId: user.id, reason: 'blocked with proof' });

    const [stored] = await db
      .select()
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof!.id));
    expect(stored?.revoked_reason).toBe('blocked');
    expect(stored?.revoked_at).not.toBeNull();
  });

  test('blocks mixed hold-enrolled and regular users and invalidates device session caches', async () => {
    const heldUser = await insertTestUser({ api_token_pepper: 'held-pepper' });
    const regularUser = await insertTestUser({ api_token_pepper: 'regular-pepper' });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: heldUser.id,
      source_version: 40,
      hold_required: true,
    });
    const [heldSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: heldUser.id, user_agent: 'Held/1.0' })
      .returning({ id: device_sessions.id });
    const [regularSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: regularUser.id, user_agent: 'Regular/1.0' })
      .returning({ id: device_sessions.id });
    resetDeviceSessionCacheForTest();
    expect(await isDeviceSessionActive(heldSession!.id, heldUser.id, async () => true)).toBe(true);
    expect(await isDeviceSessionActive(regularSession!.id, regularUser.id, async () => true)).toBe(
      true
    );
    try {
      const ids = await withHoldEnv(() =>
        blockUsers({
          where: inArray(kilocode_users.id, [heldUser.id, regularUser.id]),
          reason: 'mixed hold block',
        })
      );
      expect(ids.sort()).toEqual([heldUser.id, regularUser.id].sort());
      expect((await getUser(heldUser.id))?.blocked_reason).toBe('mixed hold block');
      expect((await getUser(regularUser.id))?.blocked_reason).toBe('mixed hold block');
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

  test('collects revoked device sessions from a caller-owned blockUsers transaction', async () => {
    const user = await insertTestUser({ api_token_pepper: 'collector-pepper' });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'Collector/1.0' })
      .returning({ id: device_sessions.id });
    const revoked: string[] = [];
    await db.transaction(async tx => {
      const ids = await blockUsers({
        where: eq(kilocode_users.id, user.id),
        reason: 'tx collector block',
        tx,
        revokedDeviceSessionIds: revoked,
      });
      expect(ids).toEqual([user.id]);
      expect(revoked).toEqual([session!.id]);
    });
    expect((await getUser(user.id))?.blocked_reason).toBe('tx collector block');
  });

  test.each([true, false])(
    'fails closed for a hold-enrolled account inside a caller-owned transaction when copy is %s',
    async copyEnabled => {
      const user = await insertTestUser({ api_token_pepper: 'held-tx-pepper' });
      await db.insert(uts_web_authority_versions).values({
        stream: 'user',
        subject: user.id,
        source_version: 40,
        hold_required: true,
      });
      try {
        await withHoldEnv(async () => {
          if (!copyEnabled) {
            process.env.VERCEL = '1';
            process.env.VERCEL_ENV = 'preview';
            process.env.VERCEL_TARGET_ENV = 'preview';
          }
          await expect(
            db.transaction(async tx => {
              await blockUser({
                kiloUserId: user.id,
                reason: 'held tx block',
                dbOrTx: tx,
              });
            })
          ).rejects.toThrow('no prepared hold');
        });
        const after = await getUser(user.id);
        expect(after?.blocked_reason).toBeNull();
        expect(after?.api_token_pepper).toBe('held-tx-pepper');
      } finally {
        await cleanupHoldFixtures([user.id]);
      }
    }
  );

  test('rejects a hold-enrolled row that matches the caller guard after the pre-check (copy off)', async () => {
    const user = await insertTestUser({ api_token_pepper: 'race-pepper' });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 40,
      hold_required: true,
    });
    try {
      await withCopyOffEnv(async () => {
        await expect(
          db.transaction(async tx => {
            const raceTx = wrapTransactionBeforeUpdate(tx, async () => {
              await db
                .update(kilocode_users)
                .set({ is_admin: true })
                .where(eq(kilocode_users.id, user.id));
            });
            await blockUsers({
              where:
                and(eq(kilocode_users.id, user.id), eq(kilocode_users.is_admin, true)) ??
                sql`false`,
              reason: 'raced held block',
              tx: raceTx,
            });
          })
        ).rejects.toThrow('no prepared hold');
      });
      const after = await getUser(user.id);
      expect(after?.blocked_reason).toBeNull();
      expect(after?.api_token_pepper).toBe('race-pepper');
    } finally {
      await cleanupHoldFixtures([user.id]);
    }
  });

  test('rolls back a non-held runWithUserBlock when the target is enrolled before the update', async () => {
    const user = await insertTestUser({ api_token_pepper: 'preenroll-pepper' });
    try {
      await withCopyOffEnv(async () => {
        const raceDb = wrapDatabaseTransactions(tx =>
          wrapTransactionBeforeUpdate(tx, async () => {
            await db.insert(uts_web_authority_versions).values({
              stream: 'user',
              subject: user.id,
              source_version: 40,
              hold_required: true,
            });
          })
        );
        await expect(
          runWithUserBlock(
            { kiloUserId: user.id, reason: 'race non-held', database: raceDb },
            async (tx, blocked) => {
              await tx.insert(user_admin_notes).values({
                kilo_user_id: user.id,
                note_content: `race-work:${blocked}`,
              });
              return blocked;
            }
          )
        ).rejects.toThrow('no prepared hold');
      });
      const after = await getUser(user.id);
      expect(after?.blocked_reason).toBeNull();
      expect(after?.api_token_pepper).toBe('preenroll-pepper');
      const notes = await db
        .select()
        .from(user_admin_notes)
        .where(eq(user_admin_notes.kilo_user_id, user.id));
      expect(notes).toHaveLength(0);
    } finally {
      await cleanupHoldFixtures([user.id]);
    }
  });

  test('commits caller writes without authority effects when a held target is already blocked', async () => {
    const user = await insertTestUser({
      blocked_reason: 'prior held block',
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: 'prior-held-pepper',
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 40,
      hold_required: true,
    });
    try {
      const { didBlock, result } = await withHoldEnv(() =>
        runWithUserBlock(
          { kiloUserId: user.id, reason: 'second held block' },
          async (tx, blocked) => {
            expect(blocked).toBe(false);
            await tx.insert(user_admin_notes).values({
              kilo_user_id: user.id,
              note_content: 'held noop write',
            });
            return 'noop';
          }
        )
      );
      expect(didBlock).toBe(false);
      expect(result).toBe('noop');
      const after = await getUser(user.id);
      expect(after?.blocked_reason).toBe('prior held block');
      expect(after?.api_token_pepper).toBe('prior-held-pepper');
      const notes = await db
        .select()
        .from(user_admin_notes)
        .where(eq(user_admin_notes.kilo_user_id, user.id));
      expect(notes.map(note => note.note_content)).toEqual(['held noop write']);
      const outbox = await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id));
      expect(outbox).toEqual([]);
      const intents = await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, user.id));
      expect(intents).toEqual([]);
      const [version] = await db
        .select({ source_version: uts_web_authority_versions.source_version })
        .from(uts_web_authority_versions)
        .where(
          and(
            eq(uts_web_authority_versions.stream, 'user'),
            eq(uts_web_authority_versions.subject, user.id)
          )
        );
      expect(version?.source_version).toBe(40);
    } finally {
      await cleanupHoldFixtures([user.id]);
    }
  });

  test('revalidates and blocks through the hold path when a null hold plan target becomes eligible', async () => {
    const user = await insertTestUser({
      blocked_reason: 'prior block',
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: 'revalidate-pepper',
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 40,
      hold_required: true,
    });
    const holdMock = jest.mocked(runHeldWebAuthorityMutation);
    const defaultImplementation = holdMock.getMockImplementation();
    holdMock.mockImplementationOnce(async () => {
      await db
        .update(kilocode_users)
        .set({ blocked_reason: null, blocked_at: null, blocked_by_kilo_user_id: null })
        .where(eq(kilocode_users.id, user.id));
      return null;
    });
    try {
      const { didBlock, result } = await withHoldEnv(() =>
        runWithUserBlock(
          { kiloUserId: user.id, reason: 'revalidated held block' },
          async (tx, blocked) => {
            await tx.insert(user_admin_notes).values({
              kilo_user_id: user.id,
              note_content: `revalidated:${blocked}`,
            });
            return blocked ? 'blocked' : 'not-blocked';
          }
        )
      );
      expect(didBlock).toBe(true);
      expect(result).toBe('blocked');
      const after = await getUser(user.id);
      expect(after?.blocked_reason).toBe('revalidated held block');
      expect(after?.api_token_pepper).not.toBe('revalidate-pepper');
      const notes = await db
        .select()
        .from(user_admin_notes)
        .where(eq(user_admin_notes.kilo_user_id, user.id));
      expect(notes.map(note => note.note_content)).toEqual(['revalidated:true']);
      const intents = await db
        .select({ phase: uts_web_authority_intents.phase })
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, user.id));
      expect(intents).toEqual([{ phase: 'committed' }]);
    } finally {
      holdMock.mockReset();
      if (defaultImplementation) holdMock.mockImplementation(defaultImplementation);
      await cleanupHoldFixtures([user.id]);
    }
  });

  test('commits a hold-enrolled block with caller writes and invalidates the device session cache', async () => {
    const user = await insertTestUser({ api_token_pepper: 'run-with-pepper' });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 40,
      hold_required: true,
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'RunWithBlock/1.0' })
      .returning({ id: device_sessions.id });
    resetDeviceSessionCacheForTest();
    expect(await isDeviceSessionActive(session!.id, user.id, async () => true)).toBe(true);
    try {
      const { didBlock, result } = await withHoldEnv(() =>
        runWithUserBlock({ kiloUserId: user.id, reason: 'run with block' }, async (tx, blocked) => {
          expect(blocked).toBe(true);
          await tx.insert(user_admin_notes).values({
            kilo_user_id: user.id,
            note_content: 'atomically paired write',
          });
          return 'paired';
        })
      );
      expect(didBlock).toBe(true);
      expect(result).toBe('paired');
      expect((await getUser(user.id))?.blocked_reason).toBe('run with block');
      const notes = await db
        .select()
        .from(user_admin_notes)
        .where(eq(user_admin_notes.kilo_user_id, user.id));
      expect(notes.map(note => note.note_content)).toContain('atomically paired write');
      expect(await isDeviceSessionActive(session!.id, user.id, async () => false)).toBe(false);
    } finally {
      await cleanupHoldFixtures([user.id]);
    }
  });
});
