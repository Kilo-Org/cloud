import { describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTROL_PLANE_ALLOCATION_ID_ENV } from '../../../src/shared/control-plane-protocol.js';
import { CONTROL_WRAPPER_LOG_PATH } from '../../../src/shared/runtime-distribution.js';
import type { ControlDiagnosticFields } from '../../../src/shared/control-diagnostics.js';
import type { WrapperSentryContext, WrapperSentryReporter } from '../sentry.js';
import type { ControlPlaneConnection } from './connection.js';
import {
  controlPlaneExitPolicy,
  createControlPlaneFrameDispatcher,
  createControlPlaneLifecycle,
  ensureWorkspaceArtifactRoot,
  ensureAttachmentRoot,
  runControlPlaneWrapper,
  type ControlPlaneLifecycle,
  type ControlPlaneProcess,
} from './main.js';
import type { PreparationManager } from './prepare.js';
import type {
  ControlPlaneRouteSpec,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  createNativeStatusReporter,
  NATIVE_STATUS_INTERVAL_MS,
  nativeStatusIntervalMs,
  type NativeStatusScheduler,
  type NativeStatusSnapshot,
} from './native-status.js';

type AnyHandler = (...args: unknown[]) => void;
type FakeProcess = ControlPlaneProcess & { emit(event: string, ...args: unknown[]): void };

function createFakeProcess(): FakeProcess {
  const handlers = new Map<string, AnyHandler>();
  const process: FakeProcess = {
    once(event, listener) {
      handlers.set(event, listener as AnyHandler);
      return process;
    },
    on(event, listener) {
      handlers.set(event, listener);
      return process;
    },
    emit(event, ...args) {
      handlers.get(event)?.(...args);
    },
  };
  return process;
}

function createFakeConnection(): {
  connection: ControlPlaneConnection;
  started: () => number;
  closed: () => number;
  recycled: () => number;
} {
  let started = 0;
  let closed = 0;
  let recycled = 0;
  return {
    connection: {
      wrapperId: 'wrapper_test',
      snapshot: () => ({ phase: 'idle', attempt: 0, outboxBytes: 0 }),
      supportsTransferGrants: () => false,
      supportsSandboxV1: () => false,
      supportsAssistantOutcomeSubtype: () => false,
      supportsGitFailureEvidence: () => false,
      supportsAutoGit: () => false,
      start: () => {
        started += 1;
      },
      send: () => undefined,
      sendWakeupRequest: () => false,
      recycle: () => {
        recycled += 1;
      },
      close: () => {
        closed += 1;
      },
    },
    started: () => started,
    closed: () => closed,
    recycled: () => recycled,
  };
}

function createLifecycle(
  options: {
    process?: FakeProcess;
    exit?: (code: number) => void;
    log?: (message: string) => void;
    stop?: () => Promise<void>;
    sentry?: WrapperSentryReporter;
  } = {}
): {
  lifecycle: ControlPlaneLifecycle;
  process: FakeProcess;
  exits: number[];
  phases: string[];
  nativeRecords: Array<{ event: string; fields: ControlDiagnosticFields }>;
  finalizes: () => { diagnostics: number; fileLogs: number };
  connectionState: ReturnType<typeof createFakeConnection>;
  logs: string[];
  stopCalls: () => number;
} {
  const proc = options.process ?? createFakeProcess();
  const exits: number[] = [];
  const phases: string[] = [];
  const nativeRecords: Array<{ event: string; fields: ControlDiagnosticFields }> = [];
  const logs: string[] = [];
  let diagnosticsFinalize = 0;
  let fileLogFinalize = 0;
  let stopCalls = 0;
  const connectionState = createFakeConnection();
  const lifecycle = createControlPlaneLifecycle({
    connection: connectionState.connection,
    diagnostics: {
      onDiagnostic: (event, fields) => {
        if (event === 'wrapper.lifecycle' && typeof fields.phase === 'string') {
          phases.push(fields.phase);
        }
      },
      finalize: async () => {
        diagnosticsFinalize += 1;
      },
    },
    fileLogs: {
      finalize: async () => {
        fileLogFinalize += 1;
      },
    },
    onNativeDiagnostic: (event, fields) => nativeRecords.push({ event, fields }),
    exit: options.exit ?? (code => exits.push(code)),
    process: proc,
    log: options.log ?? (message => logs.push(message)),
    sentry: options.sentry,
    sentryContext: {
      allocationId: 'allocation_one',
      providerInstanceId: 'sandbox_one',
      wrapperInstanceId: connectionState.connection.wrapperId,
    },
    ...(options.stop
      ? {
          stop: async () => {
            stopCalls += 1;
            await options.stop?.();
          },
        }
      : {}),
  });
  return {
    lifecycle,
    process: proc,
    exits,
    phases,
    nativeRecords,
    finalizes: () => ({ diagnostics: diagnosticsFinalize, fileLogs: fileLogFinalize }),
    connectionState,
    logs,
    stopCalls: () => stopCalls,
  };
}

