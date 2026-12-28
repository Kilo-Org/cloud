import { describe, expect, it, vi } from 'vitest';
import type * as ClosedTurnsModule from './closed-turns';
import type * as MetadataModule from './metadata';
import type * as StageAndEnqueueModule from './stage-and-enqueue';

const drizzleMocks = vi.hoisted(() => ({
  db: undefined as unknown,
  migrate: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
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

vi.mock('../dos/SessionIngestDO', () => ({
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
  traceContext?: {
    traceparent: string;
    tracestate?: string;
    traceId: string;
  };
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
      ...(params.traceContext === undefined ? {} : { traceContext: params.traceContext }),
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
  const ingestAccepting = (changes: unknown[] = []) =>
    vi.fn(async () => ({ accepted: true, changes, attentionSignals: [] }));

  it('records the closed turn before responding', async () => {
    vi.mocked(recordClosedTurns).mockClear();
    vi.mocked(stageAndEnqueue).mockClear();
    vi.mocked(applyMetadataChanges).mockClear();
    vi.mocked(applyMetadataChanges).mockResolvedValueOnce(undefined);
    const { request } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestAccepting([{ name: 'orgId', value: null }]),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    // The turn row reads the organization the metadata projection writes, so it runs first.
    expect(applyMetadataChanges).toHaveBeenCalledTimes(1);
    expect(applyMetadataChanges).toHaveBeenCalledWith(
      request.env,
      'usr_agent',
      'ses_agent',
      new Map([['orgId', null]]),
      request.executionContext
    );
    expect(recordClosedTurns).toHaveBeenCalledWith(
      'postgres://unused',
      'usr_agent',
      'ses_agent',
      [closedTurn],
      undefined
    );
    expect(vi.mocked(applyMetadataChanges).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(recordClosedTurns).mock.invocationCallOrder[0]
    );
    expect(stageAndEnqueue).not.toHaveBeenCalled();
  });

  it('sends the batch to the queue when the closed-turn write fails', async () => {
    vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
    vi.mocked(stageAndEnqueue).mockClear();
    const { request } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestAccepting(),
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
        ingest: ingestAccepting(),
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
      ingest: ingestAccepting([{ name: 'orgId', value: null }]),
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
      })),
    });

    const result = await handleDirectIngestRequest(request);

    expect(result.status).toBe(200);
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('n_1');
    expect(stageAndEnqueue).toHaveBeenCalledTimes(1);
  });

  it('marks dispatched signals before the fallback when waitUntil is available', async () => {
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
      })),
    });
    const background: Promise<unknown>[] = [];
    request.executionContext = {
      waitUntil: (promise: Promise<unknown>) => background.push(promise),
    } as unknown as ExecutionContext;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await handleDirectIngestRequest(request);
    await Promise.all(background);
    warn.mockRestore();

    expect(result.status).toBe(200);
    expect(stageAndEnqueue).toHaveBeenCalledTimes(1);
    // A replay re-emits a signal whose marker is still pending, so the queue copy must not
    // be sent before the direct dispatch marks it.
    expect(markAgentNotificationDispatched.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(stageAndEnqueue).mock.invocationCallOrder[0]
    );
  });

  describe('with waitUntil', () => {
    const notifying = () =>
      vi.fn(async () => ({
        accepted: true,
        changes: [],
        attentionSignals: [
          { kind: 'agent_notification' as const, notificationId: 'n_1', message: 'hi' },
        ],
      }));

    function withWaitUntil(request: DirectIngestRequest) {
      const background: Promise<unknown>[] = [];
      request.executionContext = {
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
      } as unknown as ExecutionContext;
      return background;
    }

    it('dispatches once in the background when the turn write succeeds', async () => {
      vi.mocked(stageAndEnqueue).mockClear();
      const { request, sendAgentSessionNotification, markAgentNotificationDispatched } =
        makeRequest({
          items: [autoTurnClose],
          sessionRow: { parentSessionId: null },
          ingest: notifying(),
        });
      const background = withWaitUntil(request);

      const result = await handleDirectIngestRequest(request);
      expect(background).toHaveLength(1);
      await Promise.all(background);

      expect(result.status).toBe(200);
      expect(sendAgentSessionNotification).toHaveBeenCalledOnce();
      expect(markAgentNotificationDispatched).toHaveBeenCalledOnce();
      expect(stageAndEnqueue).not.toHaveBeenCalled();
    });

    it('still queues the batch with the marker pending when the dispatch fails', async () => {
      vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
      vi.mocked(stageAndEnqueue).mockClear();
      const { request, markAgentNotificationDispatched } = makeRequest({
        items: [autoTurnClose],
        sessionRow: { parentSessionId: null },
        ingest: notifying(),
        sendAgentSessionNotification: vi.fn(async () => {
          throw new Error('rpc down');
        }),
      });
      const background = withWaitUntil(request);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await handleDirectIngestRequest(request);
      warn.mockRestore();
      error.mockRestore();

      expect(result.status).toBe(200);
      expect(background).toEqual([]);
      expect(markAgentNotificationDispatched).not.toHaveBeenCalled();
      expect(stageAndEnqueue).toHaveBeenCalledOnce();
    });
  });

  it('records only the closes that name their turn', async () => {
    vi.mocked(recordClosedTurns).mockClear();
    const { request } = makeRequest({
      items: [legacyClose, autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestAccepting(),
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
  });

  it('does not write closed turns for a batch without a turn close', async () => {
    vi.mocked(recordClosedTurns).mockClear();
    const { request } = makeRequest({
      items: [legacyClose],
      sessionRow: { parentSessionId: null },
      ingest: ingestAccepting(),
    });

    expect((await handleDirectIngestRequest(request)).status).toBe(200);
    expect(recordClosedTurns).not.toHaveBeenCalled();
  });
});

describe('direct ingest trace context', () => {
  const traceContext = {
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    tracestate: 'rojo=00f067aa0ba902b7',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  };

  it('forwards trace_context to the legacy queue path and correlates its log', async () => {
    vi.mocked(stageAndEnqueue).mockClear();
    vi.mocked(stageAndEnqueue).mockResolvedValueOnce(true);
    const { request } = makeRequest({
      items: [{ type: 'message', data: { id: 'msg_1' } }],
      sessionRow: { parentSessionId: null },
      traceContext,
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    try {
      const result = await handleDirectIngestRequest({ ...request, contentLength: undefined });

      expect(result.status).toBe(200);
      expect(stageAndEnqueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          trace_context: {
            traceparent: traceContext.traceparent,
            tracestate: traceContext.tracestate,
          },
        }),
        expect.anything(),
        undefined,
        expect.any(Number)
      );
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_legacy',
          traceId: traceContext.traceId,
        })
      );
    } finally {
      info.mockRestore();
    }
  });

  it('forwards trace_context to the direct-failure fallback queue path and logs traceId', async () => {
    vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
    vi.mocked(stageAndEnqueue).mockClear();
    vi.mocked(stageAndEnqueue).mockResolvedValueOnce(true);
    const { request } = makeRequest({
      items: [autoTurnClose],
      sessionRow: { parentSessionId: null },
      ingest: vi.fn(async () => ({ accepted: true, changes: [], attentionSignals: [] })),
      traceContext,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const result = await handleDirectIngestRequest(request);

      expect(result.status).toBe(200);
      expect(stageAndEnqueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          trace_context: {
            traceparent: traceContext.traceparent,
            tracestate: traceContext.tracestate,
          },
        }),
        expect.anything()
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'direct_ingest_fallback',
          traceId: traceContext.traceId,
        })
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('transient direct ingest failures', () => {
  it('returns a retryable 503 when ingest and fallback staging fail transiently', async () => {
    vi.mocked(stageAndEnqueue).mockClear();
    vi.mocked(stageAndEnqueue).mockRejectedValueOnce(
      new StageAndEnqueueError(
        'staging_upload',
        new Error('put: We encountered an internal error. Please try again. (10001)')
      )
    );
    const ingest = vi.fn(async () => {
      throw Object.assign(new Error('Durable Object reset because its code was updated.'), {
        retryable: true,
      });
    });
    const { request } = makeRequest({
      items: [{ type: 'message', data: { id: 'msg_1' } }],
      sessionRow: { parentSessionId: null },
      ingest,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const result = await handleDirectIngestRequest(request);

      expect(result.status).toBe(503);
      expect(result.headers).toEqual({ 'cache-control': 'no-store', 'retry-after': '5' });
      expect(result.body).toEqual({
        success: false,
        error: 'Service temporarily unavailable',
      });
      expect(warn).toHaveBeenCalledWith({
        event: 'direct_ingest_unavailable',
        stage: 'staging_upload',
        outcome: 'transient_failure',
      });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('usr_agent');
      expect(logged).not.toContain('ses_agent');
      expect(logged).not.toContain('Durable Object');
      expect(logged).not.toContain('We encountered an internal error');
    } finally {
      warn.mockRestore();
    }
  });
});
