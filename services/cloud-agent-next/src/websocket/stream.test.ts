import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createStreamHandler, formatStreamEvent, type StreamHandler } from './stream.js';
import { parseStreamFilters } from './filters.js';
import { WORKTREE_CHANGES_READY_EVENT } from '../shared/worktree-changes-wire.js';
import type { StoredEvent, StreamFilters } from './types.js';
import type { SessionId, EventId } from '../types/ids.js';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type { EventQueryFilters } from '../session/queries/index.js';
import { DEFAULT_SLASH_COMMANDS } from '../shared/default-slash-commands.generated';
import { logger } from '../logger.js';
import { setUtsSocketHeaders } from '../uts-socket-revocation.js';
import { normalize, isChatEvent } from '../../../../packages/cloud-agent-sdk/src/normalizer';
import { createServiceState } from '../../../../packages/cloud-agent-sdk/src/service-state';

const SESSION_ID = 'sess_test' as SessionId;

const pendingBackgroundWork: Promise<unknown>[] = [];

async function drainBackgroundWork(): Promise<void> {
  while (pendingBackgroundWork.length > 0) {
    const batch = pendingBackgroundWork.splice(0);
    await Promise.allSettled(batch);
  }
}

async function connect(handler: StreamHandler, request: Request): Promise<Response> {
  const response = await handler.handleStreamRequest(request);
  await drainBackgroundWork();
  return response;
}

function makeEvent(id: number, payload = '{}'): StoredEvent {
  return {
    id: id,
    execution_id: 'exc_1',
    session_id: SESSION_ID,
    stream_event_type: 'output',
    payload,
    timestamp: 1000 + id,
  };
}

/**
 * Build a payload string of approximately `bytes` length.
 * The exact serialized size will be slightly larger due to the
 * event envelope added by formatStreamEvent + JSON.stringify.
 */
function makePayload(bytes: number): string {
  return JSON.stringify({ text: 'x'.repeat(bytes) });
}

function makeFakeEventQueries(events: StoredEvent[]): SessionEventQueries {
  return {
    insert: vi.fn(),
    *iterateByFilters(filters: Omit<EventQueryFilters, 'limit'>) {
      for (const e of events) {
        if (filters.fromId !== undefined && e.id <= filters.fromId) continue;
        if (filters.afterCursor !== undefined && (e.mutation_cursor ?? 0) <= filters.afterCursor)
          continue;
        if (filters.throughCursor !== undefined && (e.mutation_cursor ?? 0) > filters.throughCursor)
          continue;
        if (filters.eventTypes?.length && !filters.eventTypes.includes(e.stream_event_type))
          continue;
        if (filters.executionIds?.length && !filters.executionIds.includes(e.execution_id))
          continue;
        if (filters.startTime !== undefined && e.timestamp < filters.startTime) continue;
        if (filters.endTime !== undefined && e.timestamp > filters.endTime) continue;
        if (filters.materialized) {
          if (e.stream_event_type !== 'kilocode') continue;
          const payload = JSON.parse(e.payload) as { event?: string };
          const names =
            filters.materialized === 'updates'
              ? ['message.updated', 'message.part.updated', 'autocommit_completed']
              : ['message.removed', 'message.part.removed'];
          if (!payload.event || !names.includes(payload.event)) continue;
        }
        yield e;
      }
    },
  } as unknown as SessionEventQueries;
}

function makeKiloEvent(
  id: number,
  event: string,
  properties: Record<string, unknown>
): StoredEvent {
  return {
    ...makeEvent(id, JSON.stringify({ event, type: event, properties })),
    stream_event_type: 'kilocode',
  };
}

function makeFakeState(): DurableObjectState {
  return {
    acceptWebSocket: vi.fn(),
    getWebSockets: vi.fn(() => []),
    waitUntil: vi.fn((task: Promise<unknown>) => {
      pendingBackgroundWork.push(task);
    }),
  } as unknown as DurableObjectState;
}

function makeFakeWebSocket(): WebSocket & { sentMessages: string[] } {
  const sentMessages: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    sentMessages,
    send(data: string) {
      sentMessages.push(data);
    },
    close: vi.fn(),
    serializeAttachment: vi.fn(),
  } as unknown as WebSocket & { sentMessages: string[] };
}

function processSdkFrame(
  state: ReturnType<typeof createServiceState>,
  frame: ReturnType<typeof formatStreamEvent>
): void {
  const event = normalize(frame);
  expect(event).not.toBeNull();
  if (event && !isChatEvent(event)) state.process(event);
}

type SentStreamMessage = {
  eventId: number;
  cursor?: number;
  sessionId: SessionId;
  streamEventType: string;
  timestamp: string;
  data: Record<string, unknown>;
};

function parseSentMessages(webSocket: { sentMessages: string[] }): SentStreamMessage[] {
  return webSocket.sentMessages.map(message => JSON.parse(message) as SentStreamMessage);
}

