import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import type { SessionIngestDO } from '../../src/dos/SessionIngestDO';

type SessionIngestStub = DurableObjectStub<SessionIngestDO>;

function getStub(kiloUserId: string, sessionId: string): SessionIngestStub {
  return env.SESSION_INGEST_DO.get(
    env.SESSION_INGEST_DO.idFromName(`${kiloUserId}/${sessionId}`)
  );
}

/**
 * Every SQL row of the object's own tables plus its alarm and KV entries. The
 * marked reads may not change any of it, including lazily.
 */
function storageSnapshot(stub: SessionIngestStub) {
  return runInDurableObject(stub, async (_instance, state) => {
    const tables = [
      ...state.storage.sql.exec<{ name: string }>(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
         ORDER BY name`
      ),
    ].map(row => row.name);
    return {
      alarm: await state.storage.getAlarm(),
      kv: [...state.storage.kv.list()],
      rows: Object.fromEntries(
        tables.map(table => [table, [...state.storage.sql.exec(`SELECT * FROM "${table}"`)]])
      ),
    };
  });
}

describe('SessionIngestDO marked reads', () => {
  it('answers a repeated read identically and leaves storage untouched', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_retryable_read_${suffix}`;
    const sessionId = `ses_${suffix.slice(0, 26)}`;
    const sourceSessionId = `ses_${'b'.repeat(26)}`;
    const stub = getStub(kiloUserId, sessionId);
    // Staging seeds rows and clone state without ingest's background Postgres and
    // R2 work, so the storage snapshots below cannot race a scheduled write.
    await stub.stageCloneBatch(kiloUserId, {
      sourceSessionId,
      destinationSessionId: sessionId,
      rows: [
        {
          itemId: 'session',
          itemType: 'session',
          itemData: JSON.stringify({ title: 'Retryable reads' }),
          itemDataR2Key: null,
          ingestedAt: 1,
        },
        {
          itemId: 'message/msg_1',
          itemType: 'message',
          itemData: JSON.stringify({
            id: 'msg_1',
            role: 'assistant',
            time: { created: 1, completed: 2 },
          }),
          itemDataR2Key: null,
          ingestedAt: 1,
        },
      ],
      nextCursor: null,
      rollingDigest: 'digest',
      copiedItemCount: 2,
    });

    const read = async () => ({
      isEmpty: await stub.isEmpty(),
      isDeleted: await stub.isDeleted(),
      hasMessageItem: await stub.hasMessageItem('msg_1'),
      missingMessageItem: await stub.hasMessageItem('msg_missing'),
      snapshot: await stub.readKiloSdkSessionSnapshot(),
      messages: await stub.readKiloSdkMessages({ limit: 50 }),
      latest: await stub.readLatestAssistantResult(),
      diff: await stub.readSessionDiff(),
      exportBatch: await stub.exportCloneBatch(null, 100),
      stage: await stub.inspectCloneStage({ sourceSessionId, destinationSessionId: sessionId }),
    });

    const before = await storageSnapshot(stub);
    const first = await read();
    const second = await read();
    const after = await storageSnapshot(stub);

    expect(second).toEqual(first);
    expect(after).toEqual(before);
    expect(first.isEmpty).toBe(false);
    expect(first.isDeleted).toBe(false);
    expect(first.hasMessageItem).toBe(true);
    expect(first.missingMessageItem).toBe(false);
  });
});

describe('TenantConnectionDO marked reads', () => {
  it('answers an attachment scan without a socket identically and writes nothing', async () => {
    const stub = env.TENANT_CONNECTION_DO.get(
      env.TENANT_CONNECTION_DO.idFromName(
        JSON.stringify([`usr_retryable_tenant_${crypto.randomUUID()}`, null])
      )
    );
    const target = {
      connectionId: crypto.randomUUID(),
      sessionId: `ses_${'a'.repeat(26)}`,
      worktreeId: null,
      fence: crypto.randomUUID(),
      organizationId: null,
    };

    const before = await runInDurableObject(stub, async (_instance, state) => ({
      alarm: await state.storage.getAlarm(),
      kv: [...state.storage.kv.list()],
    }));
    const first = await stub.instanceForSelection('usr_retryable_tenant', target);
    const second = await stub.instanceForSelection('usr_retryable_tenant', target);
    const after = await runInDurableObject(stub, async (_instance, state) => ({
      alarm: await state.storage.getAlarm(),
      kv: [...state.storage.kv.list()],
    }));

    expect(first).toBeNull();
    expect(second).toBe(first);
    expect(after).toEqual(before);
  });
});
