import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RUNTIME_DISTRIBUTION } from '../../../src/shared/runtime-distribution.js';
import {
  createWorkloadSpawn,
  defaultWorkloadHome,
  grantWorkloadReadAccess,
  handOverWorkspace,
  resolveWorkloadIdentity,
  separatesFromWrapper,
  withWrapperNetwork,
  type WorkloadIdentity,
} from './workload-identity.js';

const originalSpawn = Bun.spawn;
const originalSpawnSync = Bun.spawnSync;
const originalPath = process.env.PATH ?? '';

afterEach(() => {
  Bun.spawn = originalSpawn;
  Bun.spawnSync = originalSpawnSync;
  process.env.PATH = originalPath;
});

function identityFor(uid: number): WorkloadIdentity {
  return { uid, gid: uid, user: 'kilo-workload', home: '/home/kilo-workload' };
}

async function tempDir(): Promise<string> {
  return await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-workload-identity-'));
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('workload identity', () => {
  it('defaults the workload user and home from the shared runtime contract', () => {
    const { user, uid, home } = RUNTIME_DISTRIBUTION.workload;
    const explicitUid = process.getuid?.() === uid ? uid + 1 : uid;
    expect(defaultWorkloadHome()).toBe(path.resolve(home));
    expect(resolveWorkloadIdentity({ KILO_WORKLOAD_UID: String(explicitUid) })).toEqual({
      uid: explicitUid,
      gid: explicitUid,
      user,
      home,
    });
  });

  it('rejects root and the wrapper identity', () => {
    expect(separatesFromWrapper({ uid: 0 })).toBe(false);
    expect(separatesFromWrapper({ uid: process.getuid?.() ?? 0 })).toBe(false);
    expect(resolveWorkloadIdentity({ KILO_WORKLOAD_UID: '0' })).toBeNull();
    expect(
      resolveWorkloadIdentity({ KILO_WORKLOAD_UID: String(process.getuid?.() ?? 0) })
    ).toBeNull();
  });

  it('gives the launch proxy only to git that keeps the wrapper identity', () => {
    // Built at runtime so a secret scanner does not read it as a credential URL.
    const proxy = `http://${['SYN_user', 'SYN_value'].join(':')}@proxy.test:3128`;
    const network = { HTTPS_PROXY: proxy, NO_PROXY: 'launch.test' };
    const runtimeEnv = { HOME: '/home/session', NO_PROXY: 'profile.test' };
    const ownUid = process.getuid?.() ?? 0;

    for (const workload of [undefined, identityFor(ownUid)]) {
      expect(withWrapperNetwork(runtimeEnv, network, workload)).toEqual({
        HOME: '/home/session',
        HTTPS_PROXY: proxy,
        NO_PROXY: 'profile.test',
      });
    }
    expect(withWrapperNetwork(runtimeEnv, network, identityFor(ownUid + 1))).toEqual(runtimeEnv);
  });

  it('hands over the workspace without blocking the event loop', async () => {
    const root = await tempDir();
    const bin = await tempDir();
    const sentinel = path.join(root, 'sentinel');
    const chown = path.join(bin, 'chown');
    await fsp.writeFile(
      chown,
      `#!/bin/sh\ni=0\nwhile [ ! -f '${sentinel}' ] && [ "$i" -lt 100 ]; do sleep 0.01; i=$((i + 1)); done\nexit 0\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}:${originalPath}`;

    let spawnSyncCalls = 0;
    const spawnSync = Bun.spawnSync;
    Bun.spawnSync = ((...args: unknown[]) => {
      spawnSyncCalls++;
      return (spawnSync as (...a: unknown[]) => unknown)(...args);
    }) as unknown as typeof Bun.spawnSync;

    try {
      const uid = (process.getuid?.() ?? 1000) + 1;
      let timerFired = false;
      setTimeout(() => {
        timerFired = true;
        fs.writeFileSync(sentinel, '');
      }, 0);
      await handOverWorkspace(identityFor(uid), root);
      expect(timerFired).toBe(true);
      expect(spawnSyncCalls).toBe(0);
    } finally {
      Bun.spawnSync = spawnSync;
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(bin, { recursive: true, force: true });
    }
  });

  it('spawns chown with the identity arguments and rejects on failure', async () => {
    const root = await tempDir();
    const uid = (process.getuid?.() ?? 1000) + 1;
    const calls: unknown[] = [];
    Bun.spawn = ((options: unknown) => {
      calls.push(options);
      return { exited: Promise.resolve(1), kill: () => true } as unknown as ReturnType<
        typeof Bun.spawn
      >;
    }) as unknown as typeof Bun.spawn;

    try {
      const error = await rejectionOf(handOverWorkspace(identityFor(uid), root));
      expect((error as Error).message).toBe(
        'The workspace could not be handed to the workload identity'
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        cmd: ['chown', '-hR', '--', `${uid}:${uid}`, root],
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects spawn errors and non-directories', async () => {
    const root = await tempDir();
    const file = path.join(root, 'file');
    await fsp.writeFile(file, '');
    const uid = (process.getuid?.() ?? 1000) + 1;

    const notDirectory = await rejectionOf(handOverWorkspace(identityFor(uid), file));
    expect((notDirectory as Error).message).toBe('The workspace is not a directory');

    Bun.spawn = (() => {
      throw new Error('spawn failed');
    }) as unknown as typeof Bun.spawn;
    try {
      const error = await rejectionOf(handOverWorkspace(identityFor(uid), root));
      expect((error as Error).message).toBe(
        'The workspace could not be handed to the workload identity'
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('returns without spawning when the workspace is already owned', async () => {
    const root = await tempDir();
    const stat = await fsp.lstat(root);
    const identity: WorkloadIdentity = {
      uid: stat.uid,
      gid: stat.gid,
      user: 'kilo-workload',
      home: '/home/kilo-workload',
    };
    let spawned = false;
    Bun.spawn = (() => {
      spawned = true;
      throw new Error('should not spawn');
    }) as unknown as typeof Bun.spawn;
    try {
      await handOverWorkspace(identity, root);
      expect(spawned).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('kills chown and throws the abort reason when cancelled', async () => {
    const root = await tempDir();
    const uid = (process.getuid?.() ?? 1000) + 1;
    const controller = new AbortController();
    let rejectExit: (error: Error) => void = () => {};
    let killCalls = 0;
    let spawned = () => {};
    const spawnCalled = new Promise<void>(resolve => {
      spawned = resolve;
    });
    Bun.spawn = (() => {
      spawned();
      return {
        exited: new Promise<number>((_, reject) => {
          rejectExit = reject;
        }),
        kill: () => {
          killCalls++;
          rejectExit(new Error('killed'));
          return true;
        },
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as unknown as typeof Bun.spawn;

    try {
      const reason = new Error('cancelled');
      const promise = handOverWorkspace(identityFor(uid), root, controller.signal);
      await spawnCalled;
      controller.abort(reason);
      expect(await rejectionOf(promise)).toBe(reason);
      expect(killCalls).toBe(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('throws the abort reason when already aborted without spawning', async () => {
    const root = await tempDir();
    const uid = (process.getuid?.() ?? 1000) + 1;
    const controller = new AbortController();
    const reason = new Error('already aborted');
    controller.abort(reason);
    let spawned = false;
    Bun.spawn = (() => {
      spawned = true;
      throw new Error('should not spawn');
    }) as unknown as typeof Bun.spawn;
    try {
      expect(await rejectionOf(handOverWorkspace(identityFor(uid), root, controller.signal))).toBe(
        reason
      );
      expect(spawned).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('forwards workload uid and gid through createWorkloadSpawn', () => {
    const calls: Array<{ command: string; args: string[]; opts: Record<string, unknown> }> = [];
    const workloadSpawn = createWorkloadSpawn(
      { uid: 10001, gid: 10002, user: 'kilo-workload', home: '/home/kilo-workload' },
      (command, args, opts) => {
        calls.push({ command, args, opts: opts as Record<string, unknown> });
        return {} as ChildProcess;
      }
    );

    workloadSpawn('git', ['status'], { cwd: '/workspace', uid: 0, gid: 0 });

    expect(calls).toEqual([
      {
        command: 'git',
        args: ['status'],
        opts: { cwd: '/workspace', uid: 10001, gid: 10002 },
      },
    ]);
  });

  it('grants root:workload.gid 0750/0640 read access without transferring directory ownership to workload.uid', async () => {
    const root = await tempDir();
    const nested = path.join(root, 'a', 'nested');
    const plainFile = path.join(nested, 'file.txt');
    const execFile = path.join(nested, 'run.sh');
    await fsp.mkdir(nested, { recursive: true, mode: 0o700 });
    await fsp.writeFile(plainFile, 'hello', { mode: 0o600 });
    await fsp.writeFile(execFile, '#!/bin/sh\n', { mode: 0o700 });
    await fsp.symlink(plainFile, path.join(nested, 'link.txt'));

    const getuidSpy = spyOn(process, 'getuid').mockReturnValue(0);
    const chownCalls: Array<[number, number]> = [];
    const chmodCalls: number[] = [];
    const fchownSpy = spyOn(fs, 'fchownSync').mockImplementation((_fd, uid, gid) => {
      chownCalls.push([uid, gid]);
    });
    const fchmodSpy = spyOn(fs, 'fchmodSync').mockImplementation((_fd, mode) => {
      chmodCalls.push(Number(mode));
    });
    const workload: WorkloadIdentity = {
      uid: 10001,
      gid: 10002,
      user: 'kilo-workload',
      home: '/home/kilo-workload',
    };

    try {
      await grantWorkloadReadAccess(workload, plainFile, root);
      // root, a, nested (0750 each) + plainFile (0640), all owned by root (0):workload.gid (10002)
      expect(chownCalls).toEqual([
        [0, 10002],
        [0, 10002],
        [0, 10002],
        [0, 10002],
      ]);
      expect(chmodCalls).toEqual([0o750, 0o750, 0o750, 0o640]);

      chmodCalls.length = 0;
      await grantWorkloadReadAccess(workload, execFile, root);
      expect(chmodCalls).toEqual([0o750, 0o750, 0o750, 0o750]);

      // Symlink leaf is refused by O_NOFOLLOW instead of following into a foreign target.
      expect(
        await rejectionOf(grantWorkloadReadAccess(workload, path.join(nested, 'link.txt'), root))
      ).toBeInstanceOf(Error);
    } finally {
      getuidSpy.mockRestore();
      fchownSpy.mockRestore();
      fchmodSpy.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