describe('stream handler replayEvents', () => {
  it('stops historical replay between batches when the grant expires', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const clock = vi.spyOn(Date, 'now').mockReturnValue((expiresAt - 1) * 1000);
    try {
      const queries = makeFakeEventQueries([makeEvent(1, makePayload(1024 * 1024)), makeEvent(2)]);
      const handler = createStreamHandler(makeFakeState(), queries, SESSION_ID);
      const ws = makeFakeWebSocket();
      const send = ws.send.bind(ws);
      vi.spyOn(ws, 'send').mockImplementation(message => {
        send(message);
        clock.mockReturnValue(expiresAt * 1000);
      });
      const filters = { sessionId: SESSION_ID };
      await expect(
        handler.replayEvents(ws, filters, undefined, {
          filters,
          connectedAt: Date.now(),
          utsSid: 'abcdefab-0000-4000-8000-000000000001',
          utsExpiresAt: expiresAt,
          utsAuthorizedAt: Date.now(),
        })
      ).resolves.toBe(false);
      expect(parseSentMessages(ws).map(message => message.eventId)).toEqual([1]);
      expect(ws.close).toHaveBeenCalledWith(1008, 'Session expired');
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['revoked', 'live'] as const)(
    'rechecks a due session between replay batches: %s',
    async outcome => {
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      try {
        const queries = makeFakeEventQueries([
          makeEvent(1, makePayload(1024 * 1024)),
          makeEvent(2, makePayload(1024 * 1024)),
          makeEvent(3),
        ]);
        const checkUtsRevoked = vi.fn(async () => outcome);
        const handler = createStreamHandler(makeFakeState(), queries, SESSION_ID, {
          checkUtsRevoked,
        });
        const ws = makeFakeWebSocket();
        const send = ws.send.bind(ws);
        vi.spyOn(ws, 'send').mockImplementation(message => {
          send(message);
          clock.mockReturnValue(start + 31_000);
        });
        const filters = { sessionId: SESSION_ID };
        await expect(
          handler.replayEvents(ws, filters, undefined, {
            filters,
            connectedAt: start,
            utsSid: 'abcdefab-0000-4000-8000-000000000001',
            utsSub: 'user-1',
            utsIssuedAt: 1_700_000_000,
            utsAuthorizedAt: start,
            utsRevocationCheckedAt: start,
          })
        ).resolves.toBe(outcome === 'live');
        expect(checkUtsRevoked).toHaveBeenCalledOnce();
        expect(parseSentMessages(ws).map(message => message.eventId)).toEqual(
          outcome === 'live' ? [1, 2, 3] : [1]
        );
        if (outcome === 'revoked') expect(ws.close).toHaveBeenCalledWith(1008, 'Session revoked');
        else expect(ws.close).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    }
  );

  describe('live events between replay batches', () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, afterCursor: 0 };

    /** Runs `during` while the replay yields after its first batch. */
    function replaying(
      rows: StoredEvent[],
      cursor: () => number,
      during: (live: StreamHandler) => Promise<void>
    ) {
      const ws = Object.assign(makeFakeWebSocket(), {
        deserializeAttachment: () => ({ filters, connectedAt: 0 }),
      });
      const state = makeFakeState();
      vi.spyOn(state, 'getWebSockets').mockReturnValue([ws]);
      const handler = createStreamHandler(state, makeFakeEventQueries(rows), SESSION_ID, {
        getUpdateCursor: cursor,
      });
      // The Session DO creates a new handler for each broadcast.
      const live = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);
      const send = ws.send.bind(ws);
      vi.spyOn(ws, 'send').mockImplementationOnce(message => {
        send(message);
        queueMicrotask(() => void during(live));
      });
      return { ws, handler, live };
    }

    it('sends every stored row first, then only the changes the rows do not contain', async () => {
      const delta = (cursor: number, text: string) => ({
        ...makeKiloEvent(2, 'message.part.delta', { delta: text }),
        mutation_cursor: cursor,
      });
      const base = (cursor: number, text: string) => ({
        ...makeKiloEvent(2, 'message.part.updated', { part: { text } }),
        mutation_cursor: cursor,
      });
      const rows: StoredEvent[] = [
        { ...makeEvent(1, makePayload(1024 * 1024)), mutation_cursor: 10 },
        base(11, 'a'),
        { ...makeEvent(3), mutation_cursor: 12 },
      ];
      let updateCursor = 12;
      const { ws, handler, live } = replaying(
        rows,
        () => updateCursor,
        async broadcaster => {
          await broadcaster.broadcastEvent(delta(20, 'b'));
          // The text flush rewrites the row under a new cursor and broadcasts nothing.
          rows.splice(1, 1);
          rows.push(base(21, 'ab'));
          await broadcaster.broadcastEvent(delta(22, 'c'));
          updateCursor = 22;
        }
      );

      await expect(handler.replayEvents(ws, filters)).resolves.toBe(true);
      const cursors = () =>
        ws.sentMessages.map(message => (JSON.parse(message) as { cursor: number }).cursor);
      expect(cursors()).toEqual([10, 12, 21, 22]);

      await live.broadcastEvent(delta(23, 'd'));
      expect(cursors()).toEqual([10, 12, 21, 22, 23]);
    });

    it.each([
      ['ASCII', makePayload(5 * 1024 * 1024)],
      // 1.5 Mi characters, but 4.5 MiB in UTF-8.
      ['multibyte', JSON.stringify({ text: '\u20ac'.repeat(1.5 * 1024 * 1024) })],
    ])('closes a socket for retry when held %s events pass the limit', async (_name, payload) => {
      const rows = [
        { ...makeEvent(1, makePayload(1024 * 1024)), mutation_cursor: 1 },
        { ...makeEvent(2), mutation_cursor: 2 },
      ];
      const { ws, handler } = replaying(
        rows,
        () => 2,
        broadcaster =>
          broadcaster.broadcastEvent({
            ...makeEvent(3, payload),
            mutation_cursor: 3,
          })
      );
      await handler.replayEvents(ws, filters);
      expect(ws.close).toHaveBeenCalledWith(1013, 'Live events outpaced replay');
      expect(parseSentMessages(ws).map(message => message.eventId)).toEqual([1, 2]);
    });
  });

  it('limits direct replayEvents calls to the per-DO replay concurrency cap', async () => {
    const state = makeFakeState();
    const row = makeEvent(1, makePayload(1024 * 1024));
    const sockets = Array.from({ length: 9 }, () => makeFakeWebSocket());
    const filters: StreamFilters = { sessionId: SESSION_ID };
    const handlers = sockets.map(() =>
      createStreamHandler(state, makeFakeEventQueries([row]), SESSION_ID)
    );

    const running = handlers
      .slice(0, 8)
      .map((handler, i) => handler.replayEvents(sockets[i], filters));
    await expect(handlers[8].replayEvents(sockets[8], filters)).resolves.toBe(false);
    expect(sockets[8].sentMessages).toEqual([]);
    await Promise.all(running);
  });

  it('enforces an aggregate held-live replay byte cap across sockets and releases it', async () => {
    const state = makeFakeState();
    const filters: StreamFilters = { sessionId: SESSION_ID };
    const largePayload = makePayload(Math.floor(3.5 * 1024 * 1024));
    const row = makeEvent(1, makePayload(1024 * 1024));
    let currentSockets: WebSocket[] = [];
    vi.spyOn(state, 'getWebSockets').mockImplementation(() => currentSockets);

    const makeReplaySocket = () =>
      Object.assign(makeFakeWebSocket(), {
        deserializeAttachment: () => ({ filters, connectedAt: 0 }),
      });

    const runReplays = async (
      sockets: ReturnType<typeof makeReplaySocket>[],
      broadcast: (live: StreamHandler) => Promise<void>
    ) => {
      currentSockets = sockets;
      const live = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);
      const broadcastDone = Promise.withResolvers<void>();
      let sentCount = 0;
      for (const ws of sockets) {
        const send = ws.send.bind(ws);
        vi.spyOn(ws, 'send').mockImplementation(message => {
          send(message);
          sentCount++;
          if (sentCount === sockets.length) {
            queueMicrotask(() => {
              void broadcast(live).then(() => broadcastDone.resolve());
            });
          }
        });
      }
      const running = sockets.map(ws =>
        createStreamHandler(state, makeFakeEventQueries([row]), SESSION_ID).replayEvents(
          ws,
          filters
        )
      );
      await broadcastDone.promise;
      await Promise.all(running);
    };

    const firstSockets = Array.from({ length: 5 }, makeReplaySocket);
    await runReplays(firstSockets, async live => {
      await live.broadcastEvent({
        ...makeEvent(3, largePayload),
        mutation_cursor: 3,
      });
      await live.broadcastEvent({
        ...makeEvent(4, makePayload(64)),
        mutation_cursor: 4,
      });
    });
    expect(firstSockets[4].close).toHaveBeenCalledExactlyOnceWith(
      1013,
      'Live events outpaced replay'
    );
    for (const ws of firstSockets.slice(0, 4)) {
      expect(ws.close).not.toHaveBeenCalled();
    }

    const secondSockets = Array.from({ length: 4 }, makeReplaySocket);
    await runReplays(secondSockets, async live => {
      await live.broadcastEvent({
        ...makeEvent(5, largePayload),
        mutation_cursor: 5,
      });
    });
    for (const ws of secondSockets) {
      expect(ws.close).not.toHaveBeenCalled();
    }
  });

  it('preserves legacy fromId replay on cursor-enabled sessions', async () => {
    const rows = [
      { ...makeEvent(9), mutation_cursor: 20 },
      { ...makeEvent(2), mutation_cursor: 21 },
      { ...makeEvent(12), mutation_cursor: 22 },
    ];
    const queries = makeFakeEventQueries(rows);
    const iterate = vi.spyOn(queries, 'iterateByFilters');
    const handler = createStreamHandler(makeFakeState(), queries, SESSION_ID, {
      getUpdateCursor: () => 22,
    });
    const ws = makeFakeWebSocket();
    expect(await handler.replayEvents(ws, { sessionId: SESSION_ID, fromId: 9 })).toBe(true);
    expect(parseSentMessages(ws).map(event => event.eventId)).toEqual([12]);
    expect(iterate.mock.calls[0][0]).toMatchObject({ fromId: 9 });
    expect(iterate.mock.calls[0][0].afterCursor).toBeUndefined();
  });

  it('replays newer mutations of older row identities in cursor order', async () => {
    const rows = [
      { ...makeEvent(9), mutation_cursor: 20 },
      { ...makeEvent(2), mutation_cursor: 21 },
      { ...makeEvent(12), mutation_cursor: 22 },
    ];
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries(rows), SESSION_ID, {
      getUpdateCursor: () => 22,
    });
    const ws = makeFakeWebSocket();
    expect(
      await handler.replayEvents(ws, { sessionId: SESSION_ID, fromId: 9, afterCursor: 20 })
    ).toBe(true);
    expect(ws.sentMessages.map(message => JSON.parse(message))).toMatchObject([
      { eventId: 2, cursor: 21 },
      { eventId: 12, cursor: 22 },
    ]);
  });

  it('projects completed tool bodies in replay only when previews are requested', async () => {
    const output = 'x'.repeat(20_000);
    const part = {
      id: 'prt_1',
      messageID: 'msg_1',
      sessionID: 'ses_1',
      type: 'tool',
      callID: 'call_1',
      tool: 'bash',
      state: { status: 'completed', input: { command: 'ls' }, output, time: { start: 1, end: 2 } },
    };
    const rows = [{ ...makeKiloEvent(4, 'message.part.updated', { part }), mutation_cursor: 30 }];
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries(rows), SESSION_ID, {
      getUpdateCursor: () => 30,
    });
    const full = makeFakeWebSocket();
    await handler.replayEvents(full, { sessionId: SESSION_ID, afterCursor: 0 });
    expect(parseSentMessages(full)[0]?.data).toMatchObject({ properties: { part } });

    const preview = makeFakeWebSocket();
    await handler.replayEvents(preview, {
      sessionId: SESSION_ID,
      afterCursor: 0,
      toolDisplay: 'preview',
    });
    const replayed = parseSentMessages(preview)[0]?.data as {
      properties: { part: { state: { output: string }; cloudDetail: unknown } };
    };
    expect(replayed.properties.part.state.output.length).toBeLessThan(output.length);
    expect(replayed.properties.part.cloudDetail).toMatchObject({ revision: 30 });
    expect(parseStreamFilters(new URL('https://w/stream?toolDisplay=preview'), SESSION_ID)).toEqual(
      expect.objectContaining({ toolDisplay: 'preview' })
    );
  });

  it('retains persisted cursor when formatting mutable rows', () => {
    expect(formatStreamEvent({ ...makeEvent(2), mutation_cursor: 77 }, SESSION_ID)).toMatchObject({
      eventId: 2,
      cursor: 77,
    });
  });

  it('sends all events when total size is within byte budget', async () => {
    const events = [makeEvent(1), makeEvent(2), makeEvent(3)];
    const eq = makeFakeEventQueries(events);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID };
    await handler.replayEvents(ws, filters);

    expect(ws.sentMessages).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const parsed = JSON.parse(ws.sentMessages[i]) as Record<string, unknown>;
      expect(parsed.eventId).toBe(i + 1);
    }
  });

  it('stops after the cursor is exhausted without a trailing empty query round', async () => {
    const eq = makeFakeEventQueries([makeEvent(1), makeEvent(2)]);
    const iterateSpy = vi.spyOn(eq, 'iterateByFilters');
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    await handler.replayEvents(ws, { sessionId: SESSION_ID });

    expect(ws.sentMessages).toHaveLength(2);
    expect(iterateSpy).toHaveBeenCalledTimes(1);
  });

  it('skips querying when afterCursor already reaches throughCursor', async () => {
    const eq = makeFakeEventQueries([makeEvent(1)]);
    const iterateSpy = vi.spyOn(eq, 'iterateByFilters');
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      getUpdateCursor: () => 10,
    });
    const ws = makeFakeWebSocket();

    await handler.replayEvents(ws, { sessionId: SESSION_ID, afterCursor: 10 });

    expect(iterateSpy).not.toHaveBeenCalled();
    expect(ws.sentMessages).toEqual([]);
  });

  it('frames unchanged replay payloads without parsing or re-stringifying them', async () => {
    const payload = JSON.stringify({ nested: { value: 'x'.repeat(2000) } });
    const rows = [makeEvent(1, payload), makeEvent(2, payload)];
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries(rows), SESSION_ID);
    const ws = makeFakeWebSocket();
    const parseSpy = vi.spyOn(JSON, 'parse');
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    try {
      await handler.replayEvents(ws, { sessionId: SESSION_ID });
      expect(parseSpy.mock.calls.filter(([value]) => value === payload)).toEqual([]);
      expect(
        stringifySpy.mock.calls.filter(([value]) => typeof value === 'object' && value !== null)
      ).toEqual([]);
    } finally {
      parseSpy.mockRestore();
      stringifySpy.mockRestore();
    }
    expect(parseSentMessages(ws)).toEqual(rows.map(row => formatStreamEvent(row, SESSION_ID)));
  });

  it('parses a preview payload once and frames it raw when projection is unchanged', async () => {
    const row = {
      ...makeKiloEvent(1, 'session.status', { status: { type: 'busy' } }),
      mutation_cursor: 5,
    };
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([row]), SESSION_ID, {
      getUpdateCursor: () => 5,
    });
    const ws = makeFakeWebSocket();
    const parseSpy = vi.spyOn(JSON, 'parse');
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    try {
      await handler.replayEvents(ws, {
        sessionId: SESSION_ID,
        afterCursor: 0,
        toolDisplay: 'preview',
      });
      expect(parseSpy.mock.calls.filter(([value]) => value === row.payload)).toHaveLength(1);
      expect(
        stringifySpy.mock.calls.filter(([value]) => typeof value === 'object' && value !== null)
      ).toEqual([]);
    } finally {
      parseSpy.mockRestore();
      stringifySpy.mockRestore();
    }
    expect(parseSentMessages(ws)[0]).toMatchObject({
      eventId: 1,
      cursor: 5,
      data: JSON.parse(row.payload),
    });
  });

  it('splits into multiple rounds when payloads exceed byte budget', async () => {
    // Each event is ~200KB of payload; byte budget is 1MiB.
    // 6 events × 200KB = 1.2MB total → should need at least 2 rounds.
    const events = Array.from({ length: 6 }, (_, i) => makeEvent(i + 1, makePayload(200_000)));
    const eq = makeFakeEventQueries(events);
    const iterateSpy = vi.spyOn(eq, 'iterateByFilters');
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID };
    await handler.replayEvents(ws, filters);

    // All 6 events should be sent
    expect(ws.sentMessages).toHaveLength(6);

    // Should have started multiple rounds (the generator was called more than once)
    expect(iterateSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Second round should have a cursor set from the first round
    expect(iterateSpy.mock.calls[1][0].fromId).toBeGreaterThan(0);
  });

  it('respects the fromId filter from the client', async () => {
    const events = Array.from({ length: 10 }, (_, i) => makeEvent(i + 1));
    const eq = makeFakeEventQueries(events);
    const iterateSpy = vi.spyOn(eq, 'iterateByFilters');
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID, fromId: 5 as EventId };
    await handler.replayEvents(ws, filters);

    // Events 6-10
    expect(ws.sentMessages).toHaveLength(5);

    // First call should use the client-provided fromId
    expect(iterateSpy.mock.calls[0][0].fromId).toBe(5);
  });

  it('handles zero events gracefully', async () => {
    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID };
    await handler.replayEvents(ws, filters);

    expect(ws.sentMessages).toHaveLength(0);
  });

  it('sends at least one event per round even if it exceeds the byte budget', async () => {
    // Single event with a payload larger than the 1MiB byte budget
    const events = [makeEvent(1, makePayload(2_000_000))];
    const eq = makeFakeEventQueries(events);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID };
    await handler.replayEvents(ws, filters);

    expect(ws.sentMessages).toHaveLength(1);
    const parsed = JSON.parse(ws.sentMessages[0]) as Record<string, unknown>;
    expect(parsed.eventId).toBe(1);
  });

  it('sends an error message on query failure', async () => {
    const eq = makeFakeEventQueries([]);
    // eslint-disable-next-line require-yield
    vi.spyOn(eq, 'iterateByFilters').mockImplementation(function* () {
      throw new Error('SQLite error');
    });
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID };
    await handler.replayEvents(ws, filters);

    expect(ws.sentMessages).toHaveLength(1);
    const parsed = JSON.parse(ws.sentMessages[0]) as Record<string, unknown>;
    expect(parsed.type).toBe('error');
    expect(parsed.code).toBe('WS_INTERNAL_ERROR');
  });

  it('abandons the cursor mid-iteration when byte budget is exceeded', async () => {
    // 10 events, each ~300KB. Budget is 1MiB ≈ 3-4 events per round.
    const events = Array.from({ length: 10 }, (_, i) => makeEvent(i + 1, makePayload(300_000)));
    const eq = makeFakeEventQueries(events);
    const iterateSpy = vi.spyOn(eq, 'iterateByFilters');
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID);
    const ws = makeFakeWebSocket();

    const filters: StreamFilters = { sessionId: SESSION_ID };
    await handler.replayEvents(ws, filters);

    // All events should still be delivered across multiple rounds
    expect(ws.sentMessages).toHaveLength(10);

    // Multiple rounds needed
    const rounds = iterateSpy.mock.calls.length;
    expect(rounds).toBeGreaterThanOrEqual(3);

    // Each subsequent round should pick up where the previous left off
    for (let i = 1; i < rounds; i++) {
      const prevFromId = iterateSpy.mock.calls[i][0].fromId;
      expect(prevFromId).toBeDefined();
      expect(prevFromId).toBeGreaterThan(0);
    }
  });
});

describe('worktree changes ready streaming', () => {
  const readyEvents: StoredEvent[] = [5, 7].map((id, index) => ({
    ...makeEvent(id, JSON.stringify({ revision: index + 1 })),
    execution_id: '',
    stream_event_type: WORKTREE_CHANGES_READY_EVENT,
  }));

  it.each([
    { query: '', replayIds: [5, 7], live: true },
    {
      query: 'fromId=5&eventTypes=cloud.worktree.changes.ready',
      replayIds: [7],
      live: true,
    },
    { query: 'eventTypes=kilocode', replayIds: [], live: false },
    { query: 'executionIds=exc_1', replayIds: [], live: false },
    { query: 'startTime=1007&endTime=1007', replayIds: [7], live: true },
    { query: 'endTime=1006', replayIds: [5], live: false },
  ])(
    'applies stream filters to replay and live delivery: $query',
    async ({ query, replayIds, live }) => {
      const state = makeFakeState();
      const handler = createStreamHandler(state, makeFakeEventQueries(readyEvents), SESSION_ID);
      const filters = parseStreamFilters(
        new URL(`https://example.com/stream?${query}`),
        SESSION_ID
      );
      const replaySocket = makeFakeWebSocket();
      await handler.replayEvents(replaySocket, filters);
      const replay = parseSentMessages(replaySocket);
      expect(replay.map(event => event.eventId)).toEqual(replayIds);
      for (const event of replay) {
        expect(event).toEqual({
          eventId: event.eventId,
          sessionId: SESSION_ID,
          streamEventType: 'cloud.worktree.changes.ready',
          timestamp: new Date(1000 + event.eventId).toISOString(),
          data: { revision: event.eventId === 5 ? 1 : 2 },
        });
      }

      const liveSocket = Object.assign(makeFakeWebSocket(), {
        deserializeAttachment: () => ({ filters, connectedAt: 0 }),
      });
      vi.spyOn(state, 'getWebSockets').mockReturnValue([liveSocket]);
      await handler.broadcastEvent(readyEvents[1]);
      expect(parseSentMessages(liveSocket)).toEqual(
        live ? [formatStreamEvent(readyEvents[1], SESSION_ID)] : []
      );
    }
  );
});

