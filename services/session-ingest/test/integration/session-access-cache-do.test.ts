import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  MAX_SCOPED_CHILD_CACHE_ENTRIES,
  SESSION_ACCESS_CACHE_TTL_MS,
  SESSION_ACCESS_TOMBSTONE_TTL_MS,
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
      const [key, stored] = [
        ...state.storage.kv.list<{ expiresAt: number }>({ prefix: 'scopedChild/' }),
      ][0];
      expect(key).toBe(`scopedChild/${sessionId}`);
      expect(stored.expiresAt).toBeGreaterThan(Date.now());
      expect(stored.expiresAt).toBeLessThanOrEqual(Date.now() + SESSION_ACCESS_CACHE_TTL_MS);
      state.storage.kv.put(key, { ...stored, expiresAt: Date.now() - 1 });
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
      const [oldestKey, oldest] = [
        ...state.storage.kv.list<Record<string, unknown>>({ prefix: 'scopedChild/' }),
      ][0];
      state.storage.kv.put(oldestKey, { ...oldest, expiresAt: Date.now() + 10_000 });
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
    const entryCount = await runInDurableObject(stub, async (_instance, state) => {
      return [...state.storage.kv.list({ prefix: 'scopedChild/' })].length;
    });
    expect(entryCount).toBe(MAX_SCOPED_CHILD_CACHE_ENTRIES);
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
});
