import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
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

      const exits = frames.filter(frame => frame.type === 'sandbox.process.exit').length;
      runtime.resume();
      expect(frames.filter(frame => frame.type === 'sandbox.process.exit')).toHaveLength(exits + 1);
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