describe('controlPlaneExitPolicy', () => {
  it('exits 0 on shutdown, 1 on SIGTERM/uncaught exception, and never on a rejection', () => {
    expect(controlPlaneExitPolicy('shutdown')).toBe(0);
    expect(controlPlaneExitPolicy('sigterm')).toBe(1);
    expect(controlPlaneExitPolicy('uncaught_exception')).toBe(1);
    expect(controlPlaneExitPolicy('unhandled_rejection')).toBeNull();
  });
});

describe('workspace session attachment', () => {
  function createDispatcher() {
    const prepared: ControlPlaneRouteSpec[] = [];
    const frames: ControlPlaneWrapperFrame[] = [];
    const retained = { setupCommands: ['pnpm install'], env: { WORKSPACE_FLAG: 'retained' } };
    const preparation: PreparationManager = {
      workspaceConfiguration: () => retained,
      prepare: async spec => {
        prepared.push(spec);
      },
      release: () => undefined,
      isPrepared: () => false,
      preparedRoute: () => null,
      isPreparing: () => false,
      preparingCount: () => 0,
      sessionCount: () => 0,
      installCredentials: async () => undefined,
      prepareSandbox: async () => ({
        outcome: 'blank',
        setupExecuted: false,
        commandFailures: 0,
      }),
    };
    const dispatch = createControlPlaneFrameDispatcher({
      preparation: { current: preparation },
      turns: {},
      terminals: {},
      worktreeChanges: {},
      worktreeDeletion: {},
      kiloRequests: {},
      send: frame => frames.push(frame),
      log: () => undefined,
    });
    const spec = {
      sessionId: 'workspace_first',
      kiloSessionId: 'ses_first',
      directory: '/workspace/app',
      attemptId: 'attempt_first',
    };
    return { dispatch, prepared, frames, spec, retained };
  }

  it('prepares the route with the configuration the preparation manager selects', () => {
    const h = createDispatcher();
    h.dispatch({
      type: 'session.attach',
      spec: h.spec,
      workspace: { setupCommands: ['echo offered'] },
    });
    expect(h.prepared).toEqual([{ ...h.spec, ...h.retained }]);
    expect(h.frames).toEqual([]);
  });
});

