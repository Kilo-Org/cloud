import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  exitStatusOf,
  MAX_RECONNECTS,
  nextReconnectFailureCount,
  openTerminal,
  reconnectDelayMs,
  STABLE_CONNECTION_MS,
} from '../src/cli-terminal.js';
import type { WebSocketLike } from '../src/types.js';
import { fail, mock, sandbox, sandboxId, sandboxPath } from './http.js';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function runEntry(entry: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', entry, '--help'], {
    cwd: packageRoot,
    encoding: 'utf8',
  });
}

const terminalId = '00000000-0000-4000-8000-000000000003';

type Listener = (event: { code?: number; reason?: string }) => void;

class ClosingSocket {
  binaryType = 'blob';
  readyState = 0;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>
  ) {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(): void {}

  close(code = 1000, reason = ''): void {
    this.receiveClose(code, reason);
  }

  open(): void {
    this.readyState = 1;
    for (const listener of this.listeners.get('open') ?? []) listener({});
  }

  receiveClose(code: number, reason: string): void {
    this.readyState = 3;
    for (const listener of this.listeners.get('close') ?? []) listener({ code, reason });
  }
}

void test('runs main through the direct CLI entry path', () => {
  const result = runEntry(cliEntry);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Usage: kilo-sandbox ssh/);
});

void test('runs main through a symlinked kilo-sandbox bin entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-sandbox-bin-'));
  try {
    const link = join(dir, 'kilo-sandbox');
    symlinkSync(cliEntry, link);
    const result = runEntry(link);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Usage: kilo-sandbox ssh/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('the reconnect counter resets only after a connection stays up', () => {
  const started = 1_000;
  assert.equal(nextReconnectFailureCount(0, null, started), 1);
  assert.equal(nextReconnectFailureCount(2, started, started + STABLE_CONNECTION_MS - 1), 3);
  assert.equal(nextReconnectFailureCount(2, started, started + STABLE_CONNECTION_MS), 1);
  assert.equal(nextReconnectFailureCount(MAX_RECONNECTS, null, started), MAX_RECONNECTS + 1);
  assert.equal(reconnectDelayMs(1), 500);
  assert.equal(reconnectDelayMs(2), 1_000);
  assert.equal(reconnectDelayMs(MAX_RECONNECTS), 8_000);
});

void test('a signal-killed shell exits with 128 plus the Linux signal number', () => {
  assert.equal(exitStatusOf({ exitCode: 3, signal: null }), 3);
  assert.equal(exitStatusOf({ exitCode: null, signal: 'SIGTERM' }), 143);
  assert.equal(exitStatusOf({ exitCode: null, signal: 'SIGHUP' }), 129);
  assert.equal(exitStatusOf({ exitCode: null, signal: 'SIGUSR1' }), 138);
  assert.equal(exitStatusOf({ exitCode: null, signal: 'SIGPWR' }), 158);
  assert.equal(exitStatusOf({ exitCode: null, signal: 'unknown-signal' }), 1);
});

void test('attaching to a terminal of a stopped sandbox sends no start and reports not_found', async () => {
  const sockets: ClosingSocket[] = [];
  const { client, calls } = mock(
    call => {
      if (call.method === 'GET' && call.url.pathname === sandboxPath) {
        return Response.json({ ...sandbox, status: 'stopped' });
      }
      return fail(400, 'unexpected');
    },
    {
      webSocket: (url, headers) => {
        const socket = new ClosingSocket(url, headers);
        sockets.push(socket);
        setTimeout(() => {
          socket.open();
          socket.receiveClose(4004, 'No such terminal');
        }, 0);
        return socket as unknown as WebSocketLike;
      },
    }
  );
  let starting = false;
  const terminal = await openTerminal(client, {
    sandboxId,
    terminalId,
    cols: 80,
    rows: 24,
    onStarting: () => {
      starting = true;
    },
  });
  assert.equal(terminal.id, terminalId);
  assert.equal(starting, false);
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url.pathname}`),
    [`GET ${sandboxPath}`]
  );
  assert.equal(sockets.length, 0);

  const connection = await terminal.connect({ onData: () => undefined });
  assert.deepEqual(await connection.closed, { kind: 'not_found' });
  assert.equal(sockets.length, 1);
  assert.equal(
    sockets[0]?.url,
    `wss://sandbox.example.com${sandboxPath}/terminals/${terminalId}/connect`
  );
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url.pathname}`),
    [`GET ${sandboxPath}`]
  );
});
