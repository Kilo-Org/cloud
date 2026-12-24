import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { OwnedProcessScope } from '../control/owned-processes.js';
import { defaultSpawnKiloProcess, type KiloProcessSpawnDeps } from './kilo-runtime.js';

type FakeChild = EventEmitter & {
  pid: number;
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
    postGateEnv?: Readonly<Record<string, string>>;
  };
};

let readyLine = '';
let spawnCalls: SpawnCall[] = [];
let recordedPorts: number[] = [];
let stopDeadlines: number[] = [];
let listenerHandler: (port: number) => Promise<void> = async () => undefined;
let stopResult = true;

function createFakeChild(output: string): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4321;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  queueMicrotask(() => child.stdout.write(output));
  return child;
}

function fakeScope(options: { listener?: boolean } = {}): OwnedProcessScope {
  return {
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
});
