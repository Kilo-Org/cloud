import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  sandboxPrepareResultSchema,
  type ControlPlaneWrapperFrame,
  type SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import { createSetupSpawn } from '../control/setup-cgroup.js';
import { gitCredentialRecordPath } from '../control/git-credentials.js';
import {
  createPreparationManager,
  SandboxPrepareError,
  type PreparationManager,
} from './prepare.js';
import { SandboxExec } from './sandbox-exec.js';
import { SandboxTerminals } from './sandbox-terminals.js';
import { directoryHome } from './workspace-home.js';
import { readWorkspaceStamp } from './workspace-stamp.js';
import { createSandboxRuntime } from './sandbox-runtime.js';
import { loadLibc } from './sandbox-files.js';

let root: string;
let workspace: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-runtime-'));
  workspace = path.join(root, 'ws');
  await fs.mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function spec(): SandboxPrepareSpec {
  return {
    workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    directory: workspace,
    rootAlias: '/workspace',
    mode: 'blank',
    specRevision: 1,
    attemptId: 'attempt-1',
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the runtime');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('sandbox runtime readiness', () => {
  it('clears readiness when a new preparation cannot protect the private home', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    let canIsolate = true;
    const preparation = {
      prepareSandbox: async () => {
        if (!canIsolate)
          throw new SandboxPrepareError(
            'sandbox_exec_isolation_unavailable',
            undefined,
            false,
            'private path'
          );
        return { outcome: 'blank' as const, setupExecuted: false, commandFailures: 0 };
      },
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      allowUnseparatedIdentityForTest: true,
      send: frame => frames.push(frame),
    });
    try {
      runtime.handle({ type: 'sandbox.prepare', requestId: 'ready', spec: spec() });
      await waitFor(() => frames.length === 1);
      expect(frames[0]).toMatchObject({ requestId: 'ready', ok: true });
      canIsolate = false;
      runtime.handle({ type: 'sandbox.prepare', requestId: 'failed', spec: spec() });
      await waitFor(() => frames.length === 2);
      expect(frames[1]).toMatchObject({
        requestId: 'failed',
        ok: false,
        error: { code: 'sandbox_exec_isolation_unavailable' },
      });
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes' });
      expect(frames[2]).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('sandbox runtime manager disposal', () => {
  it('disposes the previous managers when the workspace directory changes', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const order: string[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      allowUnseparatedIdentityForTest: true,
      send: frame => {
        frames.push(frame);
        if (frame.type === 'sandbox.result' && frame.requestId === 'switch') order.push('result');
      },
    });
    const execAbort = spyOn(SandboxExec.prototype, 'abortAll').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      order.push('exec');
    });
    const terminalAbort = spyOn(SandboxTerminals.prototype, 'abortAll').mockImplementation(
      async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        order.push('terminal');
      }
    );
    try {
      runtime.handle({ type: 'sandbox.prepare', requestId: 'first', spec: spec() });
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'first')
      );
      const other = path.join(root, 'ws-2');
      await fs.mkdir(other, { recursive: true });
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'switch',
        spec: { ...spec(), directory: other },
      });
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'switch')
      );
      expect(execAbort).toHaveBeenCalledTimes(1);
      expect(terminalAbort).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['exec', 'terminal', 'result']);
    } finally {
      execAbort.mockRestore();
      terminalAbort.mockRestore();
      await runtime.shutdown();
    }
  });
});

