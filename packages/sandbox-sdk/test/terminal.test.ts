import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebSocketLike } from '../src/index.js';
import { fail, mock, sandbox, sandboxId, sandboxPath } from './http.js';

const terminalId = '00000000-0000-4000-8000-000000000003';

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

/** Fires events synchronously when the test calls it; the SDK sees it as a WebSocketLike. */
class FakeSocket {
  binaryType = 'blob';
  readyState = 0;
  readonly sent: Array<string | Uint8Array> = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>
  ) {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.closes.push({ code, reason });
    this.receiveClose(code, reason);
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  receive(data: unknown): void {
    this.emit('message', { data });
  }

  receiveClose(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  private emit(type: string, event: Parameters<Listener>[0]): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const { client, calls } = mock(
    call => {
      if (call.method === 'GET' && call.url.pathname === sandboxPath) return Response.json(sandbox);
      if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/terminals`) {
        return Response.json(
          { terminalId, connectPath: `${sandboxPath}/terminals/${terminalId}/connect` },
          { status: 201 }
        );
      }
      return fail(400, 'unexpected');
    },
    {
      organizationId: 'org-1',
      webSocket: (url, headers) => {
        const socket = new FakeSocket(url, headers);
        sockets.push(socket);
        setTimeout(() => socket.open(), 0);
        return socket as unknown as WebSocketLike;
      },
    }
  );
  return { client, calls, sockets };
}

void test('a terminal connects over an authenticated WebSocket and reports its exit', async () => {
  const { client, calls, sockets } = setup();
  const box = await client.sandboxes.get(sandboxId);
  const terminal = await box.terminals.create({ cols: 80, rows: 24 });
  assert.equal(terminal.id, terminalId);
  const create = calls.find(call => call.method === 'POST');
  assert.deepEqual(JSON.parse(create?.body ?? ''), { cols: 80, rows: 24 });
  assert.ok(create?.headers.get('idempotency-key'));

  const received: number[][] = [];
  const connection = await terminal.connect({ onData: data => received.push(Array.from(data)) });
  const socket = sockets[0];
  assert.equal(
    socket.url,
    `wss://sandbox.example.com${sandboxPath}/terminals/${terminalId}/connect`
  );
  assert.equal(socket.headers.authorization, 'Bearer fixture-use');
  assert.equal(socket.headers['x-kilocode-organizationid'], 'org-1');
  assert.equal(socket.binaryType, 'arraybuffer');

  connection.write('ls\n');
  connection.resize(120, 40);
  connection.resize(0, 40);
  assert.deepEqual(Array.from(socket.sent[0] as Uint8Array), [108, 115, 10]);
  assert.equal(socket.sent[1], '{"type":"resize","cols":120,"rows":40}');
  assert.equal(socket.sent.length, 2);

  socket.receive(new Uint8Array([111, 107]).buffer);
  socket.receive(JSON.stringify({ type: 'exit', exitCode: 3, signal: null }));
  socket.receiveClose(1000, 'Terminal exited');
  assert.deepEqual(received, [[111, 107]]);
  assert.deepEqual(await connection.closed, {
    kind: 'exited',
    exit: { exitCode: 3, signal: null },
  });
});

void test('writes split large payloads into ordered frames within the server limit', async () => {
  const { client, sockets } = setup();
  const terminal = (await client.sandboxes.get(sandboxId)).terminals.get(terminalId);
  const connection = await terminal.connect({ onData: () => undefined });
  const socket = sockets[0];
  const frameBytes = 256 * 1024;

  const payload = new Uint8Array(frameBytes * 2 + 7);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  connection.write(payload);
  const binaryFrames = socket.sent.slice(0, 3) as Uint8Array[];
  assert.deepEqual(
    binaryFrames.map(frame => frame.byteLength),
    [frameBytes, frameBytes, 7]
  );
  const combined = new Uint8Array(payload.length);
  let offset = 0;
  for (const frame of binaryFrames) {
    combined.set(frame, offset);
    offset += frame.byteLength;
  }
  assert.deepEqual(combined, payload);

  const text = 'é'.repeat(frameBytes / 2 + 5);
  socket.sent.length = 0;
  connection.write(text);
  const textFrames = socket.sent as Uint8Array[];
  assert.equal(textFrames.length, 2);
  assert.ok(textFrames.every(frame => frame.byteLength <= frameBytes));
  const encoded = new Uint8Array(textFrames.reduce((n, frame) => n + frame.byteLength, 0));
  offset = 0;
  for (const frame of textFrames) {
    encoded.set(frame, offset);
    offset += frame.byteLength;
  }
  assert.equal(new TextDecoder().decode(encoded), text);
});

void test('a close without an exit says whether the client may reconnect', async () => {
  const { client, sockets } = setup();
  const terminal = (await client.sandboxes.get(sandboxId)).terminals.get(terminalId);
  const outcomes = [];
  for (const [code, reason] of [
    [4001, 'Credential expired'],
    [4000, 'Terminal connection replaced'],
    [1006, ''],
  ] as const) {
    const connection = await terminal.connect({ onData: () => undefined });
    sockets.at(-1)?.receiveClose(code, reason);
    outcomes.push(await connection.closed);
  }
  assert.deepEqual(outcomes, [
    { kind: 'reauthenticate' },
    { kind: 'replaced' },
    { kind: 'disconnected', code: 1006, reason: '' },
  ]);
});

void test('a refused upgrade fails the connect with a retryable error', async () => {
  const { client } = mock(() => Response.json(sandbox), {
    webSocket: url => {
      const socket = new FakeSocket(url, {});
      setTimeout(() => socket.receiveClose(1006, ''), 0);
      return socket as unknown as WebSocketLike;
    },
  });
  const terminal = (await client.sandboxes.get(sandboxId)).terminals.get(terminalId);
  await assert.rejects(terminal.connect({ onData: () => undefined }), {
    code: 'terminal_connect_failed',
    retryable: true,
  });
});

void test('a pre-aborted connect rejects with the abort reason without opening a socket', async () => {
  const { client, sockets } = setup();
  const terminal = (await client.sandboxes.get(sandboxId)).terminals.get(terminalId);
  const reason = new Error('cancelled');
  const controller = new AbortController();
  controller.abort(reason);
  await assert.rejects(
    terminal.connect({ onData: () => undefined, signal: controller.signal }),
    error => error === reason
  );
  assert.equal(sockets.length, 0);
});

void test('an abort during socket creation closes the socket before rejecting', async () => {
  const reason = new Error('cancelled');
  const controller = new AbortController();
  let socket: FakeSocket | undefined;
  const { client } = mock(() => Response.json(sandbox), {
    webSocket: (url, headers) => {
      socket = new FakeSocket(url, headers);
      controller.abort(reason);
      return socket as unknown as WebSocketLike;
    },
  });
  const terminal = (await client.sandboxes.get(sandboxId)).terminals.get(terminalId);
  await assert.rejects(
    terminal.connect({ onData: () => undefined, signal: controller.signal }),
    error => error === reason
  );
  assert.ok(socket);
  assert.deepEqual(socket.closes, [{ code: 1000, reason: 'Cancelled' }]);
});
