import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { logger } from '../../src/logger.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type { SessionEventQueries } from '../../src/control-plane/session/event-queries.js';
import type { SessionId } from '../../src/types/ids.js';
import { createStreamHandler } from '../../src/websocket/stream.js';
import type { StreamAttachment, StoredEvent } from '../../src/websocket/types.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { waitFor } from './wait-for.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

function fixture() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  return {
    sessionId,
    stub,
    input: {
      metadata: parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: {
          sessionId,
          userId: 'user_stream_broadcast',
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: {
          kiloSessionId: `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`,
          kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
        },
        agent: { mode: 'code', model: 'kilo/fake-deterministic' },
        workspace: { sandboxId: `ses-${'a'.repeat(48)}`, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    },
  };
}

async function openStream(
  stub: DurableObjectStub<SandboxSessionV2>,
  fromId: number
): Promise<WebSocket> {
  const response = await stub.fetch(
    new Request(`https://control.test/stream?replay=false&fromId=${fromId}`, {
      headers: { Upgrade: 'websocket' },
    })
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error('Missing stream socket');
  socket.accept();
  return socket;
}

function collectMessages(socket: WebSocket): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  socket.addEventListener('message', event => {
    messages.push(JSON.parse(String(event.data)) as Record<string, unknown>);
  });
  return messages;
}

function streamEvent(sessionId: string, id: number): StoredEvent {
  return {
    id,
    execution_id: 'exec_1',
    session_id: sessionId as StoredEvent['session_id'],
    stream_event_type: 'output',
    payload: '{}',
    timestamp: 1000 + id,
  };
}

afterEach(async () => {
  await reset();
});

describe('stream broadcast to a closed socket', () => {
  it('skips a server-closed socket and still delivers the event to an open client', async () => {
    const { stub, input, sessionId } = fixture();
    expect(await stub.registerSessionFromMetadata(input)).toEqual({ success: true });

    const closedClient = await openStream(stub, 1);
    const openClient = await openStream(stub, 2);
    const closedMessages = collectMessages(closedClient);
    const openMessages = collectMessages(openClient);

    const observed: {
      readyState?: number;
      listedAfterClose?: boolean;
      listedAtBroadcast?: number;
      logged?: Array<{ level: string; fields: Record<string, unknown> }>;
    } = {};

    await runInDurableObject(stub, async (instance, state) => {
      const filtersOf = (ws: WebSocket) =>
        (ws.deserializeAttachment() as StreamAttachment | null)?.filters;
      const closed = state.getWebSockets('stream').find(ws => filtersOf(ws)?.fromId === 1);
      if (closed === undefined) throw new Error('Missing the first stream socket');

      closed.close(1000, 'test close');
      observed.readyState = closed.readyState;
      observed.listedAfterClose = state.getWebSockets('stream').includes(closed);
      observed.listedAtBroadcast = state.getWebSockets('stream').length;

      const records: Array<{ level: string; fields: Record<string, unknown> }> = [];
      const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
        const record = (level: string) =>
          records.push({ level, fields: fields as unknown as Record<string, unknown> });
        return {
          debug: () => record('debug'),
          info: () => record('info'),
          warn: () => record('warn'),
          error: () => record('error'),
        } as unknown as ReturnType<typeof logger.withFields>;
      });
      try {
        const { eventQueries } = instance as unknown as { eventQueries: SessionEventQueries };
        const handler = createStreamHandler(state, eventQueries, sessionId as SessionId);
        expect(() => handler.broadcastEvent(streamEvent(sessionId, 42))).not.toThrow();
      } finally {
        withFields.mockRestore();
      }
      observed.logged = records;
    });

    expect(observed.readyState).not.toBe(WebSocket.OPEN);
    expect(observed.listedAfterClose).toBe(true);
    expect(observed.listedAtBroadcast).toBe(2);
    expect(observed.logged).toEqual([
      {
        level: 'debug',
        fields: expect.objectContaining({
          sessionId,
          eventId: 42,
          readyState: observed.readyState,
        }),
      },
    ]);

    await waitFor(() => {
      expect(openMessages.filter(message => message.eventId === 42)).toHaveLength(1);
    });
    expect(closedMessages.filter(message => message.eventId === 42)).toEqual([]);
  });
});
