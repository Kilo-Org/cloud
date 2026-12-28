import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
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
const cliFixture = fileURLToPath(new URL('./cli-fixture.mjs', import.meta.url));
const ptyRunner = fileURLToPath(new URL('./pty-runner.py', import.meta.url));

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

void test(
  'SIGTERM restores the TTY and exits 143 with an open socket and failed DELETE on the default origin',
  { skip: spawnSync('python3', ['--version']).status !== 0 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'kilo-sandbox-pty-'));
    const log = join(dir, 'requests.jsonl');
    const openMarker = join(dir, 'socket-open');
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        KILO_SANDBOX_TOKEN: 'fixture-token',
        KILO_SANDBOX_FIXTURE_LOG: log,
        KILO_SANDBOX_FIXTURE_OPEN: openMarker,
      };
      delete env.KILO_SANDBOX_URL;
      delete env.KILO_SANDBOX_ORGANIZATION_ID;
      const result = spawnSync(
        'python3',
        [ptyRunner, process.execPath, cliEntry, cliFixture, sandboxId, terminalId, openMarker],
        { cwd: packageRoot, env, encoding: 'utf8', timeout: 30_000 }
      );
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trim().split('\n');
      const report = JSON.parse(lines.at(-1) ?? '{}');
      assert.deepEqual(report, {
        code: 143,
        raw_observed: true,
        socket_opened: true,
        timeout: false,
        canonical: true,
        echo: true,
      });

      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      assert.deepEqual(
        calls.filter(call => call.type === 'fetch').map(call => `${call.method} ${call.url}`),
        [
          `GET https://cloud-agent.kiloapps.ai/v1/sandboxes/${sandboxId}`,
          `DELETE https://cloud-agent.kiloapps.ai/v1/sandboxes/${sandboxId}/terminals/${terminalId}`,
        ]
      );
      assert.deepEqual(
        calls.filter(call => call.type === 'socket').map(call => call.url),
        [`wss://cloud-agent.kiloapps.ai/v1/sandboxes/${sandboxId}/terminals/${terminalId}/connect`]
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

void test('opening a terminal on a running active sandbox skips the readiness poll', async () => {
  const { client, calls } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/terminals`) {
      assert.deepEqual(JSON.parse(call.body), { cols: 80, rows: 24, cwd: '/workspace' });
      return Response.json({
        terminalId,
        connectPath: `${sandboxPath}/terminals/${terminalId}/connect`,
      });
    }
    return fail(400, 'unexpected');
  });
  let starting = false;
  const terminal = await openTerminal(client, {
    sandboxId,
    cols: 80,
    rows: 24,
    cwd: '/workspace',
    onStarting: () => {
      starting = true;
    },
  });
  assert.equal(terminal.id, terminalId);
  assert.equal(starting, false);
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url.pathname}`),
    [`GET ${sandboxPath}`, `POST ${sandboxPath}/terminals`]
  );
});

void test('opening a terminal on a non-active sandbox still reports readiness failure', async () => {
  const { client, calls } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      return Response.json({ ...sandbox, deletionState: 'deleting' });
    }
    return fail(400, 'unexpected');
  });
  let starting = false;
  await assert.rejects(
    openTerminal(client, {
      sandboxId,
      cols: 80,
      rows: 24,
      onStarting: () => {
        starting = true;
      },
    }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'sandbox_not_ready');
      return true;
    }
  );
  assert.equal(starting, false);
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url.pathname}`),
    [`GET ${sandboxPath}`, `GET ${sandboxPath}`]
  );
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