describe('sandbox runtime process inventory', () => {
  it('aborts interrupted uploads and replays terminal results across reconnect', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      // The local test runtime cannot switch to another uid; production never
      // sets this and resolves a real identity instead.
      allowUnseparatedIdentityForTest: true,
      send: frame => frames.push(frame),
    });
    try {
      expect(
        runtime.handle({
          type: 'sandbox.prepare',
          requestId: 'prepare-1',
          spec: spec(),
        } as ControlPlaneWrapperFrame)
      ).toBe(true);
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.result'));
      const prepareResult = frames.find(frame => frame.type === 'sandbox.result');
      if (prepareResult?.type !== 'sandbox.result' || !prepareResult.ok)
        throw new Error('expected prepare result');
      // The real wire result must satisfy the strict DO contract and must not
      // carry the internal HOME.
      const parsed = sandboxPrepareResultSchema.safeParse(prepareResult.result);
      expect(parsed.success).toBe(true);
      expect(JSON.stringify(prepareResult)).not.toContain('wrapper-home');

      expect(
        runtime.handle({
          type: 'sandbox.process.start',
          requestId: 'start-1',
          processId: 'p-runtime',
          argv: ['sh', '-c', 'while [ ! -f keep-running ]; do sleep 0.02; done; printf resumed'],
          timeoutMs: 5_000,
        } as ControlPlaneWrapperFrame)
      ).toBe(true);
      expect(runtime.inventory()).toEqual([{ processId: 'p-runtime', status: 'running' }]);
      runtime.handle({
        type: 'sandbox.file.write.begin',
        requestId: 'upload-1',
        path: 'partial.txt',
        size: 10,
      });
      expect(frames.at(-1)).toMatchObject({ requestId: 'upload-1', ok: true });
      runtime.handle({
        type: 'sandbox.file.write.chunk',
        requestId: 'upload-1',
        seq: 0,
        data: Buffer.from('partial').toString('base64'),
      });
      expect(await fs.readdir(workspace)).toEqual([expect.stringMatching(/^\.kilo-upload-/)]);

      runtime.disconnected();
      expect(runtime.inventory()).toEqual([{ processId: 'p-runtime', status: 'running' }]);
      expect(await fs.readdir(workspace)).toEqual([]);
      runtime.handle({ type: 'sandbox.file.write.end', requestId: 'upload-1' });
      expect(frames.at(-1)).toMatchObject({ requestId: 'upload-1', ok: false });
      await fs.writeFile(path.join(workspace, 'keep-running'), '');
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.process.exit'));
      runtime.disconnected();
      expect(runtime.inventory()).toEqual([]);

      const exitFrames = frames.filter(frame => frame.type === 'sandbox.process.exit');
      const liveExit = exitFrames[0];
      expect(liveExit).toMatchObject({
        type: 'sandbox.process.exit',
        processId: 'p-runtime',
        exitCode: 0,
      });
      expect(liveExit).not.toHaveProperty('timedOut');
      expect(liveExit).not.toHaveProperty('signal');
      runtime.resume();
      const replayedExits = frames.filter(frame => frame.type === 'sandbox.process.exit');
      expect(replayedExits).toHaveLength(exitFrames.length + 1);
      expect(replayedExits.at(-1)).toEqual(liveExit);
      expect(runtime.inventory()).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('sandbox runtime error redaction', () => {
  it('does not send raw prepare errors or private paths', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => {
        throw new Error('/workspace/private/secret-checkout failed');
      },
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      allowUnseparatedIdentityForTest: true,
      send: frame => frames.push(frame),
    });
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-error',
        spec: spec(),
      } as ControlPlaneWrapperFrame);
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.result'));
      const reply = frames.find(frame => frame.type === 'sandbox.result');
      if (reply?.type !== 'sandbox.result' || reply.ok) throw new Error('expected a refusal');
      expect(reply.error).toMatchObject({
        code: 'workspace_setup_failed',
        message: 'The workspace could not be prepared',
      });
      expect(JSON.stringify(frames)).not.toContain('/workspace/private/secret-checkout');
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('sandbox runtime file and change redaction', () => {
  it('returns fixed messages for refused paths and unprepared changes', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      allowUnseparatedIdentityForTest: true,
      send: frame => frames.push(frame),
    });
    try {
      expect(
        runtime.handle({
          type: 'sandbox.prepare',
          requestId: 'prepare-redact',
          spec: spec(),
        } as ControlPlaneWrapperFrame)
      ).toBe(true);
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.result'));
      frames.length = 0;

      expect(
        runtime.handle({
          type: 'sandbox.file.op',
          requestId: 'file-redact',
          op: 'read',
          path: '../../private/secret-file',
        } as unknown as ControlPlaneWrapperFrame)
      ).toBe(true);
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'file-redact')
      );
      const refused = frames.find(
        frame => frame.type === 'sandbox.result' && frame.requestId === 'file-redact'
      );
      if (refused?.type !== 'sandbox.result' || refused.ok) throw new Error('expected a refusal');
      expect(refused.error.message).not.toContain('secret-file');
      expect(JSON.stringify(frames)).not.toContain('secret-file');
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('sandbox runtime file operation interleaving', () => {
  it('delivers another file result while a large directory removal yields', async () => {
    const bulk = path.join(workspace, 'bulk');
    await fs.mkdir(bulk);
    for (let index = 0; index < 120; index += 1) {
      await fs.writeFile(path.join(bulk, `f-${index}`), 'x');
    }
    const libc = loadLibc();
    if (libc === null) return;
    const realUnlinkat = libc.unlinkat.bind(libc);
    let unlinks = 0;
    const unlinksWhenListed: number[] = [];
    const unlinkat = spyOn(libc, 'unlinkat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number) => {
        unlinks += 1;
        return realUnlinkat(dirfd, name, flags);
      }
    );
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      allowUnseparatedIdentityForTest: true,
      send: frame => {
        frames.push(frame);
        if (frame.type === 'sandbox.result' && frame.requestId === 'list-during-remove') {
          if (unlinksWhenListed.length === 0) unlinksWhenListed.push(unlinks);
        }
      },
    });
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-interleave',
        spec: spec(),
      } as ControlPlaneWrapperFrame);
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.result'));
      runtime.handle({
        type: 'sandbox.file.op',
        requestId: 'remove-bulk',
        op: 'remove',
        path: 'bulk',
      } as unknown as ControlPlaneWrapperFrame);
      runtime.handle({
        type: 'sandbox.file.op',
        requestId: 'list-during-remove',
        op: 'list',
        path: '',
      } as unknown as ControlPlaneWrapperFrame);
      await waitFor(
        () =>
          frames.filter(
            frame =>
              frame.type === 'sandbox.result' &&
              (frame.requestId === 'remove-bulk' || frame.requestId === 'list-during-remove')
          ).length === 2
      );
      const removeResult = frames.find(
        frame => frame.type === 'sandbox.result' && frame.requestId === 'remove-bulk'
      );
      const listResult = frames.find(
        frame => frame.type === 'sandbox.result' && frame.requestId === 'list-during-remove'
      );
      expect(removeResult).toMatchObject({ ok: true });
      expect(listResult).toMatchObject({ ok: true });
      expect(unlinksWhenListed).toHaveLength(1);
      expect(unlinksWhenListed[0]).toBeGreaterThan(0);
      expect(unlinksWhenListed[0]).toBeLessThan(120);
      expect(await fs.readdir(workspace)).toEqual([]);
    } finally {
      unlinkat.mockRestore();
      await runtime.shutdown();
    }
  });
});

