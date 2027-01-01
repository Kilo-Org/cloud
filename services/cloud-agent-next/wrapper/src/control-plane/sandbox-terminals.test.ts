import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Server, ServerWebSocket } from 'bun';
import fsSync, { existsSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SandboxTerminals } from './sandbox-terminals.js';
import { sandboxTerminalExitMessageSchema } from '../../../src/shared/sandbox-terminal-protocol.js';

const LAUNCH_CREDENTIAL = 'launch-credential';
const CAPABILITY = 'a'.repeat(64);
const decoder = new TextDecoder();

type Connection = {
  socket: ServerWebSocket<unknown>;
  output: string;
  texts: string[];
  closed: Promise<number>;
};

let root: string;
let workspace: string;
let server: Server<unknown>;
let connections: Connection[];
let terminals: SandboxTerminals;

function startTerminals(
  limits: ConstructorParameters<typeof SandboxTerminals>[0]['limits'] = {},
  killGraceMs = 2_000
) {
  terminals = new SandboxTerminals({
    workload: {
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      user: 'test-workload',
      home: path.join(root, 'home'),
    },
    allowUnseparatedIdentityForTest: true,
    resolveCwd: () => ({ cwd: workspace, close: () => undefined }),
    controlUrl: `ws://127.0.0.1:${server.port}/sandbox-control/sbx_1`,
    credential: LAUNCH_CREDENTIAL,
    limits,
    killGraceMs,
  });
  return terminals;
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Deterministic, isolated fault injection for Linux `/proc/<pid>/stat` session discovery.
 * With a finite budget, the first reads fail with EIO and later reads pass; Infinity keeps
 * session discovery unavailable for the whole teardown. The seeded sequence is only used to
 * label injected failures and never touches real processes or production systems.
 */
function injectSessionDiscoveryFault(seed: number, failures: number) {
  const original = fs.readFile;
  const fault: { failuresRemaining: number; restore: () => void } = {
    failuresRemaining: failures,
    restore: () => {},
  };
  let state = seed >>> 0;
  const spy = spyOn(fs, 'readFile').mockImplementation(((...args: unknown[]) => {
    const file = args[0];
    if (
      typeof file === 'string' &&
      /^\/proc\/\d+\/stat$/.test(file) &&
      (fault.failuresRemaining === Number.POSITIVE_INFINITY || fault.failuresRemaining > 0)
    ) {
      if (Number.isFinite(fault.failuresRemaining)) fault.failuresRemaining -= 1;
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return Promise.reject(
        Object.assign(new Error(`injected /proc EIO (seed=${seed}, state=${state})`), {
          code: 'EIO',
        })
      );
    }
    return Reflect.apply(original, fs, args);
  }) as unknown as typeof fs.readFile);
  fault.restore = () => spy.mockRestore();
  return fault;
}

async function until(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function create(id: string, size = { cols: 80, rows: 24 }) {
  return terminals.create({
    type: 'sandbox.terminal.create',
    requestId: `create-${id}`,
    terminalId: id,
    ...size,
  });
}

async function connect(id: string): Promise<Connection> {
  const before = connections.length;
  const result = await terminals.connect({
    type: 'sandbox.terminal.connect',
    requestId: `connect-${id}`,
    terminalId: id,
    capability: CAPABILITY,
  });
  expect(result).toEqual({ ok: true });
  await until(() => connections.length > before, 'the dial-back socket');
  const connection = connections[connections.length - 1];
  if (connection === undefined) throw new Error('no connection');
  return connection;
}

function type(connection: Connection, text: string): void {
  connection.socket.sendBinary(new TextEncoder().encode(text));
}

async function waitForShellReady(connection: Connection): Promise<void> {
  type(connection, 'echo "REA""DY"\n');
  await until(() => connection.output.includes('READY'), 'the shell to start');
}

function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    return state !== 'Z' && state !== 'X';
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

async function startHupIgnoringShell(id: string) {
  create(id);
  const connection = await connect(id);
  const marker = path.join(workspace, 'marker');
  type(
    connection,
    `trap '' HUP; (while true; do printf x >> "${marker}"; sleep 0.02; done) & echo "KILO_JOB=$!"; echo "KILO_SHELL=$$"\n`
  );
  await until(
    () => /KILO_JOB=\d+/.test(connection.output) && /KILO_SHELL=\d+/.test(connection.output),
    'the shell and background job'
  );
  const shellPid = Number(/KILO_SHELL=(\d+)/.exec(connection.output)?.[1]);
  const jobPid = Number(/KILO_JOB=(\d+)/.exec(connection.output)?.[1]);
  await until(() => existsSync(marker), 'the background job to write');
  return { connection, marker, shellPid, jobPid };
}

async function expectSessionTerminated(
  marker: string,
  shellPid: number,
  jobPid: number
): Promise<void> {
  expect(isRunning(shellPid)).toBe(false);
  expect(isRunning(jobPid)).toBe(false);
  const size = statSync(marker).size;
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(statSync(marker).size).toBe(size);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-terminals-'));
  workspace = path.join(root, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  connections = [];
  const closers = new Map<ServerWebSocket<unknown>, (code: number) => void>();
  server = Bun.serve({
    port: 0,
    fetch(request, srv) {
      const url = new URL(request.url);
      if (!/^\/sandbox-v1-terminal\/sbx_1\/[0-9a-f-]{36}$/.test(url.pathname)) {
        return new Response('not found', { status: 404 });
      }
      if (
        request.headers.get('authorization') !== `Bearer ${LAUNCH_CREDENTIAL}` ||
        request.headers.get('x-kilo-terminal-capability') !== CAPABILITY
      ) {
        return new Response('unauthorized', { status: 401 });
      }
      return srv.upgrade(request, { data: {} })
        ? undefined
        : new Response('upgrade', { status: 426 });
    },
    websocket: {
      open(socket) {
        const connection: Connection = {
          socket,
          output: '',
          texts: [],
          closed: new Promise(resolve => closers.set(socket, resolve)),
        };
        connections.push(connection);
      },
      message(socket, message) {
        const connection = connections.find(item => item.socket === socket);
        if (connection === undefined) return;
        if (typeof message === 'string') connection.texts.push(message);
        else connection.output += decoder.decode(message);
      },
      close(socket, code) {
        closers.get(socket)?.(code);
      },
    },
  });
});

afterEach(async () => {
  await terminals?.abortAll();
  await server.stop(true);
  await fs.rm(root, { recursive: true, force: true });
});

describe('SandboxTerminals', () => {
  it('runs a shell over the dial-back socket and reports its exit code', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    expect(create(id)).toEqual({ ok: true });
    expect(terminals.live).toBe(1);
    const connection = await connect(id);

    type(connection, 'echo "TT""Y=$(tty)"; echo "PW""D=$(pwd -P)"\n');
    await until(() => /PWD=\S+/.test(connection.output), 'the shell output');
    expect(connection.output).toMatch(/TTY=\/dev\/(pts\/\d+|ttys\d+)/);
    expect(connection.output).toContain(`PWD=${await fs.realpath(workspace)}`);
    expect(terminals.recentlyActive()).toBe(true);

    connection.socket.send(JSON.stringify({ type: 'resize', cols: 132, rows: 40 }));
    await new Promise(resolve => setTimeout(resolve, 100));
    type(connection, 'echo "SI""ZE=$(stty size)"\n');
    await until(() => connection.output.includes('SIZE=40 132'), 'the resized terminal');

    type(connection, 'exit 3\n');
    expect(await connection.closed).toBe(1000);
    expect(
      connection.texts.map(text => sandboxTerminalExitMessageSchema.parse(JSON.parse(text)))
    ).toEqual([{ type: 'exit', exitCode: 3, signal: null }]);
    expect(terminals.live).toBe(0);
    expect(
      await terminals.connect({
        type: 'sandbox.terminal.connect',
        requestId: 'again',
        terminalId: id,
        capability: CAPABILITY,
      })
    ).toMatchObject({ ok: false, code: 'not_found' });
  });

  // Job control needs the shell to own its PTY, which `setsid -c` gives; macOS has no `setsid`.
  it.skipIf(Bun.which('setsid') === null)('interrupts a foreground command on Ctrl-C', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const connection = await connect(id);
    type(connection, 'sleep 30\n');
    await until(() => connection.output.includes('sleep 30'), 'the input echo');
    await new Promise(resolve => setTimeout(resolve, 300));
    type(connection, '\x03');
    type(connection, 'echo "R""C=$?"\n');
    await until(() => /RC=\d+/.test(connection.output), 'the interrupted status');
    expect(connection.output).toContain('RC=130');
    expect(connection.output).not.toContain('no job control');
  });

  it('keeps the shell across a reconnect and replays output written while detached', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const first = await connect(id);
    type(first, 'sleep 0.4; echo "LA""TE"\n');
    await until(() => first.output.includes('sleep 0.4'), 'the input echo');
    first.socket.close(1001, 'client gone');
    await first.closed;
    await new Promise(resolve => setTimeout(resolve, 800));

    const second = await connect(id);
    await until(() => second.output.includes('LATE'), 'the replayed output');
    expect(first.output).not.toMatch(/^LATE/m);
    expect(terminals.live).toBe(1);
  });

  it('keeps only the newest exited terminals for a detached client', async () => {
    const running = startTerminals({ maxExited: 2 }, 100);
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
    for (const id of ids) {
      expect(create(id)).toEqual({ ok: true });
      expect(running.close(id)).toEqual({ ok: true });
      await until(() => running.live === 0, 'the terminal to exit');
    }

    const [oldest = '', ...kept] = ids;
    // Closing an exited terminal reports whether the wrapper still holds it.
    expect(running.close(oldest)).toMatchObject({ ok: false, code: 'not_found' });
    for (const id of kept) expect(running.close(id)).toEqual({ ok: true });
  });

  it('replaces an attached client with a newer connect', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const first = await connect(id);
    const second = await connect(id);
    expect(await first.closed).toBe(4000);
    type(second, 'echo "SEC""OND"\n');
    await until(() => second.output.includes('SECOND'), 'output on the newer client');
  });

  it('hangs up a closed terminal and tells the client how it ended', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const connection = await connect(id);
    await waitForShellReady(connection);
    expect(terminals.close(id)).toEqual({ ok: true });
    expect(await connection.closed).toBe(1000);
    const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
    expect(exit.signal).toBe('SIGHUP');
    expect(terminals.live).toBe(0);
  });

  it('drops client input once a close starts', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const connection = await connect(id);
    type(connection, 'echo "BEF""ORE"\n');
    await until(() => connection.output.includes('BEFORE'), 'the initial output');
    expect(terminals.close(id)).toEqual({ ok: true });
    type(connection, 'echo "AFT""ER"\n');
    expect(await connection.closed).toBe(1000);
    expect(connection.output).not.toContain('AFTER');
  });

  it('hangs up every terminal for a stop, attached or not, before it resolves', async () => {
    startTerminals();
    const attachedId = crypto.randomUUID();
    create(attachedId);
    create(crypto.randomUUID());
    const connection = await connect(attachedId);
    await waitForShellReady(connection);
    expect(terminals.live).toBe(2);
    await terminals.closeAll();
    expect(terminals.live).toBe(0);
    expect(terminals.recentlyActive()).toBe(false);
    expect(await connection.closed).toBe(1000);
    const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
    expect(exit.signal).toBe('SIGHUP');
  });

  it.skipIf(Bun.which('setsid') === null || !existsSync('/proc'))(
    'delivers the hang-up before escalating when session discovery stays unavailable past the grace',
    async () => {
      startTerminals({}, 100);
      const id = crypto.randomUUID();
      create(id);
      const connection = await connect(id);
      type(connection, 'echo "REA""DY"\n');
      await until(() => connection.output.includes('READY'), 'the shell to start');

      // Session discovery stays unavailable for the whole retry budget, which is longer than
      // the kill grace. The hang-up must still be delivered first; the escalation timer starts
      // only after the fallback to the direct child, not before the hang-up was sent.
      const fault = injectSessionDiscoveryFault(0x5eed, Number.POSITIVE_INFINITY);
      try {
        await withDeadline(terminals.closeAll(), 1_500, 'bounded hang-up teardown');
      } finally {
        fault.restore();
      }

      expect(await connection.closed).toBe(1000);
      const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
      expect(exit.signal).toBe('SIGHUP');
      expect(terminals.live).toBe(0);
    }
  );

  it('performs no synchronous /proc reads while closing terminals', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const connection = await connect(id);
    await waitForShellReady(connection);
    const originalReadFileSync = fsSync.readFileSync;
    const originalReaddirSync = fsSync.readdirSync;
    const syncProcCalls: string[] = [];
    const readSpy = spyOn(fsSync, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].startsWith('/proc')) {
        syncProcCalls.push(args[0]);
      }
      return Reflect.apply(originalReadFileSync, fsSync, args);
    }) as unknown as typeof fsSync.readFileSync);
    const dirSpy = spyOn(fsSync, 'readdirSync').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].startsWith('/proc')) {
        syncProcCalls.push(args[0]);
      }
      return Reflect.apply(originalReaddirSync, fsSync, args);
    }) as unknown as typeof fsSync.readdirSync);
    try {
      await withDeadline(terminals.closeAll(), 2_000, 'terminal teardown');
    } finally {
      readSpy.mockRestore();
      dirSpy.mockRestore();
    }
    expect(syncProcCalls).toEqual([]);
  });

  it('shares bounded /proc snapshots across session discovery retries', async () => {
    startTerminals({}, 2_000);
    const id = crypto.randomUUID();
    create(id);
    const connection = await connect(id);
    await waitForShellReady(connection);
    const originalReaddir = fs.readdir;
    let procScans = 0;
    const spy = spyOn(fs, 'readdir').mockImplementation(((...args: unknown[]) => {
      if (args[0] === '/proc') procScans += 1;
      return Reflect.apply(originalReaddir, fs, args);
    }) as unknown as typeof fs.readdir);
    const fault = injectSessionDiscoveryFault(0x5eed, Number.POSITIVE_INFINITY);
    try {
      await withDeadline(terminals.closeAll(), 2_000, 'bounded retry teardown');
    } finally {
      fault.restore();
      spy.mockRestore();
    }
    expect(procScans).toBeGreaterThan(0);
    expect(procScans).toBeLessThanOrEqual(8);
    expect(terminals.live).toBe(0);
  });

  it('kills a SIGHUP-ignoring shell session on closeAll before resolving', async () => {
    startTerminals({}, 200);
    const { connection, marker, shellPid, jobPid } = await startHupIgnoringShell(
      crypto.randomUUID()
    );
    await terminals.closeAll();
    expect(await connection.closed).toBe(1000);
    const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
    expect(exit).toEqual({ type: 'exit', exitCode: null, signal: 'SIGKILL' });
    await expectSessionTerminated(marker, shellPid, jobPid);
  });

  it.skipIf(Bun.which('setsid') === null || !existsSync('/proc'))(
    'bounds session discovery retries and falls back to the child when /proc lookup faults',
    async () => {
      startTerminals({}, 2_000);
      const id = crypto.randomUUID();
      create(id);
      const connection = await connect(id);
      type(connection, 'echo "REA""DY"\n');
      await until(() => connection.output.includes('READY'), 'the shell to start');

      const fault = injectSessionDiscoveryFault(0x5eed, Number.POSITIVE_INFINITY);
      try {
        await withDeadline(terminals.closeAll(), 1_500, 'bounded terminal teardown');
      } finally {
        fault.restore();
      }

      expect(await connection.closed).toBe(1000);
      const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
      expect(exit.signal).toBe('SIGHUP');
      expect(terminals.live).toBe(0);
    }
  );

  it.skipIf(Bun.which('setsid') === null || !existsSync('/proc'))(
    'falls back to the child immediately when escalating to SIGKILL during a /proc fault',
    async () => {
      startTerminals({}, 50);
      const id = crypto.randomUUID();
      create(id);
      const connection = await connect(id);
      type(connection, `trap '' HUP; echo "KILO_HUP=$$"\n`);
      await until(() => /KILO_HUP=\d+/.test(connection.output), 'the HUP-ignoring shell');
      const shellPid = Number(/KILO_HUP=(\d+)/.exec(connection.output)?.[1]);

      const fault = injectSessionDiscoveryFault(0x5eed, Number.POSITIVE_INFINITY);
      try {
        await withDeadline(terminals.closeAll(), 1_500, 'SIGKILL fallback teardown');
      } finally {
        fault.restore();
      }

      expect(await connection.closed).toBe(1000);
      const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
      expect(exit).toEqual({ type: 'exit', exitCode: null, signal: 'SIGKILL' });
      expect(terminals.live).toBe(0);
      expect(isRunning(shellPid)).toBe(false);
    }
  );

  it.skipIf(Bun.which('setsid') === null || !existsSync('/proc'))(
    'retries a transient wrapper stat failure during SIGKILL escalation',
    async () => {
      startTerminals({ maxLifetimeMs: 5_000 }, 100);
      const { connection, marker, shellPid, jobPid } = await startHupIgnoringShell(
        crypto.randomUUID()
      );
      const ownStat = `/proc/${process.pid}/stat`;
      const originalReadFile = fs.readFile;
      const originalKill = process.kill;
      let failNextOwnStat = false;
      let failedOwnStat = false;
      const readSpy = spyOn(fs, 'readFile').mockImplementation(((...args: unknown[]) => {
        if (args[0] === ownStat && failNextOwnStat) {
          failNextOwnStat = false;
          failedOwnStat = true;
          return Promise.reject(
            Object.assign(new Error('injected transient /proc EIO'), { code: 'EIO' })
          );
        }
        return Reflect.apply(originalReadFile, fs, args);
      }) as unknown as typeof fs.readFile);
      const killSpy = spyOn(process, 'kill').mockImplementation(((...args: unknown[]) => {
        const result = Reflect.apply(originalKill, process, args);
        if (args[1] === 'SIGHUP') failNextOwnStat = true;
        return result;
      }) as unknown as typeof process.kill);
      try {
        await withDeadline(terminals.closeAll(), 1_500, 'SIGKILL escalation retry teardown');
      } finally {
        killSpy.mockRestore();
        readSpy.mockRestore();
      }
      expect(failedOwnStat).toBe(true);
      expect(await connection.closed).toBe(1000);
      const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
      expect(exit).toEqual({ type: 'exit', exitCode: null, signal: 'SIGKILL' });
      await expectSessionTerminated(marker, shellPid, jobPid);
    }
  );

  it.skipIf(Bun.which('setsid') === null || !existsSync('/proc') || Bun.which('python3') === null)(
    'kills a remaining session member after the session leader has exited',
    async () => {
      startTerminals({}, 200);
      const id = crypto.randomUUID();
      create(id);
      const connection = await connect(id);
      await waitForShellReady(connection);
      type(
        connection,
        `python3 -c 'import os,signal,sys,time; signal.signal(signal.SIGHUP, signal.SIG_IGN); os.setpgid(0, int(sys.argv[1])); print("KILO_JOINED=%d" % os.getpid(), flush=True); time.sleep(30)' $$ &\n`
      );
      await until(
        () => /KILO_JOINED=\d+/.test(connection.output),
        'the helper to join the shell process group'
      );
      const joinedPid = Number(/KILO_JOINED=(\d+)/.exec(connection.output)?.[1]);
      try {
        await withDeadline(terminals.closeAll(), 1_500, 'remaining session member teardown');
        await until(() => !isRunning(joinedPid), 'the remaining session member to exit');
      } finally {
        try {
          process.kill(joinedPid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      expect(await connection.closed).toBe(1000);
      expect(terminals.live).toBe(0);
    }
  );

  it.skipIf(Bun.which('setsid') === null || !existsSync('/proc'))(
    'signals the whole shell session when session discovery recovers within the retry budget',
    async () => {
      startTerminals({}, 400);
      const { connection, marker, shellPid, jobPid } = await startHupIgnoringShell(
        crypto.randomUUID()
      );
      const fault = injectSessionDiscoveryFault(0x5eed, 4);
      try {
        await withDeadline(
          terminals.closeAll(),
          2_000,
          'teardown after transient session discovery fault'
        );
      } finally {
        fault.restore();
      }

      expect(await connection.closed).toBe(1000);
      const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
      expect(exit).toEqual({ type: 'exit', exitCode: null, signal: 'SIGKILL' });
      await expectSessionTerminated(marker, shellPid, jobPid);
    }
  );

  it('kills a SIGHUP-ignoring shell session at the lifetime cap', async () => {
    startTerminals({ maxLifetimeMs: 1500 }, 200);
    const { connection, marker, shellPid, jobPid } = await startHupIgnoringShell(
      crypto.randomUUID()
    );
    await until(() => terminals.live === 0, 'the terminal to reach its lifetime cap');
    expect(await connection.closed).toBe(1000);
    const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
    expect(exit).toEqual({ type: 'exit', exitCode: null, signal: 'SIGKILL' });
    await expectSessionTerminated(marker, shellPid, jobPid);
  });

  it('ends an attached shell with its exit frame before aborting on shutdown', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    create(id);
    const connection = await connect(id);
    await waitForShellReady(connection);
    await terminals.abortAll();
    expect(await connection.closed).toBe(1000);
    const exit = sandboxTerminalExitMessageSchema.parse(JSON.parse(connection.texts[0] ?? '{}'));
    expect(exit.signal).toBe('SIGHUP');
    expect(terminals.live).toBe(0);
  });

  it('refuses a terminal beyond the live limit', () => {
    startTerminals({ maxLive: 2 });
    expect(create(crypto.randomUUID())).toEqual({ ok: true });
    expect(create(crypto.randomUUID())).toEqual({ ok: true });
    expect(create(crypto.randomUUID())).toMatchObject({ ok: false, code: 'capacity' });
  });

  it('treats a repeated create as the same terminal', () => {
    startTerminals();
    const id = crypto.randomUUID();
    expect(create(id)).toEqual({ ok: true });
    expect(create(id)).toEqual({ ok: true });
    expect(terminals.live).toBe(1);
  });

  it('ends a terminal that stays detached', async () => {
    startTerminals({ detachedMs: 200 });
    create(crypto.randomUUID());
    await until(() => terminals.live === 0, 'the detached terminal to end');
  });

  it('refuses an unknown terminal', async () => {
    startTerminals();
    const id = crypto.randomUUID();
    expect(terminals.close(id)).toMatchObject({ ok: false, code: 'not_found' });
    expect(
      await terminals.connect({
        type: 'sandbox.terminal.connect',
        requestId: 'unknown',
        terminalId: id,
        capability: CAPABILITY,
      })
    ).toMatchObject({ ok: false, code: 'not_found' });
  });
});