describe('control-plane wrapper startup process', () => {
  async function startWrapper(env: Record<string, string>) {
    const directory = await mkdtemp(join(tmpdir(), 'control-plane-startup-'));
    const child = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'main.ts')], {
      env: {
        ...process.env,
        HOME: directory,
        CLOUD_AGENT_SENTRY_DSN: '',
        CLOUD_AGENT_SENTRY_ENVIRONMENT: '',
        WRAPPER_LOG_PATH: join(directory, 'wrapper.log'),
        ...env,
      },
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 5_000,
    });
    return {
      exited: child.exited,
      stderr: new Response(child.stderr).text(),
      cleanup: async () => {
        if (child.exitCode === null) child.kill();
        await child.exited;
        await rm(directory, { recursive: true, force: true });
      },
    };
  }

  const reachingTerminalRuntime = {
    SANDBOX_INTERCEPT_HTTPS: '',
    CONTROL_PLANE_NATIVE_LOGS: '',
    CONTROL_LOG_UPLOAD_URL: '',
    CONTROL_LOG_UPLOAD_GRANT: '',
    CONTROL_WORKLOAD_LIMIT_MB: '1',
    CONTROL_WORKLOAD_RESERVE_MB: '1024',
    SANDBOX_CONTROL_CREDENTIAL: 'startup-test-credential',
    [CONTROL_PLANE_ALLOCATION_ID_ENV]: 'allocation_startup',
  };

  it('preserves the original startup diagnostic and stack without a DSN and exits 1', async () => {
    const sentinel = 'wrapper-startup-diagnostic-sentinel';
    const wrapper = await startWrapper({
      ...reachingTerminalRuntime,
      SANDBOX_CONTROL_URL: sentinel,
    });
    try {
      expect(await wrapper.exited).toBe(1);
      const diagnostic = await wrapper.stderr;
      expect(diagnostic).toContain('TypeError:');
      expect(diagnostic).toContain(sentinel);
      expect(diagnostic).toContain('at createControlTerminalRuntime');
      expect(diagnostic).toContain('terminal-runtime.ts:');
      expect(diagnostic).not.toContain('wrapper Sentry eventId=');
    } finally {
      await wrapper.cleanup();
    }
  }, 10_000);

  it('treats empty launch values for the sandbox transfer as absent', async () => {
    const wrapper = await startWrapper({
      ...reachingTerminalRuntime,
      SANDBOX_CONTROL_URL: 'wrapper-startup-diagnostic-sentinel',
      SANDBOX_TRANSFER_URL: '',
      SANDBOX_TRANSFER_GRANT: '',
    });
    try {
      expect(await wrapper.exited).toBe(1);
      const diagnostic = await wrapper.stderr;
      expect(diagnostic).not.toContain('wrapper-identity.ts');
      expect(diagnostic).toContain('at createControlTerminalRuntime');
    } finally {
      await wrapper.cleanup();
    }
  }, 10_000);
});

