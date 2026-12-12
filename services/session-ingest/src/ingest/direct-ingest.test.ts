import { describe, expect, it, vi } from 'vitest';
import type * as ClosedTurnsModule from './closed-turns';
import type * as MetadataModule from './metadata';
import type * as StageAndEnqueueModule from './stage-and-enqueue';
import type * as SessionIngestDOModule from '../dos/SessionIngestDO';

const drizzleMocks = vi.hoisted(() => ({
  db: undefined as unknown,
  migrate: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(state: unknown, env: unknown) {
      this.ctx = state;
      this.env = env;
    }
  },
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: ExecutionContext;
    constructor() {
      this.env = undefined;
      this.ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
    }
  },
}));

vi.mock('drizzle-orm/durable-sqlite', () => ({
  drizzle: vi.fn(() => drizzleMocks.db),
}));

vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({
  migrate: drizzleMocks.migrate,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('../services/session-creation-fence', () => ({
  readCommittedSessionRetirement: vi.fn(async () => false),
}));

vi.mock('../dos/SessionIngestDO', async importOriginal => ({
  ...(await importOriginal<typeof SessionIngestDOModule>()),
  getSessionIngestDO: vi.fn(),
}));

vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

vi.mock('./closed-turns', async importOriginal => ({
  ...(await importOriginal<typeof ClosedTurnsModule>()),
  recordClosedTurns: vi.fn(async () => 0),
}));

vi.mock('./metadata', async importOriginal => {
  const actual = await importOriginal<typeof MetadataModule>();
  return { ...actual, applyMetadataChanges: vi.fn(actual.applyMetadataChanges) };
});

vi.mock('./stage-and-enqueue', async importOriginal => ({
  ...(await importOriginal<typeof StageAndEnqueueModule>()),
  stageAndEnqueue: vi.fn(async () => true),
}));

import { getWorkerDb } from '@kilocode/db/client';
import { ClosedTurnWriteError, recordClosedTurns } from './closed-turns';
import { applyMetadataChanges } from './metadata';
import { StageAndEnqueueError, stageAndEnqueue } from './stage-and-enqueue';
import { autoTurnClose, legacyClose } from '../test-fixtures/session-close';
import { SessionIngestDO } from '../dos/SessionIngestDO';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { handleDirectIngestRequest } from './direct-ingest';
import type { DirectIngestRequest } from './direct-ingest';

const encoder = new TextEncoder();

type AgentNotificationItem = {
  type: 'agent_notification';
  data: { id: string; message: string };
};

function makeReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function makeRequest(params: {
  items: unknown[];
  sessionRow: { parentSessionId: string | null; createdOnPlatform?: string | null } | null;
  sessionLookupError?: Error;
  ingest?: ReturnType<typeof vi.fn>;
  sendAgentSessionNotification?: ReturnType<typeof vi.fn>;
  sendCloudAgentSessionNotification?: ReturnType<typeof vi.fn>;
  hasActiveCliSession?: ReturnType<typeof vi.fn>;
}) {
  const bytes = encoder.encode(JSON.stringify({ data: params.items }));
  const defaultIngest = vi.fn(async (items: unknown[]) => ({
    accepted: true,
    changes: [],
    attentionSignals: items
      .filter(
        (item): item is AgentNotificationItem =>
          typeof item === 'object' &&
          item !== null &&
          (item as { type?: string }).type === 'agent_notification'
      )
      .map(item => ({
        kind: 'agent_notification' as const,
        notificationId: item.data.id,
        message: item.data.message,
      })),
  }));
  const ingest = params.ingest ?? defaultIngest;
  const markAgentNotificationDispatched = vi.fn();
  vi.mocked(getSessionIngestDO).mockReturnValue({
    ingest,
    markAgentNotificationDispatched,
  } as never);

  const sessionRows =
    params.sessionRow === null
      ? []
      : [
          {
            parentSessionId: params.sessionRow.parentSessionId,
            createdOnPlatform: params.sessionRow.createdOnPlatform ?? null,
          },
        ];
  const limit = vi.fn(async () => {
    if (params.sessionLookupError) throw params.sessionLookupError;
    return sessionRows;
  });
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  vi.mocked(getWorkerDb).mockReturnValue({ select } as never);

  const sendAgentSessionNotification =
    params.sendAgentSessionNotification ?? vi.fn(async () => ({ dispatched: true }));
  const sendCloudAgentSessionNotification =
    params.sendCloudAgentSessionNotification ?? vi.fn(async () => ({ dispatched: true }));
  const env = {
    DIRECT_INGEST_PERCENT: '100',
    DIRECT_INGEST_MAX_BYTES: '4194304',
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    SESSION_INGEST_R2: { put: vi.fn(), delete: vi.fn() },
    NOTIFICATIONS: { sendAgentSessionNotification, sendCloudAgentSessionNotification },
  } as never;

  const hasActiveCliSession = params.hasActiveCliSession ?? vi.fn(async () => true);
  vi.mocked(getUserConnectionDO).mockReturnValue({
    hasActiveCliSession,
  } as never);

  return {
    request: {
      env,
      body: makeReadableStream(bytes),
      contentLength: String(bytes.byteLength),
      kiloUserId: 'usr_agent',
      sessionId: 'ses_agent',
      ingestVersion: 1,
      ingestedAt: 1,
      ingestRequestId: 'req_1',
    } as DirectIngestRequest,
    sendAgentSessionNotification,
    sendCloudAgentSessionNotification,
    hasActiveCliSession,
    markAgentNotificationDispatched,
    ingest,
  };
}

describe('agent_notification direct ingest', () => {
  it('suppresses completed signals owned by a cloud-agent-web session', async () => {
    const ingest = vi.fn(async () => ({
      accepted: true,
      changes: [],
      attentionSignals: [{ kind: 'completed' as const, signalId: 'sig_1', messageExcerpt: 'Done' }],
    }));
    const { request, hasActiveCliSession, sendCloudAgentSessionNotification } = makeRequest({
      items: [{ type: 'message', data: { id: 'msg_1' } }],
      sessionRow: { parentSessionId: null, createdOnPlatform: 'cloud-agent-web' },
      ingest,
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(hasActiveCliSession).not.toHaveBeenCalled();
    expect(sendCloudAgentSessionNotification).not.toHaveBeenCalled();
  });

  it('continues dispatching completed signals for ordinary remote CLI sessions', async () => {
    const ingest = vi.fn(async () => ({
      accepted: true,
      changes: [],
      attentionSignals: [{ kind: 'completed' as const, signalId: 'sig_1', messageExcerpt: 'Done' }],
    }));
    const { request, hasActiveCliSession, sendCloudAgentSessionNotification } = makeRequest({
      items: [{ type: 'message', data: { id: 'msg_1' } }],
      sessionRow: { parentSessionId: null, createdOnPlatform: 'cli' },
      ingest,
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(hasActiveCliSession).toHaveBeenCalledWith('ses_agent');
    expect(sendCloudAgentSessionNotification).toHaveBeenCalledOnce();
  });

  it('dispatches a valid agent_notification and marks it dispatched', async () => {
    const { request, sendAgentSessionNotification, markAgentNotificationDispatched } = makeRequest({
      items: [{ type: 'agent_notification', data: { id: 'note_1', message: 'Build done' } }],
      sessionRow: { parentSessionId: null },
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_agent',
      cliSessionId: 'ses_agent',
      notificationId: 'note_1',
      message: 'Build done',
    });
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_1');
  });

  it('proves only explicitly personal direct diffs', async () => {
    const diff = { type: 'session_diff', data: [] };
    const meta = { type: 'kilo_meta', data: { platform: 'cli' } };
    for (const { items, proven } of [
      { items: [meta, diff], proven: false },
      { items: [diff], proven: false },
      { items: [{ ...diff, orgId: null }], proven: true },
    ]) {
      const { request, ingest } = makeRequest({
        items,
        sessionRow: { parentSessionId: null },
      });
      expect((await handleDirectIngestRequest(request)).status).toBe(200);
      expect(ingest).toHaveBeenCalledExactlyOnceWith(
        items,
        'usr_agent',
        'ses_agent',
        1,
        1,
        ...(proven ? [undefined, true] : [])
      );
    }
  });

  it('writes a personal diff without proof when the provenance lookup fails', async () => {
    const items = [{ type: 'session_diff', orgId: null, data: [] }];
    const { request, ingest } = makeRequest({
      items,
      sessionRow: { parentSessionId: null },
      sessionLookupError: new Error('database unavailable'),
    });
    expect((await handleDirectIngestRequest(request)).status).toBe(200);
    expect(ingest).toHaveBeenCalledExactlyOnceWith(items, 'usr_agent', 'ses_agent', 1, 1);
  });

  it('drops an invalid agent_notification item and dispatches the valid one', async () => {
    const { request, sendAgentSessionNotification, markAgentNotificationDispatched, ingest } =
      makeRequest({
        items: [
          { type: 'agent_notification', data: { id: 'note_bad', message: '' } },
          { type: 'agent_notification', data: { id: 'note_ok', message: 'OK' } },
        ],
        sessionRow: { parentSessionId: null },
      });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(ingest).toHaveBeenCalledWith(
      [{ type: 'agent_notification', data: { id: 'note_ok', message: 'OK' } }],
      'usr_agent',
      'ses_agent',
      1,
      1
    );
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(1);
    expect(sendAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_agent',
      cliSessionId: 'ses_agent',
      notificationId: 'note_ok',
      message: 'OK',
    });
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_ok');
  });

  it('dispatches several distinct notifications in one batch', async () => {
    const { request, sendAgentSessionNotification, markAgentNotificationDispatched } = makeRequest({
      items: [
        { type: 'agent_notification', data: { id: 'a', message: 'one' } },
        { type: 'agent_notification', data: { id: 'b', message: 'two' } },
        { type: 'agent_notification', data: { id: 'c', message: 'three' } },
      ],
      sessionRow: { parentSessionId: null },
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(3);
    expect(markAgentNotificationDispatched).toHaveBeenCalledTimes(3);
  });

  it('leaves the marker pending when the RPC throws', async () => {
    const sendAgentSessionNotification = vi.fn(async () => {
      throw new Error('Notifications service unreachable');
    });
    const { request, markAgentNotificationDispatched } = makeRequest({
      items: [{ type: 'agent_notification', data: { id: 'note_throw', message: 'Will fail' } }],
      sessionRow: { parentSessionId: null },
      sendAgentSessionNotification,
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(1);
    expect(markAgentNotificationDispatched).not.toHaveBeenCalled();
  });

  it('marks the identity dispatched for an ineligible child session and skips the RPC', async () => {
    const { request, sendAgentSessionNotification, markAgentNotificationDispatched } = makeRequest({
      items: [{ type: 'agent_notification', data: { id: 'note_child', message: 'Child session' } }],
      sessionRow: { parentSessionId: 'ses_parent' },
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).not.toHaveBeenCalled();
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_child');
  });

  it('marks the identity dispatched when the post-commit session lookup finds no session', async () => {
    const { request, sendAgentSessionNotification, markAgentNotificationDispatched } = makeRequest({
      items: [{ type: 'agent_notification', data: { id: 'note_gone', message: 'Session gone' } }],
      sessionRow: null,
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).not.toHaveBeenCalled();
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_gone');
  });

  it('still dispatches legacy signals when the agent_notification RPC throws and leaves the agent identity pending', async () => {
    const sendAgentSessionNotification = vi.fn(async () => {
      throw new Error('Notifications service unreachable');
    });
    const ingest = vi.fn(async () => ({
      accepted: true,
      changes: [],
      attentionSignals: [
        { kind: 'agent_notification', notificationId: 'note_throw', message: 'Will fail' },
        { kind: 'completed', signalId: 'sig_1', messageExcerpt: 'All done' },
      ],
    }));
    const { request, sendCloudAgentSessionNotification, markAgentNotificationDispatched } =
      makeRequest({
        items: [{ type: 'message', data: { id: 'msg_1' } }],
        sessionRow: { parentSessionId: null },
        ingest,
        sendAgentSessionNotification,
      });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(1);
    expect(sendCloudAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_agent',
      cliSessionId: 'ses_agent',
      executionId: 'remote:sig_1',
      status: 'completed',
      body: 'All done',
      suppressIfViewingSession: true,
      category: 'status',
    });
    expect(markAgentNotificationDispatched).not.toHaveBeenCalled();
  });

  it('leaves the marker pending when the post-commit session lookup fails', async () => {
    const { request, sendAgentSessionNotification, markAgentNotificationDispatched } = makeRequest({
      items: [
        { type: 'agent_notification', data: { id: 'note_lookup_fail', message: 'Lookup fails' } },
      ],
      sessionRow: { parentSessionId: null },
      sessionLookupError: new Error('Postgres unavailable'),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(sendAgentSessionNotification).not.toHaveBeenCalled();
    expect(markAgentNotificationDispatched).not.toHaveBeenCalled();
  });

  it('marks agent_notification dispatched for ineligible session with both legacy and agent signals', async () => {
    const ingest = vi.fn(async () => ({
      accepted: true,
      changes: [],
      attentionSignals: [
        { kind: 'completed', signalId: 'sig_1', messageExcerpt: 'All done' },
        { kind: 'agent_notification', notificationId: 'note_mixed', message: 'Mixed signals' },
      ],
    }));
    const {
      request,
      sendCloudAgentSessionNotification,
      sendAgentSessionNotification,
      markAgentNotificationDispatched,
    } = makeRequest({
      items: [{ type: 'message', data: { id: 'msg_1' } }],
      sessionRow: { parentSessionId: 'ses_parent' }, // child session = ineligible
      ingest,
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    // Legacy signal should not dispatch for ineligible session
    expect(sendCloudAgentSessionNotification).not.toHaveBeenCalled();
    // Agent notification should be marked dispatched via its own lookup path
    expect(sendAgentSessionNotification).not.toHaveBeenCalled();
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_mixed');
  });
});

describe('closed turns in direct ingest', () => {
  const closedTurn = {
    turnMessageId: 'msg_start',
    closedAt: 1,
    reason: 'completed' as const,
    requestedModel: { providerID: 'kilo', modelID: 'kilo-auto/free' },
    auto: true,
    continuationMessageIds: ['msg_compaction', 'msg_subtask'],
  };
  const ingestReporting = (closedTurns: (typeof closedTurn)[], changes: unknown[] = []) =>
    vi.fn(async () => ({ accepted: true, changes, attentionSignals: [], closedTurns }));

  it('records the closed turn before responding', async () => {
    vi.mocked(recordClosedTurns).mockClear();
    vi.mocked(stageAndEnqueue).mockClear();
    const { request } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestReporting([closedTurn]),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(recordClosedTurns).toHaveBeenCalledWith(
      'postgres://unused',
      'usr_agent',
      'ses_agent',
      [closedTurn],
      undefined
    );
    expect(stageAndEnqueue).not.toHaveBeenCalled();
  });

  it('sends the batch to the queue when the closed-turn write fails', async () => {
    vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
    vi.mocked(stageAndEnqueue).mockClear();
    const { request } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestReporting([closedTurn]),
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(stageAndEnqueue).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'direct_ingest_fallback',
        stage: 'closed_turn_write',
        error: 'closed turn write failed (57P01)',
      })
    );
    warn.mockRestore();
  });

  it.each([
    ['staging_upload', 'r2 failed'],
    ['queue_send', 'queue failed'],
  ] as const)(
    'keeps the %s stage and the turn-write error when the fallback also fails',
    async (stage, message) => {
      vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
      vi.mocked(stageAndEnqueue).mockRejectedValueOnce(
        new StageAndEnqueueError(stage, new Error(message))
      );
      const { request } = makeRequest({
        items: [autoTurnClose],
        sessionRow: { parentSessionId: null },
        ingest: ingestReporting([closedTurn]),
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(handleDirectIngestRequest(request)).rejects.toThrow(message);

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_fallback',
          stage,
          error: message,
          directError: 'closed turn write failed (57P01)',
        })
      );
      warn.mockRestore();
    }
  );

  it('still records the turn when the best-effort metadata projection fails', async () => {
    vi.mocked(recordClosedTurns).mockClear();
    vi.mocked(stageAndEnqueue).mockClear();
    vi.mocked(applyMetadataChanges).mockRejectedValueOnce(new Error('boom'));
    const { request } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestReporting([closedTurn], [{ name: 'orgId', value: null }]),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(recordClosedTurns).toHaveBeenCalledTimes(1);
    expect(stageAndEnqueue).not.toHaveBeenCalled();
  });

  it('dispatches attention signals before falling back for a failed turn write', async () => {
    vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
    vi.mocked(stageAndEnqueue).mockClear();
    const { request, markAgentNotificationDispatched } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: vi.fn(async () => ({
        accepted: true,
        changes: [],
        attentionSignals: [
          { kind: 'agent_notification' as const, notificationId: 'n_1', message: 'hi' },
        ],
        closedTurns: [closedTurn],
      })),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('n_1');
    expect(stageAndEnqueue).toHaveBeenCalledTimes(1);
  });

  it('carries producer closes through the Session DO to the closed-turn write', async () => {
    vi.mocked(recordClosedTurns).mockClear();
    const selectQuery = {
      from: vi.fn(() => selectQuery),
      where: vi.fn(() => selectQuery),
      get: vi.fn(() => ({ ingested_at: 5_000, item_data_r2_key: null })),
    };
    drizzleMocks.db = {
      select: vi.fn(() => selectQuery),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(() => ({ run: vi.fn() })) })),
      })),
      delete: vi.fn(() => ({ where: vi.fn(() => ({ run: vi.fn() })) })),
    };
    const state = {
      storage: { setAlarm: vi.fn(async () => {}), transactionSync: (fn: () => unknown) => fn() },
      blockConcurrencyWhile: vi.fn((fn: () => void) => fn()),
    } as unknown as DurableObjectState;
    const sessionDO = new SessionIngestDO(state, {
      SESSION_INGEST_R2: { delete: vi.fn() },
    } as never);
    const { request } = makeRequest({
      items: [legacyClose, autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: vi.fn((...args: Parameters<SessionIngestDO['ingest']>) => sessionDO.ingest(...args)),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(recordClosedTurns).toHaveBeenCalledWith(
      'postgres://unused',
      'usr_agent',
      'ses_agent',
      [{ ...closedTurn, closedAt: 1 }],
      undefined
    );
  });
});
