import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ControlPlaneWrapperFrame,
  SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import type { PreparationManager } from './prepare.js';
import { SandboxFiles } from './sandbox-files.js';
import { SandboxTerminals } from './sandbox-terminals.js';
import { createSandboxRuntime } from './sandbox-runtime.js';

let root: string;
let workspace: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-runtime-logging-'));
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

function resultFrame(frames: ControlPlaneWrapperFrame[], requestId: string) {
  return frames.find(
    (frame): frame is Extract<ControlPlaneWrapperFrame, { type: 'sandbox.result' }> =>
      frame.type === 'sandbox.result' && frame.requestId === requestId
  );
}

function runtimeOptions(
  preparation: PreparationManager,
  send: (frame: ControlPlaneWrapperFrame) => void,
  log?: (message: string) => void
) {
  return {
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
    send,
    ...(log === undefined ? {} : { log }),
  };
}

describe('sandbox runtime failure logging', () => {
  it('logs redacted prepare rejection detail while keeping the wire frame fixed', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const logs: string[] = [];
    const preparation = {
      prepareSandbox: async () => {
        throw new Error('prepare failed Authorization: Bearer supersecrettoken');
      },
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime(
      runtimeOptions(
        preparation,
        frame => frames.push(frame),
        message => logs.push(message)
      )
    );
    try {
      runtime.handle({
        type: 'sandbox.prepare',
        requestId: 'prepare-error',
        spec: spec(),
      } as ControlPlaneWrapperFrame);
      await waitFor(() => frames.some(frame => frame.type === 'sandbox.result'));
      expect(frames[0]).toMatchObject({
        type: 'sandbox.result',
        requestId: 'prepare-error',
        ok: false,
        error: {
          code: 'workspace_setup_failed',
          message: 'The workspace could not be prepared',
          retryable: true,
        },
      });
      const entry = logs.find(message => message.startsWith('sandbox_prepare_failed:'));
      expect(entry).toBe('sandbox_prepare_failed:prepare failed Authorization: Bearer [REDACTED]');
      expect(entry).not.toContain('supersecrettoken');
      expect(JSON.stringify(frames)).not.toContain('supersecrettoken');
    } finally {
      await runtime.shutdown();
    }
  });

  it('logs rejected sandbox operations with stable events and unchanged frames', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const logs: string[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime(
      runtimeOptions(
        preparation,
        frame => frames.push(frame),
        message => logs.push(message)
      )
    );
    const operate = spyOn(SandboxFiles.prototype, 'operate').mockImplementation(async () => {
      throw new Error('file op failed token=file-secret');
    });
    const connect = spyOn(SandboxTerminals.prototype, 'connect').mockImplementation(async () => {
      throw new Error('terminal dial failed');
    });
    const closeAll = spyOn(SandboxTerminals.prototype, 'closeAll').mockImplementation(async () => {
      throw new Error('terminal close failed');
    });
    try {
      runtime.handle({ type: 'sandbox.prepare', requestId: 'prepare', spec: spec() });
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare')
      );
      frames.length = 0;

      runtime.handle({ type: 'sandbox.changes', requestId: 'changes' });
      await waitFor(() => resultFrame(frames, 'changes') !== undefined);
      expect(resultFrame(frames, 'changes')).toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The workspace changes could not be read',
          retryable: true,
        },
      });

      runtime.handle({
        type: 'sandbox.process.output.read',
        requestId: 'output',
        processId: 'missing',
        fromSeq: 0,
        maxBytes: 1024,
      } as ControlPlaneWrapperFrame);
      await waitFor(() => resultFrame(frames, 'output') !== undefined);
      expect(resultFrame(frames, 'output')).toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The process output is unavailable',
          retryable: true,
        },
      });

      runtime.handle({
        type: 'sandbox.file.op',
        requestId: 'file-op',
        op: 'read',
        path: 'file.txt',
      } as ControlPlaneWrapperFrame);
      await waitFor(() => resultFrame(frames, 'file-op') !== undefined);
      expect(resultFrame(frames, 'file-op')).toMatchObject({
        ok: false,
        error: { code: 'unavailable', message: 'The file operation failed', retryable: true },
      });

      runtime.handle({
        type: 'sandbox.file.write.chunk',
        requestId: 'missing-upload',
        seq: 0,
        data: '',
      } as ControlPlaneWrapperFrame);

      runtime.handle({
        type: 'sandbox.terminal.connect',
        requestId: 'connect',
        terminalId: 'term-1',
        capability: 'a'.repeat(64),
      } as ControlPlaneWrapperFrame);
      await waitFor(() => resultFrame(frames, 'connect') !== undefined);
      expect(resultFrame(frames, 'connect')).toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The terminal transport failed',
          retryable: true,
        },
      });

      runtime.handle({
        type: 'sandbox.terminal.close_all',
        requestId: 'close-all',
      } as ControlPlaneWrapperFrame);
      await waitFor(() => resultFrame(frames, 'close-all') !== undefined);
      expect(resultFrame(frames, 'close-all')).toMatchObject({
        ok: false,
        error: { code: 'unavailable', message: 'The terminals did not close', retryable: true },
      });

      expect(logs).toContain('sandbox_changes_failed:The workspace has no repositories');
      expect(logs).toContain(
        'sandbox_process_output_read_failed:The process output ring is unavailable'
      );
      expect(logs).toContain('sandbox_file_op_failed:file op failed token=[REDACTED]');
      expect(logs).toContain('sandbox_file_chunk_rejected:Unknown upload');
      expect(logs).toContain('sandbox_terminal_connect_failed:terminal dial failed');
      expect(logs).toContain('sandbox_terminal_close_all_failed:terminal close failed');
      expect(logs.some(message => message.includes('file-secret'))).toBe(false);
    } finally {
      operate.mockRestore();
      connect.mockRestore();
      closeAll.mockRestore();
      await runtime.shutdown();
    }
  });

  it('keeps failures working when no log callback is provided', async () => {
    const frames: ControlPlaneWrapperFrame[] = [];
    const preparation = {
      prepareSandbox: async () => ({
        outcome: 'blank' as const,
        setupExecuted: false,
        commandFailures: 0,
      }),
    } as unknown as PreparationManager;
    const runtime = createSandboxRuntime(runtimeOptions(preparation, frame => frames.push(frame)));
    try {
      runtime.handle({ type: 'sandbox.prepare', requestId: 'prepare', spec: spec() });
      await waitFor(() =>
        frames.some(frame => frame.type === 'sandbox.result' && frame.requestId === 'prepare')
      );
      runtime.handle({
        type: 'sandbox.process.output.read',
        requestId: 'output',
        processId: 'missing',
        fromSeq: 0,
        maxBytes: 1024,
      } as ControlPlaneWrapperFrame);
      await waitFor(() => resultFrame(frames, 'output') !== undefined);
      expect(resultFrame(frames, 'output')).toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The process output is unavailable',
          retryable: true,
        },
      });
    } finally {
      await runtime.shutdown();
    }
  });
});