function gitFixture(directory: string, ...args: string[]) {
  const output = Bun.spawnSync({
    cmd: ['git', '-C', directory, ...args],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (output.exitCode !== 0) throw new Error(output.stderr.toString());
}

async function initRepository(directory: string) {
  await fs.mkdir(directory, { recursive: true });
  gitFixture(directory, 'init', '-b', 'main');
  await fs.writeFile(path.join(directory, 'tracked.txt'), 'one\n');
  gitFixture(directory, 'add', 'tracked.txt');
  gitFixture(
    directory,
    '-c',
    'user.email=fixture@example.com',
    '-c',
    'user.name=Fixture',
    'commit',
    '-m',
    'fixture'
  );
}

async function writeFakeGit(directory: string, body: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'git');
  await fs.writeFile(file, `#!/bin/sh\n${body}`);
  await fs.chmod(file, 0o755);
}

async function fakeGitMetadata(): Promise<string> {
  const metadata = path.join(workspace, 'fake-git-metadata');
  await fs.mkdir(metadata, { recursive: true });
  await fs.writeFile(path.join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
  return metadata;
}

function fakeGitMetadataScript(metadata: string): string {
  return `case "$*" in
  *rev-parse*) printf '%s\\n%s\\nsha1\\n' '${metadata}' '${metadata}'; exit 0 ;;
esac
`;
}

function restorePath(previous: string | undefined): void {
  if (previous === undefined) delete process.env.PATH;
  else process.env.PATH = previous;
}

async function readRecordedPids(file: string): Promise<number[]> {
  try {
    const content = await fs.readFile(file, 'utf8');
    return [
      ...new Set(
        content
          .split(/\s+/)
          .filter(Boolean)
          .map(Number)
          .filter(pid => Number.isInteger(pid) && pid > 0)
      ),
    ];
  } catch {
    return [];
  }
}

async function waitForRecordedPids(
  file: string,
  minimum: number,
  timeoutMs = 5_000
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pids = await readRecordedPids(file);
    if (pids.length >= minimum) return pids;
    if (Date.now() > deadline) throw new Error('timed out waiting for fake git processes');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    if (state === 'Z' || state === 'X') return false;
  } catch {
    // Without procfs the kill probe is authoritative.
  }
  return true;
}

async function waitForProcessesGone(pids: readonly number[], timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (pids.some(processExists)) {
    if (Date.now() > deadline) throw new Error('fake git processes outlived teardown');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function killRecordedProcesses(file: string): Promise<void> {
  for (const pid of await readRecordedPids(file)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Not a process-group leader.
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('sandbox changes', () => {
  it('returns workspace-relative diffs and counts changes in all prepared roots within one cap', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const maxDiffBytes = 240;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      maxDiffBytes,
      send: frame => frames.push(frame),
    });
    const roots = ['first', 'nested/second'].map(relative => ({
      directory: path.join(workspace, relative),
      repoFullName: 'o/r',
      branch: 'main',
      git: { url: 'https://example.com/o/r.git', platform: 'github' as const },
    }));
    try {
      for (const repo of roots) {
        await initRepository(repo.directory);
        await fs.writeFile(path.join(repo.directory, 'tracked.txt'), 'two\n');
        await fs.writeFile(path.join(repo.directory, 'untracked.txt'), 'untracked\n');
      }
      runtime.handle({ type: 'sandbox.prepare', requestId: 'blank', spec: spec() });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-blank' });
      await waitFor(() => frames.length === 2);
      expect(frames.at(-1)).toMatchObject({ requestId: 'changes-blank', ok: false });
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-nested',
        spec: { ...spec(), mode: 'environment', roots },
      });
      await waitFor(() => frames.length === 3);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-nested' });
      await waitFor(() => frames.length === 4);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 4, truncated: true });
      const { diff } = reply.result as { diff: string };
      expect(diff).toContain('diff --git a/first/tracked.txt b/first/tracked.txt');
      expect(diff).toContain('diff --git a/nested/second/tracked.txt b/nested/second/tracked.txt');
      expect(Buffer.byteLength(diff)).toBe(maxDiffBytes);
    } finally {
      await runtime.shutdown();
    }
  });

  it('ignores workload git configuration and does not run configured fsmonitor hooks', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const workloadHome = path.join(root, 'hardened-home');
    await fs.mkdir(workloadHome, { recursive: true });
    const marker = path.join(root, 'fsmonitor-ran');
    const hook = path.join(root, 'fsmonitor-hook.sh');
    await fs.writeFile(hook, `#!/bin/sh\nprintf ran > '${marker}'\nexit 0\n`);
    await fs.chmod(hook, 0o755);
    await fs.writeFile(path.join(workloadHome, '.gitconfig'), '[diff]\n\tcontext = 0\n');
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: workloadHome,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    try {
      await initRepository(repository);
      await fs.writeFile(
        path.join(repository, 'tracked.txt'),
        'line1\nline2\nline3\nline4\nline5\nline6\n'
      );
      gitFixture(repository, 'add', 'tracked.txt');
      gitFixture(
        repository,
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'user.name=Fixture',
        'commit',
        '-m',
        'baseline'
      );
      gitFixture(repository, 'config', 'core.fsmonitor', hook);
      await fs.writeFile(
        path.join(repository, 'tracked.txt'),
        'line1\nline2\nline3\nchanged\nline5\nline6\n'
      );
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-hardened',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-hardened' });
      await waitFor(() => frames.length === 2);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 1, truncated: false });
      const { diff } = reply.result as { diff: string };
      expect(diff).toContain(' line2');
      expect(await fs.stat(marker).catch(() => null)).toBeNull();
    } finally {
      await runtime.shutdown();
    }
  });

  it('terminates an oversized diff and skips diff for later roots while counting files', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const maxDiffBytes = 240;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      maxDiffBytes,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const log = path.join(root, 'fake-git.log');
    const pids = path.join(root, 'fake-git.pids');
    const bin = path.join(root, 'fake-git-bin');
    const metadata = await fakeGitMetadata();
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sub=""
for arg in "$@"; do
  case "$arg" in
    diff|status) sub="$arg"; break ;;
  esac
done
printf '%s:%s\\n' "$(basename "$PWD")" "$sub" >> '${log}'
if [ "$sub" = "diff" ]; then
  sleep 30 &
  echo $! >> '${pids}'
  echo $$ >> '${pids}'
  head -c 4096 /dev/zero | tr '\\000' 'x'
  wait
  exit 0
fi
if [ "$sub" = "status" ]; then
  printf ' M a\\000?? b\\000'
