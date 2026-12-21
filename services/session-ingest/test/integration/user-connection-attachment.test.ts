import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { VIEWER_PING_FRAME, VIEWER_PONG_FRAME } from '@kilocode/session-ingest-contracts';
import type { UserConnectionDO } from '../../src/dos/UserConnectionDO';

const CAPACITY_MESSAGE = "A WebSocket 'attachment' cannot be larger than 16384 bytes.";
const FRAME_LIMIT_BYTES = 16_384;

function oversizedHeartbeat(titleLength: number) {
  return {
    type: 'heartbeat',
    sessions: [
      {
        id: 'ses_native_capacity',
        status: 'busy',
        title: 'T'.repeat(titleLength),
        gitUrl: 'https://github.com/org/project.git',
        gitBranch: 'session-branch',
        parentSessionId: 'ses_parent',
        platform: 'darwin',
      },
    ],
    protocolVersion: '1',
    capabilities: { attachments: true, sessionClone: true },
    instance: { name: 'host', projectName: 'project', version: '1.0.0' },
  };
}

it('keeps the acknowledgement and a saveable attachment when a heartbeat exceeds the frame', async () => {
  const stub = env.USER_CONNECTION_DO.get(env.USER_CONNECTION_DO.newUniqueId());
  const written = await runInDurableObject(stub, async (instance: UserConnectionDO, state) => {
    const [client, server] = Object.values(new WebSocketPair());
    state.acceptWebSocket(server, ['cli']);
    client.accept();
    const now = Date.now();
    server.serializeAttachment({
      role: 'cli',
      connectionId: 'native-capacity',
      sessions: [],
      heartbeatAt: now,
      kiloUserId: 'usr_native_capacity',
    });
    const seeded: unknown = server.deserializeAttachment();
    const messages: unknown[] = [];
    client.addEventListener('message', event => messages.push(JSON.parse(String(event.data))));

    try {
      // The native limit this fix works around: an oversize write throws and
      // leaves the previous attachment in place.
      const oversize = oversizedHeartbeat(64 * 1024);
      const bytes = new TextEncoder().encode(JSON.stringify(oversize)).byteLength;
      expect(bytes).toBeGreaterThan(FRAME_LIMIT_BYTES);
      expect(() => server.serializeAttachment(oversize)).toThrow(CAPACITY_MESSAGE);
      expect(server.deserializeAttachment()).toEqual(seeded);

      const sessions = Array.from({ length: 200 }, (_, index) => ({
        id: `ses_capacity_${index}`,
        status: index === 0 ? 'permission' : 'busy',
        title: 'A session title long enough to fill the attachment frame',
        platform: 'vscode',
      }));
      await instance.webSocketMessage(
        server,
        JSON.stringify({
          type: 'heartbeat',
          protocolVersion: '1',
          capabilities: { attachments: true },
          instance: { name: 'host', projectName: 'project', version: '1.0.0' },
          sessions,
        })
      );

      // Every row still drives the live snapshot...
      expect(instance.getActiveSessions()).toHaveLength(sessions.length);
      expect(instance.hasActiveCliSession('ses_capacity_199')).toBe(true);
      // ...and the writer kept the approval row while shedding the rest.
      const persisted = server.deserializeAttachment() as {
        sessions: Array<{ id: string }>;
        instance?: unknown;
        kiloUserId?: string;
      };
      // The acknowledgement is the CLI's only keepalive: wait for delivery rather
      // than racing the client's message event.
      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(persisted.kiloUserId).toBe('usr_native_capacity');
      expect(persisted.instance).toEqual({
        name: 'host',
        projectName: 'project',
        version: '1.0.0',
      });
      const persistedIds = persisted.sessions.map(session => session.id);
      expect(persistedIds).toContain('ses_capacity_0');
      expect(persistedIds.length).toBeGreaterThan(0);
      expect(persistedIds.length).toBeLessThan(sessions.length);
      return {
        messages: [...messages],
        persistedBytes: new TextEncoder().encode(JSON.stringify(persisted)).byteLength,
      };
    } finally {
      await instance.webSocketMessage(server, JSON.stringify({ type: 'heartbeat', sessions: [] }));
      await state.storage.deleteAlarm();
      client.close();
      server.close();
    }
  });

  expect(written.persistedBytes).toBeLessThanOrEqual(FRAME_LIMIT_BYTES);
  expect(written.messages).toEqual([{ type: 'heartbeat_ack' }]);
});

