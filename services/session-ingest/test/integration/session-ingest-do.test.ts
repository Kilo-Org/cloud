import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, vi } from 'vitest';
import migrations from '../../drizzle/migrations';

import {
  decodeKiloSdkMessagesCursor,
  MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE,
  MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES,
  MAX_SESSION_DIFF_READ_BYTES,
  SessionSnapshotSchema,
  getSessionShareExpiresAt,
  sessionShareDurationSchema,
} from '@kilocode/session-ingest-contracts';
import {
  KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP,
  MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
  MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES,
  PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS,
} from '../../src/dos/kilo-sdk-materialization';
import { cloneSessionIntoDestination } from '../../src/clone/session-clone';
import type { Env } from '../../src/env';
import { BRIEFING_MAX_EXCERPT_SOURCE_ROWS } from '../../src/ingest/briefing-excerpt';
import {
  SESSION_METRICS_WINDOW_MAX_BYTES,
  SESSION_METRICS_WINDOW_MAX_ROW_BYTES,
  SESSION_METRICS_WINDOW_MAX_ROWS,
} from '../../src/dos/session-metrics-window';
import type { SessionIngestDO } from '../../src/dos/SessionIngestDO';
import { INGEST_CHUNK_MAX_BYTES, MAX_INGEST_ITEM_BYTES } from '../../src/util/ingest-limits';
import type { SessionMetricsParamsInput } from '@kilocode/worker-utils';
import { SESSION_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { finalizeCompletedAnalysisCallbackFromEnv } from '../../../security-auto-analysis/src/callbacks';

const analysisCallbackFixture = vi.hoisted(() => ({
  getFinding: vi.fn(),
  getActiveClaim: vi.fn(),
  getActor: vi.fn(),
  settle: vi.fn(),
}));

vi.mock('../../../security-auto-analysis/src/db/queries', () => ({
  getSecurityFindingById: analysisCallbackFixture.getFinding,
  getActiveAnalysisAttemptToken: analysisCallbackFixture.getActiveClaim,
  getAnalysisActorById: analysisCallbackFixture.getActor,
}));
vi.mock('../../../security-auto-analysis/src/analysis-start-lifecycle', () => ({
  transitionAnalysisCallbackLifecycle: analysisCallbackFixture.settle,
}));
vi.mock('../../../security-auto-analysis/src/extraction', () => ({
  extractSandboxAnalysis: async ({ rawMarkdown }: { rawMarkdown: string }) => ({
    rawMarkdown,
    extractionStatus: 'succeeded',
  }),
}));
vi.mock('../../../security-auto-analysis/src/auto-dismiss', () => ({
  maybeAutoDismissCompletedAnalysis: async () => undefined,
}));
vi.mock('../../../security-auto-analysis/src/posthog', () => ({
  trackSecurityAnalysisCompleted: async () => undefined,
}));
vi.mock('../../../security-auto-analysis/src/remediation', () => ({
  maybeAdmitAutoRemediationForCompletedAnalysis: async () => undefined,
  dispatchSecurityLifecycleEventForFinding: async () => undefined,
}));

const encoder = new TextEncoder();

async function migrateSchema(storage: DurableObjectStorage) {
  await migrate(drizzle(storage, { logger: false }), migrations);
}

function makeMessageWithDataBytes(id: string, targetBytes: number) {
  const baseBytes = encoder.encode(JSON.stringify({ id, content: '' })).byteLength;
  const contentBytes = targetBytes - baseBytes;
  if (contentBytes < 0) throw new Error(`Target byte length is too small for ${id}`);

  const item = { type: 'message' as const, data: { id, content: 'x'.repeat(contentBytes) } };
  expect(encoder.encode(JSON.stringify(item.data)).byteLength).toBe(targetBytes);
  return item;
}

function getStub(kiloUserId: string, sessionId: string) {
  const doKey = `${kiloUserId}/${sessionId}`;
  const id = env.SESSION_INGEST_DO.idFromName(doKey);
  return env.SESSION_INGEST_DO.get(id);
}

describe('SessionIngestDO integration', () => {
  const kiloUserId = 'usr_test_integration';

  describe('ingest RPC envelope', () => {
    it('accepts and persists the maximum direct-ingest byte envelope', async () => {
      const suffix = crypto.randomUUID().replaceAll('-', '');
      const envelopeUserId = `usr_rpc_envelope_${suffix}`;
      const sessionId = `ses_${suffix.slice(0, 26)}`;
      const stub = getStub(envelopeUserId, sessionId);
      const remainingBytes = INGEST_CHUNK_MAX_BYTES - 2 * MAX_INGEST_ITEM_BYTES;
      const items = [
        makeMessageWithDataBytes('msg_rpc_envelope_1', MAX_INGEST_ITEM_BYTES),
        makeMessageWithDataBytes('msg_rpc_envelope_2', MAX_INGEST_ITEM_BYTES),
        makeMessageWithDataBytes('msg_rpc_envelope_3', remainingBytes),
      ];
      const itemByteLengths = items.map(
        item => encoder.encode(JSON.stringify(item.data)).byteLength
      );

      expect(Math.max(...itemByteLengths)).toBeLessThanOrEqual(MAX_INGEST_ITEM_BYTES);
      expect(itemByteLengths.reduce((sum, bytes) => sum + bytes, 0)).toBe(INGEST_CHUNK_MAX_BYTES);

      try {
        await expect(stub.ingest(items, envelopeUserId, sessionId, 1, 1)).resolves.toEqual({
          accepted: true,
          changes: [],
          attentionSignals: [],
        });
        await runInDurableObject(stub, async (_instance, state) => {
          const rows = [
            ...state.storage.sql.exec<{ item_id: string; item_data_bytes: number }>(
              `SELECT item_id, length(CAST(item_data AS BLOB)) AS item_data_bytes
               FROM ingest_items
               WHERE item_type = 'message'
               ORDER BY item_id`
            ),
          ];
          expect(rows).toEqual([
            { item_id: 'message/msg_rpc_envelope_1', item_data_bytes: MAX_INGEST_ITEM_BYTES },
            { item_id: 'message/msg_rpc_envelope_2', item_data_bytes: MAX_INGEST_ITEM_BYTES },
            { item_id: 'message/msg_rpc_envelope_3', item_data_bytes: remainingBytes },
          ]);
        });
      } finally {
        await stub.clear();
      }
    });
  });

  describe('latest assistant result', () => {
    it('uses only the newest assistant text in ingest order across stored part layouts', async () => {
      const stub = getStub(kiloUserId, 'ses_assistant_result_fixture01');
      await runInDurableObject(stub, async (_instance, { storage }) => {
        await migrateSchema(storage);
        const rows: Array<[string, string, object, number]> = [
          ['message/msg_old', 'message', { role: 'assistant' }, 1],
          ['msg_old/part_old', 'part', { type: 'text', text: 'Older turn' }, 2],
          ['message/msg_result', 'message', { role: 'assistant' }, 3],
          ['part/msg_result/part_b', 'part', { type: 'text', text: 'result' }, 5],
          ['msg_result/part_a', 'part', { type: 'text', text: 'Final ' }, 4],
          ['message/msg_tool', 'message', { role: 'assistant' }, 6],
          ['part/msg_tool/part_tool', 'part', { type: 'tool', text: 'Unrelated tool' }, 7],
          ['message/msg_user', 'message', { role: 'user' }, 8],
          ['part/msg_user/part_user', 'part', { type: 'text', text: 'Unrelated prompt' }, 9],
          ['session_diff', 'session_diff', { patch: 'Unrelated workspace diff' }, 10],
        ];
        for (const [id, type, data, at] of rows) {
          storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
            id,
            type,
            JSON.stringify(data),
            at
          );
        }
      });
      await expect(stub.readLatestAssistantResult()).resolves.toEqual({
        kind: 'value',
        text: 'Final result',
      });
    });

    it('reads the final answer without loading the offloaded tool result beside it', async () => {
      const sessionId = 'ses_assistant_result_fixture03';
      const stub = getStub(kiloUserId, sessionId);
      const itemId = 'part/msg_result/part_tool';
      const key = `items/${kiloUserId}/${sessionId}/${itemId}/1000`;
      await env.SESSION_INGEST_R2.put(
        key,
        JSON.stringify({ type: 'tool', output: 'x'.repeat(2 * 1024 * 1024) })
      );
      try {
        await stub.ingest(
          [
            { type: 'message', data: { id: 'msg_result', role: 'assistant' } },
            { type: 'part', data: { id: 'part_tool', messageID: 'msg_result', type: 'other' } },
            {
              type: 'part',
              data: {
                id: 'part_text',
                messageID: 'msg_result',
                type: 'text',
                text: 'Final result',
              },
            },
          ],
          kiloUserId,
          sessionId,
          1,
          1000,
          { [itemId]: key }
        );
        await expect(stub.readLatestAssistantResult()).resolves.toEqual({
          kind: 'value',
          text: 'Final result',
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(key);
      }
    });

    it('recovers offloaded text whose kind was omitted by an earlier writer', async () => {
      const sessionId = 'ses_assistant_result_fixture04';
      const stub = getStub(kiloUserId, sessionId);
      const itemId = 'part/msg_result/part_text';
      const key = `items/${kiloUserId}/${sessionId}/${itemId}/1000`;
      await env.SESSION_INGEST_R2.put(key, JSON.stringify({ type: 'text', text: 'Final result' }));
      try {
        await stub.ingest(
          [
            { type: 'message', data: { id: 'msg_older', role: 'assistant' } },
            {
              type: 'part',
              data: { id: 'part_older', messageID: 'msg_older', type: 'text', text: 'Old' },
            },
            { type: 'message', data: { id: 'msg_result', role: 'assistant' } },
            { type: 'part', data: { id: 'part_text', messageID: 'msg_result' } },
          ],
          kiloUserId,
          sessionId,
          1,
          1000,
          { [itemId]: key }
        );
        await expect(stub.readLatestAssistantResult()).resolves.toEqual({
          kind: 'value',
          text: 'Final result',
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(key);
      }
    });

    it('uses the legacy transcript for an existing attempt with an oversized unclassified part', async () => {
      const sessionId = 'ses_assistant_result_fixture05';
      const stub = getStub(kiloUserId, sessionId);
      const itemId = 'part/msg_result/part_large';
      const key = `items/${kiloUserId}/${sessionId}/${itemId}/1000`;
      const origin = SESSION_INGEST_PRODUCTION_ORIGIN;
      const findingId = crypto.randomUUID();
      const claim = crypto.randomUUID();
      const cloudAgentSessionId = 'agent_fixture';
      await env.SESSION_INGEST_R2.put(
        key,
        JSON.stringify({ id: 'part_large', type: 'tool', output: 'x'.repeat(2 * 1024 * 1024) })
      );
      try {
        await stub.ingest(
          [
            { type: 'message', data: { id: 'msg_result', role: 'assistant' } },
            { type: 'part', data: { id: 'part_large', messageID: 'msg_result' } },
            {
              type: 'part',
              data: {
                id: 'part_text',
                messageID: 'msg_result',
                type: 'text',
                text: 'Final result',
              },
            },
          ],
          kiloUserId,
          sessionId,
          1,
          1000,
          { [itemId]: key }
        );
        await expect(stub.readLatestAssistantResult()).resolves.toEqual({ kind: 'unavailable' });
        analysisCallbackFixture.getFinding.mockResolvedValue({
          id: findingId,
          session_id: cloudAgentSessionId,
          cli_session_id: sessionId,
          ignored_reason: null,
          analysis_status: 'running',
          analysis: { triggeredByUserId: kiloUserId, analyzedAt: new Date().toISOString() },
        });
        analysisCallbackFixture.getActiveClaim.mockResolvedValue(claim);
        analysisCallbackFixture.getActor.mockResolvedValue({
          id: kiloUserId,
          api_token_pepper: null,
        });
        analysisCallbackFixture.settle.mockResolvedValue({ status: 'completed' });
        const mintTokens = vi.fn(async () => {
          throw new Error('Legacy results do not mint STS');
        });
        const fetchExport = vi.fn(async (url: string) => {
          expect(url).toBe(`${origin}/api/session/${sessionId}/export`);
          return new Response(await stub.getAllStream());
        });
        vi.stubGlobal('fetch', fetchExport);
        const callbackEnv = {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://postgres@127.0.0.1:5432/postgres' },
          ENVIRONMENT: 'development',
          NEXTAUTH_SECRET: { get: async () => crypto.randomUUID() },
          SESSION_INGEST_WORKER_URL: origin,
          STS: { mintTokens },
        } as unknown as Parameters<typeof finalizeCompletedAnalysisCallbackFromEnv>[0]['env'];
        await expect(
          finalizeCompletedAnalysisCallbackFromEnv({
            env: callbackEnv,
            findingId,
            attemptToken: claim,
            payload: {
              sessionId,
              cloudAgentSessionId,
              kiloSessionId: sessionId,
              executionId: 'exec_fixture',
              status: 'completed',
            },
          })
        ).resolves.toEqual({ status: 'completed-finalized' });
        expect(analysisCallbackFixture.settle).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            findingId,
            attemptToken: claim,
            outcome: {
              type: 'completed',
              analysis: expect.objectContaining({ rawMarkdown: 'Final result' }),
            },
          })
        );
        expect(fetchExport).toHaveBeenCalledOnce();
        expect(mintTokens).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        await env.SESSION_INGEST_R2.delete(key);
      }
    });

    it('refuses an over-limit UTF-8 result rather than returning a partial or older turn', async () => {
      const stub = getStub(kiloUserId, 'ses_assistant_result_fixture02');
      await stub.ingest(
        [
          { type: 'message', data: { id: 'msg_older', role: 'assistant' } },
          {
            type: 'part',
            data: { id: 'part_older', messageID: 'msg_older', type: 'text', text: 'Old' },
          },
          { type: 'message', data: { id: 'msg_later', role: 'assistant' } },
          {
            type: 'part',
            data: {
              id: 'part_later',
              messageID: 'msg_later',
              type: 'text',
              text: 'é'.repeat(128 * 1024 + 1),
            },
          },
        ],
        kiloUserId,
        'ses_assistant_result_fixture02',
        1
      );
      await expect(stub.readLatestAssistantResult()).resolves.toEqual({ kind: 'too_large' });
    });
  });

  describe('ingest + getAllStream round-trip', () => {
    it('ingests a single session item and exports it', async () => {
      const sessionId = 'ses_roundtrip_single_000000001';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [{ type: 'session', data: { title: 'Test Session' } }],
        kiloUserId,
        sessionId,
        1
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Test Session' });
      expect(snapshot.messages).toEqual([]);
      expect(snapshot.sessionDiff).toEqual([]);
    });

    it('exports the latest session diff as a top-level field', async () => {
      const sessionId = 'ses_roundtrip_diff_000000004';
      const stub = getStub(kiloUserId, sessionId);
      const diffs = [
        {
          file: 'src/index.ts',
          patch: 'diff --git a/src/index.ts b/src/index.ts\n',
          additions: 1,
          deletions: 0,
          status: 'modified',
        },
      ];

      await stub.ingest(
        [
          { type: 'session', data: { title: 'Session Diff Export' } },
          { type: 'session_diff', data: diffs },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Session Diff Export' });
      expect(snapshot.messages).toEqual([]);
      expect(snapshot.sessionDiff).toEqual(diffs);
    });

    it('exports an empty array for a missing R2-backed session diff', async () => {
      const sessionId = 'ses_roundtrip_diff_missing_r2_001';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'Missing R2 Diff Export' } },
          { type: 'session_diff', data: [{ file: 'missing.txt', additions: 1, deletions: 0 }] },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { session_diff: `items/${sessionId}/session_diff/missing` }
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Missing R2 Diff Export' });
      expect(snapshot.messages).toEqual([]);
      expect(snapshot.sessionDiff).toEqual([]);
    });

    it('omits missing R2-backed parts and messages during export so the snapshot stays schema-valid', async () => {
      const sessionId = 'ses_roundtrip_missing_r2_parts_001';
      const stub = getStub(kiloUserId, sessionId);
      const presentPartKey = `items/${sessionId}/msg_3/part_6/present`;
      const presentPart = {
        id: 'part_6',
        sessionID: sessionId,
        messageID: 'msg_3',
        type: 'text',
        text: 'streamed from R2',
      };
      await env.SESSION_INGEST_R2.put(presentPartKey, JSON.stringify(presentPart));

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await stub.ingest(
          [
            { type: 'session', data: { id: sessionId, title: 'Missing R2 Parts Export' } },
            {
              type: 'message',
              data: { id: 'msg_1', sessionID: sessionId, role: 'user', time: { created: 1000 } },
            },
            {
              type: 'part',
              data: { id: 'part_1', sessionID: sessionId, messageID: 'msg_1', type: 'text' },
            },
            {
              type: 'part',
              data: {
                id: 'part_2',
                sessionID: sessionId,
                messageID: 'msg_1',
                type: 'text',
                text: 'surviving middle part',
              },
            },
            {
              type: 'part',
              data: { id: 'part_3', sessionID: sessionId, messageID: 'msg_1', type: 'text' },
            },
            {
              type: 'message',
              data: {
                id: 'msg_2',
                sessionID: sessionId,
                role: 'assistant',
                time: { created: 2000 },
              },
            },
            {
              type: 'part',
              data: {
                id: 'part_4',
                sessionID: sessionId,
                messageID: 'msg_2',
                type: 'text',
                text: 'orphan child of missing message',
              },
            },
            {
              type: 'message',
              data: {
                id: 'msg_3',
                sessionID: sessionId,
                role: 'assistant',
                time: { created: 3000 },
              },
            },
            {
              type: 'part',
              data: { id: 'part_5', sessionID: sessionId, messageID: 'msg_3', type: 'text' },
            },
            {
              type: 'part',
              data: presentPart,
            },
            {
              type: 'message',
              data: {
                id: 'msg_4',
                sessionID: sessionId,
                role: 'assistant',
                time: { created: 4000 },
              },
            },
            {
              type: 'part',
              data: { id: 'part_7', sessionID: sessionId, messageID: 'msg_4', type: 'text' },
            },
          ],
          kiloUserId,
          sessionId,
          1,
          1000,
          {
            'part/msg_1/part_1': `items/${sessionId}/msg_1/part_1/missing`,
            'part/msg_1/part_3': `items/${sessionId}/msg_1/part_3/missing`,
            'message/msg_2': `items/${sessionId}/msg_2/missing`,
            'part/msg_3/part_5': `items/${sessionId}/msg_3/part_5/missing`,
            'part/msg_3/part_6': presentPartKey,
            'part/msg_4/part_7': `items/${sessionId}/msg_4/part_7/missing`,
          }
        );

        const raw = await stub.getAllStream().then(s => new Response(s).text());
        const snapshot = SessionSnapshotSchema.parse(JSON.parse(raw));

        expect(snapshot.info).toEqual({ id: sessionId, title: 'Missing R2 Parts Export' });
        expect(snapshot.messages.map(m => m.info.id)).toEqual(['msg_1', 'msg_3', 'msg_4']);
        expect(snapshot.messages[0]?.parts.map(p => p.id)).toEqual(['part_2']);
        expect(snapshot.messages[1]?.parts).toEqual([presentPart]);
        expect(snapshot.messages[2]?.parts).toEqual([]);
        expect(errorSpy).toHaveBeenCalledWith(
          'R2 blob missing during export, omitting message',
          expect.objectContaining({ r2Key: `items/${sessionId}/msg_2/missing` })
        );
        expect(errorSpy).toHaveBeenCalledWith(
          'R2 blob missing during export, omitting part',
          expect.objectContaining({ r2Key: `items/${sessionId}/msg_1/part_1/missing` })
        );
      } finally {
        errorSpy.mockRestore();
        await env.SESSION_INGEST_R2.delete(presentPartKey);
      }
    });

    it('prefetches R2-backed parts concurrently within and across messages, skips failing parts of omitted messages, and preserves strict order', async () => {
      const sessionId = 'ses_roundtrip_r2_prefetch_001';
      const stub = getStub(kiloUserId, sessionId);
      const items: Array<{ type: 'session' | 'message' | 'part'; data: Record<string, unknown> }> =
        [{ type: 'session', data: { id: sessionId, title: 'Concurrent R2 Prefetch' } }];
      const r2Keys: Record<string, string> = {};
      const uploadedKeys: string[] = [];

      // msg_01 has 3 R2-backed parts to test within-message ordering under reverse completion.
      items.push({
        type: 'message',
        data: { id: 'msg_01', sessionID: sessionId, role: 'assistant', time: { created: 1000 } },
      });
      for (const suffix of ['a', 'b', 'c']) {
        const partId = `part_01_${suffix}`;
        const key = `items/${sessionId}/msg_01/${partId}`;
        const partData = {
          id: partId,
          sessionID: sessionId,
          messageID: 'msg_01',
          type: 'text',
          text: `r2-1-${suffix}`,
        };
        items.push({ type: 'part', data: partData });
        r2Keys[`part/msg_01/${partId}`] = key;
        uploadedKeys.push(key);
        await env.SESSION_INGEST_R2.put(key, JSON.stringify(partData));
      }

      // msg_02 has a missing R2 message blob, a child R2 part whose get rejects, plus 8 present
      // R2 parts so the test proves the omitted-message path neither fails the export nor fans
      // out past the 6-request concurrency bound.
      const omittedMsgKey = `items/${sessionId}/msg_02/missing`;
      const omittedChildPartKey = `items/${sessionId}/msg_02/part_02_fail`;
      items.push({
        type: 'message',
        data: { id: 'msg_02', sessionID: sessionId, role: 'assistant', time: { created: 2000 } },
      });
      items.push({
        type: 'part',
        data: { id: 'part_02_fail', sessionID: sessionId, messageID: 'msg_02', type: 'text' },
      });
      r2Keys['message/msg_02'] = omittedMsgKey;
      r2Keys['part/msg_02/part_02_fail'] = omittedChildPartKey;
      for (let j = 1; j <= 8; j += 1) {
        const partId = `part_02_ok_${String(j).padStart(2, '0')}`;
        const key = `items/${sessionId}/msg_02/${partId}`;
        const partData = {
          id: partId,
          sessionID: sessionId,
          messageID: 'msg_02',
          type: 'text',
          text: `omitted-child-${j}`,
        };
        items.push({ type: 'part', data: partData });
        r2Keys[`part/msg_02/${partId}`] = key;
        uploadedKeys.push(key);
        await env.SESSION_INGEST_R2.put(key, JSON.stringify(partData));
      }

      // msg_03..msg_07 each have 1 R2-backed part to test cross-message concurrency (8 present R2 parts total).
      for (let i = 3; i <= 7; i += 1) {
        const msgId = `msg_${String(i).padStart(2, '0')}`;
        const partId = `part_${String(i).padStart(2, '0')}`;
        const key = `items/${sessionId}/${msgId}/${partId}`;
        const partData = {
          id: partId,
          sessionID: sessionId,
          messageID: msgId,
          type: 'text',
          text: `r2-body-${i}`,
        };
        items.push({
          type: 'message',
          data: { id: msgId, sessionID: sessionId, role: 'assistant', time: { created: i * 1000 } },
        });
        items.push({ type: 'part', data: partData });
        r2Keys[`part/${msgId}/${partId}`] = key;
        uploadedKeys.push(key);
        await env.SESSION_INGEST_R2.put(key, JSON.stringify(partData));
      }

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await stub.ingest(items, kiloUserId, sessionId, 1, 1000, r2Keys);

        const metrics = await runInDurableObject(stub, async (instance: SessionIngestDO) => {
          const doEnv = instance['env'];
          const originalR2 = doEnv.SESSION_INGEST_R2;
          let inFlight = 0;
          let maxInFlight = 0;
          const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
          const reachedConcurrent = Promise.withResolvers<void>();

          const wrappedR2 = {
            get: async (key: string) => {
              if (key === omittedChildPartKey) {
                throw new Error('transient R2 error on omitted message part');
              }
              inFlight += 1;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              if (inFlight >= 2) reachedConcurrent.resolve();
              let gate = gates.get(key);
              if (!gate) {
                gate = Promise.withResolvers<void>();
                gates.set(key, gate);
              }
              try {
                // Read before waiting on the gate so reverse release controls completion order.
                const obj = await originalR2.get(key);
                await gate.promise;
                return obj;
              } finally {
                inFlight -= 1;
              }
            },
          };

          Object.defineProperty(doEnv, 'SESSION_INGEST_R2', {
            value: wrappedR2,
            configurable: true,
          });
          try {
            const stream = await instance.getAllStream();
            const rawPromise = new Response(stream).text();
            await reachedConcurrent.promise;
            // Release in reverse order so later reads complete before earlier ones.
            for (const key of [omittedMsgKey, ...uploadedKeys].reverse()) {
              let gate = gates.get(key);
              if (!gate) {
                gate = Promise.withResolvers<void>();
                gates.set(key, gate);
              }
              gate.resolve();
            }
            const raw = await rawPromise;
            const snapshot = SessionSnapshotSchema.parse(JSON.parse(raw));
            return {
              maxInFlight,
              messageIds: snapshot.messages.map(m => m.info.id),
              firstMessageParts: snapshot.messages[0]?.parts.map(p => p.text ?? null) ?? [],
              tailPartTexts: snapshot.messages.slice(1).map(m => m.parts[0]?.text ?? null),
            };
          } finally {
            Object.defineProperty(doEnv, 'SESSION_INGEST_R2', {
              value: originalR2,
              configurable: true,
            });
          }
        });

        expect(metrics.maxInFlight).toBeGreaterThanOrEqual(2);
        expect(metrics.maxInFlight).toBeLessThanOrEqual(6);
        expect(metrics.messageIds).toEqual([
          'msg_01',
          'msg_03',
          'msg_04',
          'msg_05',
          'msg_06',
          'msg_07',
        ]);
        expect(metrics.firstMessageParts).toEqual(['r2-1-a', 'r2-1-b', 'r2-1-c']);
        expect(metrics.tailPartTexts).toEqual([
          'r2-body-3',
          'r2-body-4',
          'r2-body-5',
          'r2-body-6',
          'r2-body-7',
        ]);
      } finally {
        errorSpy.mockRestore();
        await Promise.all(uploadedKeys.map(key => env.SESSION_INGEST_R2.delete(key)));
      }
    });

    it('ingests multiple items and exports a full snapshot', async () => {
      const sessionId = 'ses_roundtrip_multi_000000002';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'Multi Item Session' } },
          { type: 'message', data: { id: 'msg_1', role: 'user', content: 'hello' } },
          {
            type: 'part',
            data: { id: 'part_1', messageID: 'msg_1', type: 'text', content: 'hello' },
          },
          { type: 'message', data: { id: 'msg_2', role: 'assistant', content: 'hi' } },
          {
            type: 'part',
            data: { id: 'part_2', messageID: 'msg_2', type: 'text', content: 'hi' },
          },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Multi Item Session' });
      expect(snapshot.messages).toHaveLength(2);
      expect(snapshot.messages[0].info.id).toBe('msg_1');
      expect(snapshot.messages[0].parts).toHaveLength(1);
      expect(snapshot.messages[0].parts[0].id).toBe('part_1');
      expect(snapshot.messages[1].info.id).toBe('msg_2');
      expect(snapshot.messages[1].parts).toHaveLength(1);
    });

    it('handles multiple ingest calls (appending items)', async () => {
      const sessionId = 'ses_roundtrip_append_00000003';
      const stub = getStub(kiloUserId, sessionId);

      // First ingest: session info + first message
      await stub.ingest(
        [
          { type: 'session', data: { title: 'Incremental Session' } },
          { type: 'message', data: { id: 'msg_1', role: 'user', content: 'first' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      // Second ingest: second message
      await stub.ingest(
        [{ type: 'message', data: { id: 'msg_2', role: 'assistant', content: 'second' } }],
        kiloUserId,
        sessionId,
        1
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.messages).toHaveLength(2);
      expect(snapshot.messages[0].info.id).toBe('msg_1');
      expect(snapshot.messages[1].info.id).toBe('msg_2');
    });

    it('exports only content persisted before the shared boundary and drops the session diff', async () => {
      const sessionId = 'ses_roundtrip_shared_0000000006';
      const publicId = '11111111-1111-4111-8111-111111111111';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'Shared Session' } },
          {
            type: 'message',
            data: {
              id: 'msg_1',
              role: 'user',
              content: 'public',
              summary: { diffs: [{ file: 'intentional.ts', after: 'A' }] },
            },
          },
          { type: 'part', data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'A' } },
          { type: 'session_diff', data: [{ file: 'shared.ts', patch: 'A' }] },
        ],
        kiloUserId,
        sessionId,
        1,
        1000
      );
      await stub.captureShareInfo(publicId);
      // Private content appended after the share boundary.
      await stub.ingest(
        [
          { type: 'message', data: { id: 'msg_2', role: 'assistant', content: 'private' } },
          { type: 'part', data: { id: 'part_2', messageID: 'msg_2', type: 'text', text: 'B' } },
          { type: 'session_diff', data: [{ file: 'private.ts', patch: 'private' }] },
        ],
        kiloUserId,
        sessionId,
        1,
        3000
      );

      const shared = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );

      expect(shared.info).toEqual({ title: 'Shared Session' });
      expect(
        shared.messages.map((m: { info: { id: string }; parts: Array<{ id: string }> }) => [
          m.info.id,
          m.parts.map(p => p.id),
        ])
      ).toEqual([['msg_1', ['part_1']]]);
      expect(shared.messages[0].info.summary).toEqual({
        diffs: [{ file: 'intentional.ts', after: 'A' }],
      });
      expect(shared.sessionDiff).toEqual([]);
      expect(JSON.stringify(shared)).not.toContain('private');
    });

    it.each(['inline', 'r2'])(
      'exports later messages in a live share with projected %s session info',
      async storage => {
        const sessionId = `ses_live_share_${crypto.randomUUID()}`;
        const key = `items/${kiloUserId}/${sessionId}/session/current`;
        const stub = getStub(kiloUserId, sessionId);
        const info = {
          title: 'Current title',
          summary: { additions: 2, diffs: [{ file: 'cumulative-private.ts', after: 'private' }] },
        };
        try {
          await stub.ingest(
            [
              { type: 'session', data: { title: 'Original title' } },
              { type: 'message', data: { id: 'msg_1', role: 'user' } },
            ],
            kiloUserId,
            sessionId,
            1,
            1000
          );
          const before = await stub
            .getLiveSharedSessionStream()
            .then(stream => new Response(stream).json());
          expect(before).toMatchObject({ messages: [{ info: { id: 'msg_1' } }] });

          if (storage === 'r2') await env.SESSION_INGEST_R2.put(key, JSON.stringify(info));
          await stub.ingest(
            [
              { type: 'session', data: storage === 'r2' ? {} : info },
              {
                type: 'message',
                data: {
                  id: 'msg_2',
                  role: 'assistant',
                  summary: { diffs: [{ file: 'intentional.ts', after: 'included' }] },
                },
              },
              {
                type: 'part',
                data: { id: 'part_2', messageID: 'msg_2', type: 'text', text: 'Later' },
              },
              { type: 'session_diff', data: [{ file: 'cumulative-private.ts', patch: 'private' }] },
            ],
            kiloUserId,
            sessionId,
            1,
            3000,
            storage === 'r2' ? { session: key } : undefined
          );

          const shared = JSON.parse(
            await stub.getLiveSharedSessionStream().then(stream => new Response(stream).text())
          );
          expect(shared.info).toEqual({ title: 'Current title', summary: { additions: 2 } });
          expect(shared.messages).toHaveLength(2);
          expect(shared.messages[1].info).toMatchObject({
            id: 'msg_2',
            summary: { diffs: [{ file: 'intentional.ts', after: 'included' }] },
          });
          expect(shared.messages[1].parts).toEqual([
            { id: 'part_2', messageID: 'msg_2', type: 'text', text: 'Later' },
          ]);
          expect(shared.sessionDiff).toEqual([]);
          expect(JSON.stringify(shared)).not.toContain('cumulative-private.ts');

          const ownerExport = JSON.parse(
            await stub.getAllStream().then(stream => new Response(stream).text())
          );
          expect(ownerExport.info).toEqual(info);
          expect(ownerExport.sessionDiff).toEqual([
            { file: 'cumulative-private.ts', patch: 'private' },
          ]);
        } finally {
          await stub.clear();
          await env.SESSION_INGEST_R2.delete(key);
        }
      }
    );

    it.each([
      [
        'worktree',
        '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/worktrees/worktree_420ae020-e3c4-4e67-878b-66672c3d997e',
      ],
      [
        'code-review session',
        '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/bot-code-review-33c8c114-791f-463c-9f7f-fe74b284cfcf/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e',
      ],
    ])(
      'redacts private %s directory from both frozen and live legacy share streams including R2 parts while preserving owner export',
      async (_kind, privateDir) => {
        const sessionId = `ses_share_redact_${crypto.randomUUID()}`;
        const publicId = crypto.randomUUID();
        const r2PartKey = `items/${kiloUserId}/${sessionId}/part/part_r2`;
        const stub = getStub(kiloUserId, sessionId);
        try {
          await env.SESSION_INGEST_R2.put(
            r2PartKey,
            JSON.stringify({
              id: 'part_r2',
              messageID: 'msg_1',
              type: 'text',
              text: `R2 tool output at ${privateDir}/src/r2.ts`,
            })
          );
          await stub.ingest(
            [
              { type: 'session', data: { title: 'Cloud Agent share', directory: privateDir } },
              {
                type: 'message',
                data: {
                  id: 'msg_1',
                  role: 'assistant',
                  path: { cwd: privateDir, root: privateDir },
                },
              },
              {
                type: 'part',
                data: {
                  id: 'part_inline',
                  messageID: 'msg_1',
                  type: 'text',
                  text: `Edited ${privateDir}/src/inline.ts`,
                },
              },
              {
                type: 'part',
                data: { id: 'part_r2', messageID: 'msg_1', type: 'text', text: '' },
              },
            ],
            kiloUserId,
            sessionId,
            1,
            1000,
            { 'part/msg_1/part_r2': r2PartKey }
          );
          await stub.captureShareInfo(publicId);

          for (const raw of [
            await stub
              .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
              .then(stream => new Response(stream).text()),
            await stub.getLiveSharedSessionStream().then(stream => new Response(stream).text()),
          ]) {
            expect(raw).not.toContain(privateDir);
            expect(raw).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
            expect(raw).not.toContain('oauth-google-1234');
            expect(raw).not.toContain('bot-code-review-');
            const parsed = JSON.parse(raw) as {
              info: { directory: string };
              messages: Array<{
                info: { path: { cwd: string; root: string } };
                parts: Array<{ text: string }>;
              }>;
            };
            expect(parsed.info.directory).toBe('/cloud-agent/workspace');
            expect(parsed.messages[0]?.info.path).toEqual({
              cwd: '/cloud-agent/workspace',
              root: '/cloud-agent/workspace',
            });
            expect(parsed.messages[0]?.parts.map(p => p.text)).toContain(
              'Edited /cloud-agent/workspace/src/inline.ts'
            );
            expect(parsed.messages[0]?.parts.map(p => p.text)).toContain(
              'R2 tool output at /cloud-agent/workspace/src/r2.ts'
            );
          }

          // Owner export keeps the original directory intact.
          const ownerExport = await stub.getAllStream().then(stream => new Response(stream).text());
          expect(ownerExport).toContain(privateDir);
        } finally {
          await stub.clear();
          await env.SESSION_INGEST_R2.delete(r2PartKey);
        }
      }
    );

    it('redacts embedded Cloud Agent paths in early messages even when no session row exists and a later R2 message declares the directory', async () => {
      const sessionId = `ses_share_r2_order_${crypto.randomUUID()}`;
      const r2MsgKey = `items/${kiloUserId}/${sessionId}/message/msg_2`;
      const privateDir =
        '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/bot-code-review-33c8c114-791f-463c-9f7f-fe74b284cfcf/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e';
      const stub = getStub(kiloUserId, sessionId);
      try {
        await env.SESSION_INGEST_R2.put(
          r2MsgKey,
          JSON.stringify({
            id: 'msg_2',
            role: 'assistant',
            path: { cwd: privateDir, root: privateDir },
          })
        );
        await stub.ingest(
          [
            { type: 'message', data: { id: 'msg_1', role: 'user' } },
            {
              type: 'part',
              data: {
                id: 'part_1',
                messageID: 'msg_1',
                type: 'text',
                text: `Inspect ${privateDir}/src/early.ts`,
              },
            },
            { type: 'message', data: { id: 'msg_2', role: 'assistant' } },
          ],
          kiloUserId,
          sessionId,
          1,
          1000,
          { 'message/msg_2': r2MsgKey }
        );

        const raw = await stub
          .getLiveSharedSessionStream()
          .then(stream => new Response(stream).text());
        expect(raw).not.toContain(privateDir);
        expect(raw).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
        expect(raw).not.toContain('bot-code-review-');
        expect(raw).toContain('/cloud-agent/workspace/src/early.ts');
      } finally {
        await stub.clear();
        await env.SESSION_INGEST_R2.delete(r2MsgKey);
      }
    });

    it('keeps non-cloud-agent local CLI directories unchanged in legacy share streams', async () => {
      const sessionId = `ses_share_local_${crypto.randomUUID()}`;
      const stub = getStub(kiloUserId, sessionId);
      const localDir = '/Users/alice/projects/demo';
      try {
        await stub.ingest(
          [
            { type: 'session', data: { title: 'Local CLI', directory: localDir } },
            {
              type: 'message',
              data: { id: 'msg_1', role: 'assistant', path: { cwd: localDir, root: localDir } },
            },
            {
              type: 'part',
              data: {
                id: 'part_1',
                messageID: 'msg_1',
                type: 'text',
                text: `Read ${localDir}/a.ts`,
              },
            },
          ],
          kiloUserId,
          sessionId,
          1,
          1000
        );

        const shared = JSON.parse(
          await stub.getLiveSharedSessionStream().then(stream => new Response(stream).text())
        );
        expect(shared.info.directory).toBe(localDir);
        expect(shared.messages[0].info.path).toEqual({ cwd: localDir, root: localDir });
        expect(shared.messages[0].parts[0].text).toBe(`Read ${localDir}/a.ts`);
      } finally {
        await stub.clear();
      }
    });

    it.each([
      ['missing', 'retryable_failure'],
      ['oversized', 'too_large'],
      ['invalid', 'invalid_data'],
    ])('keeps live share messages readable with %s session info', async (kind, expectedKind) => {
      const sessionId = `ses_live_share_unavailable_${crypto.randomUUID()}`;
      const key = `items/${kiloUserId}/${sessionId}/session/current`;
      const stub = getStub(kiloUserId, sessionId);
      try {
        if (kind === 'oversized') {
          await env.SESSION_INGEST_R2.put(
            key,
            JSON.stringify({ title: 'x'.repeat(MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES + 1) })
          );
        } else if (kind === 'invalid') {
          await env.SESSION_INGEST_R2.put(key, 'invalid JSON');
        }
        await stub.ingest(
          [
            { type: 'session', data: {} },
            { type: 'message', data: { id: 'msg_1', role: 'user' } },
            {
              type: 'part',
              data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'Readable' },
            },
            { type: 'session_diff', data: [{ file: 'cumulative-private.ts', patch: 'private' }] },
          ],
          kiloUserId,
          sessionId,
          1,
          1000,
          { session: key }
        );
        expect(await stub.readKiloSdkSessionSnapshot()).toMatchObject({ kind: expectedKind });

        const shared = JSON.parse(
          await stub.getLiveSharedSessionStream().then(stream => new Response(stream).text())
        );
        expect(shared.info).toEqual({});
        expect(shared.messages).toMatchObject([
          { info: { id: 'msg_1' }, parts: [{ id: 'part_1', text: 'Readable' }] },
        ]);
        expect(shared.sessionDiff).toEqual([]);
        await runInDurableObject(stub, async instance => {
          await expect(instance.captureShareInfo(crypto.randomUUID())).rejects.toThrow(
            kind === 'oversized' ? 'Share snapshot is too large' : 'Share snapshot is unavailable'
          );
        });
      } finally {
        await stub.clear();
        await env.SESSION_INGEST_R2.delete(key);
      }
    });

    it('does not expose later updates to an item that existed at the boundary', async () => {
      const sessionId = 'ses_roundtrip_shared_update_000007';
      const publicId = '22222222-2222-4222-8222-222222222222';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'Updated Shared Session' } },
          { type: 'message', data: { id: 'msg_1', role: 'user', content: 'public' } },
          { type: 'part', data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'A' } },
        ],
        kiloUserId,
        sessionId,
        1,
        1000
      );
      await stub.captureShareInfo(publicId);
      await stub.ingest(
        [{ type: 'part', data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'B' } }],
        kiloUserId,
        sessionId,
        1,
        3000
      );

      const shared = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );

      expect(shared.messages).toHaveLength(1);
      expect(shared.messages[0].info.id).toBe('msg_1');
      expect(shared.messages[0].parts).toEqual([]);
      expect(JSON.stringify(shared)).not.toContain('B');
    });

    it('freezes the shared session info and drops its cumulative diff', async () => {
      const sessionId = 'ses_roundtrip_shared_info_000008';
      const publicId = '33333333-3333-4333-8333-333333333333';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          {
            type: 'session',
            data: {
              title: 'Public title',
              metadata: { goal: 'public goal' },
              summary: {
                additions: 1,
                deletions: 0,
                files: 1,
                diffs: [{ file: 'public.ts', after: 'public' }],
              },
            },
          },
        ],
        kiloUserId,
        sessionId,
        1,
        1000
      );
      await stub.captureShareInfo(publicId);
      await stub.ingest(
        [
          {
            type: 'session',
            data: {
              title: 'Private title',
              metadata: { goal: 'private goal' },
              summary: { additions: 9, deletions: 9, files: 9 },
            },
          },
        ],
        kiloUserId,
        sessionId,
        1,
        3000
      );

      const shared = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );

      expect(shared.info).toEqual({
        title: 'Public title',
        metadata: { goal: 'public goal' },
        summary: { additions: 1, deletions: 0, files: 1 },
      });
      expect(JSON.stringify(shared)).not.toContain('Private');
      expect(JSON.stringify(shared)).not.toContain('public.ts');

      await stub.deleteShareInfo(publicId);
      const cleared = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );
      expect(cleared.info).toEqual({});
      expect(cleared.messages).toEqual([]);
    });

    it.each([
      ['source', MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES + 1],
      ['projected row', MAX_INGEST_ITEM_BYTES + 1],
    ])('rejects an oversized %s before persisting share info', async (_kind, bytes) => {
      const sessionId = `ses_share_oversized_${crypto.randomUUID()}`;
      const publicId = crypto.randomUUID();
      const key = `test/share-info/${sessionId}`;
      const stub = getStub(kiloUserId, sessionId);
      try {
        await env.SESSION_INGEST_R2.put(key, JSON.stringify({ title: 'x'.repeat(bytes) }));
        await runInDurableObject(stub, async (_instance, state) => {
          await migrateSchema(state.storage);
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at) VALUES (?, ?, ?, ?, ?)',
            'session',
            'session',
            '{}',
            key,
            1000
          );
        });
        await runInDurableObject(stub, async instance => {
          await expect(instance.captureShareInfo(publicId)).rejects.toThrow(
            'Share snapshot is too large'
          );
        });
        await runInDurableObject(stub, async (_instance, state) => {
          expect([
            ...state.storage.sql.exec(
              'SELECT key FROM ingest_meta WHERE key = ?',
              `shareInfo:${publicId}`
            ),
          ]).toEqual([]);
        });
      } finally {
        await stub.clear();
        await env.SESSION_INGEST_R2.delete(key);
      }
    });

    it('projects an R2-backed session before checking its stored snapshot size', async () => {
      const sessionId = `ses_share_project_${crypto.randomUUID()}`;
      const publicId = crypto.randomUUID();
      const key = `test/share-info/${sessionId}`;
      const stub = getStub(kiloUserId, sessionId);
      try {
        await env.SESSION_INGEST_R2.put(
          key,
          JSON.stringify({
            title: 'Shared title',
            summary: { diffs: ['x'.repeat(3 * 1024 * 1024)], additions: 1 },
          })
        );
        await runInDurableObject(stub, async (_instance, state) => {
          await migrateSchema(state.storage);
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at) VALUES (?, ?, ?, ?, ?)',
            'session',
            'session',
            '{}',
            key,
            1000
          );
        });
        await stub.captureShareInfo(publicId);
        const shared = JSON.parse(
          await stub
            .getSharedSessionStream({ publicId, ingestedBeforeMs: Date.now() })
            .then(s => new Response(s).text())
        );
        expect(shared.info).toEqual({ title: 'Shared title', summary: { additions: 1 } });
      } finally {
        await stub.clear();
        await env.SESSION_INGEST_R2.delete(key);
      }
    });

    it.each(sessionShareDurationSchema.options)(
      'stores snapshot retention for %s',
      async duration => {
        const sessionId = `ses_retention_${duration}_${crypto.randomUUID()}`;
        const publicId = crypto.randomUUID();
        const stub = getStub(kiloUserId, sessionId);
        await stub.ingest(
          [{ type: 'session', data: { title: 'Shared title' } }],
          kiloUserId,
          sessionId,
          1,
          1000
        );
        const capturedAt = await stub.captureShareInfo(publicId, duration);
        const expiresAt = getSessionShareExpiresAt(duration, Math.floor(capturedAt / 1000));
        await runInDurableObject(stub, async (_instance, state) => {
          const [row] = [
            ...state.storage.sql.exec<{ value: string }>(
              'SELECT value FROM ingest_meta WHERE key = ?',
              `shareInfo:${publicId}`
            ),
          ];
          expect(JSON.parse(row.value)).toMatchObject({
            capturedAt,
            expiresAt: expiresAt === null ? null : expiresAt * 1000,
          });
        });
      }
    );

    it('keeps permanent snapshot info after 30 days and removes expired finite snapshots', async () => {
      const sessionId = 'ses_permanent_snapshot_retention_001';
      const permanentId = crypto.randomUUID();
      const expiredId = crypto.randomUUID();
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'session', data: { title: 'Original title' } }],
        kiloUserId,
        sessionId,
        1,
        1000
      );
      await stub.captureShareInfo(permanentId, 'forever');
      await runInDurableObject(stub, async (_instance, state) => {
        const capturedAt = Date.now() - 365 * 24 * 60 * 60 * 1000;
        state.storage.sql.exec(
          'UPDATE ingest_meta SET value = ? WHERE key = ?',
          JSON.stringify({
            capturedAt,
            expiresAt: null,
            info: JSON.stringify({ title: 'Original title' }),
          }),
          `shareInfo:${permanentId}`
        );
        state.storage.sql.exec(
          'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
          `shareInfo:${expiredId}`,
          JSON.stringify({
            capturedAt,
            expiresAt: Date.now() - 1,
            info: '{}',
          })
        );
      });
      await stub.captureShareInfo(crypto.randomUUID());
      const shared = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId: permanentId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );
      expect(shared.info).toEqual({ title: 'Original title' });
      await runInDurableObject(stub, async (_instance, state) => {
        expect([
          ...state.storage.sql.exec(
            'SELECT key FROM ingest_meta WHERE key = ?',
            `shareInfo:${expiredId}`
          ),
        ]).toEqual([]);
        expect([
          ...state.storage.sql.exec(
            'SELECT key FROM ingest_meta WHERE key = ?',
            `shareInfo:${permanentId}`
          ),
        ]).toHaveLength(1);
      });
      await stub.deleteShareInfo(permanentId);
      await runInDurableObject(stub, async (_instance, state) => {
        expect([
          ...state.storage.sql.exec(
            'SELECT key FROM ingest_meta WHERE key = ?',
            `shareInfo:${permanentId}`
          ),
        ]).toEqual([]);
      });
    });

    it('prunes expired share info snapshots when a new share is captured', async () => {
      const sessionId = 'ses_roundtrip_shared_retention_000009';
      const publicId = '44444444-4444-4444-8444-444444444444';
      const stalePublicId = '55555555-5555-4555-8555-555555555555';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [{ type: 'session', data: { title: 'Retained title' } }],
        kiloUserId,
        sessionId,
        1,
        1000
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
          `shareInfo:${stalePublicId}`,
          JSON.stringify({
            capturedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
            info: JSON.stringify({ title: 'Stale title' }),
          })
        );
      });
      await stub.captureShareInfo(publicId);
      await runInDurableObject(stub, async (_instance, state) => {
        expect([
          ...state.storage.sql.exec(
            'SELECT key FROM ingest_meta WHERE key = ?',
            `shareInfo:${stalePublicId}`
          ),
        ]).toEqual([]);
      });

      const current = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );
      expect(current.info).toEqual({ title: 'Retained title' });

      const stale = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId: stalePublicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      );
      expect(stale.info).toEqual({});
    });

    it('exports only the transcript up to an inclusive message cut and drops the session diff', async () => {
      const sessionId = 'ses_roundtrip_cut_0000000005';
      const stub = getStub(kiloUserId, sessionId);

      // Ingest order is not message order: a late part of msg_2 lands after msg_3.
      await stub.ingest(
        [
          { type: 'session', data: { title: 'Cut Session' } },
          { type: 'message', data: { id: 'msg_1', role: 'user', content: 'first' } },
          { type: 'part', data: { id: 'part_1', messageID: 'msg_1', type: 'text' } },
          { type: 'message', data: { id: 'msg_2', role: 'assistant', content: 'second' } },
          { type: 'message', data: { id: 'msg_3', role: 'user', content: 'third' } },
          { type: 'part', data: { id: 'part_2', messageID: 'msg_2', type: 'text' } },
          { type: 'part', data: { id: 'part_3', messageID: 'msg_3', type: 'text' } },
          { type: 'session_diff', data: [{ file: 'a.ts', additions: 1, deletions: 0 }] },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(await stub.hasMessageItem('msg_2')).toBe(true);
      expect(await stub.hasMessageItem('msg_9')).toBe(false);

      const cut = JSON.parse(await stub.getAllStream('msg_2').then(s => new Response(s).text()));
      expect(cut.info).toEqual({ title: 'Cut Session' });
      expect(
        cut.messages.map((m: { info: { id: string }; parts: Array<{ id: string }> }) => [
          m.info.id,
          m.parts.map(p => p.id),
        ])
      ).toEqual([
        ['msg_1', ['part_1']],
        ['msg_2', ['part_2']],
      ]);
      expect(cut.sessionDiff).toEqual([]);
      expect(await stub.getAllStream('msg_9')).toBeNull();

      const full = JSON.parse(await stub.getAllStream().then(s => new Response(s).text()));
      expect(full.messages).toHaveLength(3);
      expect(full.sessionDiff).toEqual([{ file: 'a.ts', additions: 1, deletions: 0 }]);
    });
  });

  describe('part identity layouts', () => {
    const message = (sessionId: string) => ({
      id: 'msg_a',
      sessionID: sessionId,
      role: 'user' as const,
      time: { created: 100 },
    });
    const part = (sessionId: string, text: string) => ({
      id: 'prt_1',
      sessionID: sessionId,
      messageID: 'msg_a',
      type: 'text' as const,
      text,
    });

    it('stores a part under its own identity next to its message', async () => {
      const sessionId = 'ses_part_layout_store_0000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          { type: 'message', data: message(sessionId) },
          { type: 'part', data: part(sessionId, 'hello') },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const rows = await runInDurableObject(stub, async (_instance, state) =>
        state.storage.sql
          .exec<{ item_id: string; item_type: string }>(
            'SELECT item_id, item_type FROM ingest_items ORDER BY item_id'
          )
          .toArray()
      );
      expect(rows).toEqual([
        { item_id: 'message/msg_a', item_type: 'message' },
        { item_id: 'part/msg_a/prt_1', item_type: 'part' },
      ]);
    });

    it('keeps briefing text beside an oversized inline reasoning part but omits oversized text', async () => {
      const sessionId = 'ses_briefing_oversized_part_01';
      const stub = getStub(kiloUserId, sessionId);
      const completed = {
        id: 'msg_final',
        role: 'assistant',
        finish: 'stop',
        time: { completed: 3000 },
      };
      const textPart = (id: string, text: string) => ({
        id,
        messageID: 'msg_final',
        type: 'text',
        text,
        time: { start: 1000, end: 3000 },
      });
      const excerpts = await runInDurableObject(stub, async (instance, state) => {
        await migrateSchema(state.storage);
        const insert = (itemId: string, itemType: string, data: unknown) =>
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
            itemId,
            itemType,
            JSON.stringify(data),
            1000
          );
        insert('message/msg_final', 'message', completed);
        insert('part/msg_final/prt_reasoning', 'part', {
          id: 'prt_reasoning',
          messageID: 'msg_final',
          type: 'reasoning',
          text: 'x'.repeat(16 * 1024),
        });
        insert('part/msg_final/prt_text', 'part', textPart('prt_text', 'Final response.'));
        const batch = [{ type: 'message' as const, data: completed }];
        const withReasoning = instance['latestBriefingExcerpt'](batch);
        insert('part/msg_final/prt_large', 'part', textPart('prt_large', 'y'.repeat(16 * 1024)));
        return [withReasoning?.text, instance['latestBriefingExcerpt'](batch)];
      });
      expect(excerpts).toEqual(['Final response.', undefined]);
    });

    it('returns an older-layout part row with its message', async () => {
      const sessionId = 'ses_part_layout_previous_0001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest([{ type: 'message', data: message(sessionId) }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'msg_a/prt_1',
          'part',
          JSON.stringify(part(sessionId, 'stored earlier')),
          1000
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info: message(sessionId), parts: [part(sessionId, 'stored earlier')] }],
        nextCursor: null,
        omittedItemCount: 0,
      });

      const exported = JSON.parse(await stub.getAllStream().then(s => new Response(s).text())) as {
        messages: Array<{ parts: Array<{ id: string }> }>;
      };
      expect(exported.messages.flatMap(entry => entry.parts.map(p => p.id))).toEqual(['prt_1']);
    });

    it('keeps one stored row per part', async () => {
      const sessionId = 'ses_part_layout_converge_001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest([{ type: 'message', data: message(sessionId) }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'msg_a/prt_1',
          'part',
          JSON.stringify(part(sessionId, 'stale')),
          1000
        );
      });
      await stub.ingest(
        [{ type: 'part', data: part(sessionId, 'fresh') }],
        kiloUserId,
        sessionId,
        1,
        2000
      );

      const rows = await runInDurableObject(stub, async (_instance, state) =>
        state.storage.sql
          .exec<{ item_id: string }>(
            'SELECT item_id FROM ingest_items WHERE item_type = ? ORDER BY item_id',
            'part'
          )
          .toArray()
      );
      expect(rows).toEqual([{ item_id: 'part/msg_a/prt_1' }]);
      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info: message(sessionId), parts: [part(sessionId, 'fresh')] }],
        nextCursor: null,
        omittedItemCount: 0,
      });
    });

    it('deletes the previous-layout body when the stored row is replaced', async () => {
      const sessionId = 'ses_part_layout_body_00000001';
      const stub = getStub(kiloUserId, sessionId);
      const previousKey = `items/${kiloUserId}/${sessionId}/msg_a/prt_1/earlier`;
      await stub.ingest([{ type: 'message', data: message(sessionId) }], kiloUserId, sessionId, 1);
      try {
        await env.SESSION_INGEST_R2.put(previousKey, '{}');
        await runInDurableObject(stub, async (_instance, state) => {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at) ' +
              'VALUES (?, ?, ?, ?, ?)',
            'msg_a/prt_1',
            'part',
            '{}',
            previousKey,
            1000
          );
        });

        await stub.ingest(
          [{ type: 'part', data: part(sessionId, 'fresh') }],
          kiloUserId,
          sessionId,
          1,
          2000
        );

        const rows = await runInDurableObject(stub, async (_instance, state) =>
          state.storage.sql
            .exec<{ item_id: string; item_data_r2_key: string | null }>(
              'SELECT item_id, item_data_r2_key FROM ingest_items WHERE item_type = ?',
              'part'
            )
            .toArray()
        );
        expect(rows).toEqual([{ item_id: 'part/msg_a/prt_1', item_data_r2_key: null }]);
        await vi.waitFor(async () => {
          await expect(env.SESSION_INGEST_R2.head(previousKey)).resolves.toBeNull();
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(previousKey);
      }
    });

    it('preserves the most recent part value across persisted layouts', async () => {
      const sessionId = 'ses_part_layout_delayed_0000001';
      const stub = getStub(kiloUserId, sessionId);
      const stagedKey = `items/${kiloUserId}/${sessionId}/part/prt_1/delayed`;
      await stub.ingest([{ type: 'message', data: message(sessionId) }], kiloUserId, sessionId, 1);
      try {
        await runInDurableObject(stub, async (_instance, state) => {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
            'msg_a/prt_1',
            'part',
            JSON.stringify(part(sessionId, 'stored later')),
            2000
          );
        });
        await env.SESSION_INGEST_R2.put(stagedKey, '{}');

        await stub.ingest(
          [{ type: 'part', data: part(sessionId, 'delivered late') }],
          kiloUserId,
          sessionId,
          1,
          1000,
          { 'part/msg_a/prt_1': stagedKey }
        );

        const rows = await runInDurableObject(stub, async (_instance, state) =>
          state.storage.sql
            .exec<{ item_id: string }>(
              'SELECT item_id FROM ingest_items WHERE item_type = ? ORDER BY item_id',
              'part'
            )
            .toArray()
        );
        expect(rows).toEqual([{ item_id: 'msg_a/prt_1' }]);

        await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
          messages: [{ info: message(sessionId), parts: [part(sessionId, 'stored later')] }],
          nextCursor: null,
          omittedItemCount: 0,
        });

        const exported = JSON.parse(
          await stub.getAllStream().then(s => new Response(s).text())
        ) as {
          messages: Array<{ info: { id: string }; parts: Array<{ text: string }> }>;
        };
        expect(
          exported.messages.map(entry => [entry.info.id, entry.parts.map(row => row.text)])
        ).toEqual([['msg_a', ['stored later']]]);

        await vi.waitFor(async () => {
          await expect(env.SESSION_INGEST_R2.head(stagedKey)).resolves.toBeNull();
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(stagedKey);
      }
    });

    it('stores a part under the part root for every message id', async () => {
      const sessionId = 'ses_part_layout_root_0000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'message', data: { ...message(sessionId), id: 'msg_a' } }],
        kiloUserId,
        sessionId,
        1
      );
      await stub.ingest(
        [
          {
            type: 'part',
            data: { id: 'msg_a', messageID: 'message', type: 'text', text: 'own' },
          },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const rows = await runInDurableObject(stub, async (_instance, state) =>
        state.storage.sql
          .exec<{ item_id: string; item_type: string; item_data: string }>(
            'SELECT item_id, item_type, item_data FROM ingest_items ORDER BY item_id'
          )
          .toArray()
      );
      expect(rows).toEqual([
        {
          item_id: 'message/msg_a',
          item_type: 'message',
          item_data: JSON.stringify(message(sessionId)),
        },
        {
          item_id: 'part/message/msg_a',
          item_type: 'part',
          item_data: JSON.stringify({
            id: 'msg_a',
            messageID: 'message',
            type: 'text',
            text: 'own',
          }),
        },
      ]);
    });

    it('exports parts stored under both layouts', async () => {
      const sessionId = 'ses_part_layout_both_0000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest([{ type: 'message', data: message(sessionId) }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        for (let index = 0; index < 12; index += 1) {
          const id = `prt_previous_${String(index).padStart(2, '0')}`;
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
            `msg_a/${id}`,
            'part',
            JSON.stringify({
              id,
              sessionID: sessionId,
              messageID: 'msg_a',
              type: 'text',
              text: id,
            }),
            1000 + index
          );
        }
      });
      await stub.ingest(
        Array.from({ length: 12 }, (_unused, index) => {
          const id = `prt_current_${String(index).padStart(2, '0')}`;
          return {
            type: 'part' as const,
            data: { id, sessionID: sessionId, messageID: 'msg_a', type: 'text', text: id },
          };
        }),
        kiloUserId,
        sessionId,
        1,
        5000
      );

      const exported = JSON.parse(await stub.getAllStream().then(s => new Response(s).text())) as {
        messages: Array<{ parts: Array<{ id: string }> }>;
      };
      expect(exported.messages.flatMap(entry => entry.parts.map(part => part.id))).toEqual([
        ...Array.from(
          { length: 12 },
          (_unused, index) => `prt_previous_${String(index).padStart(2, '0')}`
        ),
        ...Array.from(
          { length: 12 },
          (_unused, index) => `prt_current_${String(index).padStart(2, '0')}`
        ),
      ]);

      const read = await stub.readKiloSdkMessages({});
      if ('kind' in read) throw new Error(`unexpected read failure: ${read.kind}`);
      expect(read.messages[0]?.parts).toHaveLength(24);
    });

    it("exports a message's own parts when the ranges share a prefix", async () => {
      const sessionId = 'ses_part_layout_overlap_000001';
      const stub = getStub(kiloUserId, sessionId);
      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'message/part',
          'message',
          JSON.stringify({ id: 'part', time: { created: 1 } }),
          1000
        );
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'part/prt_legacy',
          'part',
          JSON.stringify({ id: 'prt_legacy', messageID: 'part', type: 'text', text: 'own' }),
          1001
        );
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'part/msg_other/prt_other',
          'part',
          JSON.stringify({ id: 'prt_other', messageID: 'msg_other', type: 'text', text: 'other' }),
          1002
        );
      });

      const exported = JSON.parse(await stub.getAllStream().then(s => new Response(s).text())) as {
        messages: Array<{ info: { id: string }; parts: Array<{ id: string }> }>;
      };
      expect(
        exported.messages.map(entry => [entry.info.id, entry.parts.map(part => part.id)])
      ).toEqual([['part', ['prt_legacy']]]);
    });

    it('exports only parts persisted before the shared boundary in either layout', async () => {
      const sessionId = 'ses_part_layout_shared_0000001';
      const publicId = '33333333-3333-4333-8333-333333333333';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          { type: 'message', data: message(sessionId) },
          { type: 'part', data: part(sessionId, 'kept') },
        ],
        kiloUserId,
        sessionId,
        1,
        1000
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'msg_a/prt_legacy',
          'part',
          JSON.stringify({ ...part(sessionId, 'kept earlier'), id: 'prt_legacy' }),
          1000
        );
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'msg_a/prt_legacy_late',
          'part',
          JSON.stringify({ ...part(sessionId, 'later'), id: 'prt_legacy_late' }),
          3000
        );
      });
      await stub.captureShareInfo(publicId);
      await stub.ingest(
        [{ type: 'part', data: { ...part(sessionId, 'later'), id: 'prt_2' } }],
        kiloUserId,
        sessionId,
        1,
        3000
      );

      const shared = JSON.parse(
        await stub
          .getSharedSessionStream({ publicId, ingestedBeforeMs: 2000 })
          .then(s => new Response(s).text())
      ) as { messages: Array<{ parts: Array<{ id: string }> }> };
      expect(shared.messages.map(entry => entry.parts.map(partRow => partRow.id))).toEqual([
        ['prt_1', 'prt_legacy'],
      ]);
    });
  });

  describe('SDK session snapshot reads', () => {
    it('distinguishes pending snapshots from exact materialized SDK sessions', async () => {
      const sessionId = 'ses_sdk_snapshot_00000000001';
      const stub = getStub(kiloUserId, sessionId);
      const sdkSession = {
        id: sessionId,
        slug: 'quiet-forest',
        projectID: 'project-cloud-agent',
        directory: '/workspace/cloud-agent',
        title: 'SDK attach session',
        version: '7.2.52',
        time: { created: 1761000000000, updated: 1761000001000 },
      };

      expect(await stub.readKiloSdkSessionSnapshot()).toEqual({ kind: 'pending' });

      await stub.ingest([{ type: 'session', data: sdkSession }], kiloUserId, sessionId, 1);

      expect(await stub.readKiloSdkSessionSnapshot()).toEqual({
        kind: 'value',
        info: sdkSession,
        byteLength: new TextEncoder().encode(JSON.stringify(sdkSession)).byteLength,
      });
    });

    it('returns invalid_data for malformed persisted SDK session snapshots', async () => {
      const sessionId = 'ses_sdk_snapshot_invalid_000001';
      const stub = getStub(kiloUserId, sessionId);
      const r2Key = `items/${kiloUserId}/${sessionId}/session/invalid`;
      await env.SESSION_INGEST_R2.put(r2Key, 'not-json');
      await stub.ingest(
        [{ type: 'session', data: { title: 'not-used' } }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { session: r2Key }
      );

      expect(await stub.readKiloSdkSessionSnapshot()).toEqual({ kind: 'invalid_data' });
    });

    it('bounds R2-backed SDK session snapshots using metadata before body hydration', async () => {
      const sessionId = 'ses_sdk_snapshot_bounded_00001';
      const stub = getStub(kiloUserId, sessionId);
      const r2Key = `items/${kiloUserId}/${sessionId}/session/oversized`;
      const oversizedData = JSON.stringify({
        title: 'x'.repeat(MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES),
      });
      await env.SESSION_INGEST_R2.put(r2Key, oversizedData);
      await stub.ingest(
        [{ type: 'session', data: { title: 'not-used' } }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { session: r2Key }
      );

      expect(await stub.readKiloSdkSessionSnapshot()).toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES,
      });
    });

    it('returns a deliberate retryable failure for a missing R2 snapshot reference', async () => {
      const sessionId = 'ses_sdk_snapshot_missing_00001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'session', data: { title: 'not-used' } }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { session: `items/${sessionId}/missing` }
      );

      expect(await stub.readKiloSdkSessionSnapshot()).toEqual({
        kind: 'retryable_failure',
      });
    });
  });

  describe('session diff reads', () => {
    const modifiedFile = {
      file: 'src/index.ts',
      patch: 'diff --git a/src/index.ts b/src/index.ts\n@@ -1 +1 @@\n-a\n+b\n',
      additions: 1,
      deletions: 1,
      status: 'modified',
    };

    it('reads an empty file list before the session emitted a diff', async () => {
      const stub = getStub(kiloUserId, 'ses_diff_read_none_000000000001');

      expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [] });
    });

    it('discards a diff that became organization content during the read before projection', async () => {
      const sessionId = 'ses_diff_read_org_move_0000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          { type: 'kilo_meta', data: { platform: 'cli' } },
          { type: 'session_diff', orgId: null, data: [] },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        undefined,
        true
      );
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [] });

      await runInDurableObject(stub, async instance => {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const now = Date.now();
        const clock = vi
          .spyOn(Date, 'now')
          .mockReturnValue(now + PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS + 1);
        const delayedRead = vi
          .spyOn(crypto.subtle, 'digest')
          .mockImplementationOnce(async (...args) => {
            await instance.ingest(
              [
                {
                  type: 'kilo_meta',
                  data: { platform: 'cli', orgId: '11111111-1111-4111-8111-111111111111' },
                },
              ],
              kiloUserId,
              sessionId,
              1,
              1001
            );
            return digest(...args);
          });
        try {
          expect(await instance.readPersonalSessionDiff()).toBeNull();
        } finally {
          delayedRead.mockRestore();
          clock.mockRestore();
        }
      });
      expect(await stub.readPersonalSessionDiff()).toBeNull();
      expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [] });
    });

    it('returns a retryable result when another proven personal diff wins during a read', async () => {
      const sessionId = 'ses_diff_read_replaced_000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [] }],
        kiloUserId,
        sessionId,
        1,
        1000,
        undefined,
        true
      );

      await runInDurableObject(stub, async instance => {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const now = Date.now();
        const clock = vi
          .spyOn(Date, 'now')
          .mockReturnValue(now + PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS + 1);
        const delayedRead = vi
          .spyOn(crypto.subtle, 'digest')
          .mockImplementationOnce(async (...args) => {
            await instance.ingest(
              [{ type: 'session_diff', orgId: null, data: [modifiedFile] }],
              kiloUserId,
              sessionId,
              1,
              1001,
              undefined,
              true
            );
            return digest(...args);
          });
        try {
          expect(await instance.readPersonalSessionDiff()).toEqual({ kind: 'retryable_failure' });
        } finally {
          delayedRead.mockRestore();
          clock.mockRestore();
        }
      });
      expect(await stub.readPersonalSessionDiff()).toEqual({
        kind: 'value',
        files: [modifiedFile],
      });
    });

    it('cannot publish a receipt after an equal-timestamp unmarked write of identical bytes', async () => {
      const sessionId = 'ses_diff_read_receipt_0000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [] }],
        kiloUserId,
        sessionId,
        1,
        999,
        undefined,
        true
      );
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [] });
      const ingestedAt = Date.now();
      const stored = await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [modifiedFile] }],
        kiloUserId,
        sessionId,
        1,
        ingestedAt,
        undefined,
        { uploadKey: 'upload' }
      );
      if (!stored.accepted || !stored.personalDiff) throw new Error('missing queued diff receipt');
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'retryable_failure' });
      await stub.ingest(
        [{ type: 'session_diff', data: [modifiedFile] }],
        kiloUserId,
        sessionId,
        1,
        ingestedAt
      );
      await stub.publishPersonalDiff(stored.personalDiff.receipt, stored.personalDiff.version);
      expect(await stub.readPersonalSessionDiff()).toBeNull();
      expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [modifiedFile] });
    });

    it('stops presenting an abandoned pending proof and refuses to publish it later', async () => {
      const sessionId = 'ses_diff_read_abandoned_000001';
      const stub = getStub(kiloUserId, sessionId);
      const stored = await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [modifiedFile] }],
        kiloUserId,
        sessionId,
        1,
        Date.now(),
        undefined,
        { uploadKey: 'diff-upload' }
      );
      if (!stored.accepted || !stored.personalDiff) throw new Error('missing queued diff receipt');
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'retryable_failure' });
      await stub.abandonPendingPersonalDiff('status-upload');
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'retryable_failure' });
      await stub.abandonPendingPersonalDiff('diff-upload');
      expect(await stub.readPersonalSessionDiff()).toBeNull();
      await stub.publishPersonalDiff(stored.personalDiff.receipt, stored.personalDiff.version);
      expect(await stub.readPersonalSessionDiff()).toBeNull();
    });

    async function expirePendingReceipt(stub: DurableObjectStub<SessionIngestDO>) {
      await runInDurableObject(stub, async (_instance, state) => {
        const [row] = [
          ...state.storage.sql.exec<{ value: string }>(
            "SELECT value FROM ingest_meta WHERE key = 'pendingPersonalDiffReceipt'"
          ),
        ];
        const value = row?.value;
        if (value === undefined) throw new Error('missing pending receipt');
        const receiptEnd = value.indexOf(':', value.indexOf(':') + 1);
        const receipt = value.slice(value.indexOf(':') + 1, receiptEnd);
        const uploadKey = value.slice(receiptEnd + 1);
        state.storage.sql.exec(
          "UPDATE ingest_meta SET value = ? WHERE key = 'pendingPersonalDiffReceipt'",
          `${Date.now() - 1}:${receipt}:${uploadKey}`
        );
      });
    }

    function pendingReceiptValue(stub: DurableObjectStub<SessionIngestDO>) {
      return runInDurableObject(stub, async (_instance, state) => {
        const [row] = [
          ...state.storage.sql.exec<{ value: string | null }>(
            "SELECT value FROM ingest_meta WHERE key = 'pendingPersonalDiffReceipt'"
          ),
        ];
        return row?.value ?? null;
      });
    }

    it('expires a pending proof that no delivery settles', async () => {
      const sessionId = 'ses_diff_read_expired_0000001';
      const stub = getStub(kiloUserId, sessionId);
      const now = Date.now();
      const stored = await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [modifiedFile] }],
        kiloUserId,
        sessionId,
        1,
        now,
        undefined,
        { uploadKey: 'upload' }
      );
      if (!stored.accepted || !stored.personalDiff) throw new Error('missing queued diff receipt');
      await expirePendingReceipt(stub);
      expect(await stub.readPersonalSessionDiff()).toBeNull();

      // A later delivery re-materializes the diff and starts a fresh window, so the queue can
      // still certify the first materialization instead of dropping the only copy.
      const retry = await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [modifiedFile] }],
        kiloUserId,
        sessionId,
        1,
        now,
        undefined,
        { uploadKey: 'upload' }
      );
      if (!retry.accepted || !retry.personalDiff) throw new Error('missing retried receipt');
      await stub.publishPersonalDiff(retry.personalDiff.receipt, retry.personalDiff.version);
      expect(await stub.readPersonalSessionDiff()).toEqual({
        kind: 'value',
        files: [modifiedFile],
      });
    });

    it('keeps the certified diff on exact redelivery after the original deadline', async () => {
      const sessionId = 'ses_diff_read_exact_replay01';
      const stub = getStub(kiloUserId, sessionId);
      const now = Date.now();
      const deliver = (uploadKey: string) =>
        stub.ingest(
          [{ type: 'session_diff', orgId: null, data: [modifiedFile] }],
          kiloUserId,
          sessionId,
          1,
          now,
          undefined,
          { uploadKey }
        );
      const stored = await deliver('upload');
      if (!stored.accepted || !stored.personalDiff) throw new Error('missing queued diff receipt');
      await stub.publishPersonalDiff(stored.personalDiff.receipt, stored.personalDiff.version);
      await deliver('upload');
      expect(await stub.readPersonalSessionDiff()).toEqual({
        kind: 'value',
        files: [modifiedFile],
      });

      const expiryOf = (value: string | null) =>
        value === null ? null : value.slice(0, value.indexOf(':'));
      await deliver('different-upload');
      const first = await pendingReceiptValue(stub);
      await deliver('different-upload');
      expect(expiryOf(await pendingReceiptValue(stub))).toBe(expiryOf(first));
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'retryable_failure' });
    });

    it('never presents a receipt with no valid deadline as pending', async () => {
      const stub = getStub(kiloUserId, 'ses_diff_read_undated_0000001');
      await runInDurableObject(stub, async (instance, state) => {
        await migrateSchema(state.storage);
        state.storage.sql.exec(
          'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
          'pendingPersonalDiffReceipt',
          'invalid:receipt:upload'
        );
        expect(await instance.readPersonalSessionDiff()).toBeNull();
      });
    });

    it('never serves an unproven diff committed before a later chunk reports the organization', async () => {
      const sessionId = 'ses_diff_read_org_later_000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          { type: 'kilo_meta', data: { platform: 'cli' } },
          { type: 'session_diff', orgId: null, data: [] },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        undefined,
        true
      );
      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [] });

      await stub.ingest(
        [{ type: 'session_diff', data: [modifiedFile] }],
        kiloUserId,
        sessionId,
        1,
        1001
      );
      expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [modifiedFile] });
      expect(await stub.readPersonalSessionDiff()).toBeNull();

      await stub.ingest(
        [
          {
            type: 'kilo_meta',
            data: { platform: 'cli', orgId: '11111111-1111-4111-8111-111111111111' },
          },
        ],
        kiloUserId,
        sessionId,
        1,
        1001
      );
      expect(await stub.readPersonalSessionDiff()).toBeNull();
    });

    it('reads the latest diff, drops patchless historical entries and unknown keys', async () => {
      const sessionId = 'ses_diff_read_value_00000000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'session_diff', data: [{ ...modifiedFile, patch: 'old' }] }],
        kiloUserId,
        sessionId,
        1
      );
      await stub.ingest(
        [
          {
            type: 'session_diff',
            data: [
              { ...modifiedFile, futureField: true },
              { file: 'legacy.ts', before: 'a', after: 'b', additions: 1, deletions: 1 },
              { file: 'img.png', patch: '', additions: 0, deletions: 0, status: 'renamed' },
            ],
          },
        ],
        kiloUserId,
        sessionId,
        2
      );

      expect(await stub.readSessionDiff()).toEqual({
        kind: 'value',
        files: [modifiedFile, { file: 'img.png', patch: '', additions: 0, deletions: 0 }],
      });
    });

    it('reads an R2-backed diff', async () => {
      const sessionId = 'ses_diff_read_r2_0000000000001';
      const stub = getStub(kiloUserId, sessionId);
      const r2Key = `items/${kiloUserId}/${sessionId}/session_diff/1000`;
      await env.SESSION_INGEST_R2.put(r2Key, JSON.stringify([modifiedFile]));
      await stub.ingest([{ type: 'session_diff', data: [] }], kiloUserId, sessionId, 1, 1000, {
        session_diff: r2Key,
      });

      expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [modifiedFile] });
    });

    it('bounds an oversized R2-backed diff before reading its body', async () => {
      const sessionId = 'ses_diff_read_large_00000000001';
      const stub = getStub(kiloUserId, sessionId);
      const r2Key = `items/${kiloUserId}/${sessionId}/session_diff/oversized`;
      await env.SESSION_INGEST_R2.put(
        r2Key,
        JSON.stringify([{ ...modifiedFile, patch: 'x'.repeat(MAX_SESSION_DIFF_READ_BYTES) }])
      );
      await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [] }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { session_diff: r2Key },
        true
      );

      expect(await stub.readSessionDiff()).toEqual({
        kind: 'too_large',
        maximumBytes: MAX_SESSION_DIFF_READ_BYTES,
      });
      expect(await stub.readPersonalSessionDiff()).toEqual({
        kind: 'too_large',
        maximumBytes: MAX_SESSION_DIFF_READ_BYTES,
      });
    });

    it('returns missing for a missing R2 diff object', async () => {
      const sessionId = 'ses_diff_read_missing_000000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest([{ type: 'session_diff', data: [] }], kiloUserId, sessionId, 1, 1000, {
        session_diff: `items/${sessionId}/session_diff/missing`,
      });

      expect(await stub.readSessionDiff()).toEqual({ kind: 'missing' });
    });

    it('returns missing for a proven personal diff whose R2 object is gone', async () => {
      const sessionId = 'ses_diff_read_personal_missing_1';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [{ type: 'session_diff', orgId: null, data: [] }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { session_diff: `items/${sessionId}/session_diff/missing` },
        true
      );

      expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'missing' });
    });

    it('retries when a newer diff replaces a missing R2 object during the read', async () => {
      const sessionId = 'ses_diff_read_race_000000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest([{ type: 'session_diff', data: [] }], kiloUserId, sessionId, 1, 1000, {
        session_diff: `items/${sessionId}/session_diff/missing`,
      });

      await runInDurableObject(stub, async instance => {
        const realGet = env.SESSION_INGEST_R2.get.bind(env.SESSION_INGEST_R2);
        let replaced = false;
        const spy = vi.spyOn(env.SESSION_INGEST_R2, 'get').mockImplementation(async key => {
          if (replaced) return realGet(key);
          replaced = true;
          await instance.ingest(
            [{ type: 'session_diff', data: [modifiedFile] }],
            kiloUserId,
            sessionId,
            1,
            1001
          );
          return null;
        });
        try {
          expect(await instance.readSessionDiff()).toEqual({
            kind: 'value',
            files: [modifiedFile],
          });
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('returns invalid_data for a malformed stored diff', async () => {
      const sessionId = 'ses_diff_read_invalid_000000001';
      const stub = getStub(kiloUserId, sessionId);
      const r2Key = `items/${kiloUserId}/${sessionId}/session_diff/invalid`;
      await env.SESSION_INGEST_R2.put(r2Key, JSON.stringify([{ file: 'a.ts', patch: 1 }]));
      await stub.ingest([{ type: 'session_diff', data: [] }], kiloUserId, sessionId, 1, 1000, {
        session_diff: r2Key,
      });

      expect(await stub.readSessionDiff()).toEqual({ kind: 'invalid_data' });
    });
  });

  describe('SDK message transcript reads', () => {
    it('returns the complete stored SDK message transcript when no page limit is set', async () => {
      const sessionId = 'ses_sdk_messages_00000000001';
      const stub = getStub(kiloUserId, sessionId);
      const firstInfo = {
        id: 'msg_user_01',
        sessionID: sessionId,
        role: 'user',
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const secondInfo = {
        id: 'msg_assistant_02',
        sessionID: sessionId,
        role: 'assistant',
        time: { created: 200, completed: 250 },
        parentID: firstInfo.id,
        modelID: 'model',
        providerID: 'provider',
        mode: 'build',
        agent: 'build',
        path: { cwd: '/workspace', root: '/workspace' },
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      };
      const firstPart = {
        id: 'prt_user_01',
        sessionID: sessionId,
        messageID: firstInfo.id,
        type: 'text',
        text: 'hello',
      };
      const secondPart = {
        id: 'prt_assistant_02',
        sessionID: sessionId,
        messageID: secondInfo.id,
        type: 'text',
        text: 'hello back',
      };

      await stub.ingest(
        [
          { type: 'message', data: firstInfo },
          { type: 'part', data: firstPart },
          { type: 'message', data: secondInfo },
          { type: 'part', data: secondPart },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(await stub.readKiloSdkMessages({})).toEqual({
        messages: [
          { info: firstInfo, parts: [firstPart] },
          { info: secondInfo, parts: [secondPart] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    });

    it('returns invalid_data instead of throwing for malformed persisted transcript identity data', async () => {
      const sessionId = 'ses_sdk_message_invalid_000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          {
            type: 'message',
            data: { id: 'msg_invalid', sessionID: sessionId, role: 'user', time: { created: -1 } },
          },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(await stub.readKiloSdkMessages({ limit: 1 })).toEqual({ kind: 'invalid_data' });
    });

    it('returns invalid_data for a persisted slash-bearing message identity', async () => {
      const sessionId = 'ses_sdk_message_slash_00000001';
      const stub = getStub(kiloUserId, sessionId);
      const storedIdentity = 'msg_parent';
      const persistedInfo = {
        id: 'msg_parent/child',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const r2Key = `items/${sessionId}/message/slash-bearing`;
      await env.SESSION_INGEST_R2.put(r2Key, JSON.stringify(persistedInfo));
      await stub.ingest(
        [
          {
            type: 'message',
            data: { ...persistedInfo, id: storedIdentity },
          },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { [`message/${storedIdentity}`]: r2Key }
      );

      expect(await stub.readKiloSdkMessages({ limit: 1 })).toEqual({ kind: 'invalid_data' });
    });

    it('returns invalid_data before advancing past an oversized historical message storage key', async () => {
      const sessionId = 'ses_sdk_message_historical_key_001';
      const stub = getStub(kiloUserId, sessionId);
      const deferredInfo = {
        id: 'msg_100_deferred',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const deferredKey = `items/${sessionId}/message/deferred`;
      await env.SESSION_INGEST_R2.put(
        deferredKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES)
      );
      await stub.ingest([{ type: 'message', data: deferredInfo }], kiloUserId, sessionId, 1, 1000, {
        [`message/${deferredInfo.id}`]: deferredKey,
      });
      const malformedKey = `items/${sessionId}/message/historical-malformed`;
      await env.SESSION_INGEST_R2.put(
        malformedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key) VALUES (?, ?, ?, ?)',
          'message/msg_parent/child',
          'message',
          '{}',
          malformedKey
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data instead of omitting a historical NUL-bearing message storage key', async () => {
      const sessionId = 'ses_sdk_message_nul_key_0000001';
      const stub = getStub(kiloUserId, sessionId);
      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'message/msg_parent\u0000child',
          'message',
          JSON.stringify({
            id: 'msg_parent\u0000child',
            sessionID: sessionId,
            role: 'user',
            time: { created: 100 },
            agent: 'build',
            model: { providerID: 'provider', modelID: 'model' },
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data when persisted message storage and body identities disagree', async () => {
      const sessionId = 'ses_sdk_message_identity_mismatch_01';
      const stub = getStub(kiloUserId, sessionId);
      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'message/msg_storage',
          'message',
          JSON.stringify({
            id: 'msg_body',
            sessionID: sessionId,
            role: 'user',
            time: { created: 100 },
            agent: 'build',
            model: { providerID: 'provider', modelID: 'model' },
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
      await expect(stub.readKiloSdkMessages({})).resolves.toEqual({ kind: 'invalid_data' });
    });

    it('omits a permanently missing R2-backed message on unbounded reads', async () => {
      const sessionId = 'ses_sdk_message_missing_000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          {
            type: 'message',
            data: { id: 'msg_missing', sessionID: sessionId, role: 'user', time: { created: 100 } },
          },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { 'message/msg_missing': `items/${sessionId}/message/missing` }
      );

      expect(await stub.readKiloSdkMessages({})).toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 1,
      });
    });

    it('omits a permanently missing R2-backed selected part on bounded reads', async () => {
      const sessionId = 'ses_sdk_part_missing_00000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          {
            type: 'message',
            data: { id: 'msg_user_01', sessionID: sessionId, role: 'user', time: { created: 100 } },
          },
          {
            type: 'part',
            data: {
              id: 'prt_user_01',
              sessionID: sessionId,
              messageID: 'msg_user_01',
              type: 'text',
            },
          },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { 'part/msg_user_01/prt_user_01': `items/${sessionId}/part/missing` }
      );

      const messageData = {
        id: 'msg_user_01',
        sessionID: sessionId,
        role: 'user',
        time: { created: 100 },
      };
      expect(await stub.readKiloSdkMessages({ limit: 1 })).toEqual({
        messages: [{ info: messageData, parts: [] }],
        nextCursor: null,
        omittedItemCount: 1,
      });
    });

    it('returns bounded pages in creation order when the stored ids do not follow the clock', async () => {
      const sessionId = 'ses_sdk_page_000000000000001';
      const stub = getStub(kiloUserId, sessionId);
      // Written as the conversation happened, with ids that descend: a session
      // an older or foreign writer stored. The newest page is the newest turn,
      // and the rows inside it stay chronological.
      const messages = [
        { id: 'msg_d', created: 100 },
        { id: 'msg_c', created: 200 },
        { id: 'msg_b', created: 300 },
        { id: 'msg_a', created: 400 },
      ].map(message => ({
        id: message.id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: message.created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      }));

      await stub.ingest(
        messages.map(info => ({ type: 'message' as const, data: info })),
        kiloUserId,
        sessionId,
        1
      );

      const latest = await stub.readKiloSdkMessages({ limit: 2 });
      expect(latest.messages.map(message => message.info.id)).toEqual(['msg_b', 'msg_a']);
      expect(latest.nextCursor).toBeTruthy();
      if (!latest.nextCursor) throw new Error('Expected cursor for an older message page');
      expect(JSON.parse(atob(latest.nextCursor.replace(/-/g, '+').replace(/_/g, '/')))).toEqual({
        id: 'msg_b',
        time: 300,
      });

      const earlier = await stub.readKiloSdkMessages({ limit: 2, before: latest.nextCursor });
      expect(earlier.messages.map(message => message.info.id)).toEqual(['msg_d', 'msg_c']);
      expect(earlier.nextCursor).toBeNull();
    });

    it('orders one bounded page by creation time even when arrival order disagrees', async () => {
      const sessionId = 'ses_sdk_page_order_0000000001';
      const stub = getStub(kiloUserId, sessionId);
      // Written out of order, with ids that do not sort with the clock either:
      // the page is still chronological inside itself.
      const messages = [
        { id: 'msg_2', created: 300 },
        { id: 'msg_1', created: 100 },
        { id: 'msg_3', created: 200 },
      ].map(message => ({
        id: message.id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: message.created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      }));

      await stub.ingest(
        messages.map(info => ({ type: 'message' as const, data: info })),
        kiloUserId,
        sessionId,
        1
      );

      const page = await stub.readKiloSdkMessages({ limit: 3 });
      expect(page.messages.map(message => message.info.id)).toEqual(['msg_1', 'msg_3', 'msg_2']);
      expect(page.nextCursor).toBeNull();
    });

    it('omits a message identity outside the cursor contract from a bounded page', async () => {
      const sessionId = 'ses_sdk_page_cursor_fit_0001';
      const stub = getStub(kiloUserId, sessionId);
      const longId = `msg${'z'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES)}`;
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });

      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        for (const info of [
          message('msg_1_old', 100),
          message('msg_2_mid', 200),
          message(longId, 300),
        ]) {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
            `message/${info.id}`,
            'message',
            JSON.stringify(info)
          );
        }
      });

      const latest = await stub.readKiloSdkMessages({ limit: 1 });
      expect(latest.messages.map(entry => entry.info.id)).toEqual(['msg_2_mid']);
      expect(latest.omittedItemCount).toBe(1);
      expect(latest.nextCursor).toBeTruthy();

      const earlier = await stub.readKiloSdkMessages({ limit: 1, before: latest.nextCursor! });
      expect(earlier.messages.map(entry => entry.info.id)).toEqual(['msg_1_old']);
      expect(earlier.nextCursor).toBeNull();
    });

    it('reads the newest page without scanning the part rows that sort after message rows', async () => {
      const sessionId = 'ses_sdk_page_part_scan_000001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const oldest = message('msg_100_oldest', 100);
      const newest = message('msg_200_newest', 200);
      const newestPart = {
        id: 'prt_newest',
        sessionID: sessionId,
        messageID: newest.id,
        type: 'text',
        text: 'latest',
      };
      await stub.ingest(
        [
          { type: 'message', data: oldest },
          { type: 'message', data: newest },
          { type: 'part', data: newestPart },
        ],
        kiloUserId,
        sessionId,
        1
      );
      // A long session: thousands of part rows whose `msg_…/prt_…` item ids
      // sort after every `message/…` item id.
      const olderPartCount = 2000;
      await runInDurableObject(stub, async (_instance, state) => {
        for (let index = 0; index < olderPartCount; index += 1) {
          const id = `prt_${String(index).padStart(4, '0')}`;
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
            `${oldest.id}/${id}`,
            'part',
            JSON.stringify({ id, sessionID: sessionId, messageID: oldest.id, type: 'text' })
          );
        }
      });

      const rowsRead = await runInDurableObject(stub, async (instance, state) => {
        const sqlStorage: SqlStorage = Object.getPrototypeOf(state.storage.sql);
        const exec = sqlStorage.exec;
        const cursors: Array<{ rowsRead: number }> = [];
        sqlStorage.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
          const cursor = exec.apply(this, args);
          cursors.push(cursor);
          return cursor;
        };
        try {
          await expect(instance.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
            messages: [{ info: newest, parts: [newestPart] }],
            nextCursor: expect.any(String),
            omittedItemCount: 0,
          });
        } finally {
          sqlStorage.exec = exec;
        }
        return cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0);
      });

      expect(rowsRead).toBeLessThan(100);
    });

    it('hydrates compact inline parts without per-part SQLite reads', async () => {
      const messageFor = (sessionId: string, id: string) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const partFor = (sessionId: string, messageId: string, id: string, text: string) => ({
        id,
        sessionID: sessionId,
        messageID: messageId,
        type: 'text',
        text,
      });

      async function seedAndCount(
        sessionId: string,
        parts: Array<{
          id: string;
          sessionID: string;
          messageID: string;
          type: string;
          text: string;
        }>
      ) {
        const stub = getStub(kiloUserId, sessionId);
        const info = messageFor(sessionId, 'msg_compact');
        await stub.ingest(
          [
            { type: 'message' as const, data: info },
            ...parts.map(data => ({ type: 'part' as const, data })),
          ],
          kiloUserId,
          sessionId,
          1
        );
        const counted = await runInDurableObject(stub, async (instance, state) => {
          const sqlStorage: SqlStorage = Object.getPrototypeOf(state.storage.sql);
          const exec = sqlStorage.exec;
          let sqlExecutions = 0;
          sqlStorage.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
            sqlExecutions += 1;
            return exec.apply(this, args);
          };
          try {
            const result = await instance.readKiloSdkMessages({ limit: 1 });
            return { result, sqlExecutions };
          } finally {
            sqlStorage.exec = exec;
          }
        });
        return { ...counted, info };
      }

      const oneSessionId = 'ses_sdk_page_compact_one_000001';
      const onePart = [partFor(oneSessionId, 'msg_compact', 'prt_000', 'one')];
      const one = await seedAndCount(oneSessionId, onePart);
      expect(one.result).toEqual({
        messages: [{ info: one.info, parts: onePart }],
        nextCursor: null,
        omittedItemCount: 0,
      });

      const manySessionId = 'ses_sdk_page_compact_many_000001';
      const manyParts = Array.from({ length: 32 }, (_, index) => {
        const id = `prt_${String(index).padStart(3, '0')}`;
        const text =
          index === 0
            ? 'é'.repeat(100)
            : index === 1
              ? 'é'.repeat(600)
              : index === 2
                ? 'x'.repeat(1100)
                : `part-${index}`;
        return partFor(manySessionId, 'msg_compact', id, text);
      });
      // The first part fits the 1 KiB ceiling in UTF-8 bytes; the second fits in
      // characters but not bytes, and the third exceeds it either way.
      expect(encoder.encode(JSON.stringify(manyParts[0])).byteLength).toBeLessThanOrEqual(1024);
      expect(JSON.stringify(manyParts[1]).length).toBeLessThanOrEqual(1024);
      expect(encoder.encode(JSON.stringify(manyParts[1])).byteLength).toBeGreaterThan(1024);
      expect(encoder.encode(JSON.stringify(manyParts[2])).byteLength).toBeGreaterThan(1024);
      const many = await seedAndCount(manySessionId, manyParts);
      expect(many.result).toEqual({
        messages: [{ info: many.info, parts: manyParts }],
        nextCursor: null,
        omittedItemCount: 0,
      });
      // Over-ceiling parts are materialized in the same batched page query, so adding
      // parts adds no per-part SQLite executions.
      expect(many.sqlExecutions - one.sqlExecutions).toBe(0);

      const freshSessionId = 'ses_sdk_page_compact_fresh_00001';
      const freshStub = getStub(kiloUserId, freshSessionId);
      const freshInfo = messageFor(freshSessionId, 'msg_compact_fresh');
      const r2Part = partFor(freshSessionId, freshInfo.id, 'prt_000', 'from r2');
      const stalePart = partFor(freshSessionId, freshInfo.id, 'prt_001', 'stale inline');
      const freshPart = { ...stalePart, text: 'fresh inline' };
      const r2Key = `items/${freshSessionId}/compact-r2-part`;
      try {
        await env.SESSION_INGEST_R2.put(r2Key, JSON.stringify(r2Part));
        await freshStub.ingest(
          [
            { type: 'message' as const, data: freshInfo },
            { type: 'part' as const, data: r2Part },
            { type: 'part' as const, data: stalePart },
          ],
          kiloUserId,
          freshSessionId,
          1,
          1000,
          { [`part/${freshInfo.id}/${r2Part.id}`]: r2Key }
        );
        const fresh = await runInDurableObject(freshStub, async (instance, state) => {
          const originalEnv: unknown = Reflect.get(instance, 'env');
          if (typeof originalEnv !== 'object' || originalEnv === null) {
            throw new Error('Expected Durable Object env binding');
          }
          const bucket = env.SESSION_INGEST_R2;
          let replaced = false;
          Object.defineProperty(instance, 'env', {
            value: {
              ...originalEnv,
              SESSION_INGEST_R2: {
                head: async (key: string) => {
                  if (key === r2Key && !replaced) {
                    replaced = true;
                    state.storage.sql.exec(
                      'UPDATE ingest_items SET item_data = ? WHERE item_id = ?',
                      JSON.stringify(freshPart),
                      `part/${freshInfo.id}/${freshPart.id}`
                    );
                  }
                  return bucket.head(key);
                },
                get: (key: string) => bucket.get(key),
              },
            },
            configurable: true,
          });
          try {
            const result = await instance.readKiloSdkMessages({ limit: 1 });
            return { result, replaced };
          } finally {
            Object.defineProperty(instance, 'env', {
              value: originalEnv,
              configurable: true,
            });
          }
        });
        expect(fresh.replaced).toBe(true);
        expect(fresh.result).toEqual({
          messages: [{ info: freshInfo, parts: [r2Part, freshPart] }],
          nextCursor: null,
          omittedItemCount: 0,
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(r2Key);
      }
    });

    it('reads compact inline message infos without per-message SQLite body reads', async () => {
      const messageFor = (sessionId: string, id: string, created: number, system = '') => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
        system,
      });
      type CompactInfo = {
        id: string;
        sessionID: string;
        role: 'user';
        time: { created: number };
        agent: string;
        model: { providerID: string; modelID: string };
        system: string;
      };

      async function seedAndCount(sessionId: string, infos: CompactInfo[]) {
        const stub = getStub(kiloUserId, sessionId);
        await stub.ingest(
          infos.map(data => ({ type: 'message' as const, data })),
          kiloUserId,
          sessionId,
          1
        );
        return { stub, ...(await countRead(stub, { limit: infos.length })) };
      }

      async function countRead(
        stub: DurableObjectStub<SessionIngestDO>,
        params: { limit: number; before?: string }
      ) {
        return runInDurableObject(stub, async (instance, state) => {
          const sqlStorage: SqlStorage = Object.getPrototypeOf(state.storage.sql);
          const exec = sqlStorage.exec;
          let sqlExecutions = 0;
          sqlStorage.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
            sqlExecutions += 1;
            return exec.apply(this, args);
          };
          try {
            const result = await instance.readKiloSdkMessages(params);
            return { result, sqlExecutions };
          } finally {
            sqlStorage.exec = exec;
          }
        });
      }

      const oneSessionId = 'ses_sdk_page_cinfo_one_00000001';
      const oneInfos = [messageFor(oneSessionId, 'msg_cinfo_000', 100)];
      const one = await seedAndCount(oneSessionId, oneInfos);
      expect(one.result).toEqual({
        messages: [{ info: oneInfos[0], parts: [] }],
        nextCursor: null,
        omittedItemCount: 0,
      });

      const manySessionId = 'ses_sdk_page_cinfo_many_0000001';
      const manyInfos = Array.from({ length: 32 }, (_, index) =>
        messageFor(manySessionId, `msg_cinfo_${String(index).padStart(3, '0')}`, 100 + index)
      );
      const many = await seedAndCount(manySessionId, manyInfos);
      expect(many.result).toEqual({
        messages: manyInfos.map(info => ({ info, parts: [] })),
        nextCursor: null,
        omittedItemCount: 0,
      });
      // Each additional compact message adds only its part-range read, not a body point read.
      expect(many.sqlExecutions - one.sqlExecutions).toBe(31);

      const mixedSessionId = 'ses_sdk_page_cinfo_mixed_000001';
      const mixedInfos = Array.from({ length: 32 }, (_, index) => {
        const system =
          index === 0
            ? 'é'.repeat(100)
            : index === 1
              ? 'é'.repeat(450)
              : index === 2
                ? 'x'.repeat(1100)
                : '';
        return messageFor(
          mixedSessionId,
          `msg_cinfo_${String(index).padStart(3, '0')}`,
          100 + index,
          system
        );
      });
      // The first message fits the 1 KiB ceiling in UTF-8 bytes; the second fits in
      // characters but not bytes, and the third exceeds it either way.
      expect(encoder.encode(JSON.stringify(mixedInfos[0])).byteLength).toBeLessThanOrEqual(1024);
      expect(JSON.stringify(mixedInfos[1]).length).toBeLessThanOrEqual(1024);
      expect(encoder.encode(JSON.stringify(mixedInfos[1])).byteLength).toBeGreaterThan(1024);
      expect(encoder.encode(JSON.stringify(mixedInfos[2])).byteLength).toBeGreaterThan(1024);
      const mixed = await seedAndCount(mixedSessionId, mixedInfos);
      expect(mixed.result).toEqual({
        messages: mixedInfos.map(info => ({ info, parts: [] })),
        nextCursor: null,
        omittedItemCount: 0,
      });
      // Over-ceiling messages are materialized in the same batched page query, so adding
      // messages adds no per-message body point reads.
      expect(mixed.sqlExecutions - many.sqlExecutions).toBe(0);

      const latestPage = await countRead(many.stub, { limit: 10 });
      expect(latestPage.result.messages.map(entry => entry.info.id)).toEqual(
        manyInfos.slice(22).map(info => info.id)
      );
      expect(latestPage.result.nextCursor).toBeTruthy();
      const earlierPage = await countRead(many.stub, {
        limit: 22,
        before: latestPage.result.nextCursor!,
      });
      expect(earlierPage.result.messages.map(entry => entry.info.id)).toEqual(
        manyInfos.slice(0, 22).map(info => info.id)
      );
      expect(earlierPage.result.nextCursor).toBeNull();
      expect(
        [...earlierPage.result.messages, ...latestPage.result.messages].map(entry => entry.info.id)
      ).toEqual(manyInfos.map(info => info.id));
    });

    it('reloads compact message infos after R2 reads and follows replaced R2 references', async () => {
      const messageFor = (sessionId: string, id: string, created: number, system = '') => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
        system,
      });

      async function readWithHeadHook(
        stub: DurableObjectStub<SessionIngestDO>,
        limit: number,
        onHead: (state: DurableObjectState, key: string) => void
      ) {
        return runInDurableObject(stub, async (instance, state) => {
          const originalEnv: unknown = Reflect.get(instance, 'env');
          if (typeof originalEnv !== 'object' || originalEnv === null) {
            throw new Error('Expected Durable Object env binding');
          }
          const bucket = env.SESSION_INGEST_R2;
          let hooked = false;
          Object.defineProperty(instance, 'env', {
            value: {
              ...originalEnv,
              SESSION_INGEST_R2: {
                head: async (key: string) => {
                  if (!hooked) {
                    hooked = true;
                    onHead(state, key);
                  }
                  return bucket.head(key);
                },
                get: (key: string) => bucket.get(key),
              },
            },
            configurable: true,
          });
          try {
            const result = await instance.readKiloSdkMessages({ limit });
            return { result, hooked };
          } finally {
            Object.defineProperty(instance, 'env', {
              value: originalEnv,
              configurable: true,
            });
          }
        });
      }

      const freshSessionId = 'ses_sdk_page_cinfo_fresh_000001';
      const freshStub = getStub(kiloUserId, freshSessionId);
      const staleInfo = messageFor(freshSessionId, 'msg_cinfo_old', 100, 'stale inline');
      const freshInfo = { ...staleInfo, system: 'fresh inline' };
      const r2Info = messageFor(freshSessionId, 'msg_cinfo_r2', 200, 'from r2');
      const r2Key = `items/${freshSessionId}/compact-r2-message`;
      try {
        await env.SESSION_INGEST_R2.put(r2Key, JSON.stringify(r2Info));
        await freshStub.ingest(
          [{ type: 'message' as const, data: staleInfo }],
          kiloUserId,
          freshSessionId,
          1
        );
        await freshStub.ingest(
          [{ type: 'message' as const, data: r2Info }],
          kiloUserId,
          freshSessionId,
          1,
          1000,
          { [`message/${r2Info.id}`]: r2Key }
        );
        const fresh = await readWithHeadHook(freshStub, 2, (state, key) => {
          if (key !== r2Key) throw new Error('Expected the R2-backed message head');
          state.storage.sql.exec(
            'UPDATE ingest_items SET item_data = ? WHERE item_id = ?',
            JSON.stringify(freshInfo),
            `message/${freshInfo.id}`
          );
        });
        expect(fresh.hooked).toBe(true);
        expect(fresh.result).toEqual({
          messages: [
            { info: freshInfo, parts: [] },
            { info: r2Info, parts: [] },
          ],
          nextCursor: null,
          omittedItemCount: 0,
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(r2Key);
      }

      const replacedSessionId = 'ses_sdk_page_cinfo_replaced_0001';
      const replacedStub = getStub(kiloUserId, replacedSessionId);
      const replacedInfo = messageFor(replacedSessionId, 'msg_cinfo_replaced', 100, 'current r2');
      const missingKey = `items/${replacedSessionId}/missing-old-message`;
      const currentKey = `items/${replacedSessionId}/current-new-message`;
      try {
        await env.SESSION_INGEST_R2.put(currentKey, JSON.stringify(replacedInfo));
        await replacedStub.ingest(
          [{ type: 'message' as const, data: replacedInfo }],
          kiloUserId,
          replacedSessionId,
          1,
          1000,
          { [`message/${replacedInfo.id}`]: missingKey }
        );
        const replaced = await readWithHeadHook(replacedStub, 1, (state, key) => {
          if (key !== missingKey) throw new Error('Expected the stale R2 reference head');
          state.storage.sql.exec(
            'UPDATE ingest_items SET item_data_r2_key = ? WHERE item_id = ?',
            currentKey,
            `message/${replacedInfo.id}`
          );
        });
        expect(replaced.hooked).toBe(true);
        expect(replaced.result).toEqual({
          messages: [{ info: replacedInfo, parts: [] }],
          nextCursor: null,
          omittedItemCount: 0,
        });
      } finally {
        await env.SESSION_INGEST_R2.delete(currentKey);
      }

      const missingSessionId = 'ses_sdk_page_cinfo_missing_00001';
      const missingStub = getStub(kiloUserId, missingSessionId);
      const missingInfo = messageFor(missingSessionId, 'msg_cinfo_missing', 100);
      await missingStub.ingest(
        [{ type: 'message' as const, data: missingInfo }],
        kiloUserId,
        missingSessionId,
        1,
        1000,
        { [`message/${missingInfo.id}`]: `items/${missingSessionId}/missing-message` }
      );
      await expect(missingStub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 1,
      });

      const raceSessionId = 'ses_sdk_page_cinfo_race_0000001';
      const raceStub = getStub(kiloUserId, raceSessionId);
      const raceInfo = messageFor(raceSessionId, 'msg_cinfo_race', 100);
      const racePrefetchKey = `items/${raceSessionId}/missing-prefetch-message`;
      const raceFirstKey = `items/${raceSessionId}/missing-first-message`;
      const raceSecondKey = `items/${raceSessionId}/missing-second-message`;
      await raceStub.ingest(
        [{ type: 'message' as const, data: raceInfo }],
        kiloUserId,
        raceSessionId,
        1,
        1000,
        { [`message/${raceInfo.id}`]: racePrefetchKey }
      );
      const race = await runInDurableObject(raceStub, async (instance, state) => {
        const originalEnv: unknown = Reflect.get(instance, 'env');
        if (typeof originalEnv !== 'object' || originalEnv === null) {
          throw new Error('Expected Durable Object env binding');
        }
        const bucket = env.SESSION_INGEST_R2;
        const headKeys: string[] = [];
        const getKeys: string[] = [];
        Object.defineProperty(instance, 'env', {
          value: {
            ...originalEnv,
            SESSION_INGEST_R2: {
              head: async (key: string) => {
                headKeys.push(key);
                if (key === racePrefetchKey) {
                  state.storage.sql.exec(
                    'UPDATE ingest_items SET item_data_r2_key = ? WHERE item_id = ?',
                    raceFirstKey,
                    `message/${raceInfo.id}`
                  );
                }
                return bucket.head(key);
              },
              get: async (key: string) => {
                getKeys.push(key);
                if (key === raceFirstKey) {
                  state.storage.sql.exec(
                    'UPDATE ingest_items SET item_data_r2_key = ? WHERE item_id = ?',
                    raceSecondKey,
                    `message/${raceInfo.id}`
                  );
                }
                return bucket.get(key);
              },
            },
          },
          configurable: true,
        });
        try {
          const result = await instance.readKiloSdkMessages({ limit: 1 });
          return { result, headKeys, getKeys };
        } finally {
          Object.defineProperty(instance, 'env', {
            value: originalEnv,
            configurable: true,
          });
        }
      });
      expect(race.headKeys).toEqual([racePrefetchKey]);
      expect(race.getKeys).toEqual([raceFirstKey, raceSecondKey]);
      expect(race.result).toEqual({
        kind: 'retryable_failure',
        phase: 'message_scan',
      });
    });

    it('clamps oversized direct DO page requests to the shared positive page maximum', async () => {
      const sessionId = 'ses_sdk_page_clamped_000000001';
      const stub = getStub(kiloUserId, sessionId);
      const messages = Array.from(
        { length: MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE + 1 },
        (_, index) => ({
          id: `msg_clamped_${String(index).padStart(3, '0')}`,
          sessionID: sessionId,
          role: 'user' as const,
          time: { created: index },
          agent: 'build',
          model: { providerID: 'provider', modelID: 'model' },
        })
      );
      await stub.ingest(
        messages.map(data => ({ type: 'message' as const, data })),
        kiloUserId,
        sessionId,
        1
      );

      const latest = await stub.readKiloSdkMessages({
        limit: MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE + 1,
      });
      expect(latest.messages).toHaveLength(MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE);
      expect(latest.messages[0].info.id).toBe('msg_clamped_001');
      expect(latest.messages[MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE - 1].info.id).toBe(
        'msg_clamped_100'
      );
      expect(latest.nextCursor).toBeTruthy();
    });

    it('does not hydrate an older R2-backed message outside a bounded newest page', async () => {
      const sessionId = 'ses_sdk_page_r2_skip_000000001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });

      await stub.ingest(
        [{ type: 'message', data: message('msg_100_old_r2', 100) }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { 'message/msg_100_old_r2': `items/${sessionId}/missing-old-message` }
      );
      await stub.ingest(
        [
          { type: 'message', data: message('msg_200_new_1', 200) },
          { type: 'message', data: message('msg_300_new_2', 300) },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const latest = await stub.readKiloSdkMessages({ limit: 2 });
      expect(latest.messages.map(entry => entry.info.id)).toEqual([
        'msg_200_new_1',
        'msg_300_new_2',
      ]);
      expect(latest.nextCursor).toBeTruthy();
      if (!latest.nextCursor) throw new Error('Expected cursor for an older message page');
      await expect(
        stub.readKiloSdkMessages({ limit: 2, before: latest.nextCursor })
      ).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 1,
      });
    });

    it('preserves unbounded cold-read materialization behavior', async () => {
      const sessionId = 'ses_sdk_page_unbounded_000000001';
      const stub = getStub(kiloUserId, sessionId);
      const messages = [
        { id: 'msg_later', created: 200 },
        { id: 'msg_earlier', created: 100 },
      ].map(message => ({
        id: message.id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: message.created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      }));
      await stub.ingest(
        messages.map(data => ({ type: 'message' as const, data })),
        kiloUserId,
        sessionId,
        1
      );

      const omittedLimit = await stub.readKiloSdkMessages({});
      expect(omittedLimit.messages.map(entry => entry.info.id)).toEqual([
        'msg_earlier',
        'msg_later',
      ]);
      const zeroLimit = await stub.readKiloSdkMessages({ limit: 0 });
      expect(zeroLimit.messages.map(entry => entry.info.id)).toEqual(['msg_earlier', 'msg_later']);
    });

    it('hydrates selected R2-backed messages while skipping older R2 bodies', async () => {
      const sessionId = 'ses_sdk_page_selected_r2_000001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const selected = message('msg_200_selected_r2', 200);
      const selectedKey = `items/${sessionId}/selected-r2-message`;
      await env.SESSION_INGEST_R2.put(selectedKey, JSON.stringify(selected));
      await stub.ingest(
        [{ type: 'message', data: message('msg_100_old_r2', 100) }],
        kiloUserId,
        sessionId,
        1,
        1000,
        { 'message/msg_100_old_r2': `items/${sessionId}/missing-old-message` }
      );
      await stub.ingest([{ type: 'message', data: selected }], kiloUserId, sessionId, 1, 1001, {
        'message/msg_200_selected_r2': selectedKey,
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toMatchObject({
        messages: [{ info: selected }],
        nextCursor: expect.any(String),
      });
    });

    it('applies a bounded page before hydrating aggregate inline history', async () => {
      const sessionId = 'ses_sdk_page_large_history_000001';
      const stub = getStub(kiloUserId, sessionId);
      for (let index = 0; index < 9; index++) {
        await stub.ingest(
          [
            {
              type: 'message',
              data: {
                id: `msg_large_${index}`,
                sessionID: sessionId,
                role: 'user',
                time: { created: index },
                agent: 'build',
                model: { providerID: 'provider', modelID: 'model' },
                system: 'x'.repeat(1024 * 1024),
              },
            },
          ],
          kiloUserId,
          sessionId,
          1
        );
      }

      const latest = await stub.readKiloSdkMessages({ limit: 2 });
      expect(latest.messages.map(entry => entry.info.id)).toEqual(['msg_large_7', 'msg_large_8']);
      expect(latest.nextCursor).toBeTruthy();
    });

    it('skips an intrinsically oversized newest message and continues scanning older bounded candidates', async () => {
      const sessionId = 'ses_sdk_page_skip_large_msg_0001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const oversized = { ...message('msg_300_oversized', 300), system: 'x'.repeat(1024) };
      const oversizedParts = ['prt_oversized_01', 'prt_oversized_02'].map(id => ({
        id,
        sessionID: sessionId,
        messageID: oversized.id,
        type: 'text' as const,
        text: 'persisted but permanently unreachable',
      }));
      const oversizedKey = `items/${sessionId}/oversized-message`;
      await env.SESSION_INGEST_R2.put(oversizedKey, JSON.stringify(oversized));
      await stub.ingest(
        [
          { type: 'message', data: message('msg_100_old', 100) },
          { type: 'message', data: message('msg_200_readable', 200) },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await stub.ingest(
        [
          { type: 'message', data: oversized },
          ...oversizedParts.map(data => ({ type: 'part' as const, data })),
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { 'message/msg_300_oversized': oversizedKey }
      );

      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );

      const latest = await stub.readKiloSdkMessages({ limit: 1 });
      expect(latest.messages.map(entry => entry.info.id)).toEqual(['msg_200_readable']);
      expect(latest.omittedItemCount).toBe(3);
      expect(latest.nextCursor).toBeTruthy();
      if (!latest.nextCursor) throw new Error('Expected cursor for the remaining older page');
      await expect(
        stub.readKiloSdkMessages({ limit: 1, before: latest.nextCursor })
      ).resolves.toMatchObject({
        messages: [{ info: { id: 'msg_100_old' } }],
        nextCursor: null,
        omittedItemCount: 0,
      });
      await expect(stub.readKiloSdkMessages({})).resolves.toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
        phase: 'message_scan',
      });
    });

    it('counts direct parts for an omitted oversized astral Unicode message identity', async () => {
      const sessionId = 'ses_sdk_page_astral_omit_00000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_😀',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const part = {
        id: 'prt_astral',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'persisted direct child',
      };
      const oversizedKey = `items/${sessionId}/astral-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest(
        [
          { type: 'message', data: info },
          { type: 'part', data: part },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { [`message/${info.id}`]: oversizedKey }
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 2,
      });
    });

    it('counts a NUL-free control-byte part with unaligned zero hex digits when omitting an oversized message', async () => {
      const sessionId = 'ses_sdk_page_unaligned_hex_omit_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const part = {
        id: 'prt_\u0010\u0001',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'valid NUL-free control-byte identity',
      };
      const oversizedKey = `items/${sessionId}/control-byte-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest(
        [
          { type: 'message', data: info },
          { type: 'part', data: part },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { [`message/${info.id}`]: oversizedKey }
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 2,
      });
    });

    it('returns invalid_data when an oversized message omission count encounters an ambiguous historical part key', async () => {
      const sessionId = 'ses_sdk_page_ambiguous_omit_0001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oversizedKey = `items/${sessionId}/ambiguous-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1, 1000, {
        [`message/${info.id}`]: oversizedKey,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/child/prt_1',
          'part',
          JSON.stringify({ id: 'prt_1', messageID: 'msg_parent/child', type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data when an oversized message omission count encounters a malformed direct historical part key', async () => {
      const sessionId = 'ses_sdk_page_malformed_omit_0001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oversizedKey = `items/${sessionId}/malformed-direct-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1, 1000, {
        [`message/${info.id}`]: oversizedKey,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/not-a-part-id',
          'part',
          JSON.stringify({ id: 'not-a-part-id', messageID: info.id, type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data when an oversized message omission count encounters a historical NUL-bearing part key', async () => {
      const sessionId = 'ses_sdk_page_nul_omit_00000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oversizedKey = `items/${sessionId}/nul-direct-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1, 1000, {
        [`message/${info.id}`]: oversizedKey,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/prt_storage\u0000child',
          'part',
          JSON.stringify({ id: 'prt_storage\u0000child', messageID: info.id, type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('does not count a case-distinct sibling part when omitting an oversized message', async () => {
      const sessionId = 'ses_sdk_page_case_omit_000000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oversizedKey = `items/${sessionId}/mixed-case-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1, 1000, {
        [`message/${info.id}`]: oversizedKey,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_Parent/prt_sibling',
          'part',
          JSON.stringify({ id: 'prt_sibling', messageID: 'msg_Parent', type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 1,
      });
    });

    it('hydrates parts only for their case-distinct message identity', async () => {
      const sessionId = 'ses_sdk_page_case_hydrate_0000001';
      const stub = getStub(kiloUserId, sessionId);
      const messages = ['msg_parent', 'msg_Parent'].map((id, index) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: index },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      }));
      const parts = messages.map(info => ({
        id: info.id === 'msg_parent' ? 'prt_lower' : 'prt_upper',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: `part for ${info.id}`,
      }));
      await stub.ingest(
        [
          ...messages.map(data => ({ type: 'message' as const, data })),
          ...parts.map(data => ({ type: 'part' as const, data })),
        ],
        kiloUserId,
        sessionId,
        1
      );

      const page = await stub.readKiloSdkMessages({ limit: 2 });
      expect(page.omittedItemCount).toBe(0);
      expect(page.messages).toHaveLength(2);
      expect(page.messages.find(message => message.info.id === 'msg_parent')?.parts).toEqual([
        parts[0],
      ]);
      expect(page.messages.find(message => message.info.id === 'msg_Parent')?.parts).toEqual([
        parts[1],
      ]);
    });

    it('hydrates a direct part for an astral Unicode message identity', async () => {
      const sessionId = 'ses_sdk_page_astral_hydrate_000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_😀',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const part = {
        id: 'prt_astral',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'hydrated direct child',
      };
      await stub.ingest(
        [
          { type: 'message', data: info },
          { type: 'part', data: part },
        ],
        kiloUserId,
        sessionId,
        1
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info, parts: [part] }],
        nextCursor: null,
        omittedItemCount: 0,
      });
    });

    it('hydrates a NUL-free control-byte part whose hex contains unaligned zero digits', async () => {
      const sessionId = 'ses_sdk_page_unaligned_hex_hydrate_01';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const part = {
        id: 'prt_\u0010\u0001',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'valid NUL-free control-byte identity',
      };
      await stub.ingest(
        [
          { type: 'message', data: info },
          { type: 'part', data: part },
        ],
        kiloUserId,
        sessionId,
        1
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info, parts: [part] }],
        nextCursor: null,
        omittedItemCount: 0,
      });
    });

    it('returns invalid_data when selected message hydration encounters an ambiguous historical part key', async () => {
      const sessionId = 'ses_sdk_page_ambiguous_part_0001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/child/prt_1',
          'part',
          JSON.stringify({ id: 'prt_1', messageID: 'msg_parent/child', type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data when persisted part storage and body part identities disagree', async () => {
      const sessionId = 'ses_sdk_page_part_id_mismatch_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/prt_storage',
          'part',
          JSON.stringify({
            id: 'prt_other',
            sessionID: sessionId,
            messageID: info.id,
            type: 'text',
            text: 'contradictory identity',
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data when persisted part storage and body message identities disagree', async () => {
      const sessionId = 'ses_sdk_page_part_msg_mismatch_01';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/prt_storage',
          'part',
          JSON.stringify({
            id: 'prt_storage',
            sessionID: sessionId,
            messageID: 'msg_other',
            type: 'text',
            text: 'contradictory identity',
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('serves a stored native display part instead of failing the page as invalid_data', async () => {
      const sessionId = 'ses_sdk_page_native_part_0000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_native',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      // Persistence stores a part under `id` + `messageID` only, and the native
      // v2 display projection keeps its own id family: the message id plus the
      // display suffix. Neither family may turn the whole page into invalid_data.
      const part = {
        id: 'msg_native_000001',
        messageID: info.id,
        type: 'text',
        text: 'native display',
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          `part/${info.id}/${part.id}`,
          'part',
          JSON.stringify(part)
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info, parts: [part] }],
        nextCursor: null,
        omittedItemCount: 0,
      });
    });

    it('counts a native display part when later-shell rows are counted instead of hydrated', async () => {
      const sessionId = 'ses_sdk_page_native_count_000001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const older = message('msg_100_older_parts', 100);
      const newest = message('msg_200_newest_parts', 200);
      // Enough part bytes on the newest message to exhaust the aggregate budget, so the older
      // message's parts are only counted (the `partHydrationStopped` branch) and never hydrated.
      const newestParts = [
        'prt_200_first',
        'prt_300_second',
        'prt_400_third',
        'prt_500_fourth',
        'prt_600_fifth',
        'prt_700_sixth',
      ].map(id => ({
        id,
        sessionID: sessionId,
        messageID: newest.id,
        type: 'text' as const,
        text: 'x'.repeat(1536 * 1024),
      }));
      const olderPart = {
        id: 'msg_100_older_parts_000001',
        messageID: older.id,
        type: 'text' as const,
        text: 'native display child of the counted shell',
      };
      await stub.ingest(
        [
          { type: 'message', data: older },
          { type: 'part' as const, data: olderPart },
          { type: 'message', data: newest },
          ...newestParts.map(data => ({ type: 'part' as const, data })),
        ],
        kiloUserId,
        sessionId,
        1
      );

      const page = await stub.readKiloSdkMessages({ limit: 2 });
      expect(page.messages.map(entry => entry.info.id)).toEqual([older.id, newest.id]);
      expect(page.messages[0].parts).toEqual([]);
      expect(page.messages[1].parts.map(part => part.id)).toEqual([
        'prt_200_first',
        'prt_300_second',
        'prt_400_third',
        'prt_500_fourth',
        'prt_600_fifth',
      ]);
      expect(page.omittedItemCount).toBe(2);
      expect(page.nextCursor).toBeNull();
    });

    it('returns invalid_data for a native display part id that names another message', async () => {
      const sessionId = 'ses_sdk_page_native_foreign_0001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_native',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      // The stored item id puts the part under this message, but the native display id names
      // another one. The client contract rejects that pair, so the DO must not serve it.
      const part = {
        id: 'msg_other_000001',
        messageID: info.id,
        type: 'text',
        text: 'native display naming another message',
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          `part/${info.id}/${part.id}`,
          'part',
          JSON.stringify(part)
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data for a persisted slash-bearing part body identity', async () => {
      const sessionId = 'ses_sdk_page_part_slash_body_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/prt_storage',
          'part',
          JSON.stringify({
            id: 'prt_storage/child',
            sessionID: sessionId,
            messageID: info.id,
            type: 'text',
            text: 'historical identity',
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns invalid_data for a selected historical NUL-bearing part storage key', async () => {
      const sessionId = 'ses_sdk_page_part_nul_key_000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/prt_storage\u0000child',
          'part',
          JSON.stringify({
            id: 'prt_storage\u0000child',
            sessionID: sessionId,
            messageID: info.id,
            type: 'text',
            text: 'historical identity',
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('ignores a dangling historical NUL-bearing part storage key outside the selected message prefix', async () => {
      const sessionId = 'ses_sdk_page_part_nul_dangling_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent\u0000shadow/prt_1',
          'part',
          JSON.stringify({ id: 'prt_1', messageID: info.id, type: 'text' })
        );
      });

      const expected = {
        messages: [{ info, parts: [] }],
        nextCursor: null,
        omittedItemCount: 0,
      };
      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual(expected);
      await expect(stub.readKiloSdkMessages({})).resolves.toEqual(expected);
    });

    it('returns invalid_data for a selected historical NUL-bearing part body identity', async () => {
      const sessionId = 'ses_sdk_page_part_nul_body_00001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_parent',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1);
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'msg_parent/prt_storage',
          'part',
          JSON.stringify({
            id: 'prt_storage\u0000child',
            sessionID: sessionId,
            messageID: info.id,
            type: 'text',
            text: 'historical identity',
          })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('skips an intrinsically oversized part without blocking its bounded message page', async () => {
      const sessionId = 'ses_sdk_page_skip_large_part_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_100_readable',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oversizedPart = {
        id: 'prt_200_oversized',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'x'.repeat(1024),
      };
      const readablePart = {
        id: 'prt_100_readable',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'retained',
      };
      const oversizedKey = `items/${sessionId}/oversized-part`;
      await env.SESSION_INGEST_R2.put(oversizedKey, JSON.stringify(oversizedPart));
      await stub.ingest(
        [
          { type: 'message', data: info },
          { type: 'part', data: readablePart },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await stub.ingest([{ type: 'part', data: oversizedPart }], kiloUserId, sessionId, 1, 1000, {
        [`part/${info.id}/${oversizedPart.id}`]: oversizedKey,
      });

      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info, parts: [readablePart] }],
        nextCursor: null,
        omittedItemCount: 1,
      });
      await expect(stub.readKiloSdkMessages({ limit: 0 })).resolves.toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
        phase: 'page_parts',
      });
    });

    it('returns invalid_data for a malformed R2-backed selected part', async () => {
      const sessionId = 'ses_sdk_page_invalid_r2_part_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_100_invalid_part',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const part = {
        id: 'prt_100_invalid_json',
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'not-used',
      };
      const key = `items/${sessionId}/invalid-json-part`;
      await env.SESSION_INGEST_R2.put(key, 'not-json');
      await stub.ingest(
        [
          { type: 'message', data: info },
          { type: 'part', data: part },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { [`part/${info.id}/${part.id}`]: key }
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('counts remaining parts for an astral Unicode identity after aggregate hydration stops', async () => {
      const sessionId = 'ses_sdk_page_part_budget_00001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_😀',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const parts = [
        'prt_100_first',
        'prt_200_second',
        'prt_300_third',
        'prt_400_fourth',
        'prt_500_fifth',
        'prt_600_sixth',
      ].map(id => ({
        id,
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'x'.repeat(1536 * 1024),
      }));
      await stub.ingest(
        [{ type: 'message', data: info }, ...parts.map(data => ({ type: 'part' as const, data }))],
        kiloUserId,
        sessionId,
        1
      );

      const page = await stub.readKiloSdkMessages({ limit: 1 });
      expect(page.messages).toHaveLength(1);
      expect(page.messages[0].info).toEqual(info);
      expect(page.messages[0].parts.map(part => part.id)).toEqual([
        'prt_100_first',
        'prt_200_second',
        'prt_300_third',
        'prt_400_fourth',
        'prt_500_fifth',
      ]);
      expect(page.omittedItemCount).toBe(1);
      expect(page.nextCursor).toBeNull();
      await expect(stub.readKiloSdkMessages({ limit: 0 })).resolves.toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
        phase: 'page_parts',
      });
    });

    it('keeps selected message shells after aggregate part hydration stops', async () => {
      const sessionId = 'ses_sdk_page_multi_part_budget_001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const older = message('msg_100_older_parts', 100);
      const newest = message('msg_200_newest_parts', 200);
      const newestParts = [
        'prt_200_first',
        'prt_300_second',
        'prt_400_third',
        'prt_500_fourth',
        'prt_600_fifth',
        'prt_700_sixth',
      ].map(id => ({
        id,
        sessionID: sessionId,
        messageID: newest.id,
        type: 'text' as const,
        text: 'x'.repeat(1536 * 1024),
      }));
      const olderParts = ['prt_100_older_first', 'prt_110_older_second'].map(id => ({
        id,
        sessionID: sessionId,
        messageID: older.id,
        type: 'text' as const,
        text: 'older omitted sibling',
      }));
      await stub.ingest(
        [
          { type: 'message', data: older },
          ...olderParts.map(data => ({ type: 'part' as const, data })),
          { type: 'message', data: newest },
          ...newestParts.map(data => ({ type: 'part' as const, data })),
        ],
        kiloUserId,
        sessionId,
        1
      );

      const page = await stub.readKiloSdkMessages({ limit: 2 });
      expect(page.messages.map(message => message.info.id)).toEqual([older.id, newest.id]);
      expect(page.messages[0].parts).toEqual([]);
      expect(page.messages[1].parts.map(part => part.id)).toEqual([
        'prt_200_first',
        'prt_300_second',
        'prt_400_third',
        'prt_500_fourth',
        'prt_600_fifth',
      ]);
      expect(page.omittedItemCount).toBe(3);
      expect(page.nextCursor).toBeNull();
    });

    it('returns invalid_data when aggregate-stop remaining-part counting encounters a malformed direct historical part key', async () => {
      const sessionId = 'ses_sdk_page_stop_malformed_0001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_100_parts',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const parts = [
        'prt_100_first',
        'prt_200_second',
        'prt_300_third',
        'prt_400_fourth',
        'prt_500_fifth',
        'prt_600_sixth',
      ].map(id => ({
        id,
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'x'.repeat(1536 * 1024),
      }));
      await stub.ingest(
        [{ type: 'message', data: info }, ...parts.map(data => ({ type: 'part' as const, data }))],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          `${info.id}/not-a-part-id`,
          'part',
          JSON.stringify({ id: 'not-a-part-id', messageID: info.id, type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('does not count a case-distinct sibling part after aggregate hydration stops', async () => {
      const sessionId = 'ses_sdk_page_stop_case_00000001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_100_parts',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const parts = [
        'prt_100_first',
        'prt_200_second',
        'prt_300_third',
        'prt_400_fourth',
        'prt_500_fifth',
        'prt_600_sixth',
      ].map(id => ({
        id,
        sessionID: sessionId,
        messageID: info.id,
        type: 'text' as const,
        text: 'x'.repeat(1536 * 1024),
      }));
      await stub.ingest(
        [{ type: 'message', data: info }, ...parts.map(data => ({ type: 'part' as const, data }))],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          'MSG_100_parts/prt_historical',
          'part',
          JSON.stringify({ id: 'prt_historical', messageID: 'MSG_100_parts', type: 'text' })
        );
      });

      const page = await stub.readKiloSdkMessages({ limit: 1 });
      expect(page.messages).toHaveLength(1);
      expect(page.messages[0].info).toEqual(info);
      expect(page.messages[0].parts.map(part => part.id)).toEqual([
        'prt_100_first',
        'prt_200_second',
        'prt_300_third',
        'prt_400_fourth',
        'prt_500_fifth',
      ]);
      expect(page.omittedItemCount).toBe(1);
      expect(page.nextCursor).toBeNull();
    });

    it('returns invalid_data when later-shell part counting encounters a malformed direct historical part key', async () => {
      const sessionId = 'ses_sdk_page_shell_malformed_001';
      const stub = getStub(kiloUserId, sessionId);
      const message = (id: string, created: number) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      });
      const older = message('msg_100_older_parts', 100);
      const newest = message('msg_200_newest_parts', 200);
      const newestParts = [
        'prt_200_first',
        'prt_300_second',
        'prt_400_third',
        'prt_500_fourth',
        'prt_600_fifth',
        'prt_700_sixth',
      ].map(id => ({
        id,
        sessionID: sessionId,
        messageID: newest.id,
        type: 'text' as const,
        text: 'x'.repeat(1536 * 1024),
      }));
      await stub.ingest(
        [
          { type: 'message', data: older },
          { type: 'message', data: newest },
          ...newestParts.map(data => ({ type: 'part' as const, data })),
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data) VALUES (?, ?, ?)',
          `${older.id}/not-a-part-id`,
          'part',
          JSON.stringify({ id: 'not-a-part-id', messageID: older.id, type: 'text' })
        );
      });

      await expect(stub.readKiloSdkMessages({ limit: 2 })).resolves.toEqual({
        kind: 'invalid_data',
      });
    });

    it('returns a short resumable page when aggregate message-info bytes leave the next candidate unreachable', async () => {
      const sessionId = 'ses_sdk_page_info_budget_00001';
      const stub = getStub(kiloUserId, sessionId);
      const infos = ['msg_100_oldest', 'msg_200_deferred', 'msg_300_selected'].map((id, index) => ({
        id,
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: index },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
        system: 'x'.repeat(4 * 1024 * 1024),
      }));
      const references: Record<string, string> = {};
      for (const info of infos) {
        const key = `items/${sessionId}/${info.id}`;
        references[`message/${info.id}`] = key;
        await env.SESSION_INGEST_R2.put(key, JSON.stringify(info));
      }
      await stub.ingest(
        infos.map(data => ({ type: 'message' as const, data })),
        kiloUserId,
        sessionId,
        1,
        1000,
        references
      );

      const latest = await stub.readKiloSdkMessages({ limit: 2 });
      expect(latest.messages.map(message => message.info.id)).toEqual(['msg_300_selected']);
      expect(latest.omittedItemCount).toBe(0);
      expect(latest.nextCursor).toBeTruthy();
      if (!latest.nextCursor)
        throw new Error('Expected an ordinary cursor for the remaining pages');
      expect(decodeKiloSdkMessagesCursor(latest.nextCursor)).toEqual({
        id: 'msg_300_selected',
        time: 2,
      });

      const earlier = await stub.readKiloSdkMessages({ limit: 1, before: latest.nextCursor });
      expect(earlier.messages.map(message => message.info.id)).toEqual(['msg_200_deferred']);
      expect(earlier.nextCursor).toBeTruthy();
      if (!earlier.nextCursor) throw new Error('Expected an ordinary cursor for the final page');
      expect(decodeKiloSdkMessagesCursor(earlier.nextCursor)).toEqual({
        id: 'msg_200_deferred',
        time: 1,
      });

      const final = await stub.readKiloSdkMessages({ limit: 1, before: earlier.nextCursor });
      expect(final.messages.map(message => message.info.id)).toEqual(['msg_100_oldest']);
      expect(final.nextCursor).toBeNull();
      expect(
        [...latest.messages, ...earlier.messages, ...final.messages].map(message => message.info.id)
      ).toEqual(['msg_300_selected', 'msg_200_deferred', 'msg_100_oldest']);
    });

    it('returns too_large when the first message exceeds the post-overhead aggregate budget', async () => {
      const sessionId = 'ses_sdk_page_first_budget_fail_001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_100_aggregate_budget',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
        system: '',
      };
      const baseByteLength = new TextEncoder().encode(JSON.stringify(info)).byteLength;
      const aggregateOnlyInfo = {
        ...info,
        system: 'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES - baseByteLength),
      };
      const aggregateOnlyData = JSON.stringify(aggregateOnlyInfo);
      expect(new TextEncoder().encode(aggregateOnlyData).byteLength).toBe(
        MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES
      );
      const key = `items/${sessionId}/first-candidate-aggregate-budget-message`;
      await env.SESSION_INGEST_R2.put(key, aggregateOnlyData);
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1, 1000, {
        [`message/${info.id}`]: key,
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
        phase: 'message_scan',
      });
    });

    it('returns an omitted-only terminal bounded page with an explicit omission count', async () => {
      const sessionId = 'ses_sdk_page_only_oversized_0001';
      const stub = getStub(kiloUserId, sessionId);
      const info = {
        id: 'msg_100_oversized',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 100 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const key = `items/${sessionId}/only-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        key,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      await stub.ingest([{ type: 'message', data: info }], kiloUserId, sessionId, 1, 1000, {
        [`message/${info.id}`]: key,
      });

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: 1,
      });
    });

    it('continues scanning older batches internally until it finds a readable message', async () => {
      const sessionId = 'ses_sdk_page_scan_older_batch_001';
      const stub = getStub(kiloUserId, sessionId);
      const oversizedInfos = Array.from(
        { length: KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP / 2 + 1 },
        (_, index) => ({
          id: `msg_oversized_${String(index).padStart(3, '0')}`,
          sessionID: sessionId,
          role: 'user' as const,
          time: { created: index + 1 },
          agent: 'build',
          model: { providerID: 'provider', modelID: 'model' },
        })
      );
      const readableInfo = {
        id: 'msg_000_readable',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 0 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const references: Record<string, string> = {};
      const oversizedKey = `items/${sessionId}/shared-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      for (const info of oversizedInfos) {
        references[`message/${info.id}`] = oversizedKey;
      }
      await stub.ingest(
        [readableInfo, ...oversizedInfos].map(data => ({ type: 'message' as const, data })),
        kiloUserId,
        sessionId,
        1,
        1000,
        references
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [{ info: readableInfo, parts: [] }],
        nextCursor: null,
        omittedItemCount: oversizedInfos.length,
      });
    });

    it('returns a terminal empty page when an omitted-only run ends exactly at bounded scan work', async () => {
      const sessionId = 'ses_sdk_page_scan_exact_cap_0001';
      const stub = getStub(kiloUserId, sessionId);
      const infos = Array.from(
        { length: KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP },
        (_, index) => ({
          id: `msg_oversized_${String(index).padStart(3, '0')}`,
          sessionID: sessionId,
          role: 'user' as const,
          time: { created: index },
          agent: 'build',
          model: { providerID: 'provider', modelID: 'model' },
        })
      );
      const references: Record<string, string> = {};
      const oversizedKey = `items/${sessionId}/shared-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      for (const info of infos) {
        references[`message/${info.id}`] = oversizedKey;
      }
      await stub.ingest(
        infos.map(data => ({ type: 'message' as const, data })),
        kiloUserId,
        sessionId,
        1,
        1000,
        references
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        messages: [],
        nextCursor: null,
        omittedItemCount: KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP,
      });
    });

    it('returns too_large when skipped rows prevent a native cursor from advancing', async () => {
      const sessionId = 'ses_sdk_page_scan_suffix_cap_0001';
      const stub = getStub(kiloUserId, sessionId);
      const newestReadableInfo = {
        id: 'msg_z_readable',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oldestReadableInfo = {
        id: 'msg_000_readable',
        sessionID: sessionId,
        role: 'user' as const,
        time: { created: 0 },
        agent: 'build',
        model: { providerID: 'provider', modelID: 'model' },
      };
      const oversizedInfos = Array.from(
        { length: KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP - 1 },
        (_, index) => ({
          id: `msg_oversized_${String(index).padStart(3, '0')}`,
          sessionID: sessionId,
          role: 'user' as const,
          time: { created: index + 1 },
          agent: 'build',
          model: { providerID: 'provider', modelID: 'model' },
        })
      );
      const references: Record<string, string> = {};
      const oversizedKey = `items/${sessionId}/shared-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      for (const info of oversizedInfos) {
        references[`message/${info.id}`] = oversizedKey;
      }
      await stub.ingest(
        [oldestReadableInfo, ...oversizedInfos, newestReadableInfo].map(data => ({
          type: 'message' as const,
          data,
        })),
        kiloUserId,
        sessionId,
        1,
        1000,
        references
      );

      await expect(stub.readKiloSdkMessages({ limit: 2 })).resolves.toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
        phase: 'message_scan',
      });
    });

    it('returns too_large when an omitted-only run exceeds bounded scan work', async () => {
      const sessionId = 'ses_sdk_page_scan_cap_00000001';
      const stub = getStub(kiloUserId, sessionId);
      const infos = Array.from(
        { length: KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP + 1 },
        (_, index) => ({
          id: `msg_oversized_${String(index).padStart(3, '0')}`,
          sessionID: sessionId,
          role: 'user' as const,
          time: { created: index },
          agent: 'build',
          model: { providerID: 'provider', modelID: 'model' },
        })
      );
      const references: Record<string, string> = {};
      const oversizedKey = `items/${sessionId}/shared-oversized-message`;
      await env.SESSION_INGEST_R2.put(
        oversizedKey,
        'x'.repeat(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1)
      );
      for (const info of infos) {
        references[`message/${info.id}`] = oversizedKey;
      }
      await stub.ingest(
        infos.map(data => ({ type: 'message' as const, data })),
        kiloUserId,
        sessionId,
        1,
        1000,
        references
      );

      await expect(stub.readKiloSdkMessages({ limit: 1 })).resolves.toEqual({
        kind: 'too_large',
        maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
        phase: 'message_scan',
      });
    });
  });

  describe('upsert behavior', () => {
    it('updates existing item on duplicate item_id', async () => {
      const sessionId = 'ses_upsert_dedup_0000000004';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [{ type: 'session', data: { title: 'Original Title' } }],
        kiloUserId,
        sessionId,
        1
      );

      await stub.ingest(
        [{ type: 'session', data: { title: 'Updated Title' } }],
        kiloUserId,
        sessionId,
        1
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Updated Title' });
    });
  });

  describe('metadata extraction', () => {
    it('returns title change', async () => {
      const sessionId = 'ses_meta_title_00000000005';
      const stub = getStub(kiloUserId, sessionId);

      const result = await stub.ingest(
        [{ type: 'session', data: { title: 'My Title' } }],
        kiloUserId,
        sessionId,
        1
      );

      const titleChange = result.changes.find(c => c.name === 'title');
      expect(titleChange).toBeDefined();
      expect(titleChange!.value).toBe('My Title');
    });

    it('returns platform and orgId from kilo_meta', async () => {
      const sessionId = 'ses_meta_platform_000000006';
      const stub = getStub(kiloUserId, sessionId);

      const result = await stub.ingest(
        [
          {
            type: 'kilo_meta',
            data: { platform: 'vscode', orgId: '11111111-1111-1111-1111-111111111111' },
          },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.changes.find(c => c.name === 'platform')?.value).toBe('vscode');
      expect(result.changes.find(c => c.name === 'orgId')?.value).toBe(
        '11111111-1111-1111-1111-111111111111'
      );
    });
  });

  describe('live summary state', () => {
    it('derives the list step target from the CLI filePath key', async () => {
      const suffix = crypto.randomUUID().replaceAll('-', '');
      const liveUserId = `usr_live_list_${suffix}`;
      const sessionId = `ses_${suffix.slice(0, 26)}`;
      const stub = getStub(liveUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session_open', data: {} },
          { type: 'message', data: { id: 'msg_list_1', role: 'assistant', content: '' } },
          {
            type: 'part',
            data: {
              id: 'p_list_1',
              messageID: 'msg_list_1',
              type: 'tool',
              tool: 'list',
              state: { status: 'running', input: { filePath: '/repo/src/index.ts' } },
            },
          },
        ],
        liveUserId,
        sessionId,
        1
      );

      await runInDurableObject(stub, async (_instance, state) => {
        const [row] = [
          ...state.storage.sql.exec<{ value: string }>(
            'SELECT value FROM ingest_meta WHERE key = ?',
            'liveSummaryState'
          ),
        ];
        expect(JSON.parse(row.value).step).toEqual({ verb: 'searching', target: 'index.ts' });
      });
    });
  });

  describe('attention signals', () => {
    /** A completed signal requires a previously stored status, so tests start sessions as busy. */
    async function ingestBusyStatus(stub: ReturnType<typeof getStub>, sessionId: string) {
      await stub.ingest(
        [{ type: 'session_status', data: { status: 'busy' } }],
        kiloUserId,
        sessionId,
        1
      );
    }

    it('emits a completed signal with a text excerpt when the status transitions to idle', async () => {
      const sessionId = 'ses_attention_completed_0001';
      const stub = getStub(kiloUserId, sessionId);
      await ingestBusyStatus(stub, sessionId);

      const result = await stub.ingest(
        [
          {
            type: 'part',
            data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'Hello ' },
          },
          { type: 'part', data: { id: 'part_2', messageID: 'msg_1', type: 'text', text: 'world' } },
          {
            type: 'message',
            data: { id: 'msg_1', role: 'assistant', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([
        { signalId: 'msg_1', kind: 'completed', messageExcerpt: 'Hello world' },
      ]);
    });

    it('finds an excerpt from parts ingested in an earlier call', async () => {
      const sessionId = 'ses_attention_completed_0002';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'part', data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'Done!' } },
          { type: 'session_status', data: { status: 'busy' } },
        ],
        kiloUserId,
        sessionId,
        1
      );
      const result = await stub.ingest(
        [
          {
            type: 'message',
            data: { id: 'msg_1', role: 'assistant', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([
        { signalId: 'msg_1', kind: 'completed', messageExcerpt: 'Done!' },
      ]);
    });

    it('truncates a long excerpt to a push-sized snippet', async () => {
      const sessionId = 'ses_attention_truncated_0001';
      const stub = getStub(kiloUserId, sessionId);
      await ingestBusyStatus(stub, sessionId);

      const longText = `First line.\n\n${'x'.repeat(200)}`;
      const result = await stub.ingest(
        [
          {
            type: 'part',
            data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: longText },
          },
          {
            type: 'message',
            data: { id: 'msg_1', role: 'assistant', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const excerpt = result.attentionSignals[0]?.messageExcerpt;
      expect(excerpt).toHaveLength(100);
      expect(excerpt).toMatch(/^First line\. x+\.\.\.$/);
    });

    it('reads a bounded number of part rows for a turn with many parts', async () => {
      const partCount = 3000;

      async function seedTurn(sessionId: string, completed: boolean, partText: string) {
        const stub = getStub(kiloUserId, sessionId);
        await ingestBusyStatus(stub, sessionId);
        await stub.ingest(
          [
            {
              type: 'message',
              data: {
                id: 'msg_many',
                role: 'assistant',
                time: completed ? { created: 1, completed: 2 } : { created: 1 },
              },
            },
          ],
          kiloUserId,
          sessionId,
          1
        );
        await runInDurableObject(stub, async (_instance, state) => {
          for (let index = 0; index < partCount; index += 1) {
            const partId = `prt_${String(index).padStart(5, '0')}`;
            state.storage.sql.exec(
              'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
              `part/msg_many/${partId}`,
              'part',
              JSON.stringify({
                id: partId,
                messageID: 'msg_many',
                type: 'text',
                text: partText,
              }),
              1000 + index
            );
          }
        });
      }

      async function idleIngest(sessionId: string) {
        return runInDurableObject(getStub(kiloUserId, sessionId), async (instance, state) => {
          const sqlStorage: SqlStorage = Object.getPrototypeOf(state.storage.sql);
          const exec = sqlStorage.exec;
          // The excerpt derivation parses each part body it takes from the database, so counting
          // those parses measures the part bodies the read consumes.
          const jsonParse = JSON.parse;
          const cursors: Array<{ rowsRead: number }> = [];
          let parsedParts = 0;
          sqlStorage.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
            const cursor = exec.apply(this, args);
            cursors.push(cursor);
            return cursor;
          };
          JSON.parse = ((text: string, ...rest: unknown[]) => {
            if (typeof text === 'string' && text.includes('"messageID":"msg_many"'))
              parsedParts += 1;
            return (jsonParse as (value: string, ...args: unknown[]) => unknown)(text, ...rest);
          }) as typeof JSON.parse;
          try {
            const result = await instance.ingest(
              [{ type: 'session_status', data: { status: 'idle' } }],
              kiloUserId,
              sessionId,
              1
            );
            return {
              rowsRead: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
              parsedParts,
              attentionSignals: result.accepted ? result.attentionSignals : [],
            };
          } finally {
            sqlStorage.exec = exec;
            JSON.parse = jsonParse;
          }
        });
      }

      // One-character parts never fill the excerpt on their own, so the source-row limit decides
      // how many of them the read consumes.
      const cappedSessionId = 'ses_attention_many_parts_capped';
      const unfinishedSessionId = 'ses_attention_many_parts_unfinished';
      // Long parts fill the excerpt after a few rows, so the read stops before the row limit.
      const settledSessionId = 'ses_attention_many_parts_settled';
      await seedTurn(cappedSessionId, true, 'x');
      const capped = await idleIngest(cappedSessionId);
      await seedTurn(unfinishedSessionId, false, 'x');
      const unfinished = await idleIngest(unfinishedSessionId);
      await seedTurn(settledSessionId, true, 'Response text. ');
      const settled = await idleIngest(settledSessionId);

      expect(capped.attentionSignals).toEqual([
        {
          signalId: 'msg_many',
          kind: 'completed',
          messageExcerpt: 'x'.repeat(BRIEFING_MAX_EXCERPT_SOURCE_ROWS),
        },
      ]);
      // A session without a finished turn builds no excerpt, so the completed session's parsed
      // part bodies are the excerpt read itself, once per part body it takes from the database.
      expect(unfinished.attentionSignals).toEqual([]);
      expect(unfinished.parsedParts).toBe(0);
      expect(capped.parsedParts).toBe(BRIEFING_MAX_EXCERPT_SOURCE_ROWS);
      // The excerpt read stays within one ordered range pass over the stored parts.
      expect(capped.rowsRead - unfinished.rowsRead).toBeLessThan(10_000);
      expect(settled.attentionSignals).toEqual([
        {
          signalId: 'msg_many',
          kind: 'completed',
          messageExcerpt: `${'Response text. '.repeat(6)}Respons...`,
        },
      ]);
      expect(settled.parsedParts).toBe(7);
    });

    it('keeps the excerpt of a turn whose text follows many non-text parts', async () => {
      const sessionId = 'ses_attention_after_tools_0001';
      const stub = getStub(kiloUserId, sessionId);
      await ingestBusyStatus(stub, sessionId);

      const toolParts = Array.from({ length: 60 }, (_, index) => ({
        type: 'part' as const,
        data: {
          id: `tool_${String(index).padStart(3, '0')}`,
          messageID: 'msg_tools',
          type: 'tool',
          tool: 'bash',
          state: { status: 'completed', output: 'Command output. '.repeat(10) },
        },
      }));
      const result = await stub.ingest(
        [
          ...toolParts,
          {
            type: 'part',
            data: { id: 'text_final', messageID: 'msg_tools', type: 'text', text: 'Final answer.' },
          },
          {
            type: 'message',
            data: { id: 'msg_tools', role: 'assistant', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([
        { signalId: 'msg_tools', kind: 'completed', messageExcerpt: 'Final answer.' },
      ]);
    });

    it('keeps the snippet of a single large inline text part', async () => {
      const sessionId = 'ses_attention_large_part_000001';
      const stub = getStub(kiloUserId, sessionId);
      await ingestBusyStatus(stub, sessionId);

      const result = await stub.ingest(
        [
          {
            type: 'part',
            data: {
              id: 'long_text',
              messageID: 'msg_large',
              type: 'text',
              text: `${'z'.repeat(20_000)} tail`,
            },
          },
          {
            type: 'message',
            data: { id: 'msg_large', role: 'assistant', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([
        { signalId: 'msg_large', kind: 'completed', messageExcerpt: `${'z'.repeat(97)}...` },
      ]);
    });

    it('does not emit a completed signal when the assistant message has not finished', async () => {
      const sessionId = 'ses_attention_incomplete_001';
      const stub = getStub(kiloUserId, sessionId);
      await ingestBusyStatus(stub, sessionId);

      const result = await stub.ingest(
        [
          { type: 'message', data: { id: 'msg_1', role: 'assistant', time: { created: 1 } } },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([]);
    });

    it('does not emit a completed signal when only a user message has completed', async () => {
      const sessionId = 'ses_attention_user_msg_0001';
      const stub = getStub(kiloUserId, sessionId);
      await ingestBusyStatus(stub, sessionId);

      const result = await stub.ingest(
        [
          {
            type: 'message',
            data: { id: 'msg_1', role: 'user', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([]);
    });

    it("does not emit a completed signal on the session's first reported status", async () => {
      const sessionId = 'ses_attention_first_status_1';
      const stub = getStub(kiloUserId, sessionId);

      // A full-history backfill of an already-idle session must not push about an old turn.
      const result = await stub.ingest(
        [
          { type: 'part', data: { id: 'part_1', messageID: 'msg_1', type: 'text', text: 'Old' } },
          {
            type: 'message',
            data: { id: 'msg_1', role: 'assistant', time: { created: 1, completed: 2 } },
          },
          { type: 'session_status', data: { status: 'idle' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([]);
    });

    it('emits a needs-input signal when status becomes question', async () => {
      const sessionId = 'ses_attention_question_0001';
      const stub = getStub(kiloUserId, sessionId);

      const result = await stub.ingest(
        [{ type: 'session_status', data: { status: 'question' } }],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toHaveLength(1);
      expect(result.attentionSignals[0]).toMatchObject({ kind: 'needs_input' });
    });

    it('emits a needs-input signal when status becomes permission', async () => {
      const sessionId = 'ses_attention_permission_001';
      const stub = getStub(kiloUserId, sessionId);

      const result = await stub.ingest(
        [{ type: 'session_status', data: { status: 'permission' } }],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toHaveLength(1);
      expect(result.attentionSignals[0]).toMatchObject({ kind: 'needs_input' });
    });

    it('does not emit a completed signal when the session has no messages at all', async () => {
      const sessionId = 'ses_attention_idle_0000001';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [{ type: 'session_status', data: { status: 'busy' } }],
        kiloUserId,
        sessionId,
        1
      );
      const result = await stub.ingest(
        [{ type: 'session_status', data: { status: 'idle' } }],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([]);
    });

    it('does not re-emit a needs-input signal when the status is unchanged', async () => {
      const sessionId = 'ses_attention_repeat_000001';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [{ type: 'session_status', data: { status: 'question' } }],
        kiloUserId,
        sessionId,
        1
      );
      const result = await stub.ingest(
        [{ type: 'session_status', data: { status: 'question' } }],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.attentionSignals).toEqual([]);
    });
  });

  describe('export produces valid JSON', () => {
    it('returns valid JSON from getAllStream even with no items', async () => {
      const sessionId = 'ses_export_empty_0000000007';
      const stub = getStub(kiloUserId, sessionId);

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot).toHaveProperty('info');
      expect(snapshot).toHaveProperty('messages');
      expect(Array.isArray(snapshot.messages)).toBe(true);
    });

    it('produces valid JSON with many items', async () => {
      const sessionId = 'ses_export_many_00000000008';
      const stub = getStub(kiloUserId, sessionId);

      const items: Array<{ type: string; data: Record<string, unknown> }> = [
        { type: 'session', data: { title: 'Large Session' } },
      ];

      for (let i = 0; i < 50; i++) {
        items.push({
          type: 'message',
          data: { id: `msg_${i}`, role: i % 2 === 0 ? 'user' : 'assistant', content: `msg ${i}` },
        });
        items.push({
          type: 'part',
          data: {
            id: `part_${i}`,
            messageID: `msg_${i}`,
            type: 'text',
            content: `part content ${i}`,
          },
        });
      }

      await stub.ingest(items as never, kiloUserId, sessionId, 1);

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.messages).toHaveLength(50);
      for (let i = 0; i < 50; i++) {
        expect(snapshot.messages[i].info.id).toBe(`msg_${i}`);
        expect(snapshot.messages[i].parts).toHaveLength(1);
      }
    });

    it('exports parts only for their case-distinct message identity', async () => {
      const sessionId = 'ses_export_case_parts_00000001';
      const stub = getStub(kiloUserId, sessionId);
      await stub.ingest(
        [
          { type: 'message', data: { id: 'msg_parent' } },
          { type: 'message', data: { id: 'msg_Parent' } },
          { type: 'part', data: { id: 'prt_lower', messageID: 'msg_parent' } },
          { type: 'part', data: { id: 'prt_upper', messageID: 'msg_Parent' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.messages).toEqual([
        { info: { id: 'msg_parent' }, parts: [{ id: 'prt_lower', messageID: 'msg_parent' }] },
        { info: { id: 'msg_Parent' }, parts: [{ id: 'prt_upper', messageID: 'msg_Parent' }] },
      ]);
    });
  });

  describe('clear', () => {
    it('clears all data from the DO', async () => {
      const sessionId = 'ses_clear_test_00000000009';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'To Be Cleared' } },
          { type: 'message', data: { id: 'msg_1', role: 'user', content: 'bye' } },
        ],
        kiloUserId,
        sessionId,
        1
      );

      await stub.clear();

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({});
      expect(snapshot.messages).toEqual([]);
    });
  });

  describe('deleted flag', () => {
    it('clear() then ingest() returns empty changes', async () => {
      const sessionId = 'ses_deleted_ingest_0000010';
      const stub = getStub(kiloUserId, sessionId);

      // Ingest, then clear (sets deleted flag)
      await stub.ingest(
        [{ type: 'session', data: { title: 'Before Delete' } }],
        kiloUserId,
        sessionId,
        1
      );
      await stub.clear();

      // Ingest after clear should be a no-op due to deleted flag
      const result = await stub.ingest(
        [{ type: 'session', data: { title: 'After Delete' } }],
        kiloUserId,
        sessionId,
        1
      );

      expect(result.changes).toEqual([]);
    });

    it('clear() then getAllStream() returns empty snapshot', async () => {
      const sessionId = 'ses_deleted_stream_000011';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'Will Be Deleted' } },
          { type: 'message', data: { id: 'msg_1', role: 'user', content: 'hi' } },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await stub.clear();

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({});
      expect(snapshot.messages).toEqual([]);
    });
  });

  describe('R2-backed items', () => {
    it('exports R2-backed message with resolved data', async () => {
      const sessionId = 'ses_r2_backed_msg_0000014';
      const stub = getStub(kiloUserId, sessionId);

      // Pre-store item data in R2
      const itemData = JSON.stringify({ id: 'msg_r2', role: 'user', content: 'stored in R2' });
      const r2Key = `items/${kiloUserId}/${sessionId}/message/msg_r2/1000`;
      await env.SESSION_INGEST_R2.put(r2Key, itemData);

      // Ingest with R2 reference — DO stores '{}' locally, points to R2
      await stub.ingest(
        [
          { type: 'session', data: { title: 'R2 Test' } },
          { type: 'message', data: { id: 'msg_r2', role: 'user', content: 'stored in R2' } },
        ],
        kiloUserId,
        sessionId,
        1,
        1000,
        { 'message/msg_r2': r2Key }
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'R2 Test' });
      expect(snapshot.messages).toHaveLength(1);
      expect(snapshot.messages[0].info.id).toBe('msg_r2');
      expect(snapshot.messages[0].info.content).toBe('stored in R2');
    });

    it('exports R2-backed session info with resolved data', async () => {
      const sessionId = 'ses_r2_backed_ses_0000015';
      const stub = getStub(kiloUserId, sessionId);

      const itemData = JSON.stringify({ title: 'Big Session Info' });
      const r2Key = `items/${kiloUserId}/${sessionId}/session/2000`;
      await env.SESSION_INGEST_R2.put(r2Key, itemData);

      await stub.ingest(
        [{ type: 'session', data: { title: 'Big Session Info' } }],
        kiloUserId,
        sessionId,
        1,
        2000,
        { session: r2Key }
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Big Session Info' });
    });

    it('exports R2-backed session diffs with resolved data', async () => {
      const sessionId = 'ses_r2_backed_diff_0000016';
      const stub = getStub(kiloUserId, sessionId);
      const diffs = [
        {
          file: 'large.txt',
          patch: 'diff --git a/large.txt b/large.txt\n',
          additions: 1,
          deletions: 0,
          status: 'modified',
        },
      ];
      const itemData = JSON.stringify(diffs);
      const r2Key = `items/${kiloUserId}/${sessionId}/session_diff/3000`;
      await env.SESSION_INGEST_R2.put(r2Key, itemData);

      await stub.ingest(
        [
          { type: 'session', data: { title: 'R2 Diff Test' } },
          { type: 'session_diff', data: diffs },
        ],
        kiloUserId,
        sessionId,
        1,
        3000,
        { session_diff: r2Key }
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'R2 Diff Test' });
      expect(snapshot.sessionDiff).toEqual(diffs);
    });
  });

  describe('session cost aggregate', () => {
    function assistantMessage(id: string, cost: number) {
      return {
        type: 'message' as const,
        data: {
          id,
          role: 'assistant',
          time: { created: 1000 },
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          cost,
        },
      };
    }

    function readStoredTotal(state: DurableObjectState): number {
      const rows = [
        ...state.storage.sql.exec<{ value: string }>(
          "SELECT value FROM ingest_meta WHERE key = 'runningAssistantCostUsd'"
        ),
      ];
      return Number(rows[0]?.value);
    }

    function readRowCosts(state: DurableObjectState) {
      return [
        ...state.storage.sql.exec<{ item_id: string; cost_usd: number | null }>(
          'SELECT item_id, cost_usd FROM ingest_items WHERE item_type = ? ORDER BY item_id',
          'message'
        ),
      ];
    }

    it('stores each message contribution beside its row and keeps the total equal to the rows', async () => {
      const sessionId = 'ses_cost_aggregate_versions_1';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest([assistantMessage('msg_a', 0.25)], kiloUserId, sessionId, 1, 1_000);
      await stub.ingest([assistantMessage('msg_a', 0.5)], kiloUserId, sessionId, 1, 2_000);
      await stub.ingest([assistantMessage('msg_b', 0.125)], kiloUserId, sessionId, 1, 3_000);

      await runInDurableObject(stub, async (_instance, state) => {
        expect(readRowCosts(state)).toEqual([
          { item_id: 'message/msg_a', cost_usd: 0.5 },
          { item_id: 'message/msg_b', cost_usd: 0.125 },
        ]);
        const [recomputed] = [
          ...state.storage.sql.exec<{ total: number | null }>(
            "SELECT SUM(json_extract(item_data, '$.cost')) AS total FROM ingest_items " +
              "WHERE item_type = 'message' AND item_data_r2_key IS NULL"
          ),
        ];
        expect(readStoredTotal(state)).toBeCloseTo(recomputed.total ?? 0, 10);
        expect(readStoredTotal(state)).toBeCloseTo(0.625, 10);
      });

      await stub.clear();
    });

    it('moves the total by the stored contribution, not by the body of the row it replaces', async () => {
      const sessionId = 'ses_cost_aggregate_stored_2';
      const stub = getStub(kiloUserId, sessionId);

      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at, cost_usd) ' +
            'VALUES (?, ?, ?, ?, ?)',
          'message/msg_c',
          'message',
          JSON.stringify(assistantMessage('msg_c', 0.9).data),
          1_000,
          0.1
        );
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('runningAssistantCostUsd', '0.1')"
        );
      });

      await stub.ingest([assistantMessage('msg_c', 0.2)], kiloUserId, sessionId, 1, 2_000);

      await runInDurableObject(stub, async (_instance, state) => {
        expect(readStoredTotal(state)).toBeCloseTo(0.2, 10);
        expect(readRowCosts(state)).toEqual([{ item_id: 'message/msg_c', cost_usd: 0.2 }]);
      });

      await stub.clear();
    });

    it('reads a row stored before the column and keeps the total equal to the rows', async () => {
      const sessionId = 'ses_cost_aggregate_legacy_3';
      const stub = getStub(kiloUserId, sessionId);

      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) VALUES (?, ?, ?, ?)',
          'message/msg_legacy',
          'message',
          JSON.stringify(assistantMessage('msg_legacy', 0.25).data),
          1_000
        );
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('runningAssistantCostUsd', '0.25')"
        );
      });

      await stub.ingest([assistantMessage('msg_legacy', 0.5)], kiloUserId, sessionId, 1, 2_000);

      await runInDurableObject(stub, async (_instance, state) => {
        expect(readStoredTotal(state)).toBeCloseTo(0.5, 10);
        expect(readRowCosts(state)).toEqual([{ item_id: 'message/msg_legacy', cost_usd: 0.5 }]);
      });

      await stub.clear();
    });

    it('seeds a long history from its stored rows in bounded batches with an exact total', async () => {
      const sessionId = 'ses_cost_aggregate_batched_4';
      const stub = getStub(kiloUserId, sessionId);

      // 40 stored message rows: half carry their contribution, half predate the column and
      // need their body; one is R2-offloaded and contributes nothing; one carries a stored
      // contribution that disagrees with its body, which must win.
      await runInDurableObject(stub, async (_instance, state) => {
        await migrateSchema(state.storage);
        for (let index = 0; index < 40; index += 1) {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at, cost_usd) ' +
              'VALUES (?, ?, ?, ?, ?)',
            `message/b${index}`,
            'message',
            JSON.stringify(assistantMessage(`b${index}`, 0.02).data),
            1_000 + index,
            index >= 20 ? 0.01 : null
          );
        }
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key) ' +
            'VALUES (?, ?, ?, ?)',
          'message/offloaded',
          'message',
          '{}',
          'items/offloaded'
        );
        state.storage.sql.exec(
          'INSERT INTO ingest_items (item_id, item_type, item_data, cost_usd) VALUES (?, ?, ?, ?)',
          'message/column_wins',
          'message',
          JSON.stringify(assistantMessage('column_wins', 9).data),
          0.5
        );
      });

      await stub.ingest([assistantMessage('msg_new', 0.05)], kiloUserId, sessionId, 1, 5_000);

      await runInDurableObject(stub, async (_instance, state) => {
        const [expected] = [
          ...state.storage.sql.exec<{ total: number | null }>(
            'SELECT SUM(CASE WHEN cost_usd IS NULL THEN json_extract(item_data, ' +
              "'$.cost') ELSE cost_usd END) AS total FROM ingest_items " +
              "WHERE item_type = 'message' AND item_data_r2_key IS NULL"
          ),
        ];
        // 20 pre-column bodies at 0.02, 20 stored contributions at 0.01, the column row at
        // 0.5 (its body says 9), and the batch's own message at 0.05.
        expect(readStoredTotal(state)).toBeCloseTo(expected.total ?? 0, 10);
        expect(readStoredTotal(state)).toBeCloseTo(20 * 0.02 + 20 * 0.01 + 0.5 + 0.05, 10);

        // A batch step reads a body's size, never the body: a row with a stored contribution
        // reports none, and a pre-column row reports the size of the body it would need.
        const sized = [
          ...state.storage.sql.exec<{ item_id: string; body_bytes: number }>(
            'SELECT item_id, CASE WHEN cost_usd IS NULL THEN length(CAST(item_data AS BLOB)) ' +
              'ELSE 0 END AS body_bytes FROM ingest_items WHERE item_id IN (?, ?) ' +
              'ORDER BY item_id',
            'message/b0',
            'message/b39'
          ),
        ];
        expect(sized.map(row => [row.item_id, row.body_bytes > 0])).toEqual([
          ['message/b0', true],
          ['message/b39', false],
        ]);

        // The body read returns the stored body of a pre-column row, which parses to that
        // row's contribution.
        const [body] = [
          ...state.storage.sql.exec<{ item_data: string }>(
            'SELECT item_data FROM ingest_items WHERE item_id = ?',
            'message/b0'
          ),
        ];
        expect(JSON.parse(body.item_data).cost).toBeCloseTo(0.02, 10);
      });

      await stub.clear();
    });
  });

  describe('metrics emission budget', () => {
    function userMessage(id: string, created: number) {
      return { id, role: 'user' as const, time: { created } };
    }

    /**
     * Runs the close path with an O11Y stub bound in place of the service binding, and returns
     * the rows every SQLite statement produced while it ran plus the emitted records.
     */
    async function runAlarmCountingRows(stub: DurableObjectStub) {
      return runInDurableObject(stub, async (instance, state) => {
        const sqlStorage: SqlStorage = Object.getPrototypeOf(state.storage.sql);
        const exec = sqlStorage.exec;
        const cursors: Array<{ rowsRead: number }> = [];
        sqlStorage.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
          const cursor = exec.apply(this, args);
          cursors.push(cursor);
          return cursor;
        };
        // The test worker has no O11Y service binding; the close path needs one to finish.
        // The DO keeps its bindings on a plain property, so a test can replace them.
        const doInstance = instance as unknown as { env: Record<string, unknown> };
        const emitted: SessionMetricsParamsInput[] = [];
        Object.defineProperty(doInstance, 'env', {
          value: {
            ...doInstance.env,
            O11Y: {
              ingestSessionMetrics: async (params: SessionMetricsParamsInput) => {
                emitted.push(params);
              },
            },
          },
          configurable: true,
        });
        try {
          await instance.alarm();
        } finally {
          sqlStorage.exec = exec;
        }
        return {
          rowsRead: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
          emitted,
          metricsEmitted: [
            ...state.storage.sql.exec<{ value: string }>(
              "SELECT value FROM ingest_meta WHERE key = 'metricsEmitted'"
            ),
          ].length,
        };
      });
    }

    it('reads a fixed window of a long history and marks the emitted record', async () => {
      const sessionId = 'ses_metrics_budget_long_0001';
      const stub = getStub(kiloUserId, sessionId);
      const storedCostUsd = 1.5;
      const historyRows = SESSION_METRICS_WINDOW_MAX_ROWS * 2;

      await stub.ingest(
        [
          { type: 'kilo_meta', data: { platform: 'cli', orgId: 'org_metrics_budget' } },
          { type: 'session', data: { time: { created: 1000, updated: 61_000 } } },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('runningAssistantCostUsd', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(storedCostUsd)
        );
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('metricsAlarmAt', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(Date.now() - 1)
        );
        for (let index = 0; index < historyRows; index += 1) {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) ' +
              'VALUES (?, ?, ?, ?)',
            `message/h${String(index).padStart(5, '0')}`,
            'message',
            JSON.stringify(userMessage(`h${String(index).padStart(5, '0')}`, index)),
            index
          );
        }
      });

      const observed = await runAlarmCountingRows(stub);

      // The scan reads at most its row ceiling plus a few single-row lookups.
      expect(observed.rowsRead).toBeLessThanOrEqual(SESSION_METRICS_WINDOW_MAX_ROWS + 32);
      expect(observed.emitted).toHaveLength(1);
      expect(observed.emitted[0]).toMatchObject({
        metricsBounded: true,
        totalTurns: SESSION_METRICS_WINDOW_MAX_ROWS,
        totalCost: storedCostUsd,
        // The anchors outside the read identify the session.
        platform: 'cli',
        organizationId: undefined,
        sessionDurationMs: 60_000,
      });
      expect(observed.emitted[0].timeToFirstResponseMs).toBeUndefined();
      expect(observed.metricsEmitted).toBe(1);

      await stub.clear();
    });

    it('marks a complete read as unbounded', async () => {
      const sessionId = 'ses_metrics_budget_short_0001';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'kilo_meta', data: { platform: 'cli', orgId: 'org_metrics_short' } },
          { type: 'session', data: { time: { created: 1000, updated: 61_000 } } },
          { type: 'message', data: userMessage('u1', 1000) },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('metricsAlarmAt', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(Date.now() - 1)
        );
      });

      const observed = await runAlarmCountingRows(stub);

      expect(observed.emitted).toHaveLength(1);
      expect(observed.emitted[0]).toMatchObject({
        metricsBounded: false,
        totalTurns: 1,
        platform: 'cli',
        sessionDurationMs: 60_000,
      });

      await stub.clear();
    });

    it('marks a read of exactly the row ceiling with every message counted as complete', async () => {
      const sessionId = 'ses_metrics_budget_exact_0001';
      const stub = getStub(kiloUserId, sessionId);

      await stub.ingest(
        [
          { type: 'kilo_meta', data: { platform: 'cli', orgId: 'org_metrics_exact' } },
          { type: 'session', data: { time: { created: 1000, updated: 61_000 } } },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('metricsAlarmAt', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(Date.now() - 1)
        );
        for (let index = 0; index < SESSION_METRICS_WINDOW_MAX_ROWS; index += 1) {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) ' +
              'VALUES (?, ?, ?, ?)',
            `message/e${String(index).padStart(5, '0')}`,
            'message',
            JSON.stringify(userMessage(`e${String(index).padStart(5, '0')}`, index)),
            index
          );
        }
      });

      const observed = await runAlarmCountingRows(stub);

      expect(observed.emitted).toHaveLength(1);
      // The two anchor rows are older than every message row; the read still reports them.
      expect(observed.emitted[0]).toMatchObject({
        metricsBounded: false,
        totalTurns: SESSION_METRICS_WINDOW_MAX_ROWS,
        platform: 'cli',
        organizationId: undefined,
        sessionDurationMs: 60_000,
      });

      await stub.clear();
    });

    it('measures the per-row ceiling in bytes for a multibyte body', async () => {
      const sessionId = 'ses_metrics_budget_multibyte_0001';
      const stub = getStub(kiloUserId, sessionId);
      // 400k three-byte characters: under the ceiling counted in characters, over it in bytes.
      const multibyteBody = '界'.repeat(400_000);
      expect(encoder.encode(multibyteBody).byteLength).toBeGreaterThan(
        SESSION_METRICS_WINDOW_MAX_ROW_BYTES
      );
      expect(multibyteBody.length).toBeLessThan(SESSION_METRICS_WINDOW_MAX_ROW_BYTES);

      await stub.ingest(
        [
          { type: 'message', data: { ...userMessage('wide', 1000), text: multibyteBody } },
          { type: 'message', data: userMessage('narrow', 2000) },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('metricsAlarmAt', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(Date.now() - 1)
        );
      });

      const observed = await runAlarmCountingRows(stub);

      expect(observed.emitted).toHaveLength(1);
      expect(observed.emitted[0]).toMatchObject({ metricsBounded: true, totalTurns: 1 });

      await stub.clear();
    });

    it('stops before a multibyte row that would cross the total byte ceiling', async () => {
      const sessionId = 'ses_metrics_budget_byte_ceiling_0001';
      const stub = getStub(kiloUserId, sessionId);
      const multibyteBody = '界'.repeat(280_000);
      const rowData = (index: number) =>
        JSON.stringify({ ...userMessage(`m${index}`, 1000), text: multibyteBody });
      const rowBytes = encoder.encode(rowData(0)).byteLength;
      expect(rowBytes).toBeLessThan(SESSION_METRICS_WINDOW_MAX_ROW_BYTES);
      expect(rowBytes * 9).toBeLessThanOrEqual(SESSION_METRICS_WINDOW_MAX_BYTES);
      expect(rowBytes * 10).toBeGreaterThan(SESSION_METRICS_WINDOW_MAX_BYTES);

      await stub.ingest(
        [
          { type: 'kilo_meta', data: { platform: 'cli', orgId: 'org_metrics_bytes' } },
          { type: 'session', data: { time: { created: 1000, updated: 61_000 } } },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('runningAssistantCostUsd', '0') " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('metricsAlarmAt', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(Date.now() - 1)
        );
        for (let index = 0; index < 10; index += 1) {
          state.storage.sql.exec(
            'INSERT INTO ingest_items (item_id, item_type, item_data, ingested_at) ' +
              'VALUES (?, ?, ?, ?)',
            `message/m${index}`,
            'message',
            rowData(index),
            index
          );
        }
      });

      const observed = await runAlarmCountingRows(stub);

      expect(observed.emitted).toHaveLength(1);
      expect(observed.emitted[0]).toMatchObject({
        metricsBounded: true,
        totalTurns: 9,
      });

      await stub.clear();
    });

    it('keeps a body above the per-row ceiling out of the counted figures', async () => {
      const sessionId = 'ses_metrics_budget_oversized_0001';
      const stub = getStub(kiloUserId, sessionId);
      const oversizedBody = 'x'.repeat(SESSION_METRICS_WINDOW_MAX_ROW_BYTES + 1);
      expect(
        encoder.encode(JSON.stringify({ ...userMessage('huge', 1000), text: oversizedBody }))
          .byteLength
      ).toBeGreaterThan(SESSION_METRICS_WINDOW_MAX_ROW_BYTES);

      await stub.ingest(
        [
          { type: 'message', data: { ...userMessage('huge', 1000), text: oversizedBody } },
          { type: 'message', data: userMessage('small', 2000) },
        ],
        kiloUserId,
        sessionId,
        1
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO ingest_meta (key, value) VALUES ('metricsAlarmAt', ?) " +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          String(Date.now() - 1)
        );
      });

      const observed = await runAlarmCountingRows(stub);

      expect(observed.emitted).toHaveLength(1);
      // The projected body is a stored row the counted figures leave out.
      expect(observed.emitted[0]).toMatchObject({ metricsBounded: true, totalTurns: 1 });

      await stub.clear();
    });
  });

  describe('timestamp guard', () => {
    it('stale ingest (older ingestedAt) does not overwrite newer item', async () => {
      const sessionId = 'ses_ts_guard_stale_000012';
      const stub = getStub(kiloUserId, sessionId);

      // Ingest with newer timestamp first
      await stub.ingest(
        [{ type: 'session', data: { title: 'Newer' } }],
        kiloUserId,
        sessionId,
        1,
        2000
      );

      // Ingest with older timestamp — should be skipped
      await stub.ingest(
        [{ type: 'session', data: { title: 'Older' } }],
        kiloUserId,
        sessionId,
        1,
        1000
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'Newer' });
    });

    it('newer ingest (higher ingestedAt) overwrites older item', async () => {
      const sessionId = 'ses_ts_guard_newer_000013';
      const stub = getStub(kiloUserId, sessionId);

      // Ingest with older timestamp first
      await stub.ingest(
        [{ type: 'session', data: { title: 'Old' } }],
        kiloUserId,
        sessionId,
        1,
        1000
      );

      // Ingest with newer timestamp — should overwrite
      await stub.ingest(
        [{ type: 'session', data: { title: 'New' } }],
        kiloUserId,
        sessionId,
        1,
        2000
      );

      const raw = await stub.getAllStream().then(s => new Response(s).text());
      const snapshot = JSON.parse(raw);

      expect(snapshot.info).toEqual({ title: 'New' });
    });
  });
});