describe('ensureWorkspaceArtifactRoot', () => {
  it('creates a writable artifact root', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workspace-artifact-root-'));
    try {
      expect(await ensureWorkspaceArtifactRoot(join(directory, 'artifacts'))).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports failure when the root cannot be created', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workspace-artifact-root-'));
    try {
      const file = join(directory, 'not-a-directory');
      await writeFile(file, 'x');
      expect(await ensureWorkspaceArtifactRoot(join(file, 'artifacts'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('ensureAttachmentRoot', () => {
  it('creates an owner-only attachment root directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attachment-root-'));
    try {
      const root = join(directory, 'attachments');
      expect(ensureAttachmentRoot(root)).toBe(true);
      expect((await stat(root)).mode & 0o777).toBe(0o700);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a symlink at the attachment root', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attachment-root-'));
    const outside = await mkdtemp(join(tmpdir(), 'attachment-root-outside-'));
    try {
      const root = join(directory, 'attachments');
      await symlink(outside, root);
      expect(ensureAttachmentRoot(root)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('fails wrapper startup when the attachment root cannot be established', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attachment-root-startup-'));
    const outside = await mkdtemp(join(tmpdir(), 'attachment-root-startup-outside-'));
    try {
      const root = join(directory, 'attachments');
      await symlink(outside, root);
      const captures: Array<{ error: unknown; context: WrapperSentryContext }> = [];
      let flushed = 0;
      let caught: unknown;
      try {
        await runControlPlaneWrapper(
          {
            HOME: directory,
            WRAPPER_LOG_PATH: join(directory, 'wrapper.log'),
            SANDBOX_INTERCEPT_HTTPS: '',
            CONTROL_PLANE_NATIVE_LOGS: '',
            SANDBOX_CONTROL_URL: 'wss://control.example.test',
            SANDBOX_CONTROL_CREDENTIAL: 'startup-credential',
            [CONTROL_PLANE_ALLOCATION_ID_ENV]: 'allocation_attachment_root',
          },
          {
            capture: (error, context) => {
              captures.push({ error, context });
              return undefined;
            },
            flush: async () => {
              flushed += 1;
            },
          },
          { attachmentRoot: root }
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe(`Attachment root ${root} is unavailable`);
      expect(flushed).toBe(1);
      expect(captures).toHaveLength(1);
      expect(captures[0]?.context).toMatchObject({
        operation: 'startup',
        exitCode: 1,
        allocationId: 'allocation_attachment_root',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('createControlPlaneLifecycle', () => {
  it('captures the original fatal exception once and flushes before the existing exit', async () => {
    const captures: Array<{ error: unknown; context: WrapperSentryContext }> = [];
    const flushing = Promise.withResolvers<void>();
    let flushes = 0;
    const state = createLifecycle({
      sentry: {
        capture: (error, context) => {
          captures.push({ error, context });
          return 'event_one';
        },
        flush: () => {
          flushes += 1;
          return flushing.promise;
        },
      },
    });
    const error = new TypeError('Wrapper crash');
    state.process.emit('uncaughtException', error);
    state.process.emit('uncaughtException', error);
    await Bun.sleep(0);
    expect(captures).toEqual([
      {
        error,
        context: {
          operation: 'uncaught_exception',
          allocationId: 'allocation_one',
          providerInstanceId: 'sandbox_one',
          wrapperInstanceId: 'wrapper_test',
          exitCode: 1,
        },
      },
    ]);
    expect(flushes).toBe(1);
    expect(state.exits).toEqual([]);
    flushing.resolve();
    await Bun.sleep(0);
    expect(state.exits).toEqual([1]);
    expect(state.finalizes()).toEqual({ diagnostics: 1, fileLogs: 1 });
  });

  it('captures an original rejection but continues without exit or fatal flush', async () => {
    const captures: Array<{ error: unknown; context: WrapperSentryContext }> = [];
    let flushes = 0;
    const state = createLifecycle({
      sentry: {
        capture: (error, context) => {
          captures.push({ error, context });
          return 'event_one';
        },
        flush: async () => {
          flushes += 1;
        },
      },
    });
    const reason = new Error('Model request failed');
    state.process.emit('unhandledRejection', reason);
    await Bun.sleep(0);
    expect(captures).toEqual([
      {
        error: reason,
        context: {
          operation: 'unhandled_rejection',
          allocationId: 'allocation_one',
          providerInstanceId: 'sandbox_one',
          wrapperInstanceId: 'wrapper_test',
        },
      },
    ]);
    expect(flushes).toBe(0);
    expect(state.exits).toEqual([]);
    expect(state.logs.some(message => message.includes('Model request failed'))).toBe(true);
    expect(state.finalizes()).toEqual({ diagnostics: 0, fileLogs: 0 });
  });

  it('does not report signal or normal exits, or crash errors after shutdown started', async () => {
    for (const signal of ['SIGTERM', 'SIGINT', 'shutdown']) {
      let captures = 0;
      let flushes = 0;
      const state = createLifecycle({
        sentry: {
          capture: () => {
            captures += 1;
            return 'event_one';
          },
          flush: async () => {
            flushes += 1;
          },
        },
      });
      if (signal === 'shutdown') await state.lifecycle.shutdown(0, 'normal shutdown');
      else state.process.emit(signal);
      if (signal !== 'SIGINT') {
        state.process.emit('uncaughtException', new Error('Shutdown error'));
        state.process.emit('unhandledRejection', new Error('Shutdown rejection'));
      }
      await Bun.sleep(0);
      expect(captures).toBe(0);
      expect(flushes).toBe(0);
    }
  });

  it('starts the connection and recycles on demand', () => {
    const { lifecycle, connectionState } = createLifecycle();
    lifecycle.start();
    lifecycle.recycle();
    expect(connectionState.started()).toBe(1);
    expect(connectionState.recycled()).toBe(1);
  });

  it('exits 1 on SIGTERM so the supervisor restarts, after flushing diagnostics and logs', async () => {
    const state = createLifecycle();
    state.process.emit('SIGTERM');
    await Bun.sleep(0);
    expect(state.exits).toEqual([1]);
    expect(state.phases).toContain('stopping');
    expect(state.phases).not.toContain('failed');
    expect(state.finalizes()).toEqual({ diagnostics: 1, fileLogs: 1 });
    expect(state.connectionState.closed()).toBe(1);
  });

  it('exits 1 on an uncaught exception so the supervisor restarts it', async () => {
    const state = createLifecycle();
    state.process.emit('uncaughtException');
    await Bun.sleep(0);
    expect(state.exits).toEqual([1]);
    expect(state.phases).toContain('failed');
  });

  it('logs an unhandled rejection with its reason and does not exit', async () => {
    const state = createLifecycle();
    state.process.emit('unhandledRejection', new Error('boom'));
    await Bun.sleep(0);
    expect(state.exits).toEqual([]);
    expect(state.logs.some(message => message.includes('unhandled rejection'))).toBe(true);
    expect(state.logs.some(message => message.includes('boom'))).toBe(true);
    expect(state.finalizes()).toEqual({ diagnostics: 0, fileLogs: 0 });
    // The native owner line is closed: failure with the rejection cause, no reason text.
    expect(state.nativeRecords).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: { phase: 'failed', retirementCause: 'unhandled_rejection' },
    });
    for (const record of state.nativeRecords) {
      expect(record.fields).not.toHaveProperty('detail');
      expect(record.fields).not.toHaveProperty('reason');
    }
  });

  it('exits 0 on a sandbox shutdown frame and ignores a second shutdown', async () => {
    const state = createLifecycle();
    const exitCode = controlPlaneExitPolicy('shutdown') ?? 0;
    await state.lifecycle.shutdown(exitCode, 'sandbox shutdown');
    await state.lifecycle.shutdown(exitCode, 'sandbox shutdown');
    expect(state.exits).toEqual([0]);
    expect(state.finalizes()).toEqual({ diagnostics: 1, fileLogs: 1 });
  });

  it('stops owned Kilo runtimes exactly once before exiting', async () => {
    const state = createLifecycle({ stop: async () => undefined });
    await state.lifecycle.shutdown(0, 'sandbox shutdown');
    expect(state.stopCalls()).toBe(1);
    expect(state.exits).toEqual([0]);
    await state.lifecycle.shutdown(0, 'sandbox shutdown');
    expect(state.stopCalls()).toBe(1);
  });
});

function nativeStatusSnapshot(): NativeStatusSnapshot {
  return {
    nativeConnectionPhase: 'idle',
    attempt: 0,
    outboxBytes: 0,
    sessionCount: 0,
    preparingCount: 0,
    activeTurnCount: 0,
    recentTerminalCount: 0,
    runtimeCount: 0,
    suspectedCount: 0,
    restartingCount: 0,
    unavailableCount: 0,
  };
}

function createFakeStatusScheduler(): {
  scheduler: NativeStatusScheduler;
  fire: () => void;
  size: () => number;
  intervals: () => number[];
} {
  const timers = new Map<object, () => void>();
  const intervals: number[] = [];
  return {
    scheduler: {
      setInterval: (handler, ms) => {
        const handle = { unref: () => undefined };
        intervals.push(ms);
        timers.set(handle, handler);
        return handle as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: handle => {
        timers.delete(handle as unknown as object);
      },
    },
    fire: () => {
      for (const handler of [...timers.values()]) handler();
    },
    size: () => timers.size,
    intervals: () => intervals,
  };
}

describe('createNativeStatusReporter', () => {
  it('keeps the 60-second status interval independent of the timer divisor', () => {
    expect(NATIVE_STATUS_INTERVAL_MS).toBe(60_000);
    expect(nativeStatusIntervalMs({ CONTROL_PLANE_TIMER_DIVISOR: '50' })).toBe(60_000);
    expect(nativeStatusIntervalMs({ CONTROL_PLANE_NATIVE_STATUS_INTERVAL_MS: '300' })).toBe(300);
    expect(nativeStatusIntervalMs({ CONTROL_PLANE_NATIVE_STATUS_INTERVAL_MS: '2147483647' })).toBe(
      2_147_483_647
    );
    expect(nativeStatusIntervalMs({ CONTROL_PLANE_NATIVE_STATUS_INTERVAL_MS: '2147483648' })).toBe(
      60_000
    );
    expect(nativeStatusIntervalMs({ CONTROL_PLANE_NATIVE_STATUS_INTERVAL_MS: '0' })).toBe(60_000);
    expect(nativeStatusIntervalMs({ CONTROL_PLANE_NATIVE_STATUS_INTERVAL_MS: 'abc' })).toBe(60_000);
  });

  it('falls back to the production interval for an out-of-range reporter interval', () => {
    const fake = createFakeStatusScheduler();
    const reporter = createNativeStatusReporter({
      enabled: true,
      project: () => undefined,
      snapshot: nativeStatusSnapshot,
      intervalMs: 2_147_483_648,
      scheduler: fake.scheduler,
    });
    reporter.start();
    expect(fake.intervals()).toEqual([NATIVE_STATUS_INTERVAL_MS]);
    reporter.stop();
  });

  it('arms at most one timer and only when the gate is set', async () => {
    const fake = createFakeStatusScheduler();
    const disabled = createNativeStatusReporter({
      enabled: false,
      project: () => {
        throw new Error('the gate-off reporter must not project');
      },
      snapshot: nativeStatusSnapshot,
      scheduler: fake.scheduler,
    });
    disabled.start();
    expect(fake.size()).toBe(0);

    const lines: Array<{ event: string; fields: unknown }> = [];
    const enabled = createNativeStatusReporter({
      enabled: true,
      project: (event, fields) => lines.push({ event, fields }),
      snapshot: nativeStatusSnapshot,
      scheduler: fake.scheduler,
    });
    enabled.start();
    enabled.start();
    expect(fake.size()).toBe(1);
    expect(fake.intervals()).toEqual([NATIVE_STATUS_INTERVAL_MS]);
    fake.fire();
    await Promise.resolve();
    await Promise.resolve();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.event).toBe('wrapper.status');
    enabled.stop();
    enabled.stop();
    expect(fake.size()).toBe(0);
  });

  it('does not write a snapshot that resolves after stop and clears the handle', async () => {
    const fake = createFakeStatusScheduler();
    const lines: string[] = [];
    const deferred = Promise.withResolvers<NativeStatusSnapshot>();
    const reporter = createNativeStatusReporter({
      enabled: true,
      project: event => lines.push(event),
      snapshot: () => deferred.promise,
      scheduler: fake.scheduler,
    });
    reporter.start();
    fake.fire();
    await Promise.resolve();
    reporter.stop();
    deferred.resolve(nativeStatusSnapshot());
    await deferred.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(lines).toHaveLength(0);
    expect(fake.size()).toBe(0);
  });

  it('stops the reporter before the lifecycle exits', async () => {
    const order: string[] = [];
    const fake = createFakeStatusScheduler();
    const reporter = createNativeStatusReporter({
      enabled: true,
      project: () => order.push('project'),
      snapshot: nativeStatusSnapshot,
      scheduler: fake.scheduler,
    });
    reporter.start();
    const state = createLifecycle({
      exit: code => order.push(`exit:${code}`),
      stop: async () => {
        reporter.stop();
        order.push('stop');
      },
    });
    await state.lifecycle.shutdown(0, 'sandbox shutdown');
    expect(order).toEqual(['stop', 'exit:0']);
    expect(fake.size()).toBe(0);
  });

  it('runs one snapshot for two ticks during an in-flight read and queues none', async () => {
    const fake = createFakeStatusScheduler();
    const lines: string[] = [];
    let snapshots = 0;
    const deferred = Promise.withResolvers<NativeStatusSnapshot>();
    const reporter = createNativeStatusReporter({
      enabled: true,
      project: event => lines.push(event),
      snapshot: () => {
        snapshots += 1;
        return deferred.promise;
      },
      scheduler: fake.scheduler,
    });
    reporter.start();
    fake.fire();
    // A second tick while the first snapshot is in flight neither starts a
    // second snapshot nor queues one.
    fake.fire();
    await Promise.resolve();
    expect(snapshots).toBe(1);

    deferred.resolve(nativeStatusSnapshot());
    await deferred.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(snapshots).toBe(1);
    expect(lines).toEqual(['wrapper.status']);
    reporter.stop();
  });

  it('keeps the envelope phase and elapsedMs after the owner snapshot', async () => {
    const fake = createFakeStatusScheduler();
    const fields: Array<Record<string, unknown>> = [];
    const reporter = createNativeStatusReporter({
      enabled: true,
      project: (_event, next) => fields.push(next),
      snapshot: () => ({ ...nativeStatusSnapshot(), phase: 'owner', elapsedMs: -1 }),
      scheduler: fake.scheduler,
    });
    reporter.start();
    fake.fire();
    await Promise.resolve();
    await Promise.resolve();
    expect(fields[0]?.phase).toBe('status');
    expect(fields[0]?.elapsedMs).not.toBe(-1);
    reporter.stop();
  });
});

/**
 * The uploader and `logToFile` must resolve one path by construction. The
 * default `/opt/kilo-cloud/logs` needs root to write, so this asserts the value
 * `main` hands the uploader rather than exercising the default file itself.
 */
describe('control-plane wrapper file log path wiring', () => {
  async function captureUploaderLogPath(mode: 'empty' | 'override'): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'control-plane-log-path-'));
    const capturePath = join(directory, 'captured.txt');
    const uploaderModule = join(import.meta.dir, '../control/file-log-uploader.js');
    const mainModule = join(import.meta.dir, 'main.ts');
    const script = [
      "import { mock } from 'bun:test';",
      'let received;',
      `mock.module(${JSON.stringify(uploaderModule)}, () => ({
        createControlFileLogUploader: options => {
          received = options.wrapperLogPath;
          return { start() {}, uploadNow: async () => {}, finalize: async () => {}, stop() {} };
        },
      }));`,
      `const { runControlPlaneWrapper } = await import(${JSON.stringify(mainModule)});`,
      `await runControlPlaneWrapper(
        {
          WRAPPER_LOG_PATH: process.env.CAPTURE_MODE === 'empty' ? '' : '/var/tmp/wrapper-custom.log',
          HOME: process.env.HOME,
          CLOUD_AGENT_SENTRY_DSN: '',
          CLOUD_AGENT_SENTRY_ENVIRONMENT: '',
        },
        { capture: () => 'event', flush: async () => {} }
      );`,
      `await Bun.write(${JSON.stringify(capturePath)}, received ?? '(unset)');`,
    ].join('\n');
    const child = Bun.spawn([process.execPath, '-e', script], {
      env: {
        ...process.env,
        HOME: directory,
        CAPTURE_MODE: mode,
        CLOUD_AGENT_SENTRY_DSN: '',
        CLOUD_AGENT_SENTRY_ENVIRONMENT: '',
      },
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 20_000,
    });
    const exit = await child.exited;
    const stderr = await new Response(child.stderr).text();
    expect(exit, stderr).toBe(0);
    try {
      return await readFile(capturePath, 'utf8');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('passes the resolver output, not the raw launch value, to the file log uploader', async () => {
    expect(await captureUploaderLogPath('empty')).toBe(CONTROL_WRAPPER_LOG_PATH);
    expect(await captureUploaderLogPath('override')).toBe('/var/tmp/wrapper-custom.log');
  }, 30_000);
});