fi
`
    );
    const roots = ['first', 'nested/second'].map(relative => ({
      directory: path.join(workspace, relative),
      repoFullName: 'o/r',
      branch: 'main',
      git: { url: 'https://example.com/o/r.git', platform: 'github' as const },
    }));
    for (const repository of roots) await fs.mkdir(repository.directory, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-cutoff',
        spec: { ...spec(), mode: 'environment', roots },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-cutoff' });
      await waitFor(() => frames.length === 2, 2_000);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 4, truncated: true });
      const { diff } = reply.result as { diff: string };
      expect(diff).toBe('x'.repeat(maxDiffBytes));
      const calls = (await fs.readFile(log, 'utf8')).trim().split('\n');
      const diffs = calls.filter(call => call.endsWith(':diff')).map(call => call.split(':')[0]);
      const statuses = calls.filter(call => call.endsWith(':status'));
      expect(diffs).toContain('first');
      expect(statuses).toHaveLength(2);
      const started = await waitForRecordedPids(pids, 2, 4_000);
      await waitForProcessesGone(started, 1_500);
    } finally {
      restorePath(previousPath);
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('overlaps independent repository roots at a deterministic barrier', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const changesTimeoutMs = 5_000;
    const tickLimit = Math.ceil(changesTimeoutMs / 10) * 2 + 100;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs,
      send: frame => frames.push(frame),
    });
    const metadata = await fakeGitMetadata();
    const bin = path.join(root, 'barrier-git-bin');
    const barrier = path.join(root, 'barrier');
    await fs.mkdir(barrier, { recursive: true });
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sub=""
for arg in "$@"; do
  case "$arg" in
    diff|status) sub="$arg"; break ;;
  esac
done
if [ "$sub" = "diff" ]; then
  touch '${barrier}/'"$(basename "$PWD")"
    i=0
    while [ "$(ls -1 '${barrier}' | wc -l)" -lt 2 ]; do
      i=$((i+1))
      if [ "$i" -gt ${tickLimit} ]; then exit 42; fi
      sleep 0.01
    done
  printf 'diff-%s' "$(basename "$PWD")"
elif [ "$sub" = "status" ]; then
  printf ' M %s\\000' "$(basename "$PWD")"
fi
`
    );
    const roots = ['root-0', 'root-1'].map(name => ({
      directory: path.join(workspace, name),
      repoFullName: 'o/r',
      branch: 'main',
      git: { url: 'https://example.com/o/r.git', platform: 'github' as const },
    }));
    for (const repository of roots) await fs.mkdir(repository.directory, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-barrier',
        spec: { ...spec(), mode: 'environment', roots },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-barrier' });
      await waitFor(() => frames.length === 2, 3_000);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 2, truncated: false });
      const { diff } = reply.result as { diff: string };
      expect(diff).toContain('diff-root-0');
      expect(diff).toContain('diff-root-1');
      expect(diff.indexOf('diff-root-0')).toBeLessThan(diff.indexOf('diff-root-1'));
    } finally {
      restorePath(previousPath);
      await runtime.shutdown();
    }
  });

  it('applies the diff budget in root order when later roots finish first', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const maxDiffBytes = 200;
    const changesTimeoutMs = 5_000;
    const tickLimit = Math.ceil(changesTimeoutMs / 10) * 2 + 100;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      maxDiffBytes,
      changesTimeoutMs,
      send: frame => frames.push(frame),
    });
    const metadata = await fakeGitMetadata();
    const bin = path.join(root, 'ordered-git-bin');
    const laterDone = path.join(root, 'later-diff-done');
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sub=""
for arg in "$@"; do
  case "$arg" in
    diff|status) sub="$arg"; break ;;
  esac
done
case "$PWD" in
  *root-0)
    if [ "$sub" = "diff" ]; then
      i=0
      while [ ! -f '${laterDone}' ]; do
        i=$((i+1))
        if [ "$i" -gt ${tickLimit} ]; then exit 42; fi
        sleep 0.01
      done
      head -c 150 /dev/zero | tr '\\000' 'A'
    elif [ "$sub" = "status" ]; then
      printf ' M a\\000'
    fi
    ;;
  *root-1)
    if [ "$sub" = "diff" ]; then
      head -c 150 /dev/zero | tr '\\000' 'B'
      touch '${laterDone}'
    elif [ "$sub" = "status" ]; then
      printf ' M b\\000'
    fi
    ;;
esac
`
    );
    const roots = ['root-0', 'root-1'].map(name => ({
      directory: path.join(workspace, name),
      repoFullName: 'o/r',
      branch: 'main',
      git: { url: 'https://example.com/o/r.git', platform: 'github' as const },
    }));
    for (const repository of roots) await fs.mkdir(repository.directory, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-ordered',
        spec: { ...spec(), mode: 'environment', roots },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-ordered' });
      await waitFor(() => frames.length === 2, 3_000);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 2, truncated: true });
      const { diff } = reply.result as { diff: string };
      expect(diff).toBe(`${'A'.repeat(150)}${'B'.repeat(50)}`);
    } finally {
      restorePath(previousPath);
      await runtime.shutdown();
    }
  });

  it('consumes the remaining diff budget from the next root and truncates it', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const maxDiffBytes = 7;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      maxDiffBytes,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const metadata = await fakeGitMetadata();
    const bin = path.join(root, 'boundary-git-bin');
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sub=""
for arg in "$@"; do
  case "$arg" in
    diff|status) sub="$arg"; break ;;
  esac
done
case "$PWD" in
  *root-0)
    if [ "$sub" = "diff" ]; then printf 'ABCDEF'; else printf ' M a\\000'; fi
    ;;
  *root-1)
    if [ "$sub" = "diff" ]; then printf 'GH'; else printf ' M b\\000'; fi
    ;;
esac
`
    );
    const roots = ['root-0', 'root-1'].map(name => ({
      directory: path.join(workspace, name),
      repoFullName: 'o/r',
      branch: 'main',
      git: { url: 'https://example.com/o/r.git', platform: 'github' as const },
    }));
    for (const repository of roots) await fs.mkdir(repository.directory, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-boundary',
        spec: { ...spec(), mode: 'environment', roots },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-boundary' });
      await waitFor(() => frames.length === 2, 3_000);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-boundary',
        ok: true,
        result: { diff: 'ABCDEFG', files: 2, truncated: true },
      });
    } finally {
      restorePath(previousPath);
      await runtime.shutdown();
    }
  });

  it('cancels speculative later diffs and does not start diffs beyond the truncation cutoff', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const maxDiffBytes = 240;
    const changesTimeoutMs = 5_000;
    const tickLimit = Math.ceil(changesTimeoutMs / 10) * 2 + 100;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      maxDiffBytes,
      changesTimeoutMs,
      send: frame => frames.push(frame),
    });
    const metadata = await fakeGitMetadata();
    const bin = path.join(root, 'cancel-git-bin');
    const log = path.join(root, 'cancel-git.log');
    const pids = path.join(root, 'cancel-git.pids');
    const speculativeStarted = path.join(root, 'speculative-started');
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sub=""
for arg in "$@"; do
  case "$arg" in
    diff|status) sub="$arg"; break ;;
  esac
