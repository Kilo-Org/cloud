import '@/tests/setup/mock-device-session-realtime';
import { describe, test, expect, beforeEach } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  app_shell_handoff_tokens,
  kilocode_users,
  device_auth_requests,
  device_sessions,
  device_refresh_tokens,
  native_attested_keys,
  passkey_credentials,
  session_step_up_proofs,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  runHeldWebAuthorityMutation,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  invalidateDeviceSession,
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import {
  createDeletionInProgressBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

import {
  closeBlockedAccounts,
  scheduleDeviceSessionRealtimeClose,
} from '@/lib/auth/device-session-realtime';
import {
  blockUser,
  blockUsers,
  blockUsersAndCloseSockets,
  committedBlockedIdsFromError,
  withBlockUserTransaction,
} from '@/lib/user/block';
import { consumeAppShellHandoff, createAppShellHandoff } from '@/lib/app-shell/handoff-token';

// The real hold reserves, re-plans, and commits against the database; only the
// remote hold transport is stubbed to prepare every request.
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

const scheduleClose = jest.mocked(scheduleDeviceSessionRealtimeClose);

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

async function getAuthorityVersion(id: string) {
  const [row] = await db
    .select({ source_version: uts_web_authority_versions.source_version })
    .from(uts_web_authority_versions)
    .where(eq(uts_web_authority_versions.subject, id));
  return row?.source_version;
}

async function withWebAuthorityEnabled<T>(work: () => Promise<T>): Promise<T> {
  const browserSessions = process.env.UTS_BROWSER_SESSIONS;
  const hold = process.env.UTS_WEB_AUTHORITY_HOLD;
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  try {
    return await work();
  } finally {
    if (browserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = browserSessions;
    if (hold === undefined) delete process.env.UTS_WEB_AUTHORITY_HOLD;
    else process.env.UTS_WEB_AUTHORITY_HOLD = hold;
    resetDeviceSessionCacheForTest();
  }
}

async function seedActiveDeviceSession(userId: string) {
  const [session] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: userId, user_agent: 'BlockCacheTest/1.0' })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Failed to insert device session');
  await expect(isDeviceSessionActive(session.id, userId, async () => true)).resolves.toBe(true);
  return session.id;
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

  test('bulk blocking separates hold-enrolled accounts and invalidates every revoked device session', async () => {
    resetDeviceSessionCacheForTest();
    const held = await insertTestUser();
    const plain = await insertTestUser();
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: held.id,
      source_version: 40,
      hold_required: true,
    });
    const heldSessionId = await seedActiveDeviceSession(held.id);
    const plainSessionId = await seedActiveDeviceSession(plain.id);

    await withWebAuthorityEnabled(async () => {
      const blockedIds = await blockUsers({
        where: inArray(kilocode_users.id, [held.id, plain.id]),
        reason: 'mixed bulk block',
      });
      expect([...blockedIds].sort()).toEqual([held.id, plain.id].sort());
      const heldLoad = jest.fn(async () => false);
      const plainLoad = jest.fn(async () => false);
      await expect(isDeviceSessionActive(heldSessionId, held.id, heldLoad)).resolves.toBe(false);
      await expect(isDeviceSessionActive(plainSessionId, plain.id, plainLoad)).resolves.toBe(false);
      expect(heldLoad).toHaveBeenCalled();
      expect(plainLoad).toHaveBeenCalled();
    });

    expect((await getUser(held.id))?.blocked_reason).toBe('mixed bulk block');
    expect((await getUser(plain.id))?.blocked_reason).toBe('mixed bulk block');
    expect(await getAuthorityVersion(held.id)).toBe(41);
  });

  test('bulk blocking leaves the batch unblocked when a hold-enrolled account cannot block', async () => {
    resetDeviceSessionCacheForTest();
    const held = await insertTestUser();
    const plain = await insertTestUser();
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: held.id,
      source_version: 40,
      hold_required: true,
    });
    const plainSessionId = await seedActiveDeviceSession(plain.id);
    jest
      .mocked(runHeldWebAuthorityMutation)
      .mockRejectedValueOnce(new WebAuthorityHoldUnavailable());
    const close = jest.mocked(closeBlockedAccounts);
    close.mockClear();

    await withWebAuthorityEnabled(async () => {
      await expect(
        blockUsersAndCloseSockets({
          where: inArray(kilocode_users.id, [held.id, plain.id]),
          reason: 'blocked hold-enrolled batch',
        })
      ).rejects.toBeInstanceOf(WebAuthorityHoldUnavailable);
      const load = jest.fn(async () => false);
      await expect(isDeviceSessionActive(plainSessionId, plain.id, load)).resolves.toBe(true);
      expect(load).not.toHaveBeenCalled();
    });

    expect((await getUser(held.id))?.blocked_reason).toBeNull();
    expect((await getUser(plain.id))?.blocked_reason).toBeNull();
    expect(close).not.toHaveBeenCalled();
  });

  test('blockUsersAndCloseSockets closes committed accounts when a later step fails', async () => {
    resetDeviceSessionCacheForTest();
    const held = await insertTestUser();
    const plain = await insertTestUser();
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: held.id,
      source_version: 40,
      hold_required: true,
    });
    const close = jest.mocked(closeBlockedAccounts);
    close.mockClear();
    const constraint = `fixture_reject_block_${crypto.randomUUID().replaceAll('-', '_')}`;
    let failure: unknown;

    await withWebAuthorityEnabled(async () => {
      await db.execute(
        sql.raw(
          `ALTER TABLE kilocode_users ADD CONSTRAINT ${constraint} CHECK (id <> '${plain.id}' OR blocked_reason IS DISTINCT FROM 'rejected bulk block') NOT VALID`
        )
      );
      try {
        failure = await blockUsersAndCloseSockets({
          where: inArray(kilocode_users.id, [held.id, plain.id]),
          reason: 'rejected bulk block',
        }).then(
          () => new Error('expected bulk block to fail'),
          error => error
        );
        expect(failure).toMatchObject({ cause: { constraint } });
      } finally {
        await db.execute(
          sql.raw(`ALTER TABLE kilocode_users DROP CONSTRAINT IF EXISTS ${constraint}`)
        );
      }
    });

    expect(committedBlockedIdsFromError(failure)).toEqual([held.id]);
    expect((await getUser(held.id))?.blocked_reason).toBe('rejected bulk block');
    expect(close).toHaveBeenCalledWith([held.id], undefined);
    expect((await getUser(plain.id))?.blocked_reason).toBeNull();
  });

  test('withBlockUserTransaction blocks a hold-enrolled account and invalidates its device session', async () => {
    resetDeviceSessionCacheForTest();
    const user = await insertTestUser();
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 40,
      hold_required: true,
    });
    const sessionId = await seedActiveDeviceSession(user.id);

    const didBlock = await withWebAuthorityEnabled(async () => {
      const blocked = await withBlockUserTransaction(
        { kiloUserId: user.id, reason: 'held transaction block' },
        async (_tx, block) => block()
      );
      const load = jest.fn(async () => false);
      await expect(isDeviceSessionActive(sessionId, user.id, load)).resolves.toBe(false);
      expect(load).toHaveBeenCalled();
      return blocked;
    });

    expect(didBlock).toBe(true);
    expect((await getUser(user.id))?.blocked_reason).toBe('held transaction block');
    expect(await getAuthorityVersion(user.id)).toBe(41);
  });

  test('withBlockUserTransaction invalidates non-hold revoked device sessions after commit', async () => {
    resetDeviceSessionCacheForTest();
    const user = await insertTestUser();
    const sessionId = await seedActiveDeviceSession(user.id);

    const didBlock = await withBlockUserTransaction(
      { kiloUserId: user.id, reason: 'non-hold transaction block' },
      async (_tx, block) => block()
    );

    expect(didBlock).toBe(true);
    const load = jest.fn(async () => false);
    await expect(isDeviceSessionActive(sessionId, user.id, load)).resolves.toBe(false);
    expect(load).toHaveBeenCalled();
    resetDeviceSessionCacheForTest();
  });

  test('blockUser exposes revoked device session ids to caller-owned transactions', async () => {
    resetDeviceSessionCacheForTest();
    const user = await insertTestUser();
    const sessionId = await seedActiveDeviceSession(user.id);
    const revokedDeviceSessionIds: string[] = [];

    await db.transaction(async tx => {
      const didBlock = await blockUser({
        kiloUserId: user.id,
        reason: 'collector transaction block',
        dbOrTx: tx,
        revokedDeviceSessionIds,
      });
      expect(didBlock).toBe(true);
      expect(revokedDeviceSessionIds).toEqual([sessionId]);
      const load = jest.fn(async () => false);
      await expect(isDeviceSessionActive(sessionId, user.id, load)).resolves.toBe(true);
      expect(load).not.toHaveBeenCalled();
    });

    expect((await getUser(user.id))?.blocked_reason).toBe('collector transaction block');
    for (const id of revokedDeviceSessionIds) invalidateDeviceSession(id);
    const loadAfterCommit = jest.fn(async () => false);
    await expect(isDeviceSessionActive(sessionId, user.id, loadAfterCommit)).resolves.toBe(false);
    expect(loadAfterCommit).toHaveBeenCalled();
    resetDeviceSessionCacheForTest();
  });

  test('withBlockUserTransaction leaves the device-session cache untouched on rollback', async () => {
    resetDeviceSessionCacheForTest();
    const user = await insertTestUser();
    const sessionId = await seedActiveDeviceSession(user.id);

    await expect(
      withBlockUserTransaction(
        { kiloUserId: user.id, reason: 'rolled back transaction block' },
        async (_tx, block) => {
          await expect(block()).resolves.toBe(true);
          throw new Error('rollback block');
        }
      )
    ).rejects.toThrow('rollback block');

    expect((await getUser(user.id))?.blocked_reason).toBeNull();
    const load = jest.fn(async () => false);
    await expect(isDeviceSessionActive(sessionId, user.id, load)).resolves.toBe(true);
    expect(load).not.toHaveBeenCalled();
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
});