describe('SessionIngestDO clone stage', () => {
  const kiloUserId = 'usr_test_clone_stage';
  const sourceSessionId = 'ses_clone_source_0000000000000';
  const destinationSessionId = 'ses_clone_dest_000000000000000';

  const cloneEnv = {
    SESSION_INGEST_DO: env.SESSION_INGEST_DO,
    SESSION_INGEST_R2: env.SESSION_INGEST_R2,
  } as unknown as Env;

  function messageRow(index: number, sessionId: string) {
    const itemId = `msg_clone_${String(index).padStart(4, '0')}`;
    return {
      itemId: `message/${itemId}`,
      body: JSON.stringify({
        id: itemId,
        sessionID: sessionId,
        role: 'user',
        time: { created: index },
      }),
    };
  }

  async function seedSourceRows(sessionId: string, count: number) {
    await runInDurableObject(getStub(kiloUserId, sessionId), async (_instance, state) => {
      await migrateSchema(state.storage);
      const chunkSize = 20;
      for (let start = 0; start < count; start += chunkSize) {
        const end = Math.min(start + chunkSize, count);
        const values: string[] = [];
        const bindings: Array<string | number> = [];
        for (let index = start; index < end; index += 1) {
          const row = messageRow(index, sessionId);
          values.push('(?, ?, ?, NULL, ?)');
          bindings.push(row.itemId, 'message', row.body, index);
        }
        state.storage.sql.exec(
          `INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at)
           VALUES ${values.join(', ')}`,
          ...bindings
        );
      }
    });
  }

  async function destinationRowCount(sessionId: string) {
    return runInDurableObject(getStub(kiloUserId, sessionId), async (_instance, state) => {
      const tables = [
        ...state.storage.sql.exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingest_items'`
        ),
      ];
      if (tables.length === 0) return 0;
      const [row] = [
        ...state.storage.sql.exec<{ inserted: number }>(
          `SELECT COUNT(*) AS inserted FROM ingest_items`
        ),
      ];
      return row?.inserted ?? 0;
    });
  }

  it('clones a real 1700-row source across bounded requests and verifies it', async () => {
    await seedSourceRows(sourceSessionId, 1700);

    const first = await cloneSessionIntoDestination({
      env: cloneEnv,
      kiloUserId,
      sourceSessionId,
      destinationSessionId,
      sourceOrganizationId: null,
      destinationOrganizationId: null,
    });
    expect(first).toEqual({ status: 'in_progress' });
    expect(
      await getStub(kiloUserId, destinationSessionId).inspectCloneStage({
        sourceSessionId,
        destinationSessionId,
      })
    ).toMatchObject({ status: 'in_progress', copiedItemCount: 1600 });

    const second = await cloneSessionIntoDestination({
      env: cloneEnv,
      kiloUserId,
      sourceSessionId,
      destinationSessionId,
      sourceOrganizationId: null,
      destinationOrganizationId: null,
    });
    expect(second).toEqual({ status: 'in_progress' });
    expect(
      await getStub(kiloUserId, destinationSessionId).inspectCloneStage({
        sourceSessionId,
        destinationSessionId,
      })
    ).toMatchObject({ status: 'in_progress', copiedItemCount: 1700, verifyRows: 1500 });

    const third = await cloneSessionIntoDestination({
      env: cloneEnv,
      kiloUserId,
      sourceSessionId,
      destinationSessionId,
      sourceOrganizationId: null,
      destinationOrganizationId: null,
    });
    expect(third).toEqual({ status: 'ready', copiedItemCount: 1700 });
    expect(await destinationRowCount(destinationSessionId)).toBe(1700);

    // The destination rows carry the destination session id.
    await runInDurableObject(
      getStub(kiloUserId, destinationSessionId),
      async (_instance, state) => {
        const [row] = [
          ...state.storage.sql.exec<{ item_data: string }>(
            `SELECT item_data FROM ingest_items ORDER BY id LIMIT 1`
          ),
        ];
        expect(JSON.parse(row?.item_data ?? '{}')).toMatchObject({
          sessionID: destinationSessionId,
        });
      }
    );
  });

  it('confirms a complete stage from its record after the source is gone', async () => {
    const source = 'ses_clone_source_0000000000001';
    const destination = 'ses_clone_dest_000000000000001';
    await seedSourceRows(source, 3);

    const params = {
      env: cloneEnv,
      kiloUserId,
      sourceSessionId: source,
      destinationSessionId: destination,
      sourceOrganizationId: null,
      destinationOrganizationId: null,
    };
    expect(await cloneSessionIntoDestination(params)).toEqual({
      status: 'ready',
      copiedItemCount: 3,
    });

    // A repeat request must not read the source: the stage already recorded and
    // verified its count, so an emptied source changes nothing.
    await getStub(kiloUserId, source).clear();
    expect(await cloneSessionIntoDestination(params)).toEqual({
      status: 'ready',
      copiedItemCount: 3,
    });
    expect(await destinationRowCount(destination)).toBe(3);
  });

  it('rejects a stored body above the row budget and leaves the destination empty', async () => {
    const source = 'ses_clone_source_0000000000002';
    const destination = 'ses_clone_dest_000000000000002';
    const bodyKey = `clone-source/${source}/message/msg_clone_huge`;
    await env.SESSION_INGEST_R2.put(bodyKey, 'x'.repeat(5 * 1024 * 1024));
    await runInDurableObject(getStub(kiloUserId, source), async (_instance, state) => {
      await migrateSchema(state.storage);
      state.storage.sql.exec(
        `INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at)
         VALUES (?, 'message', '{}', ?, 1)`,
        'message/msg_clone_huge',
        bodyKey
      );
    });

    await expect(
      cloneSessionIntoDestination({
        env: cloneEnv,
        kiloUserId,
        sourceSessionId: source,
        destinationSessionId: destination,
        sourceOrganizationId: null,
        destinationOrganizationId: null,
      })
    ).resolves.toEqual({ status: 'rejected', code: 'clone_setup_failed' });
    expect(await destinationRowCount(destination)).toBe(0);
  });
});