it('auto-responds to static viewer keepalive pings without waking the Durable Object', async () => {
  const stub = env.USER_CONNECTION_DO.get(env.USER_CONNECTION_DO.newUniqueId());
  const autoResponse = await runInDurableObject(stub, (_instance, state) => {
    const stateWithAutoResponse = state as unknown as {
      getWebSocketAutoResponse?: () => { request: string; response: string } | null;
    };
    const pair = stateWithAutoResponse.getWebSocketAutoResponse?.() ?? null;
    return pair ? { request: pair.request, response: pair.response } : null;
  });
  expect(autoResponse).not.toBeNull();
  expect(autoResponse?.request).toBe(VIEWER_PING_FRAME);
  expect(autoResponse?.response).toBe(VIEWER_PONG_FRAME);

  const response = await stub.fetch('http://local/web?kiloUserId=user-keepalive', {
    headers: { Upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error('Expected a WebSocket');
  const messages: string[] = [];
  socket.addEventListener('message', event => messages.push(String(event.data)));
  socket.accept();
  await vi.waitFor(() => expect(messages).toHaveLength(1));
  expect(JSON.parse(messages[0])).toMatchObject({ type: 'system', event: 'sessions.list' });

  socket.send(VIEWER_PING_FRAME);
  await vi.waitFor(() => expect(messages).toHaveLength(2));
  expect(messages[1]).toBe(VIEWER_PONG_FRAME);
  socket.close();
});

it('closes live web and CLI sockets for the account', async () => {
  const stub = env.USER_CONNECTION_DO.get(env.USER_CONNECTION_DO.idFromName('user-1'));
  const sockets: WebSocket[] = [];
  for (const role of ['web', 'cli']) {
    const response = await stub.fetch(`http://local/${role}?kiloUserId=user-1`, {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(101);
    if (!response.webSocket) throw new Error('Expected a WebSocket');
    response.webSocket.accept();
    sockets.push(response.webSocket);
  }
  const closed = sockets.map(
    socket =>
      new Promise<number>(resolve =>
        socket.addEventListener('close', event => resolve(event.code), { once: true })
      )
  );
  expect(await stub.closeAllSockets()).toBe(2);
  await expect(Promise.all(closed)).resolves.toEqual([1000, 1000]);
});

it('serves the live list from the socket index on a web connect', async () => {
  const stub = env.USER_CONNECTION_DO.get(env.USER_CONNECTION_DO.newUniqueId());
  const connect = async (path: string) => {
    const response = await stub.fetch(`http://local/${path}`, {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(101);
    if (!response.webSocket) throw new Error('Expected a WebSocket');
    response.webSocket.accept();
    return response.webSocket;
  };
  const nextMessage = (socket: WebSocket) =>
    new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for a socket message')),
        5_000
      );
      socket.addEventListener(
        'message',
        event => {
          clearTimeout(timer);
          resolve(JSON.parse(String(event.data)));
        },
        { once: true }
      );
    });

  const first = await connect('cli?connectionId=cli-1&kiloUserId=user-1');
  const second = await connect('cli?connectionId=cli-2&kiloUserId=user-1');
  try {
    for (const [socket, sessionId] of [
      [first, 's1'],
      [second, 's2'],
    ] as const) {
      const ack = nextMessage(socket);
      socket.send(
        JSON.stringify({
          type: 'heartbeat',
          sessions: [{ id: sessionId, status: 'busy', title: 'Fix bug' }],
        })
      );
      await expect(ack).resolves.toEqual({ type: 'heartbeat_ack' });
    }

    // The web connect sends `sessions.list` from the connection index; the
    // index entries must match the sockets the runtime reports, or this list
    // would be empty.
    const viewer = await connect('web?connectionId=web-1&kiloUserId=user-1');
    try {
      await expect(nextMessage(viewer)).resolves.toMatchObject({
        type: 'system',
        event: 'sessions.list',
        data: {
          sessions: [
            { id: 's1', status: 'busy', title: 'Fix bug', connectionId: 'cli-1' },
            { id: 's2', status: 'busy', title: 'Fix bug', connectionId: 'cli-2' },
          ],
        },
      });
      const live = await runInDurableObject(stub, (instance: UserConnectionDO) =>
        instance.getActiveSessions()
      );
      expect(live.map(session => session.id)).toEqual(['s1', 's2']);
    } finally {
      viewer.close();
    }
  } finally {
    first.close();
    second.close();
  }
});
