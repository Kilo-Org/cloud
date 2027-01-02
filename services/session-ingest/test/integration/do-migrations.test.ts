import { env, evictAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it } from 'vitest';
import { tryEncodeKiloSdkMessagesCursor } from '@kilocode/session-ingest-contracts';

import migrations from '../../drizzle/migrations';
import {
  SESSION_ACCESS_SCOPE_FENCE_TTL_MS,
  type SessionAccessCacheDO,
} from '../../src/dos/SessionAccessCacheDO';
import type { SessionIngestDO } from '../../src/dos/SessionIngestDO';

type IngestStub = DurableObjectStub<SessionIngestDO>;
type CacheStub = DurableObjectStub<SessionAccessCacheDO>;

function ingestStub(kiloUserId: string, sessionId: string): IngestStub {
  return env.SESSION_INGEST_DO.get(env.SESSION_INGEST_DO.idFromName(`${kiloUserId}/${sessionId}`));
}

function cacheStub(kiloUserId: string): CacheStub {
  return env.SESSION_ACCESS_CACHE_DO.get(env.SESSION_ACCESS_CACHE_DO.idFromName(kiloUserId));
}

function userTables(state: DurableObjectState): string[] {
  return [
    ...state.storage.sql.exec<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
       ORDER BY name`
    ),
  ].map(row => row.name);
}

function indexNames(state: DurableObjectState): string[] {
  return [
    ...state.storage.sql.exec<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    ),
  ].map(row => row.name);
}

const staleMigrations = {
  journal: { entries: migrations.journal.entries.slice(0, 8) },
  migrations: migrations.migrations,
};

const preSessionAccessCacheMigrations = {
  journal: { entries: migrations.journal.entries.slice(0, 11) },
  migrations: migrations.migrations,
};

type SqlRecorder = {
  statements: string[];
  restore: () => void;
};

/**
 * Records every SQLite statement on the shared SqlStorage prototype. Installed
 * through a helper object so the target object can still take its first wake.
 */
async function installSqlRecorder(helper: DurableObjectStub): Promise<SqlRecorder> {
  const statements: string[] = [];
  let restore = () => {};
  await runInDurableObject(helper, (_instance, state) => {
    const sqlStorage: SqlStorage = Object.getPrototypeOf(state.storage.sql);
    const original = sqlStorage.exec;
    sqlStorage.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
      statements.push(String(args[0]));
      return original.apply(this, args);
    };
    statements.length = 0;
    restore = () => {
      sqlStorage.exec = original;
    };
  });
  return { statements, restore };
}

function migratedJournalCreates(statements: string[]): string[] {
  return statements.filter(
    statement => /create table/i.test(statement) && statement.includes('__drizzle_migrations')
  );
}

function journalReads(statements: string[]): string[] {
  return statements.filter(statement =>
    /select created_at from __drizzle_migrations/i.test(statement)
  );
}

function createsAnyTable(statements: string[]): string[] {
  return statements.filter(statement => /create table/i.test(statement));
}

async function streamText(stream: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (stream === null) return null;
  return new Response(stream).text();
}

const emptyExport = '{"info":{},"messages":[],"sessionDiff":[]}';

describe('SessionIngestDO lazy migrations', () => {
  it('leaves a brand-new object without tables after read, no-op, and alarm methods', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_lazy_reads_${suffix}`;
    const sessionId = `ses_${suffix.slice(0, 26)}`;
    const sourceSessionId = `ses_${'c'.repeat(26)}`;
    const stub = ingestStub(kiloUserId, sessionId);
    const beforeCursor = tryEncodeKiloSdkMessagesCursor({
      id: 'msg_user_01',
      time: 1761000000100,
    });
    if (beforeCursor === null) throw new Error('fixture cursor was rejected');

    await expect(stub.isDeleted()).resolves.toBe(false);
    await expect(stub.isEmpty()).resolves.toBe(true);
    await expect(stub.hasMessageItem('msg_missing')).resolves.toBe(false);
    await expect(stub.wasStagedUploadProcessed('upload_missing')).resolves.toBe(false);
    await expect(
      stub.inspectCloneStage({ sourceSessionId, destinationSessionId: sessionId })
    ).resolves.toEqual({ status: 'empty' });
    await expect(stub.exportCloneBatch(null, 5)).resolves.toEqual({
      rows: [],
      nextCursor: null,
      done: true,
    });
    await expect(stub.readKiloSdkSessionSnapshot()).resolves.toEqual({ kind: 'pending' });
    await expect(stub.readKiloSdkMessages({ limit: 5 })).resolves.toBeNull();
    await expect(stub.readKiloSdkMessages({ limit: 0, before: beforeCursor })).resolves.toEqual({
      kind: 'invalid_data',
    });
    await expect(stub.readLatestAssistantResult()).resolves.toEqual({
      kind: 'value',
      text: null,
    });
    await expect(stub.readSessionDiff()).resolves.toEqual({ kind: 'value', files: [] });
    await expect(stub.readPersonalSessionDiff()).resolves.toBeNull();
    await expect(streamText(await stub.getAllStream())).resolves.toBe(emptyExport);
    await expect(stub.getAllStream('msg_missing')).resolves.toBeNull();
    await expect(streamText(await stub.getLiveSharedSessionStream())).resolves.toBe(emptyExport);
    await expect(
      streamText(
        await stub.getSharedSessionStream({
          publicId: 'public_lazy',
          ingestedBeforeMs: Date.now(),
        })
      )
    ).resolves.toBe(emptyExport);
    await expect(stub.deleteShareInfo('public_lazy')).resolves.toBeUndefined();
    await expect(stub.publishPersonalDiff('receipt', null)).resolves.toBeUndefined();
    await expect(stub.abandonPendingPersonalDiff('upload')).resolves.toBeUndefined();
    await expect(stub.markAgentNotificationDispatched('note_missing')).resolves.toBeUndefined();
    await expect(stub.releaseReplayableDiffObjects('upload')).resolves.toBeUndefined();
    await expect(
      stub.stageCloneVerification(kiloUserId, {
        sourceSessionId,
        destinationSessionId: sessionId,
        verifyCursor: null,
        verifyChain: '',
        verifyRows: 0,
      })
    ).resolves.toEqual({
      status: 'mismatch',
      storedSourceSessionId: null,
      storedDestinationSessionId: null,
    });
    await expect(
      stub.finalizeCloneStage(kiloUserId, {
        sourceSessionId,
        destinationSessionId: sessionId,
        finalDigest: '',
        finalItemCount: 0,
      })
    ).resolves.toEqual({ status: 'empty' });
    await expect(stub.resetCloneStage(kiloUserId, sessionId)).resolves.toBeUndefined();

    await runInDurableObject(stub, async (instance, state) => {
      await instance.alarm();
      expect(userTables(state)).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('migrates once for back-to-back first writes and skips it on an up-to-date wake', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_lazy_coalesce_${suffix}`;
    const sessionId = `ses_${suffix.slice(0, 26)}`;
    const helper = ingestStub(`usr_lazy_helper_${suffix}`, `ses_${'h'.repeat(26)}`);
    const recorder = await installSqlRecorder(helper);
    const stub = ingestStub(kiloUserId, sessionId);
    try {
      // Real workerd SQLite runs the synchronous migration body without another
      // request interleaving, so this proves a burst of first writes creates one
      // journal table. In-flight single-flight is proven by the deferred-migration
      // unit tests in SessionIngestDO.test.ts.
      await Promise.all([
        stub.markDeleted(kiloUserId, sessionId),
        stub.markDeleted(kiloUserId, sessionId),
        stub.markDeleted(kiloUserId, sessionId),
      ]);
      expect(migratedJournalCreates(recorder.statements)).toHaveLength(1);

      recorder.statements.length = 0;
      await evictAllDurableObjects();
      recorder.statements.length = 0;

      await expect(stub.isDeleted()).resolves.toBe(true);
      expect(createsAnyTable(recorder.statements)).toEqual([]);
      expect(journalReads(recorder.statements)).toHaveLength(1);
    } finally {
      recorder.restore();
    }
  });

  it('upgrades a stale schema on wake and preserves stored rows', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_lazy_stale_${suffix}`;
    const sessionId = `ses_${suffix.slice(0, 26)}`;
    const stub = ingestStub(kiloUserId, sessionId);
    await runInDurableObject(stub, async (_instance, state) => {
      await migrate(drizzle(state.storage, { logger: false }), staleMigrations);
      state.storage.sql.exec(
        'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
        'session',
        'session',
        JSON.stringify({ title: 'kept' }),
        1000
      );
    });

    await evictAllDurableObjects();
    await expect(stub.isEmpty()).resolves.toBe(false);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(indexNames(state)).toEqual(
        expect.arrayContaining([
          'ingest_items_item_type_item_id_idx',
          'ingest_items_inline_message_id_idx',
          'scope_identity_fences_expires_at_idx',
          'scoped_child_access_organization_id_idx',
          'scoped_child_access_expires_at_idx',
        ])
      );
      const rows = [
        ...state.storage.sql.exec<{ item_id: string; item_data: string }>(
          'SELECT item_id, item_data FROM ingest_items ORDER BY item_id'
        ),
      ];
      expect(rows).toEqual([{ item_id: 'session', item_data: JSON.stringify({ title: 'kept' }) }]);
      const [journal] = [
        ...state.storage.sql.exec<{ count: number }>(
          'SELECT count(*) AS count FROM __drizzle_migrations'
        ),
      ];
      expect(journal?.count).toBe(migrations.journal.entries.length);
    });
  });

  it('migrates on the first write of a brand-new object', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_lazy_writes_${suffix}`;
    const sessionId = (variant: string) =>
      `ses_${`${variant}_${suffix}`.slice(0, 26).padEnd(26, '0')}`;

    const expectTables = async (stub: IngestStub) => {
      await runInDurableObject(stub, (_instance, state) => {
        expect(userTables(state)).toEqual(
          expect.arrayContaining(['agent_notification_dispatch', 'ingest_items', 'ingest_meta'])
        );
      });
    };

    const deletedSession = sessionId('deleted');
    const deleted = ingestStub(kiloUserId, deletedSession);
    await deleted.markDeleted(kiloUserId, deletedSession);
    await expect(deleted.isDeleted()).resolves.toBe(true);
    await expectTables(deleted);

    const clearedSession = sessionId('clear');
    const cleared = ingestStub(kiloUserId, clearedSession);
    await cleared.clear();
    await expect(cleared.isDeleted()).resolves.toBe(true);
    await expectTables(cleared);

    const claimSession = sessionId('claim');
    const claim = ingestStub(kiloUserId, claimSession);
    await runInDurableObject(claim, async instance => {
      const doInstance = instance as unknown as { env: Record<string, unknown> };
      Object.defineProperty(doInstance, 'env', {
        value: {
          ...doInstance.env,
          NOTIFICATIONS: {
            sendSessionReadyNotification: async () => ({ dispatched: true }),
          },
        },
        configurable: true,
      });
      await instance.claimSessionReadyPush(kiloUserId, claimSession, 'Title');
    });
    await expectTables(claim);

    const fenceSession = sessionId('fence');
    const fence = ingestStub(kiloUserId, fenceSession);
    await expect(fence.fencePersonalDiffForOrganization()).resolves.toBeUndefined();
    await expectTables(fence);

    const stagedSession = sessionId('staged');
    const staged = ingestStub(kiloUserId, stagedSession);
    await expect(staged.markStagedUploadProcessed('upload_smoke')).resolves.toBeUndefined();
    await expect(staged.wasStagedUploadProcessed('upload_smoke')).resolves.toBe(true);
    await expectTables(staged);

    const shareSession = sessionId('share');
    const share = ingestStub(kiloUserId, shareSession);
    await expect(share.captureShareInfo(crypto.randomUUID())).resolves.toBeGreaterThan(0);
    await expectTables(share);

    const r2Session = sessionId('r2');
    const r2 = ingestStub(kiloUserId, r2Session);
    await expect(
      r2.stageR2Object(
        { kiloUserId, sessionId: r2Session, key: `items/${kiloUserId}/${r2Session}/smoke` },
        new TextEncoder().encode('body')
      )
    ).resolves.toBe(true);
    await expectTables(r2);

    const cloneSession = sessionId('clone');
    const clone = ingestStub(kiloUserId, cloneSession);
    const sourceSessionId = sessionId('source');
    await expect(
      clone.stageCloneBatch(kiloUserId, {
        sourceSessionId,
        destinationSessionId: cloneSession,
        rows: [
          {
            itemId: 'message/msg_smoke',
            itemType: 'message',
            itemData: JSON.stringify({ id: 'msg_smoke', role: 'user' }),
            itemDataR2Key: null,
            ingestedAt: 1,
          },
        ],
        nextCursor: null,
        rollingDigest: 'digest',
        copiedItemCount: 1,
      })
    ).resolves.toMatchObject({ status: 'staged' });
    await expectTables(clone);
  });
});

describe('SessionAccessCacheDO lazy migrations', () => {
  it('leaves a brand-new object without tables on empty reads and KV-only paths', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_cache_lazy_${suffix}`;
    const stub = cacheStub(kiloUserId);
    const sessionId = 'ses_12345678901234567890123456';

    await expect(stub.getAccess(sessionId)).resolves.toBeNull();
    await expect(stub.has(sessionId)).resolves.toBe(false);
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toBeNull();
    await expect(stub.deleteSession(sessionId)).resolves.toBeUndefined();
    await expect(stub.remove(sessionId)).resolves.toBeUndefined();
    await expect(stub.invalidateOrganization('organization_lazy')).resolves.toBeUndefined();
    await expect(stub.invalidateAll()).resolves.toBeUndefined();
    // A tombstoned session refuses the write before any migration.
    await expect(
      stub.putValidated({ sessionId, organizationId: null, cloudAgentSessionScopeId: null })
    ).resolves.toBeUndefined();
    await expect(stub.getAccess(sessionId)).resolves.toBeNull();

    await runInDurableObject(stub, (_instance, state) => {
      expect(userTables(state)).toEqual([]);
    });
  });

  it('triggers lazy migration when putScopedChildValidated writes a brand-new object', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const stub = cacheStub(`usr_cache_child_lazy_${suffix}`);
    const access = {
      sessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: 'scope_lazy',
      cloudAgentWorktreeId: 'worktree_lazy',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };

    await stub.putScopedChildValidated(access);

    await expect(stub.getScopedChildAccess(access.sessionId)).resolves.toEqual(access);
    await runInDurableObject(stub, (_instance, state) => {
      expect(userTables(state)).toEqual([
        '__drizzle_migrations',
        'agent_notification_dispatch',
        'ingest_items',
        'ingest_meta',
        'scope_identity_fences',
        'scoped_child_access',
        'sessions',
      ]);
    });
  });

  it('refuses a conflicting validation from a KV scope fence without migrating', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const stub = cacheStub(`usr_cache_fence_${suffix}`);
    const sessionId = 'ses_scoped_fence_lazy_00000001';
    const scopedChild = {
      sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_root',
      cloudAgentWorktreeId: 'worktree_lazy',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put(
        `cloudAgentScope/${sessionId}`,
        JSON.stringify(['workspace_root', scopedChild.organizationId])
      );
      state.storage.kv.put(`scopedChild/${sessionId}`, {
        organizationId: scopedChild.organizationId,
        cloudAgentSessionScopeId: scopedChild.cloudAgentSessionScopeId,
        cloudAgentWorktreeId: scopedChild.cloudAgentWorktreeId,
        memberRootKiloSessionId: scopedChild.memberRootKiloSessionId,
        expiresAt: Date.now() + 60_000,
      });
    });
    await expect(
      stub.putValidated({
        sessionId,
        organizationId: '22222222-2222-4222-8222-222222222222',
        cloudAgentSessionScopeId: 'other_scope',
      })
    ).resolves.toBeUndefined();
    await expect(
      stub.putScopedChildValidated({
        sessionId,
        organizationId: '22222222-2222-4222-8222-222222222222',
        cloudAgentSessionScopeId: 'other_scope',
        cloudAgentWorktreeId: 'worktree_lazy',
        memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      })
    ).resolves.toBeUndefined();
    await expect(stub.getScopedChildAccess(sessionId)).resolves.toEqual(scopedChild);
    await expect(stub.getAccess(sessionId)).resolves.toBeNull();

    await runInDurableObject(stub, (_instance, state) => {
      expect(userTables(state)).toEqual([]);
    });
  });

  it('migrates legacy KV scope fences and scoped child entries into indexed tables', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const stub = cacheStub(`usr_cache_legacy_kv_${suffix}`);
    const legacySessionId = 'ses_legacy_scope_0000000000001';
    const legacyChildId = 'ses_legacy_child_0000000000001';
    const legacyIdentity = JSON.stringify([
      'workspace_legacy',
      '11111111-1111-4111-8111-111111111111',
    ]);
    const now = Date.now();
    const child = {
      sessionId: legacyChildId,
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: 'workspace_legacy',
      cloudAgentWorktreeId: 'worktree_legacy',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put(`cloudAgentScope/${legacySessionId}`, legacyIdentity);
      state.storage.kv.put(`cloudAgentScope/ses_expired_fence`, {
        identity: legacyIdentity,
        expiresAt: now - 1,
      });
      state.storage.kv.put(`scopedChild/${legacyChildId}`, {
        organizationId: child.organizationId,
        cloudAgentSessionScopeId: child.cloudAgentSessionScopeId,
        cloudAgentWorktreeId: child.cloudAgentWorktreeId,
        memberRootKiloSessionId: child.memberRootKiloSessionId,
        expiresAt: now + 60_000,
      });
      state.storage.kv.put('scopedChild/ses_expired_child', {
        organizationId: child.organizationId,
        cloudAgentSessionScopeId: child.cloudAgentSessionScopeId,
        cloudAgentWorktreeId: child.cloudAgentWorktreeId,
        memberRootKiloSessionId: child.memberRootKiloSessionId,
        expiresAt: now - 1,
      });
    });

    await stub.putValidated({
      sessionId: 'ses_legacy_trigger',
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_trigger',
    });

    await expect(stub.getScopedChildAccess(legacyChildId)).resolves.toEqual(child);
    await expect(stub.getScopedChildAccess('ses_expired_child')).resolves.toBeNull();
    await runInDurableObject(stub, async (_instance, state) => {
      const fences = [
        ...state.storage.sql.exec<{ session_id: string; identity: string; expires_at: number }>(
          'SELECT session_id, identity, expires_at FROM scope_identity_fences ORDER BY session_id'
        ),
      ];
      expect(fences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            session_id: legacySessionId,
            identity: legacyIdentity,
          }),
          expect.objectContaining({ session_id: 'ses_legacy_trigger' }),
        ])
      );
      expect(fences.map(row => row.session_id)).not.toContain('ses_expired_fence');
      const migrated = fences.find(row => row.session_id === legacySessionId);
      expect(migrated!.expires_at).toBeGreaterThan(Date.now());
      expect(migrated!.expires_at).toBeLessThanOrEqual(
        now + SESSION_ACCESS_SCOPE_FENCE_TTL_MS + 1000
      );
      const children = [
        ...state.storage.sql.exec<{ session_id: string }>(
          'SELECT session_id FROM scoped_child_access ORDER BY session_id'
        ),
      ].map(row => row.session_id);
      expect(children).toEqual([legacyChildId]);
      const remainingKeys = [...state.storage.kv.list()]
        .map(([key]) => key)
        .filter(key => key.startsWith('cloudAgentScope/') || key.startsWith('scopedChild/'));
      expect(remainingKeys).toEqual([]);
    });
  });

  it('migrates once for back-to-back first writes and skips migration on an up-to-date wake', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const helper = ingestStub(`usr_cache_helper_${suffix}`, `ses_${'h'.repeat(26)}`);
    const recorder = await installSqlRecorder(helper);
    const stub = cacheStub(`usr_cache_coalesce_${suffix}`);
    const first = {
      sessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    };
    const second = {
      sessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
      organizationId: '11111111-1111-4111-8111-111111111111',
      cloudAgentSessionScopeId: null,
    };
    try {
      // See the SessionIngestDO note above: real workerd serializes the
      // synchronous migration body. In-flight coalescing is proven by the
      // deferred-migration unit test in SessionAccessCacheDO.test.ts.
      await Promise.all([stub.putValidated(first), stub.putValidated(second)]);
      expect(migratedJournalCreates(recorder.statements)).toHaveLength(1);
      await expect(stub.getAccess(first.sessionId)).resolves.toEqual(first);
      await expect(stub.getAccess(second.sessionId)).resolves.toEqual(second);

      recorder.statements.length = 0;
      await evictAllDurableObjects();
      recorder.statements.length = 0;

      await expect(stub.getAccess(first.sessionId)).resolves.toEqual(first);
      expect(createsAnyTable(recorder.statements)).toEqual([]);
      expect(journalReads(recorder.statements)).toHaveLength(1);
    } finally {
      recorder.restore();
    }
  });

  it('upgrades a stale schema on wake and preserves cached rows', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const stub = cacheStub(`usr_cache_stale_${suffix}`);
    const sessionId = 'ses_stale_upgrade_0000000000001';
    const expiresAt = Date.now() + 60_000;
    await runInDurableObject(stub, async (_instance, state) => {
      await migrate(drizzle(state.storage, { logger: false }), staleMigrations);
      state.storage.sql.exec(
        'INSERT INTO sessions (session_id, organization_id, cloud_agent_session_scope_id, authorization_expires_at) VALUES (?, ?, ?, ?)',
        sessionId,
        '22222222-2222-4222-8222-222222222222',
        'scope_stale',
        expiresAt
      );
    });

    await evictAllDurableObjects();
    await expect(stub.getAccess(sessionId)).resolves.toEqual({
      sessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      cloudAgentSessionScopeId: 'scope_stale',
    });

    await runInDurableObject(stub, async (_instance, state) => {
      expect(indexNames(state)).toEqual(
        expect.arrayContaining([
          'ingest_items_item_type_item_id_idx',
          'ingest_items_inline_message_id_idx',
          'scope_identity_fences_expires_at_idx',
          'scoped_child_access_organization_id_idx',
          'scoped_child_access_expires_at_idx',
        ])
      );
      const rows = [
        ...state.storage.sql.exec<{
          session_id: string;
          organization_id: string | null;
          cloud_agent_session_scope_id: string | null;
        }>(
          'SELECT session_id, organization_id, cloud_agent_session_scope_id FROM sessions WHERE session_id = ?',
          sessionId
        ),
      ];
      expect(rows).toEqual([
        {
          session_id: sessionId,
          organization_id: '22222222-2222-4222-8222-222222222222',
          cloud_agent_session_scope_id: 'scope_stale',
        },
      ]);
    });
  });

  it('handles pre-0011 reads, deletes, and invalidations before any write', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const stub = cacheStub(`usr_cache_pre_0011_${suffix}`);
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    const sessionId = 'ses_pre_0011_session_00000001';
    const removedSessionId = 'ses_pre_0011_removed_00000002';
    const childSessionId = 'ses_pre_0011_child_0000000003';
    const otherChildSessionId = 'ses_pre_0011_other_0000000004';
    const now = Date.now();
    const childEntry = {
      organizationId,
      cloudAgentSessionScopeId: 'scope_pre_0011',
      cloudAgentWorktreeId: 'worktree_pre_0011',
      memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      expiresAt: now + 60_000,
    };

    await runInDurableObject(stub, async (instance, state) => {
      await migrate(drizzle(state.storage, { logger: false }), preSessionAccessCacheMigrations);
      state.storage.sql.exec(
        'INSERT INTO sessions (session_id, organization_id, cloud_agent_session_scope_id, authorization_expires_at) VALUES (?, ?, ?, ?)',
        sessionId,
        organizationId,
        'scope_pre_0011',
        now + 60_000
      );
      state.storage.sql.exec(
        'INSERT INTO sessions (session_id, organization_id, cloud_agent_session_scope_id, authorization_expires_at) VALUES (?, ?, ?, ?)',
        removedSessionId,
        organizationId,
        'scope_pre_0011',
        now + 60_000
      );
      state.storage.kv.put(
        `cloudAgentScope/${sessionId}`,
        JSON.stringify(['scope_pre_0011', organizationId])
      );
      state.storage.kv.put(`scopedChild/${sessionId}`, childEntry);
      state.storage.kv.put(`scopedChild/${childSessionId}`, childEntry);
      state.storage.kv.put(`scopedChild/${otherChildSessionId}`, {
        ...childEntry,
        organizationId: otherOrganizationId,
      });

      await expect(instance.getAccess(sessionId)).resolves.toEqual({
        sessionId,
        organizationId,
        cloudAgentSessionScopeId: 'scope_pre_0011',
      });
      await expect(instance.getScopedChildAccess(childSessionId)).resolves.toEqual({
        sessionId: childSessionId,
        organizationId: childEntry.organizationId,
        cloudAgentSessionScopeId: childEntry.cloudAgentSessionScopeId,
        cloudAgentWorktreeId: childEntry.cloudAgentWorktreeId,
        memberRootKiloSessionId: childEntry.memberRootKiloSessionId,
      });

      await expect(instance.deleteSession(sessionId)).resolves.toBeUndefined();
      expect(state.storage.kv.get(`cloudAgentScope/${sessionId}`)).toBeUndefined();
      expect(state.storage.kv.get(`scopedChild/${sessionId}`)).toBeUndefined();

      await expect(instance.remove(removedSessionId)).resolves.toBeUndefined();

      await expect(instance.invalidateOrganization(organizationId)).resolves.toBeUndefined();
      expect(state.storage.kv.get(`scopedChild/${otherChildSessionId}`)).toBeDefined();

      await expect(instance.invalidateAll()).resolves.toBeUndefined();
      const remainingKeys = [...state.storage.kv.list()]
        .map(([key]) => key)
        .filter(key => key.startsWith('scopedChild/'));
      expect(remainingKeys).toEqual([]);
      expect(userTables(state)).not.toContain('scoped_child_access');
      expect(userTables(state)).not.toContain('scope_identity_fences');
    });
  });

  it('clears legacy KV scoped child entries on invalidation of a brand-new object', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const stub = cacheStub(`usr_cache_kv_invalidation_${suffix}`);
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const childSessionId = 'ses_kv_child_00000000000000001';

    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.put(`scopedChild/${childSessionId}`, {
        organizationId,
        cloudAgentSessionScopeId: 'scope_kv',
        cloudAgentWorktreeId: 'worktree_kv',
        memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        expiresAt: Date.now() + 60_000,
      });
      await instance.invalidateOrganization(organizationId);
      expect(state.storage.kv.get(`scopedChild/${childSessionId}`)).toBeUndefined();
    });

    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.put(`scopedChild/${childSessionId}`, {
        organizationId,
        cloudAgentSessionScopeId: 'scope_kv',
        cloudAgentWorktreeId: 'worktree_kv',
        memberRootKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        expiresAt: Date.now() + 60_000,
      });
      await instance.invalidateAll();
      expect(state.storage.kv.get(`scopedChild/${childSessionId}`)).toBeUndefined();
      expect(userTables(state)).toEqual([]);
    });
  });
});