describe('broadcastEvent closed sockets', () => {
  it('skips a closed socket without throwing and still delivers to open clients', () => {
    const closed = {
      readyState: WebSocket.CLOSED,
      send: vi.fn(() => {
        throw new Error("Can't call WebSocket send() after close().");
      }),
      deserializeAttachment: vi.fn(() => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 })),
    } as unknown as WebSocket;
    const open = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([closed, open]);
    const fields = vi.spyOn(logger, 'withFields');
    try {
      const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);

      expect(() => handler.broadcastEvent(makeEvent(7))).not.toThrow();

      expect(closed.send).not.toHaveBeenCalled();
      expect(closed.deserializeAttachment).not.toHaveBeenCalled();
      expect(parseSentMessages(open)).toEqual([formatStreamEvent(makeEvent(7), SESSION_ID)]);
      const loggedFields = fields.mock.calls.map(([record]) => record as Record<string, unknown>);
      expect(loggedFields.filter(record => 'error' in record)).toEqual([]);
      expect(loggedFields).toEqual(
        expect.arrayContaining([expect.objectContaining({ readyState: WebSocket.CLOSED })])
      );
    } finally {
      fields.mockRestore();
    }
  });

  it('closes an attached stream when its signing key is revoked without sending the frame', async () => {
    const open = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({
        filters: { sessionId: SESSION_ID },
        connectedAt: 0,
        utsSid: 'abcdefab-0000-4000-8000-000000000001',
        utsSub: 'user-1',
        utsIssuedAt: 1_700_000_000,
        utsKid: 'uts-token-00-revoked-fixture-key',
        utsAuthorizedAt: Date.now(),
        utsRevocationCheckedAt: Date.now() - 31_000,
      }),
    });
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([open]);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      checkUtsRevoked: async ({ kid }) =>
        kid === 'uts-token-00-revoked-fixture-key' ? 'revoked' : 'live',
    });

    await handler.broadcastEvent(makeEvent(7));
    expect(open.close).toHaveBeenCalledWith(1008, 'Session revoked');
    expect(parseSentMessages(open)).toEqual([]);
  });

  it('closes a UTS socket with a retryable code while the feed is unavailable', async () => {
    const open = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({
        filters: { sessionId: SESSION_ID },
        connectedAt: 0,
        utsSid: 'abcdefab-0000-4000-8000-000000000001',
        utsSub: 'user-1',
        utsIssuedAt: 1_700_000_000,
        utsAuthorizedAt: Date.now(),
        utsRevocationCheckedAt: Date.now() - 31_000,
      }),
      serializeAttachment: vi.fn(),
    });
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([open]);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      checkUtsRevoked: async () => 'unavailable',
    });

    await handler.broadcastEvent(makeEvent(7));
    expect(open.close).toHaveBeenCalledWith(1013, 'Session check unavailable');
    expect(parseSentMessages(open)).toEqual([]);
  });
});

describe('broadcastEvent fan-out', () => {
  const matchingFilters = { sessionId: SESSION_ID };

  function utsAttachment(filters: StreamFilters = matchingFilters) {
    const now = Date.now();
    return {
      filters,
      connectedAt: now,
      utsSid: 'abcdefab-0000-4000-8000-000000000001',
      utsSub: 'user-1',
      utsIssuedAt: 1_700_000_000,
      utsAuthorizedAt: now,
      utsRevocationCheckedAt: now - 31_000,
    };
  }

  it('frames each broadcast once without per-client JSON round trips', async () => {
    const payload = JSON.stringify({ value: 'x'.repeat(1000) });
    const event = makeEvent(7, payload);
    const sockets = Array.from({ length: 3 }, () =>
      Object.assign(makeFakeWebSocket(), {
        deserializeAttachment: () => ({ filters: matchingFilters, connectedAt: 0 }),
      })
    );
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue(sockets);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);
    const parseSpy = vi.spyOn(JSON, 'parse');
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    try {
      await handler.broadcastEvent(event);
      expect(parseSpy.mock.calls.filter(([value]) => value === payload)).toEqual([]);
      expect(
        stringifySpy.mock.calls.filter(([value]) => typeof value === 'object' && value !== null)
      ).toEqual([]);
    } finally {
      parseSpy.mockRestore();
      stringifySpy.mockRestore();
    }
    expect(sockets.map(socket => socket.sentMessages)).toEqual([
      [sockets[0].sentMessages[0]],
      [sockets[0].sentMessages[0]],
      [sockets[0].sentMessages[0]],
    ]);
    expect(parseSentMessages(sockets[0])).toEqual([formatStreamEvent(event, SESSION_ID)]);
  });

  it('skips UTS revocation checks for sockets filtered out of the event', async () => {
    const check = vi.fn(async () => 'live' as const);
    const open = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => utsAttachment({ sessionId: SESSION_ID, eventTypes: ['error'] }),
    });
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([open]);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      checkUtsRevoked: check,
    });

    await handler.broadcastEvent(makeEvent(7));

    expect(check).not.toHaveBeenCalled();
    expect(open.close).not.toHaveBeenCalled();
    expect(open.sentMessages).toEqual([]);
  });

  it('delivers synchronously to non-due sockets while due UTS rechecks are pending', async () => {
    const pending = Promise.withResolvers<'live'>();
    const dueSocket = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => utsAttachment(),
    });
    const readySocket = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({
        ...utsAttachment(),
        utsRevocationCheckedAt: Date.now(),
      }),
    });
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([dueSocket, readySocket]);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      checkUtsRevoked: () => pending.promise,
    });

    const broadcasting = handler.broadcastEvent(makeEvent(7));
    expect(readySocket.sentMessages).toHaveLength(1);
    expect(dueSocket.sentMessages).toEqual([]);

    pending.resolve('live');
    await broadcasting;
    expect(dueSocket.sentMessages).toHaveLength(1);
  });

  it('revalidates due UTS sockets concurrently', async () => {
    const gates = [Promise.withResolvers<'live'>(), Promise.withResolvers<'live'>()];
    let call = 0;
    const sockets = Array.from({ length: 2 }, () =>
      Object.assign(makeFakeWebSocket(), {
        deserializeAttachment: () => utsAttachment(),
      })
    );
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue(sockets);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      checkUtsRevoked: () => gates[call++].promise,
    });

    const broadcasting = handler.broadcastEvent(makeEvent(7));
    await Promise.resolve();
    await Promise.resolve();
    expect(call).toBe(2);

    gates[0].resolve('live');
    gates[1].resolve('live');
    await broadcasting;
    expect(sockets.map(socket => socket.sentMessages.length)).toEqual([1, 1]);
  });

  it('isolates a failing due UTS recheck so other sockets still receive the frame', async () => {
    let reads = 0;
    const failingSocket = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => {
        reads++;
        if (reads > 1) throw new Error('attachment read failed');
        return utsAttachment();
      },
    });
    const healthySocket = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => utsAttachment(),
    });
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([failingSocket, healthySocket]);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      checkUtsRevoked: async () => 'live',
    });

    await handler.broadcastEvent(makeEvent(7));

    expect(failingSocket.sentMessages).toEqual([]);
    expect(healthySocket.sentMessages).toHaveLength(1);
  });
});