done
printf '%s:%s\\n' "$(basename "$PWD")" "$sub" >> '${log}'
case "$PWD" in
  *root-0)
    if [ "$sub" = "diff" ]; then
      i=0
      while [ ! -f '${speculativeStarted}' ]; do
        i=$((i+1))
        if [ "$i" -gt ${tickLimit} ]; then exit 42; fi
        sleep 0.01
      done
      head -c 4096 /dev/zero | tr '\\000' 'x'
    elif [ "$sub" = "status" ]; then
      printf ' M a\\000'
    fi
    ;;
  *root-1)
    if [ "$sub" = "diff" ]; then
      sleep 30 &
      echo $! >> '${pids}'
      echo $$ >> '${pids}'
      touch '${speculativeStarted}'
      wait
    elif [ "$sub" = "status" ]; then
      printf ' M b\\000'
    fi
    ;;
  *)
    if [ "$sub" = "diff" ]; then
      sleep 30 &
      echo $! >> '${pids}'
      echo $$ >> '${pids}'
      wait
    elif [ "$sub" = "status" ]; then
      printf ' M z\\000'
    fi
    ;;
esac
`
    );
    const roots = ['root-0', 'root-1', 'root-2', 'root-3', 'root-4', 'root-5'].map(name => ({
      directory: path.join(workspace, name),
      repoFullName: 'o/r',
      branch: 'main',
      git: { url: 'https://example.com/o/r.git', platform: 'github' as const },
    }));
    for (const repository of roots) await fs.mkdir(repository.directory, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-cancel',
        spec: { ...spec(), mode: 'environment', roots },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-cancel' });
      await waitFor(() => frames.length === 2, 3_000);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 6, truncated: true });
      const { diff } = reply.result as { diff: string };
      expect(diff).toBe('x'.repeat(maxDiffBytes));
      const calls = (await fs.readFile(log, 'utf8')).trim().split('\n');
      const diffs = calls.filter(call => call.endsWith(':diff')).map(call => call.split(':')[0]);
      const statuses = calls.filter(call => call.endsWith(':status'));
      expect(statuses).toHaveLength(6);
      expect(diffs).toContain('root-0');
      expect(diffs).not.toContain('root-4');
      expect(diffs).not.toContain('root-5');
      expect(diffs.length).toBeLessThanOrEqual(4);
      const started = await waitForRecordedPids(pids, 2, 3_000);
      await waitForProcessesGone(started, 1_500);
    } finally {
      restorePath(previousPath);
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('enforces an overall timeout and kills git process groups', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 1_000,
      send: frame => frames.push(frame),
    });
    const pids = path.join(root, 'hang-git.pids');
    const bin = path.join(root, 'hang-git-bin');
    const metadata = await fakeGitMetadata();
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sleep 30 &
echo $! >> '${pids}'
echo $$ >> '${pids}'
wait
`
    );
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-timeout',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      const startedAt = Date.now();
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-timeout' });
      await waitFor(() => frames.length === 2, 3_000);
      expect(Date.now() - startedAt).toBeLessThan(2_500);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-timeout',
        ok: false,
        error: { code: 'unavailable' },
      });
      const started = await waitForRecordedPids(pids, 2, 1_000);
      await waitForProcessesGone(started, 1_500);
    } finally {
      restorePath(previousPath);
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('covers workspace root resolution with the overall timeout', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 200,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    let releaseRealpath: (value: string) => void = () => undefined;
    let realpathSpy: { mockRestore: () => void } | null = null;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-realpath-timeout',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      realpathSpy = spyOn(fs, 'realpath').mockImplementation(
        (() =>
          new Promise<string>(resolve => {
            releaseRealpath = resolve;
          })) as unknown as typeof fs.realpath
      );
      const startedAt = Date.now();
      runtime.handle({
        type: 'sandbox.changes',
        requestId: 'changes-realpath-timeout',
      });
      await waitFor(() => frames.length === 2, 2_000);
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-realpath-timeout',
        ok: false,
        error: { code: 'unavailable' },
      });
    } finally {
      releaseRealpath(workspace);
      realpathSpy?.mockRestore();
      await withTimeout(runtime.shutdown(), 2_000, 'shutdown timed out');
    }
  });

  it('aborts workspace root resolution during shutdown', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 60_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    let releaseRealpath: (value: string) => void = () => undefined;
    let realpathSpy: { mockRestore: () => void } | null = null;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-realpath-abort',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      realpathSpy = spyOn(fs, 'realpath').mockImplementation(
        (() =>
          new Promise<string>(resolve => {
            releaseRealpath = resolve;
          })) as unknown as typeof fs.realpath
      );
      runtime.handle({
        type: 'sandbox.changes',
        requestId: 'changes-realpath-abort',
      });
      await withTimeout(runtime.shutdown(), 2_000, 'shutdown timed out');
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-realpath-abort',
        ok: false,
        error: { code: 'unavailable' },
      });
    } finally {
      releaseRealpath(workspace);
      realpathSpy?.mockRestore();
      await withTimeout(runtime.shutdown(), 2_000, 'shutdown timed out');
    }
  });

  it('waits for surviving process-group descendants before reporting changes', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 60_000,
      send: frame => frames.push(frame),
    });
    const pids = path.join(root, 'descendant-git.pids');
    const bin = path.join(root, 'descendant-git-bin');
    const metadata = await fakeGitMetadata();
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sleep 2 >/dev/null 2>&1 &
echo $! >> '${pids}'
echo $$ >> '${pids}'
`
    );
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    const realKill = process.kill.bind(process);
    const killSpy = spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 'SIGKILL' && typeof pid === 'number' && pid < 0) {
        const error = new Error('operation not permitted') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      }
      return realKill(pid, signal);
    });
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-descendant',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-descendant' });
      await waitFor(() => frames.length === 2, 4_000);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-descendant',
        ok: true,
        result: { files: 0, truncated: false },
      });
      const recorded = await waitForRecordedPids(pids, 4, 1_000);
      expect(recorded.filter(pid => processExists(pid))).toEqual([]);
    } finally {
      restorePath(previousPath);
      killSpy.mockRestore();
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('aborts and awaits in-flight changes during shutdown', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 60_000,
      send: frame => frames.push(frame),
    });
    const pids = path.join(root, 'shutdown-git.pids');
    const bin = path.join(root, 'shutdown-git-bin');
    const metadata = await fakeGitMetadata();
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sleep 30 &
echo $! >> '${pids}'
echo $$ >> '${pids}'
wait
`
    );
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    let started: number[] | null = null;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-shutdown',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-shutdown' });
      started = await waitForRecordedPids(pids, 2, 2_000);
      await withTimeout(runtime.shutdown(), 2_000, 'shutdown timed out');
      await waitForProcessesGone(started, 1_500);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-shutdown',
        ok: false,
        error: { code: 'unavailable' },
      });
    } finally {
      restorePath(previousPath);
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('aborts in-flight changes when preparing a replacement workspace', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'blank', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 60_000,
      send: frame => frames.push(frame),
    });
    const pids = path.join(root, 'replace-git.pids');
    const bin = path.join(root, 'replace-git-bin');
    const metadata = await fakeGitMetadata();
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sleep 30 &
echo $! >> '${pids}'
echo $$ >> '${pids}'
wait
`
    );
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    let started: number[] | null = null;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-first',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-replace' });
      started = await waitForRecordedPids(pids, 2, 2_000);
      const other = path.join(root, 'ws-2');
      await fs.mkdir(other, { recursive: true });
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-replacement',
        spec: { ...spec(), directory: other },
      });
      await waitFor(
        () =>
          frames.some(
            frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare-replacement'
          ),
        2_500
      );
      await waitForProcessesGone(started, 1_500);
      const replacement = frames.find(
        frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare-replacement'
      );
      expect(replacement).toMatchObject({ ok: true });
    } finally {
      restorePath(previousPath);
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('ignores configured filters while reading changes', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const marker = path.join(root, 'filter-ran');
    const filterScript = path.join(root, 'filter.sh');
    await fs.writeFile(filterScript, `#!/bin/sh\nprintf ran > '${marker}'\ncat\n`);
    await fs.chmod(filterScript, 0o755);
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    try {
      await initRepository(repository);
      await fs.writeFile(path.join(repository, '.gitattributes'), '*.txt filter=evil\n');
      gitFixture(repository, 'add', '.gitattributes');
      gitFixture(
        repository,
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'user.name=Fixture',
        'commit',
        '-m',
        'attributes'
      );
      gitFixture(repository, 'config', 'filter.evil.clean', filterScript);
      await fs.writeFile(
        path.join(repository, '.git', 'info', 'attributes'),
        '*.txt filter=evil\n'
      );
      await fs.writeFile(path.join(repository, 'tracked.txt'), 'two\n');
      await fs.writeFile(path.join(repository, 'untracked.txt'), 'new\n');
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-filter',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-filter' });
      await waitFor(() => frames.length === 2);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 2, truncated: false });
      const { diff } = reply.result as { diff: string };
      expect(diff).toContain('+two');
      expect(await fs.stat(marker).catch(() => null)).toBeNull();
    } finally {
      await runtime.shutdown();
    }
  });

  it('keeps repository metadata reads inside the workspace', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'wss://example.test/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    try {
      await initRepository(repository);
      const outside = path.join(root, 'outside-info');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(path.join(outside, 'private-entry'), 'private');
      await fs.rm(path.join(repository, '.git', 'info'), { recursive: true, force: true });
      await fs.symlink(outside, path.join(repository, '.git', 'info'));
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-linked-info',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.test/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-linked-info' });
      await waitFor(() => frames.length === 2);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-linked-info',
        ok: false,
        error: { code: 'unavailable' },
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it('does not read repository metadata outside the workspace', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'wss://example.test/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const metadata = path.join(root, 'outside-git-metadata');
    const bin = path.join(root, 'outside-git-bin');
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(metadata, { recursive: true });
    await fs.writeFile(path.join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
    await fs.mkdir(repository, { recursive: true });
    await writeFakeGit(bin, fakeGitMetadataScript(metadata));
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-outside-metadata',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.test/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-outside-metadata' });
      await waitFor(() => frames.length === 2);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-outside-metadata',
        ok: false,
        error: { code: 'unavailable' },
      });
    } finally {
      restorePath(previousPath);
      await runtime.shutdown();
    }
  });

  it('ignores submodule working trees while reading changes', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'wss://example.test/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    const source = path.join(root, 'submodule-source');
    const marker = path.join(root, 'submodule-filter-ran');
    const filterScript = path.join(root, 'submodule-filter.sh');
    try {
      await initRepository(source);
      await fs.writeFile(filterScript, `#!/bin/sh\nprintf ran > '${marker}'\ncat\n`);
      await fs.chmod(filterScript, 0o755);
      await fs.mkdir(repository, { recursive: true });
      gitFixture(repository, 'init', '-b', 'main');
      await fs.writeFile(path.join(repository, 'tracked.txt'), 'one\n');
      gitFixture(repository, 'add', 'tracked.txt');
      gitFixture(
        repository,
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'user.name=Fixture',
        'commit',
        '-m',
        'base'
      );
      gitFixture(
        repository,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        source,
        'module'
      );
      gitFixture(
        repository,
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'user.name=Fixture',
        'commit',
        '-m',
        'submodule'
      );
      const submodule = path.join(repository, 'module');
      gitFixture(submodule, 'config', 'filter.evil.clean', filterScript);
      await fs.writeFile(path.join(submodule, '.gitattributes'), '*.txt filter=evil\n');
      gitFixture(submodule, 'add', '.gitattributes');
      gitFixture(
        submodule,
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'user.name=Fixture',
        'commit',
        '-m',
        'attributes'
      );
      await fs.writeFile(path.join(submodule, 'tracked.txt'), 'two\n');
      await fs.writeFile(path.join(repository, 'tracked.txt'), 'changed\n');
      await fs.rm(marker, { force: true });
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-submodule',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.test/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-submodule' });
      await waitFor(() => frames.length === 2);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 1, truncated: false });
      const { diff } = reply.result as { diff: string };
      expect(diff).toContain('+changed');
      expect(await fs.stat(marker).catch(() => null)).toBeNull();
    } finally {
      await runtime.shutdown();
    }
  });

  it('reads changes from repositories using a split index', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'wss://example.test/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    try {
      await initRepository(repository);
      gitFixture(repository, 'update-index', '--split-index');
      await fs.writeFile(path.join(repository, 'tracked.txt'), 'two\n');
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-split-index',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.test/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-split-index' });
      await waitFor(() => frames.length === 2);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 1, truncated: false });
      const { diff } = reply.result as { diff: string };
      expect(diff).toContain('+two');
    } finally {
      await runtime.shutdown();
    }
  });

  it('preserves line-ending attributes while reading changes', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'wss://example.test/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const repository = path.join(workspace, 'repo');
    try {
      await fs.mkdir(repository, { recursive: true });
      gitFixture(repository, 'init', '-b', 'main');
      await fs.writeFile(path.join(repository, '.gitattributes'), '*.bat text eol=crlf\n');
      await fs.writeFile(path.join(repository, 'win.bat'), 'line1\nline2\n');
      gitFixture(repository, 'add', '.gitattributes', 'win.bat');
      gitFixture(
        repository,
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'user.name=Fixture',
        'commit',
        '-m',
        'crlf'
      );
      await fs.rm(path.join(repository, 'win.bat'));
      gitFixture(repository, 'checkout', '--', 'win.bat');
      expect(await fs.readFile(path.join(repository, 'win.bat'), 'utf8')).toBe(
        'line1\r\nline2\r\n'
      );
      await fs.writeFile(path.join(repository, 'win.bat'), 'line1\r\nline2\r\n');
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-line-endings',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.test/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-line-endings' });
      await waitFor(() => frames.length === 2);
      expect(frames.at(-1)).toMatchObject({
        requestId: 'changes-line-endings',
        ok: true,
        result: { diff: '', files: 0, truncated: false },
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it('aborts active changes before a same-directory preparation starts', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const pids = path.join(root, 'abort-before-prepare.pids');
    const bin = path.join(root, 'abort-before-prepare-bin');
    const repository = path.join(workspace, 'repo');
    let first = true;
    let recorded = 0;
    let aliveAtPrepare = true;
    const preparation = {
      prepareSandbox: async () => {
        if (first) {
          first = false;
          return { outcome: 'cloned', setupExecuted: false, commandFailures: 0 };
        }
        const started = await readRecordedPids(pids);
        recorded = started.length;
        aliveAtPrepare = started.some(processExists);
        throw new Error('setup failed');
      },
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      changesTimeoutMs: 60_000,
      send: frame => frames.push(frame),
    });
    const metadata = await fakeGitMetadata();
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}sleep 30 &
echo $! >> '${pids}'
echo $$ >> '${pids}'
wait
`
    );
    await fs.mkdir(repository, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    let started: number[] | null = null;
    const prepareSpec: SandboxPrepareSpec = {
      ...spec(),
      mode: 'environment',
      roots: [
        {
          directory: repository,
          repoFullName: 'o/r',
          branch: 'main',
          git: { url: 'https://example.com/o/r.git', platform: 'github' },
        },
      ],
    };
    try {
      runtime.handle({ type: 'sandbox.prepare', requestId: 'prepare-first', spec: prepareSpec });
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare-first')
      );
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-before-prepare' });
      started = await waitForRecordedPids(pids, 2, 2_000);
      runtime.handle({ type: 'sandbox.prepare', requestId: 'prepare-same', spec: prepareSpec });
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare-same')
      );
      expect(recorded).toBeGreaterThan(0);
      expect(aliveAtPrepare).toBe(false);
      const failed = frames.find(
        frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare-same'
      );
      expect(failed).toMatchObject({ ok: false, error: { code: 'workspace_setup_failed' } });
      await waitForProcessesGone(started, 1_500);
    } finally {
      restorePath(previousPath);
      await killRecordedProcesses(pids);
      await runtime.shutdown();
    }
  });

  it('bounds the decoded diff when invalid UTF-8 bytes expand', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const maxDiffBytes = 120;
    const preparation = {
      prepareSandbox: async () => ({ outcome: 'cloned', setupExecuted: false, commandFailures: 0 }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
      controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
      credential: 'launch-credential',
      preparation: { current: preparation },
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: root,
      },
      allowUnseparatedIdentityForTest: true,
      maxDiffBytes,
      changesTimeoutMs: 5_000,
      send: frame => frames.push(frame),
    });
    const metadata = await fakeGitMetadata();
    const bin = path.join(root, 'decoded-limit-bin');
    await writeFakeGit(
      bin,
      `${fakeGitMetadataScript(metadata)}case "$*" in
  *status*) printf ' M a\\000' ;;
  *diff*) head -c 4096 /dev/zero | tr '\\000' '\\377' ;;
