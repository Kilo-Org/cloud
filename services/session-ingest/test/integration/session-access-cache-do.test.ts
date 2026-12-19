import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  SESSION_ACCESS_CACHE_TTL_MS,
  SESSION_ACCESS_TOMBSTONE_TTL_MS,
  TOMBSTONE_PRUNE_BATCH_SIZE,
  TOMBSTONE_PRUNE_CURSOR_KEY,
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

  it('prunes lapsed tombstones in bounded batches per write with a rotating cursor', async () => {
    const stub = getStub('usr_tombstone_bounded_prune');
    const total = TOMBSTONE_PRUNE_BATCH_SIZE * 2 + 5;
    const keys = await runInDurableObject(stub, async (_instance, state) => {
      const created: string[] = [];
      for (let i = 0; i < total; i++) {
        const key = `deletedSession/ses_${String(i).padStart(4, '0')}`;
        state.storage.kv.put(key, Date.now() - 1);
        created.push(key);
      }
      return created;
    });
    const writeValidated = () =>
      stub.putValidated({
        sessionId: 'ses_zzzzzzzzzzzzzzzzzzzzzzzz',
        organizationId: null,
        cloudAgentSessionScopeId: null,
      });

    await writeValidated();
    let stateAfterFirstWrite = await runInDurableObject(stub, async (_instance, state) => ({
      remaining: [...state.storage.kv.list<string>({ prefix: 'deletedSession/' })].map(
        ([key]) => key
      ),
      cursor: state.storage.kv.get<string>(TOMBSTONE_PRUNE_CURSOR_KEY),
    }));
    expect(stateAfterFirstWrite.remaining).toEqual(keys.slice(TOMBSTONE_PRUNE_BATCH_SIZE));
    expect(stateAfterFirstWrite.cursor).toBe(keys[TOMBSTONE_PRUNE_BATCH_SIZE - 1]);

    await writeValidated();
    stateAfterFirstWrite = await runInDurableObject(stub, async (_instance, state) => ({
      remaining: [...state.storage.kv.list<string>({ prefix: 'deletedSession/' })].map(
        ([key]) => key
      ),
      cursor: state.storage.kv.get<string>(TOMBSTONE_PRUNE_CURSOR_KEY),
    }));
    expect(stateAfterFirstWrite.remaining).toEqual(keys.slice(TOMBSTONE_PRUNE_BATCH_SIZE * 2));
    expect(stateAfterFirstWrite.cursor).toBe(keys[TOMBSTONE_PRUNE_BATCH_SIZE * 2 - 1]);

    await writeValidated();
    const stateAfterFinalWrite = await runInDurableObject(stub, async (_instance, state) => ({
      remaining: [...state.storage.kv.list<string>({ prefix: 'deletedSession/' })].map(
        ([key]) => key
      ),
      cursor: state.storage.kv.get<string>(TOMBSTONE_PRUNE_CURSOR_KEY),
    }));
    expect(stateAfterFinalWrite.remaining).toEqual([]);
    expect(stateAfterFinalWrite.cursor).toBeUndefined();
  });

  it('recovers from a stale prune cursor and wraps around to remaining tombstones', async () => {
    const stub = getStub('usr_tombstone_cursor_wrap');
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put('deletedSession/ses_a', Date.now() - 1);
      state.storage.kv.put(TOMBSTONE_PRUNE_CURSOR_KEY, 'deletedSession/ses_zzz');
    });

    await stub.putValidated({
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    const result = await runInDurableObject(stub, async (_instance, state) => ({
      remaining: [...state.storage.kv.list<string>({ prefix: 'deletedSession/' })].map(
        ([key]) => key
      ),
      cursor: state.storage.kv.get<string>(TOMBSTONE_PRUNE_CURSOR_KEY),
    }));
    expect(result.remaining).toEqual([]);
    expect(result.cursor).toBeUndefined();
  });

  it('leaves no prune cursor when tombstone pruning fits in a single batch', async () => {
    const stub = getStub('usr_tombstone_single_batch');
    const total = TOMBSTONE_PRUNE_BATCH_SIZE;
    await runInDurableObject(stub, async (_instance, state) => {
      for (let i = 0; i < total; i++) {
        state.storage.kv.put(`deletedSession/ses_${String(i).padStart(4, '0')}`, true);
      }
    });

    await stub.putValidated({
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    const result = await runInDurableObject(stub, async (_instance, state) => ({
      tombstones: [...state.storage.kv.list<unknown>({ prefix: 'deletedSession/' })],
      cursor: state.storage.kv.get<string>(TOMBSTONE_PRUNE_CURSOR_KEY),
    }));
    expect(result.tombstones).toHaveLength(total);
    expect(result.tombstones.every(([, value]) => typeof value === 'number')).toBe(true);
    expect(result.cursor).toBeUndefined();
  });
});