describe('stream handler handleStreamRequest', () => {
  const OriginalResponse = Response;

  beforeAll(() => {
    vi.stubGlobal(
      'Response',
      vi.fn(function Response(body?: BodyInit | null, init?: ResponseInit) {
        if (init && init.status === 101) {
          const r = new OriginalResponse(body, { ...init, status: 200 });
          Object.defineProperty(r, 'status', { value: 101 });
          (r as unknown as Record<string, unknown>).webSocket = init.webSocket;
          return r;
        }
        return new OriginalResponse(body, init);
      })
    );
  });

  afterAll(() => {
    vi.stubGlobal('Response', OriginalResponse);
  });

  function mockWebSocketPair(serverWs: WebSocket): void {
    // @ts-expect-error WebSocketPair is a Workers runtime global
    globalThis.WebSocketPair = vi.fn(function WebSocketPair() {
      return [{}, serverWs];
    });
  }

  function mockWebSocketPairSequence(servers: WebSocket[]): void {
    let next = 0;
    // @ts-expect-error WebSocketPair is a Workers runtime global
    globalThis.WebSocketPair = vi.fn(function WebSocketPair() {
      return [{}, servers[next++]];
    });
  }

  function utsStreamRequest(path = '/stream'): Request {
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const headers = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(headers, {
      sid: 'abcdefab-0000-4000-8000-000000000001',
      sub: 'user-1',
      issuedAt: expiresAt - 60,
      expiresAt,
    });
    return new Request(`https://example.com${path}`, { headers });
  }

  it('rejects a stream upgrade with 429 when 32 open stream sockets are connected', async () => {
    const sockets = Array.from({ length: 32 }, () => makeFakeWebSocket());
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue(sockets);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);

    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('1');
    expect(state.acceptWebSocket).not.toHaveBeenCalled();
    expect(serverWs.sentMessages).toEqual([]);
  });

  it('accepts a stream upgrade when only non-OPEN sockets fill the connection cap', async () => {
    const sockets = [
      ...Array.from({ length: 31 }, () => makeFakeWebSocket()),
      Object.assign(makeFakeWebSocket(), { readyState: WebSocket.CLOSED }),
      Object.assign(makeFakeWebSocket(), { readyState: WebSocket.CLOSING }),
    ];
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue(sockets);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);

    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(response.status).toBe(101);
    expect(state.acceptWebSocket).toHaveBeenCalledOnce();
    await drainBackgroundWork();
  });

  it('rejects the ninth concurrent replay with 429 while replay=false ignores the replay cap', async () => {
    const servers = Array.from({ length: 10 }, () => makeFakeWebSocket());
    mockWebSocketPairSequence(servers);
    const state = makeFakeState();
    const arm = Promise.withResolvers<void>();
    const makeHandler = () =>
      createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
        armUtsSocketAlarm: () => arm.promise,
      });

    const connecting = Array.from({ length: 8 }, () =>
      makeHandler().handleStreamRequest(utsStreamRequest())
    );
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(8);

    const rejected = await makeHandler().handleStreamRequest(utsStreamRequest());
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get('Retry-After')).toBe('1');
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(8);

    const skippedReplay = await makeHandler().handleStreamRequest(
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(skippedReplay.status).toBe(101);
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(9);

    arm.resolve();
    await Promise.all(connecting);
    await drainBackgroundWork();

    const reconnected = await makeHandler().handleStreamRequest(utsStreamRequest());
    expect(reconnected.status).toBe(101);
    await drainBackgroundWork();
  });

  it('releases a reserved replay slot when arming the revocation alarm fails', async () => {
    const servers = Array.from({ length: 11 }, () => makeFakeWebSocket());
    mockWebSocketPairSequence(servers);
    const state = makeFakeState();
    const failing = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      armUtsSocketAlarm: async () => {
        throw new Error('alarm failed');
      },
    });

    const failed = await failing.handleStreamRequest(utsStreamRequest());
    expect(failed.status).toBe(500);
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(1);

    const arm = Promise.withResolvers<void>();
    const makeHandler = () =>
      createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
        armUtsSocketAlarm: () => arm.promise,
      });
    const connecting = Array.from({ length: 8 }, () =>
      makeHandler().handleStreamRequest(utsStreamRequest())
    );
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(9);

    const rejected = await makeHandler().handleStreamRequest(utsStreamRequest());
    expect(rejected.status).toBe(429);
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(9);

    arm.resolve();
    await Promise.all(connecting);
    await drainBackgroundWork();

    const reconnected = await makeHandler().handleStreamRequest(utsStreamRequest());
    expect(reconnected.status).toBe(101);
    await drainBackgroundWork();
  });

  it('rejects a grant that is already expired when history hydration hands over the upgrade', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    const handler = createStreamHandler(state, makeFakeEventQueries([makeEvent(1)]), SESSION_ID);
    const expiresAt = Math.floor(Date.now() / 1000);
    const headers = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(headers, {
      sid: 'abcdefab-0000-4000-8000-000000000001',
      sub: 'user-1',
      issuedAt: expiresAt - 60,
      expiresAt,
    });

    const response = await connect(handler, new Request('https://example.com/stream', { headers }));

    expect(response.status).toBe(401);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();
    expect(serverWs.sentMessages).toEqual([]);
  });

  it('rejects partial UTS headers instead of accepting the socket as legacy', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    const handler = createStreamHandler(state, makeFakeEventQueries([makeEvent(1)]), SESSION_ID);
    const headers = new Headers({ Upgrade: 'websocket', 'x-kilo-uts-sub': 'user-1' });

    const response = await connect(handler, new Request('https://example.com/stream', { headers }));

    expect(response.status).toBe(401);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();
    expect(serverWs.sentMessages).toEqual([]);
  });

  it('frames bootstrap snapshot and ancillary payloads without parsing their JSON', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const prepPayload = JSON.stringify({ step: 'setup' });
    const ancillaryPayload = JSON.stringify({ note: 'ancillary' });
    const preparation = {
      ...makeEvent(4, prepPayload),
      stream_event_type: 'preparing',
    };
    const ancillary = makeEvent(5, ancillaryPayload);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      getUpdateCursor: () => 9,
      getPreparationSnapshots: async () => [preparation],
      getAncillaryBootstrap: async () => ({ events: [ancillary], omittedItemCount: 1 }),
    });
    const parseSpy = vi.spyOn(JSON, 'parse');

    try {
      await connect(
        handler,
        new Request('https://example.com/stream', {
          headers: { Upgrade: 'websocket' },
        })
      );
      expect(
        parseSpy.mock.calls.filter(([value]) => value === prepPayload || value === ancillaryPayload)
      ).toEqual([]);
    } finally {
      parseSpy.mockRestore();
    }
    const frames = parseSentMessages(serverWs);
    expect(frames.find(frame => frame.streamEventType === 'preparing')).toMatchObject({
      eventId: 4,
      data: { step: 'setup' },
    });
    expect(frames.find(frame => frame.streamEventType === 'output')).toMatchObject({
      eventId: 5,
      data: { note: 'ancillary' },
    });
  });

  it('does not send ancillary events or bootstrap status after the grant expires during a read', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const clock = vi.spyOn(Date, 'now').mockReturnValue((expiresAt - 1) * 1000);
    try {
      const headers = new Headers({ Upgrade: 'websocket' });
      setUtsSocketHeaders(headers, {
        sid: 'abcdefab-0000-4000-8000-000000000001',
        sub: 'user-1',
        issuedAt: expiresAt - 60,
        expiresAt,
      });
      const ancillary = Promise.withResolvers<{
        events: StoredEvent[];
        omittedItemCount: number;
      }>();
      const readStarted = Promise.withResolvers<void>();
      const handler = createStreamHandler(
        makeFakeState(),
        makeFakeEventQueries([makeEvent(1)]),
        SESSION_ID,
        {
          getAncillaryBootstrap: async () => {
            readStarted.resolve();
            return ancillary.promise;
          },
        }
      );
      const connecting = handler.handleStreamRequest(
        new Request('https://example.com/stream?bootstrap=true', { headers })
      );
      await readStarted.promise;
      clock.mockReturnValue(expiresAt * 1000);
      ancillary.resolve({ events: [makeEvent(2)], omittedItemCount: 0 });
      await connecting;
      await drainBackgroundWork();

      expect(parseSentMessages(serverWs).map(frame => frame.eventId)).toEqual([1]);
      expect(serverWs.close).toHaveBeenCalledExactlyOnceWith(1008, 'Session expired');
    } finally {
      clock.mockRestore();
    }
  });

  it('returns 101 before deferred pre-replay work and bootstrap reads settle', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const queries = makeFakeEventQueries([makeEvent(1)]);
    const iterate = vi.spyOn(queries, 'iterateByFilters');
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const ancillary = Promise.withResolvers<{
      events: StoredEvent[];
      omittedItemCount: number;
    }>();
    const ancillaryStarted = Promise.withResolvers<void>();
    const deriveSessionStatus = vi.fn(async () => ({ type: 'idle' as const }));
    const handler = createStreamHandler(state, queries, SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
      getAncillaryBootstrap: () => {
        ancillaryStarted.resolve();
        return ancillary.promise;
      },
      deriveSessionStatus,
    });
    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream?bootstrap=true', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(response.status).toBe(101);
    expect(iterate).not.toHaveBeenCalled();
    await prepareStarted.promise;
    expect(iterate).not.toHaveBeenCalled();
    expect(deriveSessionStatus).not.toHaveBeenCalled();
    prepare.resolve();
    await ancillaryStarted.promise;
    expect(parseSentMessages(serverWs).map(frame => frame.eventId)).toEqual([1]);
    expect(deriveSessionStatus).not.toHaveBeenCalled();
    ancillary.resolve({ events: [makeEvent(2)], omittedItemCount: 3 });
    await drainBackgroundWork();

    const frames = parseSentMessages(serverWs);
    expect(frames.map(frame => frame.streamEventType)).toEqual([
      'output',
      'output',
      'connected',
      'bootstrap.complete',
    ]);
    expect(frames[2]?.data).toMatchObject({
      bootstrapPending: true,
      ancillaryOmittedItemCount: 3,
    });
  });

  it('holds scheduling-gap and replay broadcasts and dedups replay cursors', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, afterCursor: 0 };
    const attachment = { filters, connectedAt: 0 };
    const rows: StoredEvent[] = [
      { ...makeEvent(1, makePayload(1024 * 1024)), mutation_cursor: 1 },
      { ...makeEvent(2), mutation_cursor: 2 },
    ];
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const handler = createStreamHandler(state, makeFakeEventQueries(rows), SESSION_ID, {
      prepareReplay: () => prepare.promise,
      getUpdateCursor: () => 2,
    });
    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream?afterCursor=0', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(101);

    await handler.broadcastEvent({ ...makeEvent(2), mutation_cursor: 2 });
    await handler.broadcastEvent({ ...makeEvent(3), mutation_cursor: 3 });
    expect(serverWs.sentMessages).toEqual([]);
    const send = serverWs.send.bind(serverWs);
    let injected = false;
    vi.spyOn(serverWs, 'send').mockImplementation(message => {
      send(message);
      if (injected) return;
      injected = true;
      void handler.broadcastEvent({ ...makeEvent(5), mutation_cursor: 5 });
    });
    prepare.resolve();
    await drainBackgroundWork();

    expect(
      parseSentMessages(serverWs)
        .filter(frame => frame.eventId > 0)
        .map(frame => [frame.eventId, frame.cursor])
    ).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      [5, 5],
    ]);
    await handler.broadcastEvent({ ...makeEvent(6), mutation_cursor: 6 });
    expect(
      parseSentMessages(serverWs)
        .filter(frame => frame.eventId > 0)
        .map(frame => frame.eventId)
    ).toEqual([1, 2, 3, 5, 6]);
  });

  it('keeps a replay slot reserved through deferred preparation', async () => {
    const servers = Array.from({ length: 9 }, () => makeFakeWebSocket());
    mockWebSocketPairSequence(servers);
    const state = makeFakeState();
    const prepareStarted = Array.from({ length: 8 }, () => Promise.withResolvers<void>());
    const prepare = Array.from({ length: 8 }, () => Promise.withResolvers<void>());
    const handlers = prepare.map((pending, i) =>
      createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
        prepareReplay: () => {
          prepareStarted[i].resolve();
          return pending.promise;
        },
      })
    );

    const responses = await Promise.all(
      handlers.map(handler =>
        handler.handleStreamRequest(
          new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
        )
      )
    );
    expect(responses.map(response => response.status)).toEqual(Array(8).fill(101));
    await Promise.all(prepareStarted.map(started => started.promise));

    const rejected = await createStreamHandler(
      state,
      makeFakeEventQueries([]),
      SESSION_ID
    ).handleStreamRequest(
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );
    expect(rejected.status).toBe(429);
    expect(state.acceptWebSocket).toHaveBeenCalledTimes(8);

    for (const pending of prepare) pending.resolve();
    await drainBackgroundWork();

    const admitted = await createStreamHandler(
      state,
      makeFakeEventQueries([]),
      SESSION_ID
    ).handleStreamRequest(
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );
    expect(admitted.status).toBe(101);
    await drainBackgroundWork();
  });

  it('keeps synthetic events during preparation for replay=false fromId clients', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, fromId: 5 as EventId };
    const attachment = { filters, connectedAt: 0 };
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
    });
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?replay=false&fromId=5', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await prepareStarted.promise;
    await handler.broadcastEvent({
      ...makeEvent(0, JSON.stringify({ live: true })),
      stream_event_type: 'cloud.sandbox.status',
    });
    prepare.resolve();
    await connecting;
    await drainBackgroundWork();

    expect(
      parseSentMessages(serverWs).some(
        frame => frame.streamEventType === 'cloud.sandbox.status' && frame.data.live === true
      )
    ).toBe(true);
  });

  it('closes a preparing socket with 1013 when live holds pass the limit', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, fromId: 5 as EventId };
    const attachment = { filters, connectedAt: 0 };
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    vi.spyOn(serverWs, 'close').mockImplementation(() => {
      serverWs.readyState = WebSocket.CLOSED;
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const onSocketClosed = vi.fn();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
      onSocketClosed,
    });
    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream?fromId=5', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(101);
    await prepareStarted.promise;
    for (let cursor = 1; cursor <= 2_001; cursor++) {
      await handler.broadcastEvent({ ...makeEvent(1), mutation_cursor: cursor });
    }
    expect(serverWs.close).toHaveBeenCalledExactlyOnceWith(1013, 'Live events outpaced replay');
    expect(onSocketClosed).toHaveBeenCalledExactlyOnceWith(serverWs);
    prepare.resolve();
    await drainBackgroundWork();
  });

  it('delivers an update to an existing row during preparation on a fromId reconnect', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, fromId: 5 as EventId };
    const attachment = { filters, connectedAt: 0 };
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
      getUpdateCursor: () => 10,
    });
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?fromId=5', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await prepareStarted.promise;
    await handler.broadcastEvent({ ...makeEvent(3), mutation_cursor: 10 });
    prepare.resolve();
    await connecting;
    await drainBackgroundWork();

    expect(
      parseSentMessages(serverWs)
        .filter(frame => frame.eventId > 0)
        .map(frame => frame.eventId)
    ).toEqual([3]);
  });

  it('drops historical preparation broadcasts for replay=false clients', async () => {
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
    });
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await prepareStarted.promise;
    await handler.broadcastEvent({ ...makeEvent(4), mutation_cursor: 4 }, { historical: true });
    prepare.resolve();
    await connecting;
    await drainBackgroundWork();

    expect(serverWs.close).not.toHaveBeenCalled();
    expect(parseSentMessages(serverWs).filter(frame => frame.eventId > 0)).toEqual([]);
  });

  it('delivers live preparation events to replay=false clients', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID };
    const attachment = { filters, connectedAt: 0 };
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    let cursor = 2;
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
      getUpdateCursor: () => cursor,
    });
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await prepareStarted.promise;
    await handler.broadcastEvent({ ...makeEvent(4), mutation_cursor: 4 });
    cursor = 4;
    prepare.resolve();
    await connecting;
    await drainBackgroundWork();

    expect(
      parseSentMessages(serverWs)
        .filter(frame => frame.eventId > 0)
        .map(frame => [frame.eventId, frame.cursor])
    ).toEqual([[4, 4]]);
    expect(
      parseSentMessages(serverWs).find(frame => frame.streamEventType === 'connected')?.cursor
    ).toBe(4);
  });

  it('drops historical preparation broadcasts without overflowing the connecting socket', async () => {
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
    });
    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );
    expect(response.status).toBe(101);
    await prepareStarted.promise;
    for (let id = 1; id <= 2_001; id++) {
      await handler.broadcastEvent({ ...makeEvent(id), mutation_cursor: id }, { historical: true });
    }
    prepare.resolve();
    await drainBackgroundWork();

    expect(serverWs.close).not.toHaveBeenCalled();
    expect(parseSentMessages(serverWs).filter(frame => frame.eventId > 0)).toEqual([]);
  });

  it.each([
    ['afterCursor', 'afterCursor=0'],
    ['replay=false afterCursor', 'replay=false&afterCursor=5'],
  ])('keeps synthetic events during preparation for %s clients', async (_name, query) => {
    const filters = parseStreamFilters(new URL(`https://example.com/stream?${query}`), SESSION_ID);
    const attachment = { filters, connectedAt: 0 };
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: () => {
        prepareStarted.resolve();
        return prepare.promise;
      },
      getUpdateCursor: () => 2,
    });
    const connecting = handler.handleStreamRequest(
      new Request(`https://example.com/stream?${query}`, {
        headers: { Upgrade: 'websocket' },
      })
    );
    await prepareStarted.promise;
    const live = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);
    await live.broadcastEvent({
      ...makeEvent(0, JSON.stringify({ live: true })),
      stream_event_type: 'cloud.sandbox.status',
      mutation_cursor: 1,
    });
    prepare.resolve();
    await connecting;
    await drainBackgroundWork();

    expect(
      parseSentMessages(serverWs).some(
        frame => frame.streamEventType === 'cloud.sandbox.status' && frame.data.live === true
      )
    ).toBe(true);
  });

  it('keeps synthetic events broadcast during afterCursor replay flush', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, afterCursor: 0 };
    const attachment = { filters, connectedAt: 0 };
    const rows: StoredEvent[] = [{ ...makeEvent(1, makePayload(1024 * 1024)), mutation_cursor: 1 }];
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const handler = createStreamHandler(state, makeFakeEventQueries(rows), SESSION_ID, {
      getUpdateCursor: () => 2,
    });
    const live = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);
    const send = serverWs.send.bind(serverWs);
    vi.spyOn(serverWs, 'send').mockImplementationOnce(message => {
      send(message);
      queueMicrotask(() => {
        void live.broadcastEvent({
          ...makeEvent(0, JSON.stringify({ live: true })),
          stream_event_type: 'cloud.sandbox.status',
          mutation_cursor: 1,
        });
      });
    });
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?afterCursor=0', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await connecting;
    await drainBackgroundWork();

    expect(
      parseSentMessages(serverWs).some(
        frame => frame.streamEventType === 'cloud.sandbox.status' && frame.data.live === true
      )
    ).toBe(true);
  });

  it('drops historical broadcasts while a socket is replaying without overflowing', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, afterCursor: 0 };
    const attachment = { filters, connectedAt: 0 };
    const rows: StoredEvent[] = [{ ...makeEvent(1, makePayload(1024 * 1024)), mutation_cursor: 1 }];
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const handler = createStreamHandler(state, makeFakeEventQueries(rows), SESSION_ID, {
      getUpdateCursor: () => 1,
    });
    const live = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);
    const send = serverWs.send.bind(serverWs);
    vi.spyOn(serverWs, 'send').mockImplementationOnce(message => {
      send(message);
      queueMicrotask(() => {
        for (let id = 1; id <= 2_001; id++) {
          void live.broadcastEvent(
            { ...makeEvent(2), mutation_cursor: 10 + id },
            { historical: true }
          );
        }
      });
    });
    const response = await handler.handleStreamRequest(
      new Request('https://example.com/stream?afterCursor=0', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(response.status).toBe(101);
    await drainBackgroundWork();

    expect(serverWs.close).not.toHaveBeenCalled();
    expect(
      parseSentMessages(serverWs)
        .filter(frame => frame.eventId > 0)
        .map(frame => frame.eventId)
    ).toEqual([1]);
  });

  it('does not resume replay after a preparing hold overflowed', async () => {
    const filters: StreamFilters = { sessionId: SESSION_ID, fromId: 5 as EventId };
    const attachment = { filters, connectedAt: 0 };
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => attachment,
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const prepare = Promise.withResolvers<void>();
    const prepareStarted = Promise.withResolvers<void>();
    const handler = createStreamHandler(
      state,
      makeFakeEventQueries([makeEvent(6), makeEvent(7)]),
      SESSION_ID,
      {
        prepareReplay: () => {
          prepareStarted.resolve();
          return prepare.promise;
        },
        getUpdateCursor: () => 7,
      }
    );
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?fromId=5', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await prepareStarted.promise;
    for (let cursor = 1; cursor <= 2_001; cursor++) {
      await handler.broadcastEvent({ ...makeEvent(1), mutation_cursor: cursor });
    }
    expect(serverWs.close).toHaveBeenCalledWith(1013, 'Live events outpaced replay');
    prepare.resolve();
    await connecting;
    await drainBackgroundWork();

    expect(parseSentMessages(serverWs).filter(frame => frame.eventId > 0)).toEqual([]);
  });

  it('notifies attendance cleanup when deferred preparation closes the socket', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const onSocketClosed = vi.fn();
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: async () => {
        throw new Error('history preparation failed');
      },
      onSocketClosed,
    });

    const response = await connect(
      handler,
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );

    expect(response.status).toBe(101);
    expect(serverWs.close).toHaveBeenCalledWith(1011, 'Stream handshake failed');
    expect(onSocketClosed).toHaveBeenCalledExactlyOnceWith(serverWs);
  });

  it('closes a deferred socket when authorization expires while preparation is blocked', async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const clock = vi.spyOn(Date, 'now').mockReturnValue((expiresAt - 1) * 1000);
    try {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const headers = new Headers({ Upgrade: 'websocket' });
      setUtsSocketHeaders(headers, {
        sid: 'abcdefab-0000-4000-8000-000000000001',
        sub: 'user-1',
        issuedAt: expiresAt - 60,
        expiresAt,
      });
      const prepare = Promise.withResolvers<void>();
      const prepareStarted = Promise.withResolvers<void>();
      const handler = createStreamHandler(
        makeFakeState(),
        makeFakeEventQueries([makeEvent(1)]),
        SESSION_ID,
        {
          prepareReplay: () => {
            prepareStarted.resolve();
            return prepare.promise;
          },
        }
      );
      const response = await handler.handleStreamRequest(
        new Request('https://example.com/stream', { headers })
      );
      expect(response.status).toBe(101);
      await prepareStarted.promise;
      clock.mockReturnValue(expiresAt * 1000);
      prepare.resolve();
      await drainBackgroundWork();

      expect(serverWs.sentMessages).toEqual([]);
      expect(serverWs.close).toHaveBeenCalledExactlyOnceWith(1008, 'Session expired');
    } finally {
      clock.mockRestore();
    }
  });

  it('closes the upgraded socket when deferred preparation fails', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      prepareReplay: async () => {
        throw new Error('history preparation failed');
      },
    });

    const response = await connect(
      handler,
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );

    expect(response.status).toBe(101);
    expect(serverWs.close).toHaveBeenCalledWith(1011, 'Stream handshake failed');
  });

  it('rejects invalid filter values before accepting the socket', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID);

    const response = await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=not-an-event', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(response.status).toBe(400);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();
    expect(serverWs.sentMessages).toEqual([]);
  });

  it('closes the upgraded socket when a deferred snapshot fails', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const transient = Object.assign(new Error('Durable Object reset'), { retryable: true });
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveCloudStatus: async () => {
        throw transient;
      },
    });

    const response = await connect(
      handler,
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );

    expect(response.status).toBe(101);
    expect(serverWs.close).toHaveBeenCalledWith(1011, 'Stream handshake failed');
  });

  it('closes the upgraded socket rather than leaving it hanging when a snapshot fails', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveCloudStatus: async () => {
        throw new Error('status projection failed');
      },
    });

    const response = await connect(
      handler,
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );

    expect(response.status).toBe(101);
    expect(serverWs.close).toHaveBeenCalledWith(1011, 'Stream handshake failed');
  });

  it('sends bare preparing cloud status in the synthetic connected event', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      deriveCloudStatus: async () => ({ type: 'preparing' }),
    });

    const request = new Request('https://example.com/stream', {
      headers: { Upgrade: 'websocket' },
    });
    await connect(handler, request);

    const connectedMessage = serverWs.sentMessages.find(m => {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.streamEventType === 'connected';
    });
    expect(connectedMessage).toBeDefined();
    const parsed = JSON.parse(connectedMessage!) as Record<string, unknown>;
    expect(parsed.data).toEqual({ cloudStatus: { type: 'preparing' } });
  });

  it.each(['', '&fromId=0', '&replay=false'])(
    'finishes negotiated bootstrap after all state snapshots: %s',
    async suffix => {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const notifications = vi.fn();
      const errors = vi.fn();
      const observed = createServiceState({ rootSessionId: 'root-1', onError: errors });
      observed.subscribe(notifications);
      observed.beginReplay();
      const handler = createStreamHandler(
        makeFakeState(),
        makeFakeEventQueries([
          makeKiloEvent(1, 'session.error', { sessionID: 'root-1', error: 'Old overload' }),
          makeKiloEvent(2, 'session.status', { sessionID: 'root-1', status: { type: 'busy' } }),
          makeKiloEvent(3, 'session.status', { sessionID: 'root-1', status: { type: 'idle' } }),
        ]),
        SESSION_ID,
        {
          deriveCloudStatus: async () => ({ type: 'preparing' }),
          readPendingInteractions: () => ({
            questions: [
              {
                id: 'current-question',
                sessionID: 'root-1',
                questions: [
                  {
                    question: 'Continue?',
                    header: 'Approval',
                    options: [{ label: 'Yes', description: 'Continue the turn' }],
                  },
                ],
              },
            ],
            permissions: [],
          }),
          getPreparationSnapshots: async () => [
            {
              ...makeEvent(4, JSON.stringify({ step: 'setup_commands', message: 'Current setup' })),
              stream_event_type: 'preparing',
            },
          ],
          deriveQueuedMessages: async () => [
            {
              messageId: 'current-message',
              content: 'Current prompt',
              timestamp: 10,
              delivery: 'queued',
            },
          ],
          getAvailableCommands: async () => ({ commands: [] }),
        }
      );
      await connect(
        handler,
        new Request(`https://example.com/stream?bootstrap=true${suffix}`, {
          headers: { Upgrade: 'websocket' },
        })
      );
      const frames = parseSentMessages(serverWs);
      expect(
        frames.find(frame => frame.streamEventType === 'connected')?.data.bootstrapPending
      ).toBe(true);
      expect(frames.at(-1)).toMatchObject({
        eventId: 0,
        streamEventType: 'bootstrap.complete',
        data: {},
      });
      expect(frames.slice(-4).map(frame => frame.streamEventType)).toEqual([
        'preparing',
        'cloud.message.queued',
        'commands.available',
        'bootstrap.complete',
      ]);
      for (const message of serverWs.sentMessages.slice(0, -1)) {
        processSdkFrame(observed, JSON.parse(message));
        expect(notifications).not.toHaveBeenCalled();
        expect(errors).not.toHaveBeenCalled();
      }
      observed.endReplay();
      expect(notifications).toHaveBeenCalledTimes(1);
      expect(observed.getStatus()).toEqual({ type: 'idle' });
      expect(observed.getCloudStatus()).toMatchObject({
        type: 'preparing',
        step: 'setup_commands',
      });
      expect(observed.getQuestion()?.requestId).toBe('current-question');
      expect(observed.getPendingMessages().get('current-message')).toEqual({ status: 'queued' });
      expect(errors).not.toHaveBeenCalled();
    }
  );

  it('sends cached commands.available on connect when no eventTypes filter is set', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      getAvailableCommands: async () => ({
        commands: [{ name: 'review', description: 'Review code', hints: [] }],
      }),
    });

    const request = new Request('https://example.com/stream', {
      headers: { Upgrade: 'websocket' },
    });
    await connect(handler, request);

    const catalogMessage = serverWs.sentMessages.find(m => {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.streamEventType === 'commands.available';
    });
    expect(catalogMessage).toBeDefined();
    const parsed = JSON.parse(catalogMessage!) as Record<string, unknown>;
    expect((parsed.data as Record<string, unknown>).commands).toEqual([
      { name: 'review', description: 'Review code', hints: [] },
    ]);
  });

  it('replays the catalog bound status so a bounded catalog reaches the client', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      getAvailableCommands: async () => ({
        commands: [{ name: 'review', description: 'Review code', hints: [] }],
        catalogStatus: { dropped: 7, overLimit: false },
      }),
    });

    const request = new Request('https://example.com/stream', {
      headers: { Upgrade: 'websocket' },
    });
    await connect(handler, request);

    const catalogMessage = serverWs.sentMessages.find(m => {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.streamEventType === 'commands.available';
    });
    expect(catalogMessage).toBeDefined();
    const parsed = JSON.parse(catalogMessage!) as Record<string, unknown>;
    expect(parsed.data).toEqual({
      commands: [{ name: 'review', description: 'Review code', hints: [] }],
      catalogStatus: { dropped: 7, overLimit: false },
    });
  });

  it('skips commands.available on connect when eventTypes excludes it', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      getAvailableCommands: async () => ({
        commands: [{ name: 'review', description: 'Review code', hints: [] }],
      }),
    });

    const request = new Request('https://example.com/stream?eventTypes=output', {
      headers: { Upgrade: 'websocket' },
    });
    await connect(handler, request);

    const catalogMessage = serverWs.sentMessages.find(m => {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.streamEventType === 'commands.available';
    });
    expect(catalogMessage).toBeUndefined();
  });

  it('sends commands.available on connect when eventTypes explicitly includes it', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      getAvailableCommands: async () => ({
        commands: [{ name: 'review', description: 'Review code', hints: [] }],
      }),
    });

    const request = new Request('https://example.com/stream?eventTypes=output,commands.available', {
      headers: { Upgrade: 'websocket' },
    });
    await connect(handler, request);

    const catalogMessage = serverWs.sentMessages.find(m => {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.streamEventType === 'commands.available';
    });
    expect(catalogMessage).toBeDefined();
  });

  it('emits default commands when getAvailableCommands returns defaults', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const eq = makeFakeEventQueries([]);
    const handler = createStreamHandler(makeFakeState(), eq, SESSION_ID, {
      getAvailableCommands: async () => ({ commands: DEFAULT_SLASH_COMMANDS }),
    });

    const request = new Request('https://example.com/stream', {
      headers: { Upgrade: 'websocket' },
    });
    await connect(handler, request);

    const catalogMessage = serverWs.sentMessages.find(m => {
      const parsed = JSON.parse(m) as Record<string, unknown>;
      return parsed.streamEventType === 'commands.available';
    });
    expect(catalogMessage).toBeDefined();
    const parsed = JSON.parse(catalogMessage!) as Record<string, unknown>;
    expect((parsed.data as Record<string, unknown>).commands).toEqual(DEFAULT_SLASH_COMMANDS);
  });

  it('checks the eventTypes filter before deriving the hosted storage state', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const deriveHostedStorageLimit = vi.fn(async () => true);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveHostedStorageLimit,
    });

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=output', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(deriveHostedStorageLimit).not.toHaveBeenCalled();
    expect(
      parseSentMessages(serverWs).some(frame => frame.streamEventType === 'cloud.hosted.status')
    ).toBe(false);
  });

  it('sends the hosted storage state before bootstrap.complete when the filter allows it', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const deriveHostedStorageLimit = vi.fn(async () => true);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveHostedStorageLimit,
    });

    await connect(
      handler,
      new Request(
        'https://example.com/stream?bootstrap=true&eventTypes=output,cloud.hosted.status',
        {
          headers: { Upgrade: 'websocket' },
        }
      )
    );

    const frames = parseSentMessages(serverWs);
    expect(deriveHostedStorageLimit).toHaveBeenCalledTimes(1);
    const hosted = frames.find(frame => frame.streamEventType === 'cloud.hosted.status');
    expect(hosted?.data).toEqual({ cloudSessionId: SESSION_ID, hostedStorageLimit: true });
    expect(frames.at(-1)?.streamEventType).toBe('bootstrap.complete');
  });

  it('keeps bootstrap.complete when deriving the hosted storage state fails', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveHostedStorageLimit: async () => {
        throw new Error('hosted state unavailable');
      },
    });

    await connect(
      handler,
      new Request('https://example.com/stream?bootstrap=true', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const frames = parseSentMessages(serverWs);
    expect(frames.some(frame => frame.streamEventType === 'cloud.hosted.status')).toBe(false);
    expect(frames.at(-1)?.streamEventType).toBe('bootstrap.complete');
  });

  it('sends the sandbox status snapshot after preparation snapshots and before bootstrap.complete', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const snapshot = {
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 1_700_000_000_000,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    } as const;
    const preparation = {
      ...makeEvent(4, JSON.stringify({ step: 'setup' })),
      stream_event_type: 'preparing',
    };
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      getPreparationSnapshots: async () => [preparation],
      getSandboxStatus: async () => snapshot,
    });

    await connect(
      handler,
      new Request(
        'https://example.com/stream?bootstrap=true&eventTypes=preparing,cloud.sandbox.status',
        {
          headers: { Upgrade: 'websocket' },
        }
      )
    );

    const frames = parseSentMessages(serverWs);
    const types = frames.map(frame => frame.streamEventType);
    const preparationIndex = types.indexOf('preparing');
    const sandboxIndex = types.indexOf('cloud.sandbox.status');
    const bootstrapIndex = types.lastIndexOf('bootstrap.complete');
    expect(preparationIndex).toBeGreaterThanOrEqual(0);
    expect(sandboxIndex).toBeGreaterThan(preparationIndex);
    expect(bootstrapIndex).toBeGreaterThan(sandboxIndex);
    expect(frames[sandboxIndex]).toMatchObject({
      eventId: 0,
      sessionId: SESSION_ID,
      streamEventType: 'cloud.sandbox.status',
      data: snapshot,
    });
  });

  it('skips the sandbox status snapshot when eventTypes excludes it', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const getSandboxStatus = vi.fn(
      async () =>
        ({
          status: 'active',
          provider: 'Cloudflare',
          observedAt: 1_700_000_000_000,
          detailCode: 'sandbox_ready',
          inactivityTimeoutMs: null,
          estimatedSleepAt: null,
        }) as const
    );
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus,
    });

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=preparing,cloud.status', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(getSandboxStatus).not.toHaveBeenCalled();
    expect(
      parseSentMessages(serverWs).some(frame => frame.streamEventType === 'cloud.sandbox.status')
    ).toBe(false);
  });

  it('keeps the handshake open when deriving the sandbox status fails', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus: async () => {
        throw new Error('sandbox status unavailable');
      },
    });

    await connect(
      handler,
      new Request('https://example.com/stream?bootstrap=true', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const frames = parseSentMessages(serverWs);
    expect(frames.some(frame => frame.streamEventType === 'cloud.sandbox.status')).toBe(false);
    expect(frames.at(-1)?.streamEventType).toBe('bootstrap.complete');
    expect(serverWs.close).not.toHaveBeenCalled();
  });

  it('skips the handshake sandbox status read when a live frame already arrived', async () => {
    const snapshot = {
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 1_700_000_000_200,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    } as const;
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const getSandboxStatus = vi.fn(async () => ({
      ...snapshot,
      observedAt: snapshot.observedAt - 100,
    }));
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus,
      getPreparationSnapshots: async () => {
        await handler.broadcastEvent({
          id: 0,
          execution_id: '',
          session_id: SESSION_ID,
          stream_event_type: 'cloud.sandbox.status',
          payload: JSON.stringify(snapshot),
          timestamp: snapshot.observedAt,
        });
        return [];
      },
    });

    await connect(
      handler,
      new Request('https://example.com/stream', { headers: { Upgrade: 'websocket' } })
    );

    expect(getSandboxStatus).not.toHaveBeenCalled();
    const statusFrames = parseSentMessages(serverWs).filter(
      frame => frame.streamEventType === 'cloud.sandbox.status'
    );
    expect(statusFrames).toHaveLength(1);
    expect(statusFrames[0]?.data).toEqual(snapshot);
  });

  it('deduplicates sandbox status frames and rejects stale ones per socket', async () => {
    const snapshot = {
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 1_700_000_000_000,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    } as const;
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus: async () => snapshot,
    });
    const sendStatus = (data: { observedAt: number } & Record<string, unknown>) =>
      handler.broadcastEvent({
        id: 0,
        execution_id: '',
        session_id: SESSION_ID,
        stream_event_type: 'cloud.sandbox.status',
        payload: JSON.stringify(data),
        timestamp: data.observedAt,
      });

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=cloud.sandbox.status', {
        headers: { Upgrade: 'websocket' },
      })
    );
    await sendStatus({ ...snapshot, observedAt: snapshot.observedAt + 50 });
    const newer = {
      ...snapshot,
      status: 'sleeping' as const,
      detailCode: 'sandbox_stopped' as const,
      observedAt: snapshot.observedAt + 100,
    };
    await sendStatus(newer);
    await sendStatus({
      ...snapshot,
      status: 'starting',
      detailCode: 'sandbox_starting',
      observedAt: snapshot.observedAt + 75,
    });

    const statusFrames = parseSentMessages(serverWs).filter(
      frame => frame.streamEventType === 'cloud.sandbox.status'
    );
    expect(statusFrames.map(frame => frame.data)).toEqual([snapshot, newer]);
  });

  it('does not let a slower handshake status overwrite a newer live frame', async () => {
    const newer = {
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 1_700_000_000_200,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    } as const;
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const getSandboxStatus = vi.fn(() => {
      void handler.broadcastEvent({
        id: 0,
        execution_id: '',
        session_id: SESSION_ID,
        stream_event_type: 'cloud.sandbox.status',
        payload: JSON.stringify(newer),
        timestamp: newer.observedAt,
      });
      return Promise.resolve({
        ...newer,
        status: 'sleeping' as const,
        detailCode: 'sandbox_stopped' as const,
        observedAt: newer.observedAt - 100,
      });
    });
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus,
    });

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=cloud.sandbox.status', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(getSandboxStatus).toHaveBeenCalledOnce();
    const statusFrames = parseSentMessages(serverWs).filter(
      frame => frame.streamEventType === 'cloud.sandbox.status'
    );
    expect(statusFrames).toHaveLength(1);
    expect(statusFrames[0]?.data).toEqual(newer);
  });

  it('does not let a timed-out handshake snapshot replace a live frame', async () => {
    const live = {
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 1_700_000_000_200,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    } as const;
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const getSandboxStatus = vi.fn(async () => {
      await handler.broadcastEvent({
        id: 0,
        execution_id: '',
        session_id: SESSION_ID,
        stream_event_type: 'cloud.sandbox.status',
        payload: JSON.stringify(live),
        timestamp: live.observedAt,
      });
      return {
        status: 'unknown' as const,
        provider: 'Unknown' as const,
        observedAt: live.observedAt + 1_000,
        detailCode: 'status_unavailable' as const,
        inactivityTimeoutMs: null,
        estimatedSleepAt: null,
      };
    });
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus,
    });

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=cloud.sandbox.status', {
        headers: { Upgrade: 'websocket' },
      })
    );
    const newer = {
      ...live,
      status: 'sleeping' as const,
      detailCode: 'sandbox_stopped' as const,
      observedAt: live.observedAt + 500,
    };
    await handler.broadcastEvent({
      id: 0,
      execution_id: '',
      session_id: SESSION_ID,
      stream_event_type: 'cloud.sandbox.status',
      payload: JSON.stringify(newer),
      timestamp: newer.observedAt,
    });

    const statusFrames = parseSentMessages(serverWs).filter(
      frame => frame.streamEventType === 'cloud.sandbox.status'
    );
    expect(statusFrames.map(frame => frame.data)).toEqual([live, newer]);
  });

  it('sends a newer valid handshake snapshot that arrived after a live frame', async () => {
    const live = {
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 1_700_000_000_200,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    } as const;
    const newer = {
      ...live,
      status: 'sleeping' as const,
      detailCode: 'sandbox_stopped' as const,
      observedAt: live.observedAt + 500,
    } as const;
    const serverWs = Object.assign(makeFakeWebSocket(), {
      deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
    });
    mockWebSocketPair(serverWs);
    const state = makeFakeState();
    vi.spyOn(state, 'getWebSockets').mockReturnValue([serverWs]);
    const getSandboxStatus = vi.fn(async () => {
      await handler.broadcastEvent({
        id: 0,
        execution_id: '',
        session_id: SESSION_ID,
        stream_event_type: 'cloud.sandbox.status',
        payload: JSON.stringify(live),
        timestamp: live.observedAt,
      });
      return newer;
    });
    const handler = createStreamHandler(state, makeFakeEventQueries([]), SESSION_ID, {
      getSandboxStatus,
    });

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=cloud.sandbox.status', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const statusFrames = parseSentMessages(serverWs).filter(
      frame => frame.streamEventType === 'cloud.sandbox.status'
    );
    expect(statusFrames.map(frame => frame.data)).toEqual([live, newer]);
  });

  it('preserves legacy rebuild preparation over historical readiness on reconnect', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = createServiceState({ rootSessionId: 'ses_root' });
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveCloudStatus: async () => ({ type: 'ready' }),
      deriveQueuedMessages: async () => [
        { messageId: 'rebuild-message', content: 'Resume work', timestamp: 1000 },
      ],
      getPreparationSnapshots: async () => [
        {
          ...makeEvent(
            10,
            JSON.stringify({
              version: 2,
              attemptId: 'prepare-rebuild',
              triggerMessageId: 'rebuild-message',
              revision: 1,
              timestamp: 2000,
              step: 'workspace_restore',
              message: 'Restoring workspace',
              action: 'attempt_snapshot',
              attempt: {
                id: 'prepare-rebuild',
                triggerMessageId: 'rebuild-message',
                status: 'running',
                startedAt: 2000,
                revision: 1,
              },
            })
          ),
          stream_event_type: 'preparing',
        },
      ],
    });

    await connect(
      handler,
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    for (const message of serverWs.sentMessages) processSdkFrame(state, JSON.parse(message));
    expect(state.getCloudStatus()).toMatchObject({ type: 'preparing' });
    expect(state.getPreparationAttempts()).toEqual([
      expect.objectContaining({ id: 'prepare-rebuild', status: 'running' }),
    ]);
    expect(state.getPendingMessages().get('rebuild-message')).toEqual({ status: 'queued' });
  });

  it('sends preparation snapshots once after connected with cursor-backed event ids', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const preparationSnapshot: StoredEvent = {
      ...makeEvent(10, JSON.stringify({ type: 'preparing', properties: {} })),
      stream_event_type: 'preparing',
    };
    const getPreparationSnapshots = vi.fn(async () => [preparationSnapshot]);
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      getPreparationSnapshots,
      getUpdateCursor: () => 25,
    });

    await connect(
      handler,
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const frames = parseSentMessages(serverWs);
    expect(getPreparationSnapshots).toHaveBeenCalledTimes(1);
    expect(frames.map(frame => [frame.eventId, frame.streamEventType])).toEqual([
      [0, 'connected'],
      [10, 'preparing'],
    ]);
  });

  it.each([
    { client: 'fresh', completedPreparation: false },
    { client: 'stale queued A', completedPreparation: false },
    { client: 'fresh', completedPreparation: true },
    { client: 'stale queued A', completedPreparation: true },
  ])(
    'keeps B queued and preparing after A history for $client, completedPreparation=$completedPreparation',
    async ({ client, completedPreparation }) => {
      const state = createServiceState({ rootSessionId: 'ses_root' });
      if (client === 'stale queued A') {
        state.process({ type: 'cloud.message.queued', messageId: 'A' });
        state.process({ type: 'cloud.status', cloudStatus: { type: 'preparing' } });
        state.process({ type: 'stopped', reason: 'transport-disconnected' });
        expect(state.getPendingMessages().get('A')).toEqual({ status: 'queued' });
      }
      const preparationSnapshot: StoredEvent = {
        ...makeEvent(
          10,
          JSON.stringify({
            version: 2,
            attemptId: 'prepare-A',
            triggerMessageId: 'A',
            revision: 5,
            timestamp: 2000,
            step: 'workspace_setup',
            message: 'Preparation snapshot',
            action: 'attempt_snapshot',
            attempt: {
              id: 'prepare-A',
              triggerMessageId: 'A',
              status: 'completed',
              startedAt: 1000,
              completedAt: 2000,
              revision: 5,
            },
          })
        ),
        stream_event_type: 'preparing',
        timestamp: 2000,
      };
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
        getPreparationSnapshots: async () => (completedPreparation ? [preparationSnapshot] : []),
        deriveCloudStatus: async () => ({ type: 'preparing' }),
        deriveSessionStatus: async () => ({ type: 'idle' }),
        derivePendingInteractions: async () => ({ questions: [], permissions: [] }),
        deriveQueuedMessages: async () => [
          {
            messageId: 'A',
            content: 'Old prompt',
            timestamp: 1000,
            terminalFailure: {
              messageId: 'A',
              status: 'failed',
              delivery: 'queued',
              accepted: false,
              reason: 'execution',
              error: 'A delivery failed',
              timestamp: 2000,
            },
          },
          { messageId: 'B', content: 'Recovery', timestamp: 3000 },
        ],
      });

      await connect(
        handler,
        new Request('https://example.com/stream?replay=false', {
          headers: { Upgrade: 'websocket' },
        })
      );

      const frames = serverWs.sentMessages.map(message => JSON.parse(message));
      for (const frame of frames) processSdkFrame(state, frame);
      const connected = frames.find(frame => frame.streamEventType === 'connected');
      expect(connected).toMatchObject({
        eventId: 0,
        streamEventType: 'connected',
        data: { cloudStatus: { type: 'preparing' } },
      });
      expect(connected?.data).not.toHaveProperty('activeMessageId');
      expect(frames.map(frame => frame.streamEventType)).toEqual(
        completedPreparation
          ? [
              'cloud.message.queued',
              'cloud.message.failed',
              'connected',
              'preparing',
              'cloud.message.queued',
            ]
          : ['cloud.message.queued', 'cloud.message.failed', 'connected', 'cloud.message.queued']
      );
      expect(frames.at(-1)).toMatchObject({
        streamEventType: 'cloud.message.queued',
        data: { messageId: 'B' },
      });
      expect(state.getCloudStatus()).toEqual(
        completedPreparation ? { type: 'ready' } : { type: 'preparing' }
      );
      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(state.getPreparationAttempts().map(attempt => attempt.status)).toEqual(
        completedPreparation ? ['completed'] : []
      );
      expect.soft(new Map(state.getPendingMessages())).toEqual(
        new Map([
          ['B', { status: 'queued' }],
          ['A', { status: 'failed', error: 'A delivery failed', reason: 'execution' }],
        ])
      );

      processSdkFrame(
        state,
        formatStreamEvent(
          {
            ...makeEvent(
              21,
              JSON.stringify({
                messageId: 'B',
                delivery: 'queued',
                accepted: false,
                error: 'B preparation failed',
              })
            ),
            stream_event_type: 'cloud.message.failed',
          },
          SESSION_ID
        )
      );
      expect(state.getCloudStatus()).toEqual(
        completedPreparation
          ? { type: 'ready' }
          : { type: 'error', message: 'B preparation failed' }
      );
      expect(state.getActivity()).toEqual({ type: 'idle' });
      expect(state.getPendingMessages().get('B')).toMatchObject({
        status: 'failed',
        error: 'B preparation failed',
      });
    }
  );

  it('projects accepted work and pending child interactions after historical failures', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const state = createServiceState({ rootSessionId: 'ses_root' });
    const pendingInteractions = {
      questions: [
        {
          id: 'question-child',
          sessionID: 'ses_child',
          questions: [{ question: 'Continue?', header: 'Approval', options: [] }],
        },
      ],
      permissions: [],
    };
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      getUpdateCursor: () => 30,
      deriveCloudStatus: async () => ({ type: 'ready' }),
      deriveSessionStatus: async () => ({ type: 'busy' }),
      derivePendingInteractions: async () => pendingInteractions,
      deriveQueuedMessages: async () => [
        {
          messageId: 'old',
          content: 'Old prompt',
          timestamp: 1000,
          terminalFailure: {
            messageId: 'old',
            status: 'failed',
            delivery: 'sent',
            accepted: true,
            error: 'Execution failed',
            reason: 'execution',
            timestamp: 2000,
          },
        },
        { messageId: 'current', content: 'Current prompt', timestamp: 3000, delivery: 'sent' },
      ],
    });

    await connect(
      handler,
      new Request('https://example.com/stream?fromId=20', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const frames = serverWs.sentMessages.map(message => JSON.parse(message));
    expect(frames.find(frame => frame.streamEventType === 'connected')?.data).toEqual({
      cloudStatus: { type: 'ready' },
      sessionStatus: { type: 'busy' },
      activeMessageId: 'current',
      pendingInteractions,
    });
    const sentIndex = frames.findIndex(frame => frame.streamEventType === 'cloud.message.sent');
    const failureIndex = frames.findIndex(
      frame => frame.streamEventType === 'cloud.message.failed'
    );
    const connectedIndex = frames.findIndex(frame => frame.streamEventType === 'connected');
    expect(failureIndex).toBeGreaterThan(-1);
    expect(failureIndex).toBeLessThan(connectedIndex);
    expect(connectedIndex).toBeLessThan(sentIndex);
    expect(frames[sentIndex].data).toEqual({ messageId: 'current', delivery: 'sent' });
    expect(
      frames
        .filter(frame => frame.streamEventType === 'cloud.message.queued')
        .every(frame => frame.data.delivery === 'queued')
    ).toBe(true);
    expect(frames.at(-1).streamEventType).toBe('cloud.message.sent');
    for (const frame of frames) processSdkFrame(state, frame);
    expect(state.getCloudStatus()).toEqual({ type: 'ready' });
    expect(state.getActivity()).toEqual({ type: 'busy' });
    expect(state.getStatus()).toEqual({ type: 'idle' });
    expect(state.getQuestion()).toEqual({
      requestId: 'question-child',
      questions: pendingInteractions.questions[0].questions,
    });
    expect(state.getPendingMessages().get('old')).toMatchObject({
      status: 'failed',
      error: 'Execution failed',
    });
    processSdkFrame(
      state,
      formatStreamEvent(
        {
          ...makeEvent(
            22,
            JSON.stringify({ messageId: 'current', accepted: true, error: 'Current turn failed' })
          ),
          stream_event_type: 'cloud.message.failed',
        },
        SESSION_ID
      )
    );
    expect(state.getPendingMessages().get('current')).toMatchObject({
      status: 'failed',
      error: 'Current turn failed',
    });
  });

  it.each(['', 'fromId=20', 'replay=false'])(
    'restores current root and child interactions only on the reconnecting socket: %s',
    async query => {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const existingWs = Object.assign(makeFakeWebSocket(), {
        deserializeAttachment: () => ({ filters: { sessionId: SESSION_ID }, connectedAt: 0 }),
      });
      const doState = makeFakeState();
      vi.spyOn(doState, 'getWebSockets').mockReturnValue([existingWs, serverWs]);
      const state = createServiceState({ rootSessionId: 'ses_root' });
      const history = [
        makeKiloEvent(1, 'question.asked', {
          id: 'stale-question',
          sessionID: 'ses_root',
          questions: [{ question: 'Old question', header: 'Old', options: [] }],
        }),
        makeKiloEvent(2, 'permission.asked', {
          id: 'stale-permission',
          sessionID: 'ses_child',
          permission: 'edit',
          patterns: ['old.txt'],
          metadata: {},
          always: [],
        }),
      ];
      for (const event of history) processSdkFrame(state, formatStreamEvent(event, SESSION_ID));
      expect(state.getQuestion()?.requestId).toBe('stale-question');
      expect(state.getPermission()?.requestId).toBe('stale-permission');

      const questions = [
        {
          id: 'question-root',
          sessionID: 'ses_root',
          questions: [
            {
              question: 'Which provider?',
              header: 'Provider',
              options: [{ label: 'Both', description: 'Cloudflare and Vercel' }],
              custom: false,
            },
            {
              question: 'Which checks?',
              header: 'Checks',
              options: [{ label: 'Reconnect', description: 'Restore pending interactions' }],
              multiple: true,
            },
          ],
          tool: { messageID: 'message-root', callID: 'call-root' },
        },
        {
          id: 'question-child',
          sessionID: 'ses_child',
          questions: [{ question: 'Continue?', header: 'Approval', options: [] }],
          tool: { messageID: 'message-child', callID: 'call-child' },
        },
      ];
      const permission = {
        id: 'permission-child',
        sessionID: 'ses_child',
        permission: 'bash',
        patterns: ['pnpm test', 'pnpm lint'],
        metadata: { command: 'pnpm test', cwd: '/workspace/project' },
        always: ['pnpm *'],
        tool: { messageID: 'message-child', callID: 'call-permission' },
      };
      const eq = makeFakeEventQueries(history);
      const insertSpy = vi.spyOn(eq, 'insert');
      const handler = createStreamHandler(doState, eq, SESSION_ID, {
        deriveCloudStatus: async () => ({ type: 'ready' }),
        deriveSessionStatus: async () => ({ type: 'busy' }),
        derivePendingInteractions: async () => ({ questions, permissions: [permission] }),
      });

      await connect(
        handler,
        new Request(`https://example.com/stream?${query}`, {
          headers: { Upgrade: 'websocket' },
        })
      );

      const frames = serverWs.sentMessages.map(message => JSON.parse(message));
      const connectedIndex = frames.findIndex(frame => frame.streamEventType === 'connected');
      expect(connectedIndex).toBe(query === '' ? 2 : 0);
      expect(frames.slice(connectedIndex + 1)).toEqual(
        [
          ...questions.map(properties => ({
            type: 'question.asked',
            event: 'question.asked',
            properties,
          })),
          { type: 'permission.asked', event: 'permission.asked', properties: permission },
        ].map(data => ({
          eventId: 0,
          sessionId: SESSION_ID,
          streamEventType: 'kilocode',
          timestamp: expect.any(String),
          data,
        }))
      );
      expect(existingWs.sentMessages).toEqual([]);
      expect(insertSpy).not.toHaveBeenCalled();

      for (const frame of frames) processSdkFrame(state, frame);
      expect(state.getPermission()).toEqual({
        requestId: permission.id,
        permission: permission.permission,
        patterns: permission.patterns,
        metadata: permission.metadata,
        always: permission.always,
      });
      for (const [index, question] of questions.entries()) {
        expect(state.getQuestion()).toEqual({
          requestId: question.id,
          questions: question.questions,
        });
        processSdkFrame(
          state,
          formatStreamEvent(
            makeKiloEvent(21 + index, 'question.replied', {
              requestID: question.id,
              sessionID: question.sessionID,
            }),
            SESSION_ID
          )
        );
      }
      expect(state.getQuestion()).toBeNull();
      processSdkFrame(
        state,
        formatStreamEvent(
          makeKiloEvent(23, 'permission.replied', {
            requestID: permission.id,
            sessionID: permission.sessionID,
          }),
          SESSION_ID
        )
      );
      expect(state.getPermission()).toBeNull();
    }
  );

  it.each([
    { query: 'eventTypes=kilocode', replayed: true },
    { query: 'eventTypes=output', replayed: false },
    { query: 'executionIds=exc_1', replayed: false },
    { query: 'startTime=2001', replayed: false },
    { query: 'endTime=1999', replayed: false },
    { query: 'startTime=2000&endTime=2000', replayed: true },
  ])('filters pending interaction snapshots: $query', async ({ query, replayed }) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2000);
    try {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
        derivePendingInteractions: async () => ({
          questions: [
            {
              id: 'question-root',
              sessionID: 'ses_root',
              questions: [
                {
                  question: 'Continue?',
                  header: 'Approval',
                  options: [{ label: 'Yes', description: 'Continue the turn' }],
                },
              ],
            },
          ],
          permissions: [{ id: 'permission-child', sessionID: 'ses_child', permission: 'bash' }],
        }),
      });

      await connect(
        handler,
        new Request(`https://example.com/stream?replay=false&fromId=20&${query}`, {
          headers: { Upgrade: 'websocket' },
        })
      );

      const frames = serverWs.sentMessages.map(message => JSON.parse(message));
      expect(frames[0].streamEventType).toBe('connected');
      expect(frames.slice(1)).toEqual(
        replayed
          ? ['question.asked', 'permission.asked'].map(type => ({
              eventId: 0,
              sessionId: SESSION_ID,
              streamEventType: 'kilocode',
              timestamp: new Date(2000).toISOString(),
              data: { type, event: type, properties: expect.any(Object) },
            }))
          : []
      );
    } finally {
      now.mockRestore();
    }
  });

  it('awaits the legacy async input getter before deriving the remaining connection state', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const pending = Promise.withResolvers<{ questions: unknown[]; permissions: unknown[] }>();
    const reading = Promise.withResolvers<void>();
    const status = vi.fn(async () => ({ type: 'busy' as const }));
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      derivePendingInteractions: () => {
        reading.resolve();
        return pending.promise;
      },
      deriveSessionStatus: status,
    });
    const connecting = handler.handleStreamRequest(
      new Request('https://example.com/stream?replay=false', { headers: { Upgrade: 'websocket' } })
    );
    await reading.promise;
    expect(status).not.toHaveBeenCalled();
    expect(serverWs.sentMessages).toEqual([]);
    pending.resolve({
      questions: [
        {
          id: 'legacy-question',
          questions: [
            {
              question: 'Continue?',
              header: 'Approval',
              options: [{ label: 'Yes', description: 'Continue the turn' }],
            },
          ],
        },
      ],
      permissions: [],
    });
    await connecting;
    await drainBackgroundWork();
    expect(status).toHaveBeenCalledOnce();
    expect(parseSentMessages(serverWs).map(frame => frame.streamEventType)).toEqual([
      'connected',
      'kilocode',
    ]);
  });

  it.each([undefined, { questions: [], permissions: [] }])(
    'distinguishes unknown interactions from an authoritative empty snapshot: %j',
    async pendingInteractions => {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const state = createServiceState({ rootSessionId: 'ses_root' });
      state.process({ type: 'question.asked', requestId: 'stale-question' });
      state.process({
        type: 'permission.asked',
        requestId: 'stale-permission',
        permission: 'edit',
        patterns: [],
        metadata: {},
        always: [],
      });
      const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
        deriveSessionStatus: async () => ({ type: 'idle' }),
        derivePendingInteractions: async () => pendingInteractions,
      });

      await connect(
        handler,
        new Request('https://example.com/stream?replay=false', {
          headers: { Upgrade: 'websocket' },
        })
      );

      const frames = serverWs.sentMessages.map(message => JSON.parse(message));
      const connected = frames.find(frame => frame.streamEventType === 'connected');
      expect(connected.data).not.toHaveProperty('activeMessageId');
      if (pendingInteractions)
        expect(connected.data.pendingInteractions).toEqual(pendingInteractions);
      else expect(connected.data).not.toHaveProperty('pendingInteractions');
      expect(frames).toHaveLength(1);
      for (const frame of frames) processSdkFrame(state, frame);
      expect(state.getQuestion()).toBeNull();
      expect(state.getPermission()).toBeNull();
    }
  );

  it('filters each snapshot by its actual event type', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);
    const handler = createStreamHandler(
      makeFakeState(),
      makeFakeEventQueries([makeKiloEvent(1, 'message.updated', { info: { id: 'assistant' } })]),
      SESSION_ID,
      {
        deriveQueuedMessages: async () => [
          {
            messageId: 'failed',
            content: 'Prompt',
            timestamp: 1000,
            terminalFailure: {
              messageId: 'failed',
              status: 'failed',
              delivery: 'queued',
              accepted: false,
              reason: 'exhausted',
              error: 'Execution failed',
              timestamp: 2000,
            },
          },
        ],
      }
    );

    await connect(
      handler,
      new Request('https://example.com/stream?eventTypes=cloud.message.failed', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const frames = serverWs.sentMessages.map(message => JSON.parse(message));
    expect(frames.map(frame => frame.streamEventType)).toEqual([
      'cloud.message.failed',
      'connected',
    ]);
  });

  it.each([undefined, 'command'] as const)(
    'corrects accepted %s delivery after reconnect user-message materialization',
    async turnType => {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);

      const messageId = 'msg_accepted';
      const timestamp = 1_700_000_000_000;
      const persistedSentEvent: StoredEvent = {
        ...makeEvent(7, JSON.stringify({ messageId, delivery: 'sent' })),
        execution_id: '',
        stream_event_type: 'cloud.message.sent',
        timestamp,
      };
      const handler = createStreamHandler(
        makeFakeState(),
        makeFakeEventQueries([persistedSentEvent]),
        SESSION_ID,
        {
          deriveQueuedMessages: async () => [
            {
              messageId,
              content: 'already running',
              timestamp,
              delivery: 'sent',
              ...(turnType ? { turnType } : {}),
            },
          ],
        }
      );

      await connect(
        handler,
        new Request('https://example.com/stream', {
          headers: { Upgrade: 'websocket' },
        })
      );

      const events = parseSentMessages(serverWs);
      expect(events.map(event => [event.eventId, event.streamEventType])).toEqual([
        [7, 'cloud.message.sent'],
        [0, 'connected'],
        [0, 'cloud.message.queued'],
        [0, 'cloud.message.sent'],
      ]);
      expect(events[2]).toEqual({
        eventId: 0,
        sessionId: SESSION_ID,
        streamEventType: 'cloud.message.queued',
        timestamp: new Date(timestamp).toISOString(),
        data: { messageId, content: 'already running', delivery: 'queued' },
      });
      expect(events[3]).toEqual({
        eventId: 0,
        sessionId: SESSION_ID,
        streamEventType: 'cloud.message.sent',
        timestamp: new Date(timestamp).toISOString(),
        data: { messageId, delivery: 'sent', ...(turnType ? { turnType } : {}) },
      });
    }
  );

  it('leaves genuinely queued and legacy snapshots queued without a sent correction', async () => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveQueuedMessages: async () => [
        { messageId: 'msg_queued', content: 'waiting', timestamp: 1000 },
        { messageId: 'msg_legacy', content: 'legacy pending', timestamp: 1001 },
      ],
    });

    await connect(
      handler,
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    const events = parseSentMessages(serverWs).filter(
      event => event.streamEventType !== 'connected'
    );
    expect(
      events.map(event => ({ streamEventType: event.streamEventType, data: event.data }))
    ).toEqual([
      {
        streamEventType: 'cloud.message.queued',
        data: { messageId: 'msg_queued', content: 'waiting', delivery: 'queued' },
      },
      {
        streamEventType: 'cloud.message.queued',
        data: { messageId: 'msg_legacy', content: 'legacy pending', delivery: 'queued' },
      },
    ]);
  });

  it.each([
    { accepted: false, delivery: 'queued' as const },
    { accepted: true, delivery: 'sent' as const },
  ])('preserves queued-then-failed ordering for $delivery terminal failures', async failure => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const messageId = `msg_failed_${failure.delivery}`;
    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveQueuedMessages: async () => [
        {
          messageId,
          content: 'failed message',
          timestamp: 1000,
          terminalFailure: {
            messageId,
            status: 'failed',
            delivery: failure.delivery,
            accepted: failure.accepted,
            reason: 'wrapper_failed',
            timestamp: 1005,
          },
        },
      ],
    });

    await connect(
      handler,
      new Request(
        'https://example.com/stream?replay=false&eventTypes=cloud.message.queued,cloud.message.failed',
        {
          headers: { Upgrade: 'websocket' },
        }
      )
    );

    const events = parseSentMessages(serverWs).filter(
      event => event.streamEventType !== 'connected'
    );
    expect(events.map(event => event.streamEventType)).toEqual([
      'cloud.message.queued',
      'cloud.message.failed',
    ]);
    expect(events[1]?.data).toEqual({
      messageId,
      status: 'failed',
      delivery: failure.delivery,
      accepted: failure.accepted,
      reason: 'wrapper_failed',
    });
  });

  it.each([
    {
      query: '',
      expected: [
        'cloud.message.completed',
        'connected',
        'cloud.message.queued',
        'cloud.message.sent',
      ],
    },
    {
      query: '&eventTypes=cloud.message.completed',
      expected: ['cloud.message.completed', 'connected'],
    },
    { query: '&eventTypes=cloud.message.sent', expected: ['connected', 'cloud.message.sent'] },
  ])(
    'restores completed command receipts without making them active for $query',
    async ({ query, expected }) => {
      const serverWs = makeFakeWebSocket();
      mockWebSocketPair(serverWs);
      const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
        getUpdateCursor: () => 10,
        deriveQueuedMessages: async () => [
          {
            messageId: 'command',
            content: '',
            timestamp: 1000,
            completedAt: 1005,
            turnType: 'command',
          },
          { messageId: 'active', content: 'Still running', timestamp: 1010, delivery: 'sent' },
        ],
      });
      await connect(
        handler,
        new Request(`https://example.com/stream?replay=false${query}`, {
          headers: { Upgrade: 'websocket' },
        })
      );
      const events = parseSentMessages(serverWs);
      expect(events.map(event => event.streamEventType)).toEqual(expected);
      expect(
        events.find(event => event.streamEventType === 'connected')?.data.activeMessageId
      ).toBe('active');
      const completion = events.find(event => event.streamEventType === 'cloud.message.completed');
      if (completion)
        expect(completion).toMatchObject({
          eventId: 0,
          timestamp: new Date(1005).toISOString(),
          data: { messageId: 'command' },
        });
    }
  );

  it.each([
    {
      query: 'eventTypes=cloud.message.queued,cloud.message.sent',
      expected: ['cloud.message.queued', 'cloud.message.sent'],
    },
    { query: 'eventTypes=cloud.message.queued', expected: ['cloud.message.queued'] },
    { query: 'eventTypes=cloud.message.sent', expected: ['cloud.message.sent'] },
    { query: 'eventTypes=output', expected: [] },
    { query: 'executionIds=exc_other', expected: [] },
    { query: 'startTime=1001', expected: [] },
    { query: 'endTime=999', expected: [] },
  ])('preserves existing accepted snapshot filters for $query', async ({ query, expected }) => {
    const serverWs = makeFakeWebSocket();
    mockWebSocketPair(serverWs);

    const handler = createStreamHandler(makeFakeState(), makeFakeEventQueries([]), SESSION_ID, {
      deriveQueuedMessages: async () => [
        {
          messageId: 'msg_accepted',
          content: 'already running',
          timestamp: 1000,
          delivery: 'sent',
        },
      ],
    });

    await connect(
      handler,
      new Request(`https://example.com/stream?replay=false&${query}`, {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(
      parseSentMessages(serverWs)
        .filter(event => event.streamEventType !== 'connected')
        .map(event => event.streamEventType)
    ).toEqual(expected);
  });

  it('keeps accepted delivery corrections isolated to their owning session', async () => {
    const siblingSessionId = 'sess_sibling' as SessionId;
    const acceptedSocket = makeFakeWebSocket();
    const queuedSocket = makeFakeWebSocket();
    const acceptedHandler = createStreamHandler(
      makeFakeState(),
      makeFakeEventQueries([]),
      SESSION_ID,
      {
        deriveQueuedMessages: async () => [
          {
            messageId: 'msg_accepted',
            content: 'first session',
            timestamp: 1000,
            delivery: 'sent',
          },
        ],
      }
    );
    const queuedHandler = createStreamHandler(
      makeFakeState(),
      makeFakeEventQueries([]),
      siblingSessionId,
      {
        deriveQueuedMessages: async () => [
          { messageId: 'msg_sibling', content: 'second session', timestamp: 1000 },
        ],
      }
    );

    mockWebSocketPair(acceptedSocket);
    await connect(
      acceptedHandler,
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    mockWebSocketPair(queuedSocket);
    await connect(
      queuedHandler,
      new Request('https://example.com/stream?replay=false', {
        headers: { Upgrade: 'websocket' },
      })
    );

    expect(
      parseSentMessages(acceptedSocket)
        .filter(event => event.streamEventType !== 'connected')
        .map(event => ({
          sessionId: event.sessionId,
          streamEventType: event.streamEventType,
          messageId: event.data.messageId,
        }))
    ).toEqual([
      {
        sessionId: SESSION_ID,
        streamEventType: 'cloud.message.queued',
        messageId: 'msg_accepted',
      },
      { sessionId: SESSION_ID, streamEventType: 'cloud.message.sent', messageId: 'msg_accepted' },
    ]);
    expect(
      parseSentMessages(queuedSocket)
        .filter(event => event.streamEventType !== 'connected')
        .map(event => ({
          sessionId: event.sessionId,
          streamEventType: event.streamEventType,
          messageId: event.data.messageId,
        }))
    ).toEqual([
      {
        sessionId: siblingSessionId,
        streamEventType: 'cloud.message.queued',
        messageId: 'msg_sibling',
      },
    ]);
  });
});

describe('formatStreamEvent', () => {
  it('parses payload JSON and formats the event', () => {
    const event = makeEvent(42, JSON.stringify({ text: 'hello' }));
    const formatted = formatStreamEvent(event, SESSION_ID);

    expect(formatted.eventId).toBe(42);
    expect(formatted.sessionId).toBe(SESSION_ID);
    expect(formatted.streamEventType).toBe('output');
    expect(formatted.data).toEqual({ text: 'hello' });
    expect(formatted.timestamp).toBe(new Date(1042).toISOString());
  });
});