esac
`
    );
    const repository = path.join(workspace, 'repo');
    await fs.mkdir(repository, { recursive: true });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-decoded',
        spec: {
          ...spec(),
          mode: 'environment',
          roots: [
            {
              directory: repository,
              repoFullName: 'o/r',
              branch: 'main',
              git: { url: 'https://example.com/o/r.git', platform: 'github' },
            },
          ],
        },
      });
      await waitFor(() => frames.length === 1);
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes-decoded' });
      await waitFor(() => frames.length === 2);
      const reply = frames.at(-1);
      if (reply?.type !== 'sandbox.result' || !reply.ok) throw new Error('expected a diff result');
      expect(reply.result).toMatchObject({ files: 1, truncated: true });
      const { diff } = reply.result as { diff: string };
      expect(Buffer.byteLength(diff, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(diff, 'utf8')).toBeLessThanOrEqual(maxDiffBytes);
      expect(diff).toContain('\uFFFD');
    } finally {
      restorePath(previousPath);
      await runtime.shutdown();
    }
  });
});

describe('sandbox Linux preparation isolation', () => {
  it.skipIf(process.platform !== 'linux' || process.getuid?.() !== 0)(
    'clones privately before setup and start run as the workload user, then restores its stamps',
    async () => {
      await fs.chmod(root, 0o755);
      const origin = path.join(root, 'origin');
      await initRepository(origin);
      const checkout = path.join(workspace, 'nested', 'checkout');
      const homeRoots = { directory: path.join(root, 'private-homes'), legacy: root };
      const privateHome = directoryHome(workspace, homeRoots.directory);
      const privateState = path.join(privateHome, 'private-state');
      const privateGit = gitCredentialRecordPath(privateHome);
      await fs.mkdir(privateHome, { recursive: true, mode: 0o755 });
      await fs.writeFile(privateState, 'private fixture');
      const workload = {
        uid: 10001,
        gid: 10001,
        user: 'fixture-workload',
        home: path.join(root, 'workload'),
      };
      const frames: ControlPlaneWrapperFrame[] = [];
      const makeManager = (allocationId: string) =>
        createPreparationManager({
          allocationId,
          homeRoots,
          sandboxWorkload: workload,
          spawnSetup: createSetupSpawn({ enabled: false }),
          allowFileProtocolForTest: true,
          inheritedEnv: { PATH: process.env.PATH, WRAPPER_PRIVATE_ENV: 'private fixture' },
          timers: CONTROL_PLANE_TIMERS,
          emit: () => undefined,
          runtimes: {
            ensure: async () => {
              throw new Error('sandbox.prepare must not start a chat');
            },
            installCredentials: async () => undefined,
            isUnavailable: () => false,
            getLiveClient: () => undefined,
            remove: () => undefined,
            release: () => undefined,
          },
        });
      const preparation = { current: makeManager('initial') };
      const runtime = createSandboxRuntime({
        controlUrl: 'ws://127.0.0.1:1/sandbox-control/sbx_1',
        credential: 'launch-credential',
        preparation,
        workload,
        send: frame => frames.push(frame),
      });
      const checkIdentity = [
        'test "$(id -u)" = 10001',
        'test "$(id -g)" = 10001',
        'test "$HOME" = "$FIXTURE_WORKLOAD_HOME"',
        'test -z "${WRAPPER_PRIVATE_ENV+x}"',
        'test ! -r "$FIXTURE_PRIVATE_STATE"',
        'test ! -r "$FIXTURE_GIT_RECORD"',
      ].join(' && ');
      const prepareSpec: SandboxPrepareSpec = {
        ...spec(),
        mode: 'environment',
        git: { url: 'https://example.com/o/r.git', platform: 'github' },
        roots: [
          {
            directory: checkout,
            repoFullName: 'o/r',
            branch: 'main',
            git: { url: new URL(`file://${origin}`).href, platform: 'github' },
          },
        ],
        env: {
          FIXTURE_WORKLOAD_HOME: workload.home,
          FIXTURE_PRIVATE_STATE: privateState,
          FIXTURE_GIT_RECORD: privateGit,
        },
        setupCommands: [checkIdentity + ' && printf setup > nested/checkout/setup-output'],
        startCommands: [checkIdentity + ' && printf start > nested/checkout/start-output'],
      };
      const credentials = {
        sessionId: prepareSpec.sessionId,
        git: { token: 'fixture-git-credential' },
      };
      try {
        runtime.handle({
          type: 'sandbox.prepare',
          requestId: 'prepare-linux',
          spec: prepareSpec,
          credentials,
        });
        await waitFor(() => frames.some(frame => frame.type === 'sandbox.result'));
        expect(frames.at(-1)).toMatchObject({
          requestId: 'prepare-linux',
          ok: true,
          result: { outcome: 'cloned', setupExecuted: true, commandFailures: 0 },
        });
        for (const phase of ['setup', 'start']) {
          const output = path.join(checkout, `${phase}-output`);
          expect(await fs.readFile(output, 'utf8')).toBe(phase);
          expect(await fs.stat(output)).toMatchObject({ uid: 10001, gid: 10001 });
        }
        expect((await fs.stat(privateHome)).mode & 0o777).toBe(0o700);
        expect((await fs.stat(privateGit)).uid).toBe(0);
        expect(await readWorkspaceStamp(checkout)).toMatchObject({
          allocationId: 'initial',
          commit: expect.stringMatching(/^[a-f0-9]{40}$/),
        });

        runtime.handle({ type: 'sandbox.changes', requestId: 'changes-linux' });
        await waitFor(() => frames.length === 2);
        expect(frames.at(-1)).toMatchObject({
          requestId: 'changes-linux',
          ok: true,
          result: { files: 2 },
        });

        preparation.current = makeManager('restored');
        runtime.handle({
          type: 'sandbox.prepare',
          requestId: 'restore-linux',
          credentials,
          spec: {
            ...prepareSpec,
            workspaceSnapshot: {
              sourceAllocationId: 'initial',
              workspaceId: prepareSpec.workspaceId,
              directory: workspace,
            },
          },
        });
        await waitFor(() => frames.length === 3);
        expect(frames.at(-1)).toMatchObject({
          requestId: 'restore-linux',
          ok: true,
          result: { outcome: 'adopted', setupExecuted: false, commandFailures: 0 },
        });
        expect(await readWorkspaceStamp(checkout)).toMatchObject({ allocationId: 'restored' });

        await fs.rename(privateHome, `${privateHome}.saved`);
        await fs.symlink(root, privateHome);
        runtime.handle({ type: 'sandbox.prepare', requestId: 'cannot-isolate', spec: prepareSpec });
        await waitFor(() => frames.length === 4);
        expect(frames.at(-1)).toMatchObject({
          requestId: 'cannot-isolate',
          ok: false,
          error: { code: 'sandbox_exec_isolation_unavailable', retryable: false },
        });
      } finally {
        await runtime.shutdown();
      }
    }
  );
});
