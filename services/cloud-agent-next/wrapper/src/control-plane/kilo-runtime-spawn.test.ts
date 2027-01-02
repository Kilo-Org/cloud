import { fstatSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { OwnedProcessScope } from '../control/owned-processes.js';
import { defaultSpawnKiloProcess, type KiloProcessSpawnDeps } from './kilo-runtime.js';

type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdout: PassThrough;
  stderr: PassThrough;
};

type SpawnCall = {
  command: string;
  args: string[];
  options: {
    cwd?: string;
    uid?: number;
    gid?: number;
    env?: Record<string, string>;
    configFd?: number;
    postGateEnv?: Readonly<Record<string, string>>;
  };
};

let readyLine = '';
let spawnCalls: SpawnCall[] = [];
let recordedPorts: number[] = [];
let stopDeadlines: number[] = [];
let listenerHandler: (port: number) => Promise<void> = async () => undefined;
let stopResult = true;
let childHook: ((child: FakeChild) => void) | undefined;
let spawnedChildren: FakeChild[] = [];

function createFakeChild(output: string): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4321;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  spawnedChildren.push(child);
  childHook?.(child);
  queueMicrotask(() => child.stdout.write(output));
  return child;
}

function fakeScope(options: { listener?: boolean } = {}): OwnedProcessScope {
  return {
    dispose() {
      return true;
    },
    spawn(command: string, args: string[], options: SpawnCall['options']) {
      spawnCalls.push({ command, args, options });
      return createFakeChild(readyLine) as unknown as ReturnType<OwnedProcessScope['spawn']>;
    },
    ...(options.listener === false
      ? {}
      : {
          recordServerListener(port: number) {
            recordedPorts.push(port);
            return listenerHandler(port);
          },
        }),
    stop(deadlineAt: number) {
      stopDeadlines.push(deadlineAt);
      return Promise.resolve(stopResult);
    },
  } as unknown as OwnedProcessScope;
}

const fakeBackend = {
  kind: 'kilo' as const,
  username: 'kilo',
  dataDirectory: 'kilo',
  cli: 'fake-kilo',
  ready: /^kilo server listening on (https:\/\/example\.test:\d+)\r?\n/m,
} as unknown as NonNullable<KiloProcessSpawnDeps['harness']>;

const deps: KiloProcessSpawnDeps = {
  harness: fakeBackend,
  createScope: () => fakeScope(),
};

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await Bun.sleep(5);
  }
}

