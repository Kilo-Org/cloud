import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  sandboxPrepareResultSchema,
  type ControlPlaneWrapperFrame,
  type SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import type { PreparationManager } from './prepare.js';
import { createSandboxRuntime } from './sandbox-runtime.js';

let root: string;
let workspace: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-runtime-'));
  workspace = path.join(root, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(path.join(root, 'wrapper-home'));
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
    let home = path.join(root, 'wrapper-home');
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
        home,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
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
      home = path.join(root, 'missing-private-home');
      runtime.handle({ type: 'sandbox.prepare', requestId: 'failed', spec: spec() });
      await waitFor(() => frames.length === 2);
      expect(frames[1]).toMatchObject({ requestId: 'failed', ok: false });
      runtime.handle({ type: 'sandbox.changes', requestId: 'changes' });
      expect(frames[2]).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('sandbox runtime process inventory', () => {
  it('replays retained terminal results on reconnect without a live entry', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
        home: path.join(root, 'wrapper-home'),
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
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
          argv: ['sh', '-c', 'printf resumed'],
          timeoutMs: 5_000,
        } as ControlPlaneWrapperFrame)
      ).toBe(true);
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.process.exit'));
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
        home: path.join(root, 'wrapper-home'),
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime({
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
