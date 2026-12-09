import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ControlPlaneWrapperFrame,
  SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import type { PreparationManager } from './prepare.js';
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