describe('defaultSpawnKiloProcess listener recording', () => {
  const directories: string[] = [];

  it('disposes the owned scope if the final overlay is too large to launch', async () => {
    const { directory, env } = tempEnvironment();
    let disposed = false;
    const scope = fakeScope();
    scope.dispose = () => {
      disposed = true;
      return true;
    };
    const failure = await defaultSpawnKiloProcess(
      { directory, env, config: { name: 'x'.repeat(160 * 1024) } },
      { ...deps, createScope: () => scope }
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: 'Kilo configuration is too large' });
    expect(disposed).toBe(true);
    expect(spawnCalls).toHaveLength(0);
  });

  it('creates a new file-backed overlay for each capable launch and closes parent descriptors', async () => {
    const { directory, env, runtimeDirectory } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43210\n';
    for (const id of ['first', 'replacement']) {
      const runtime = await defaultSpawnKiloProcess(
        { directory, env, config: { id, name: 'x'.repeat(160 * 1024) } },
        {
          ...deps,
          wrapperRuntimeRoot: runtimeDirectory,
          harness: { ...fakeBackend, supportsConfigContentFile: true },
        }
      );
      const launch = spawnCalls.at(-1)!.options;
      expect(launch.env?.KILO_CONFIG_CONTENT_FILE).toBe('/proc/self/fd/3');
      expect(launch.env?.KILO_CONFIG_CONTENT).toBeUndefined();
      expect(launch.env?.OPENCODE_CONFIG_CONTENT).toBeUndefined();
      expect(launch.configFd).toBeGreaterThan(2);
      expect(() => fstatSync(launch.configFd!)).toThrow();
      await runtime.stop(Date.now() + 5000);
    }
  });
  function tempEnvironment() {
    const directory = mkdtempSync(path.join(tmpdir(), 'kilo-spawn-work-'));
    const runtimeDirectory = mkdtempSync(path.join(tmpdir(), 'kilo-spawn-runtime-'));
    directories.push(directory, runtimeDirectory);
    return {
      directory,
      runtimeDirectory,
      env: { HOME: directory, XDG_RUNTIME_DIR: runtimeDirectory },
    };
  }

  afterEach(() => {
    readyLine = '';
    spawnCalls = [];
    recordedPorts = [];
    stopDeadlines = [];
    listenerHandler = async () => undefined;
    stopResult = true;
    childHook = undefined;
    spawnedChildren = [];
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('records the spawned server port before returning the process', async () => {
    const { directory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43210\n';

    const result = await defaultSpawnKiloProcess({ directory, env }, deps);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.command).toBe('fake-kilo');
    expect(spawnCalls[0]?.args).toEqual(['serve', '--hostname=127.0.0.1', '--port=0']);
    const spawnedEnv = spawnCalls[0]?.options.env;
    expect(spawnedEnv?.BUN_OPTIONS).toBeDefined();
    expect(spawnedEnv?.BASH_ENV).toBeDefined();
    expect(spawnedEnv?.ENV).toBeDefined();
    expect(spawnCalls[0]?.options.postGateEnv).toEqual({
      BUN_OPTIONS: spawnedEnv?.BUN_OPTIONS ?? '',
      BASH_ENV: spawnedEnv?.BASH_ENV ?? '',
      ENV: spawnedEnv?.ENV ?? '',
    });
    expect(recordedPorts).toEqual([43210]);
    expect(result.pid).toBe(4321);
    expect(result.url).toBe('https://example.test:43210');
    expect(await result.stop(Date.now() + 5_000)).toBe(true);
    expect(stopDeadlines).toHaveLength(1);
  }, 15_000);

  it('stops the process and cleans up when aborted while recording the listener', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43211\n';
    const controller = new AbortController();
    let releaseListener: (() => void) | undefined;
    listenerHandler = () =>
      new Promise<void>(resolve => {
        releaseListener = () => {
          controller.abort();
          resolve();
        };
      });

    const spawning = defaultSpawnKiloProcess(
      {
        directory,
        env,
        signal: controller.signal,
      },
      deps
    );
    await waitFor(() => recordedPorts.length === 1);
    expect(recordedPorts).toEqual([43211]);
    expect(releaseListener).toBeDefined();
    releaseListener?.();

    let caught: unknown;
    try {
      await spawning;
    } catch (error) {
      caught = error;
    }
    expect((caught as { name?: string } | undefined)?.name).toBe('AbortError');
    await waitFor(() => stopDeadlines.length === 1);
    expect(stopDeadlines[0]).toBeGreaterThan(Date.now());
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('starts the server when the scope does not record listeners', async () => {
    const { directory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43213\n';

    const result = await defaultSpawnKiloProcess(
      { directory, env },
      { ...deps, createScope: () => fakeScope({ listener: false }) }
    );

    expect(recordedPorts).toEqual([]);
    expect(result.url).toBe('https://example.test:43213');
    expect(await result.stop(Date.now() + 5_000)).toBe(true);
  }, 15_000);

  it('rejects promptly when aborted during a stalled listener recording', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43212\n';
    const controller = new AbortController();
    listenerHandler = () => new Promise<void>(() => undefined);

    const spawning = defaultSpawnKiloProcess(
      {
        directory,
        env,
        signal: controller.signal,
      },
      deps
    );
    await waitFor(() => recordedPorts.length === 1);
    controller.abort();

    let caught: unknown;
    try {
      await spawning;
    } catch (error) {
      caught = error;
    }
    expect((caught as { name?: string } | undefined)?.name).toBe('AbortError');
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('spawns Kilo under the unprivileged workload uid/gid when workloadIdentity separates from the wrapper', async () => {
    const { directory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43214\n';
    const currentUid = process.getuid?.() ?? 0;
    const workloadUid = currentUid === 10001 ? 10002 : 10001;
    const workloadGid = currentUid === 10001 ? 10002 : 10001;

    const result = await defaultSpawnKiloProcess(
      {
        directory,
        env,
        workloadIdentity: {
          uid: workloadUid,
          gid: workloadGid,
          user: 'kilo-workload',
          home: '/home/kilo-workload',
        },
      },
      deps
    );

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.options.uid).toBe(workloadUid);
    expect(spawnCalls[0]?.options.gid).toBe(workloadGid);
    expect(spawnCalls[0]?.options.env?.USER).toBe('kilo-workload');
    expect(spawnCalls[0]?.options.env?.LOGNAME).toBe('kilo-workload');
    expect(spawnCalls[0]?.options.env?.HOME).toBe(env.HOME);
    expect(await result.stop(Date.now() + 5_000)).toBe(true);
  }, 15_000);

  it('falls back to workloadIdentity.home when HOME is absent in spawn env', async () => {
    const { directory, runtimeDirectory } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43215\n';
    const currentUid = process.getuid?.() ?? 0;
    const workloadUid = currentUid === 10001 ? 10002 : 10001;

    const result = await defaultSpawnKiloProcess(
      {
        directory,
        env: { XDG_RUNTIME_DIR: runtimeDirectory },
        workloadIdentity: {
          uid: workloadUid,
          gid: workloadUid,
          user: 'kilo-workload',
          home: '/home/kilo-workload',
        },
      },
      deps
    );

    expect(spawnCalls[0]?.options.uid).toBe(workloadUid);
    expect(spawnCalls[0]?.options.gid).toBe(workloadUid);
    expect(spawnCalls[0]?.options.env?.HOME).toBe('/home/kilo-workload');
    expect(await result.stop(Date.now() + 5_000)).toBe(true);
  }, 15_000);

  it('does not set uid/gid when workloadIdentity is root or matches the wrapper uid', async () => {
    const { directory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43216\n';
    const wrapperUid = process.getuid?.() ?? 0;

    for (const uid of [0, wrapperUid]) {
      const result = await defaultSpawnKiloProcess(
        {
          directory,
          env,
          workloadIdentity: {
            uid,
            gid: uid,
            user: 'kilo-workload',
            home: '/home/kilo-workload',
          },
        },
        deps
      );
      expect(await result.stop(Date.now() + 5_000)).toBe(true);
    }

    expect(spawnCalls).toHaveLength(2);
    for (const call of spawnCalls) {
      expect(call.options.uid).toBeUndefined();
      expect(call.options.gid).toBeUndefined();
    }
  }, 15_000);

  it('surfaces exit code, signal, and stderr tail when the server exits before startup', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.stderr.emit('data', Buffer.from('bun: Permission denied (os error 13)\n'));
    child.emit('exit', 13, 'SIGTERM');

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('Kilo server exited before startup');
    expect(message).toContain('code=13');
    expect(message).toContain('signal=SIGTERM');
    expect(message).toContain('bun: Permission denied (os error 13)');
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('redacts secrets in the startup stderr tail', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const bearerToken = 'startup-secret-token-value';
    const apiKey = 'sk-live-startup-secret';
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.stderr.emit(
      'data',
      Buffer.from(`Authorization: Bearer ${bearerToken}\nKILO_API_KEY=${apiKey}\n`)
    );
    child.emit('exit', 1, null);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain(bearerToken);
    expect(message).not.toContain(apiKey);
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('redacts values named only by secretEnvKeys', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const secret = 'postgres://user:pass@localhost:5432/prod';
    const spawning = defaultSpawnKiloProcess(
      {
        directory,
        env: { ...env, DATABASE_URL: secret },
        secretEnvKeys: ['DATABASE_URL'],
      },
      deps
    );
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.stderr.emit('data', Buffer.from(`database connection failed: ${secret}\n`));
    child.stderr.emit('end');
    child.emit('exit', 1, null);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('database connection failed: [REDACTED]');
    expect(message).not.toContain(secret);
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('redacts raw spawned env secret values in the startup stderr tail', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const rawSecret = 'raw-env-secret-value-9f3c7a';
    const spawning = defaultSpawnKiloProcess(
      { directory, env: { ...env, OPENAI_API_KEY: rawSecret } },
      deps
    );
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.stderr.emit('data', Buffer.from(`upstream rejected credential ${rawSecret}\n`));
    child.emit('exit', 1, null);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('upstream rejected credential [REDACTED]');
    expect(message).not.toContain(rawSecret);
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('keeps only the bounded tail of startup stderr', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.stderr.emit('data', Buffer.from(`HEAD_SENTINEL${'x'.repeat(80_000)}\nTAIL_SENTINEL\n`));
    child.emit('exit', 1, null);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    const marker = 'Kilo server stderr:\n';
    const index = message.indexOf(marker);
    expect(index).toBeGreaterThanOrEqual(0);
    const tail = message.slice(index + marker.length);
    expect(tail.length).toBeLessThanOrEqual(65_536);
    expect(tail).toContain('TAIL_SENTINEL');
    expect(message).not.toContain('HEAD_SENTINEL');
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('drops a partial first stderr line cut across the output limit', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const secretTail = 'TAIL_SECRET_SENTINEL';
    const secret = `${'s'.repeat(70_000)}${secretTail}`;
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.stderr.emit(
      'data',
      Buffer.from(`Authorization: Bearer ${secret}\nstartup failed after credential parse\n`)
    );
    child.emit('exit', 1, null);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('startup failed after credential parse');
    expect(message).not.toContain(secretTail);
    expect(message).not.toContain('Authorization: Bearer');
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('waits for post-exit stderr to flush before rejecting', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.emit('exit', 1, 'SIGTERM');
    child.stderr.write('flushed after exit\n');
    child.stderr.end();

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('code=1');
    expect(message).toContain('signal=SIGTERM');
    expect(message).toContain('flushed after exit');
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('does not duplicate the failure prefix when a spawn error has an empty message', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.pid = undefined;
    const spawnError = Object.assign(new Error(''), { code: 'EACCES' });
    child.emit('error', spawnError);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message.match(/Kilo server failed to start/g)).toHaveLength(1);
    expect(message).toContain('Kilo server failed to start: unknown error (EACCES)');
    expect((caught as Error).cause).toBe(spawnError);
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('preserves the spawn error code and attaches the startup stderr tail', async () => {
    const { directory, runtimeDirectory, env } = tempEnvironment();
    const spawning = defaultSpawnKiloProcess({ directory, env }, deps);
    const outcome = spawning.then(
      () => {
        throw new Error('expected spawn to reject');
      },
      (error: unknown) => error
    );
    await waitFor(() => spawnedChildren.length === 1);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    child.pid = undefined;
    const spawnError = Object.assign(new Error('spawn fake-kilo EACCES'), { code: 'EACCES' });
    child.stderr.emit('data', Buffer.from('Permission denied\n'));
    child.emit('error', spawnError);

    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('Kilo server failed to start');
    expect(message).toContain('spawn fake-kilo EACCES');
    expect(message).toContain('Permission denied');
    expect((caught as Error).cause).toBe(spawnError);
    await waitFor(() => stopDeadlines.length === 1);
    await waitFor(() => readdirSync(runtimeDirectory).length === 0);
  }, 15_000);

  it('detaches the stderr listener and resumes draining after startup succeeds', async () => {
    const { directory, env } = tempEnvironment();
    readyLine = 'kilo server listening on https://example.test:43217\n';
    let resumeCalls = 0;
    let removedErrorListeners = 0;
    childHook = child => {
      const off = child.off.bind(child);
      child.off = (event, listener) => {
        if (event === 'error') removedErrorListeners += 1;
        return off(event, listener);
      };
      const resume = child.stderr.resume.bind(child.stderr);
      child.stderr.resume = () => {
        resumeCalls += 1;
        return resume();
      };
    };

    const result = await defaultSpawnKiloProcess({ directory, env }, deps);
    const child = spawnedChildren[0];
    if (child === undefined) throw new Error('expected spawned child');
    expect(child.stderr.listenerCount('data')).toBe(0);
    expect(resumeCalls).toBeGreaterThanOrEqual(1);
    expect(removedErrorListeners).toBeGreaterThanOrEqual(1);
    await new Promise<void>((resolve, reject) => {
      child.stderr.write('discarded stderr\n'.repeat(20_000), error => {
        if (error) reject(error);
        else resolve();
      });
    });
    expect(child.stderr.readableLength).toBe(0);
    expect(await result.stop(Date.now() + 5_000)).toBe(true);
  }, 15_000);
});
