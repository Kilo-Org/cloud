import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  MAX_SCOPED_CHILD_CACHE_ENTRIES,
  MAX_SCOPE_IDENTITY_CACHE_ENTRIES,
  SESSION_ACCESS_CACHE_TTL_MS,
  SESSION_ACCESS_SCOPE_FENCE_TTL_MS,
  SESSION_ACCESS_TOMBSTONE_TTL_MS,
  TOMBSTONE_PRUNE_BATCH_SIZE,
} from '../../src/dos/SessionAccessCacheDO';

function getStub(kiloUserId: string) {
  return env.SESSION_ACCESS_CACHE_DO.get(env.SESSION_ACCESS_CACHE_DO.idFromName(kiloUserId));
}

describe('SessionAccessCacheDO integration', () => {
  it('expires validated access after the fixed 60-second authorization window', async () => {
    const stub = getStub('usr_cache_expiry');
    const beforeWrite = Date.now();

    await stub.putValidated({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: null,
    });

    await expect(stub.getAccess('ses_12345678901234567890123456')).resolves.toEqual({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: null,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const [row] = [
        ...state.storage.sql.exec<{ authorization_expires_at: number }>(
          'SELECT authorization_expires_at FROM sessions WHERE session_id = ?',
          'ses_12345678901234567890123456'
        ),
      ];
      expect(row?.authorization_expires_at).toBeGreaterThanOrEqual(
        beforeWrite + SESSION_ACCESS_CACHE_TTL_MS
      );
      expect(row?.authorization_expires_at).toBeLessThanOrEqual(
        Date.now() + SESSION_ACCESS_CACHE_TTL_MS
      );
      state.storage.sql.exec(
        'UPDATE sessions SET authorization_expires_at = ? WHERE session_id = ?',
        Date.now() - 1,
        'ses_12345678901234567890123456'
      );
    });

    await expect(stub.getAccess('ses_12345678901234567890123456')).resolves.toBeNull();
  });

  it('supports legacy cache checks during mixed-version deployments', async () => {
    const stub = getStub('usr_legacy_cache_check');
    await stub.putValidated({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    await expect(stub.has('ses_12345678901234567890123456')).resolves.toBe(true);
  });

  it('does not grant access through the legacy context-free cache write', async () => {
    const stub = getStub('usr_legacy_cache_write');

    await stub.add('ses_12345678901234567890123456');

    await expect(stub.getAccess('ses_12345678901234567890123456')).resolves.toBeNull();
  });

  it('purges expired rows on write so per-user storage stays bounded', async () => {
    const stub = getStub('usr_cache_purge');
    await stub.putValidated({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE sessions SET authorization_expires_at = ? WHERE session_id = ?',
        Date.now() - 1,
        'ses_12345678901234567890123456'
      );
    });

    await stub.putValidated({
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: null,
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const sessionIds = [
        ...state.storage.sql.exec<{ session_id: string }>('SELECT session_id FROM sessions'),
      ].map(row => row.session_id);
      expect(sessionIds).toEqual(['ses_abcdefghijklmnopqrstuvwxyz']);
    });
  });

  it('invalidates only cached access for the removed organization', async () => {
    const stub = getStub('usr_cache_invalidation');
    await stub.putValidated({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: null,
    });
    await stub.putValidated({
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });

    await stub.invalidateOrganization('11111111-1111-4111-8111-111111111111');

    await expect(stub.getAccess('ses_12345678901234567890123456')).resolves.toBeNull();
    await expect(stub.getAccess('ses_abcdefghijklmnopqrstuvwxyz')).resolves.toEqual({
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
  });

  it('invalidates cached access to both parent and child organization sessions', async () => {
    const stub = getStub('usr_cache_invalidate_all');
    const parentSessionId = 'ses_12345678901234567890123456';
    const childSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    await stub.putValidated({
      sessionId: parentSessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: null,
    });
    await stub.putValidated({
      sessionId: childSessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
    await expect(stub.getAccess(parentSessionId)).resolves.toMatchObject({
      sessionId: parentSessionId,
    });
    await expect(stub.getAccess(childSessionId)).resolves.toMatchObject({
      sessionId: childSessionId,
    });

    await stub.invalidateAll();

    await expect(stub.getAccess(parentSessionId)).resolves.toBeNull();
    await expect(stub.getAccess(childSessionId)).resolves.toBeNull();
  });

  it('bounds a deleted session tombstone and refuses to re-cache until it lapses', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const stub = getStub('usr_tombstone_ttl');
    const access = { sessionId, organizationId: null, cloudAgentSessionScopeId: null };
    await stub.putValidated(access);
    await stub.deleteSession(sessionId);

    const tombstoneExpiresAt = await runInDurableObject(stub, async (_instance, state) => {
      return state.storage.kv.get<number | boolean>(`deletedSession/${sessionId}`);
    });
    expect(typeof tombstoneExpiresAt).toBe('number');
    expect(tombstoneExpiresAt).toBeGreaterThan(Date.now() + SESSION_ACCESS_CACHE_TTL_MS);
    expect(tombstoneExpiresAt).toBeLessThanOrEqual(Date.now() + SESSION_ACCESS_TOMBSTONE_TTL_MS);

    // A validation that started before the delete cannot re-cache the session.
    await stub.putValidated(access);
    await expect(stub.getAccess(sessionId)).resolves.toBeNull();

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put(`deletedSession/${sessionId}`, Date.now() - 1);
    });

    await stub.putValidated(access);
    await expect(stub.getAccess(sessionId)).resolves.toEqual(access);
    await expect(
      runInDurableObject(stub, async (_instance, state) => {
        return state.storage.kv.get(`deletedSession/${sessionId}`);
      })
    ).resolves.toBeUndefined();
  });

  it('upgrades a legacy boolean tombstone instead of blocking the session forever', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const stub = getStub('usr_tombstone_legacy');
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put(`deletedSession/${sessionId}`, true);
    });

    await expect(stub.getAccess(sessionId)).resolves.toBeNull();
    await expect(
      stub.putValidated({ sessionId, organizationId: null, cloudAgentSessionScopeId: null })
    ).resolves.toBeUndefined();
    await expect(stub.getAccess(sessionId)).resolves.toBeNull();

    const stored = await runInDurableObject(stub, async (_instance, state) => {
      return state.storage.kv.get<number | boolean>(`deletedSession/${sessionId}`);
    });
    expect(typeof stored).toBe('number');
    expect(stored).toBeGreaterThan(Date.now());
  });

  it('prunes lapsed tombstones when it writes a validation', async () => {
    const stub = getStub('usr_tombstone_prune');
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put('deletedSession/ses_lapsed', Date.now() - 1);
      state.storage.kv.put('deletedSession/ses_live', Date.now() + 60_000);
    });

    await stub.putValidated({
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    const tombstones = await runInDurableObject(stub, async (_instance, state) => {
      return [...state.storage.kv.list({ prefix: 'deletedSession/' })].map(([key]) => key);
    });
    expect(tombstones).toEqual(['deletedSession/ses_live']);
  });

  it('prunes tombstones in bounded batches across successive writes and clears the cursor', async () => {
    const stub = getStub('usr_tombstone_prune_batched');
    const now = Date.now();
    const expiredCount = TOMBSTONE_PRUNE_BATCH_SIZE * 2 + 5;
    await runInDurableObject(stub, async (_instance, state) => {
      for (let index = 0; index < expiredCount; index += 1) {
        state.storage.kv.put(`deletedSession/ses_batch_${String(index).padStart(3, '0')}`, now - 1);
      }
      state.storage.kv.put('deletedSession/ses_batch_live', now + 60_000);
    });

    const write = () =>
      stub.putValidated({
        sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });
    const tombstoneKeys = () =>
      runInDurableObject(stub, async (_instance, state) => {
        return [...state.storage.kv.list({ prefix: 'deletedSession/' })].map(([key]) => key);
      });

    await write();
    expect(await tombstoneKeys()).toHaveLength(expiredCount - TOMBSTONE_PRUNE_BATCH_SIZE + 1);

    await write();
    expect(await tombstoneKeys()).toHaveLength(expiredCount - TOMBSTONE_PRUNE_BATCH_SIZE * 2 + 1);

    await write();
    expect(await tombstoneKeys()).toEqual(['deletedSession/ses_batch_live']);
    const extraKeys = await runInDurableObject(stub, async (_instance, state) => {
      return [...state.storage.kv.list()]
        .map(([key]) => key)
        .filter(key => !key.startsWith('deletedSession/'));
    });
    expect(extraKeys).toEqual([]);
  });

  it('round-trips scoped child access and expires it with the fixed TTL', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const stub = getStub('usr_scoped_child_ttl');
    const access = {
      sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };

    await stub.putScopedChildValidated(access);
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toEqual(access);

    await runInDurableObject(stub, async (_instance, state) => {
      const [row] = [
        ...state.storage.sql.exec<{ expires_at: number }>(
          'SELECT expires_at FROM scoped_child_access WHERE session_id = ?',
          sessionId
        ),
      ];
      expect(row?.expires_at).toBeGreaterThan(Date.now());
      expect(row?.expires_at).toBeLessThanOrEqual(Date.now() + SESSION_ACCESS_CACHE_TTL_MS);
      state.storage.sql.exec(
        'UPDATE scoped_child_access SET expires_at = ? WHERE session_id = ?',
        Date.now() - 1,
        sessionId
      );
    });

    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();
  });

  it('bounds scoped child access entries and evicts the oldest', async () => {
    const stub = getStub('usr_scoped_child_cap');
    const sessionIds = Array.from(
      { length: MAX_SCOPED_CHILD_CACHE_ENTRIES },
      (_, index) => `ses_cap_${String(index).padStart(22, '0')}`
    );
    for (const sessionId of sessionIds) {
      await stub.putScopedChildValidated({
        sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
    }

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE scoped_child_access SET expires_at = ? WHERE session_id = ?',
        Date.now() + 10_000,
        sessionIds[0]
      );
    });

    const newestSessionId = 'ses_cap_newest';
    await stub.putScopedChildValidated({
      sessionId: newestSessionId,
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    await expect(stub.getScopedChildAccess(sessionIds[0])).resolves.toBeNull();
    await expect(stub.getScopedChildAccess(newestSessionId)).resolves.toMatchObject({
      sessionId: newestSessionId,
    });
    const counts = await runInDurableObject(stub, async (_instance, state) => {
      const [childCount] = [
        ...state.storage.sql.exec<{ count: number }>(
          'SELECT COUNT(*) AS count FROM scoped_child_access'
        ),
      ];
      const [fenceCount] = [
        ...state.storage.sql.exec<{ count: number }>(
          'SELECT COUNT(*) AS count FROM scope_identity_fences'
        ),
      ];
      const keys = [...state.storage.kv.list()].map(([key]) => key);
      return {
        childCount: childCount?.count,
        fenceCount: fenceCount?.count,
        legacyKeys: keys.filter(
          key => key.startsWith('scopedChild/') || key.startsWith('cloudAgentScope/')
        ),
      };
    });
    expect(counts.childCount).toBe(MAX_SCOPED_CHILD_CACHE_ENTRIES);
    expect(counts.fenceCount).toBe(MAX_SCOPE_IDENTITY_CACHE_ENTRIES);
    expect(counts.legacyKeys).toEqual([]);
  });

  it('prunes expired and over-cap scoped child entries when refreshing an existing entry', async () => {
    const stub = getStub('usr_scoped_child_refresh_prune');
    const liveSessionId = 'ses_refresh_live';
    const common = {
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    const now = Date.now();
    await stub.putScopedChildValidated({ sessionId: liveSessionId, ...common });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec('DELETE FROM scoped_child_access');
      const insert = (id: string, expiresAt: number) => {
        state.storage.sql.exec(
          `INSERT INTO scoped_child_access (
            session_id, organization_id, cloud_agent_session_scope_id, cloud_agent_worktree_id,
            member_root_kilo_session_id, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          id,
          common.organizationId,
          common.cloudAgentSessionScopeId,
          common.cloudAgentWorktreeId,
          common.memberRootKiloSessionId,
          expiresAt
        );
      };
      insert(liveSessionId, now + 30_000);
      insert('ses_refresh_expired', now - 1);
      for (let index = 0; index < MAX_SCOPED_CHILD_CACHE_ENTRIES + 2; index += 1) {
        insert(`ses_refresh_${String(index).padStart(4, '0')}`, now + 60_000 + index);
      }
    });

    await stub.putScopedChildValidated({ sessionId: liveSessionId, ...common });

    const sessionIds = await runInDurableObject(stub, async (_instance, state) => {
      return [
        ...state.storage.sql.exec<{ session_id: string }>(
          'SELECT session_id FROM scoped_child_access'
        ),
      ].map(row => row.session_id);
    });
    expect(sessionIds).toHaveLength(MAX_SCOPED_CHILD_CACHE_ENTRIES);
    expect(sessionIds).toContain(liveSessionId);
    expect(sessionIds).not.toContain('ses_refresh_expired');
    await expect(stub.getScopedChildAccess(liveSessionId)).resolves.toMatchObject({
      sessionId: liveSessionId,
    });
  });

  it('bounds scope identity fences and evicts the oldest', async () => {
    const stub = getStub('usr_scope_identity_cap');
    const sessionIds = Array.from(
      { length: MAX_SCOPE_IDENTITY_CACHE_ENTRIES },
      (_, index) => `ses_scope_${String(index).padStart(20, '0')}`
    );
    for (const sessionId of sessionIds) {
      await stub.putValidated({
        sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: 'workspace_root',
      });
    }

    const newestSessionId = 'ses_scope_newest';
    await stub.putValidated({
      sessionId: newestSessionId,
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_root',
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const rows = [
        ...state.storage.sql.exec<{ session_id: string; identity: string; expires_at: number }>(
          'SELECT session_id, identity, expires_at FROM scope_identity_fences'
        ),
      ];
      const fenceKeys = rows.map(row => row.session_id);
      expect(fenceKeys).toHaveLength(MAX_SCOPE_IDENTITY_CACHE_ENTRIES);
      expect(fenceKeys).not.toContain(sessionIds[0]);
      expect(fenceKeys).toContain(newestSessionId);

      const newest = rows.find(row => row.session_id === newestSessionId);
      expect(newest).toBeDefined();
      expect(JSON.parse(newest!.identity)).toEqual(['workspace_root', null]);
      expect(newest!.expires_at).toBeGreaterThan(Date.now());
      expect(newest!.expires_at).toBeLessThanOrEqual(
        Date.now() + SESSION_ACCESS_SCOPE_FENCE_TTL_MS
      );
      const legacyKeys = [...state.storage.kv.list()]
        .map(([key]) => key)
        .filter(key => key.startsWith('cloudAgentScope/') || key.startsWith('scopedChild/'));
      expect(legacyKeys).toEqual([]);
    });
  });

  it('drops lapsed scope identity fences and unblocks conflicting writes below capacity', async () => {
    const stub = getStub('usr_scope_identity_expiry');
    const firstSessionId = 'ses_scope_expired_00000000000000001';
    const secondSessionId = 'ses_scope_expired_00000000000000002';
    for (const sessionId of [firstSessionId, secondSessionId]) {
      await stub.putValidated({
        sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: 'workspace_root',
      });
    }

    await runInDurableObject(stub, async (_instance, state) => {
      for (const sessionId of [firstSessionId, secondSessionId]) {
        state.storage.sql.exec(
          'UPDATE scope_identity_fences SET expires_at = ? WHERE session_id = ?',
          Date.now() - 1,
          sessionId
        );
      }
    });

    // Well below the hard cap, so only the expiry checks can drop the lapsed fences.
    await stub.putValidated({
      sessionId: firstSessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_other',
    });

    await expect(stub.getAccess(firstSessionId)).resolves.toEqual({
      sessionId: firstSessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_other',
    });

    const fenceRows = await runInDurableObject(stub, async (_instance, state) => {
      return [
        ...state.storage.sql.exec<{ session_id: string; identity: string }>(
          'SELECT session_id, identity FROM scope_identity_fences'
        ),
      ];
    });
    expect(fenceRows).toEqual([
      {
        session_id: firstSessionId,
        identity: JSON.stringify(['workspace_other', '11111111-1111-4111-8111-111111111111']),
      },
    ]);
  });

  it('keeps the scope identity fence after invalidating the organization', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const stub = getStub('usr_scope_fence_survives_invalidation');
    const scopedChild = {
      sessionId,
      organizationId,
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    await stub.putScopedChildValidated(scopedChild);

    await stub.invalidateOrganization(organizationId);
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();

    await stub.putValidated({
      sessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'workspace_other',
    });
    await expect(stub.getAccess(sessionId)).resolves.toBeNull();

    await stub.putValidated({
      sessionId,
      organizationId,
      cloudAgentSessionScopeId: 'workspace_root',
    });
    await expect(stub.getAccess(sessionId)).resolves.toEqual({
      sessionId,
      organizationId,
      cloudAgentSessionScopeId: 'workspace_root',
    });

    const reverseSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    await stub.putValidated({
      sessionId: reverseSessionId,
      organizationId,
      cloudAgentSessionScopeId: 'workspace_root',
    });
    await stub.invalidateOrganization(organizationId);
    await stub.putScopedChildValidated({
      ...scopedChild,
      sessionId: reverseSessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'workspace_other',
    });
    await expect(stub.getScopedChildAccess(reverseSessionId)).resolves.toBeNull();
  });

  it('blocks scoped child caching for a tombstoned session and invalidates it explicitly', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const stub = getStub('usr_scoped_child_invalidation');
    const access = {
      sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    await stub.putScopedChildValidated(access);
    await stub.deleteSession(sessionId);
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();
    await stub.putScopedChildValidated(access);
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();

    const second = { ...access, sessionId: 'ses_abcdefghijklmnopqrstuvwxyz' };
    await stub.putScopedChildValidated(second);
    await stub.remove(second.sessionId);
    await expect(stub.getScopedChildAccess(second.sessionId)).resolves.toBeNull();

    const third = {
      ...access,
      sessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      organizationId: '22222222-2222-4222-8222-222222222222',
    };
    await stub.putScopedChildValidated(third);
    await stub.invalidateOrganization('22222222-2222-4222-8222-222222222222');
    await expect(stub.getScopedChildAccess(third.sessionId)).resolves.toBeNull();

    const fourth = { ...access, sessionId: 'ses_cccccccccccccccccccccccccc' };
    await stub.putScopedChildValidated(fourth);
    await expect(stub.getScopedChildAccess(fourth.sessionId)).resolves.toMatchObject({
      sessionId: fourth.sessionId,
    });
    await stub.invalidateAll();
    await expect(stub.getScopedChildAccess(fourth.sessionId)).resolves.toBeNull();
  });

  it('refuses a scoped child write whose scope identity conflicts with the access cache', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const stub = getStub('usr_scoped_child_identity');
    await stub.putValidated({
      sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_root',
    });

    await stub.putScopedChildValidated({
      sessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'workspace_other',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();
  });

  it('refuses an access cache write whose scope conflicts with a scoped child entry', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const stub = getStub('usr_scoped_child_identity_reverse');
    const scopedChild = {
      sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    await stub.putScopedChildValidated(scopedChild);
    await runInDurableObject(stub, async (_instance, state) => {
      // Remove the mirrored scope fence so only the live scoped child entry can reject the write.
      state.storage.sql.exec('DELETE FROM scope_identity_fences WHERE session_id = ?', sessionId);
      const [row] = [
        ...state.storage.sql.exec<{ session_id: string }>(
          'SELECT session_id FROM scoped_child_access WHERE session_id = ?',
          sessionId
        ),
      ];
      expect(row?.session_id).toBe(sessionId);
    });
    await stub.putValidated({
      sessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'workspace_other',
    });

    await expect(stub.getAccess(sessionId)).resolves.toBeNull();
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toEqual(scopedChild);
  });

  it('rejects a stale cache write whose epoch predates invalidation', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const stub = getStub('usr_invalidation_epoch');

    const miss = await stub.getAccessWithEpoch(sessionId);
    expect(miss.access).toBeNull();
    await stub.invalidateOrganization(organizationId);

    // In-flight validation from before invalidation cannot undo it.
    await stub.putValidated(
      { sessionId, organizationId, cloudAgentSessionScopeId: null },
      miss.epoch
    );
    await expect(stub.getAccess(sessionId)).resolves.toBeNull();

    // Same guard for scoped child cache writes across invalidateAll / remove.
    const childMiss = await stub.getScopedChildAccessWithEpoch(sessionId);
    expect(childMiss.access).toBeNull();
    await stub.invalidateAll();
    await stub.putScopedChildValidated(
      {
        sessionId,
        organizationId,
        cloudAgentSessionScopeId: 'workspace_root',
        cloudAgentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      childMiss.epoch
    );
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();

    // A fresh validation that starts after invalidation observes the new epoch and caches cleanly.
    const freshMiss = await stub.getAccessWithEpoch(sessionId);
    expect(freshMiss.epoch).toBeGreaterThan(miss.epoch);
    await stub.putValidated(
      { sessionId, organizationId, cloudAgentSessionScopeId: null },
      freshMiss.epoch
    );
    await expect(stub.getAccess(sessionId)).resolves.toEqual({
      sessionId,
      organizationId,
      cloudAgentSessionScopeId: null,
    });
  });
});
