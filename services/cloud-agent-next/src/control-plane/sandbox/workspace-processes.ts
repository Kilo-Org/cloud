import { z } from 'zod';
import type { NetworkSecretGrant } from '../../network-secrets/grants.js';
import { networkSecretEnvironment } from '../../network-secrets/grants.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  SANDBOX_PROCESS_INVENTORY_MAX,
  type ControlPlaneControlResult,
  type ControlPlaneRequestError,
  type ControlPlaneSandboxRequestFrame,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import type { SandboxProcessSignal } from '../../../../../packages/sandbox-sdk/src/sandbox-contracts';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import {
  classifySandboxProcessStart,
  clearSandboxProcessSignal,
  countLiveSandboxProcesses,
  deleteSandboxProcess,
  listSandboxProcesses,
  markSandboxProcessRunning,
  nextRunningSandboxProcessSignalExpiry,
  pendingSandboxProcessSignals,
  readSandboxProcess,
  readSandboxProcessControl,
  readSandboxProcessStatus,
  recordSandboxProcessSignal,
  recordSandboxProcessStart,
  type SandboxProcessDatabase,
  type SandboxProcessListRecord,
  type SandboxProcessRecord,
  type SandboxProcessStatus,
} from './sandbox-processes.js';
import { workspaceCwd } from './workspace-placement.js';
import { readWorkspaceSpec, workspaceMutable } from './workspace-spec.js';

/**
 * The owners the Sandbox v1 process API asks. Each answer is read when it is used, so the DO's own
 * state (the bound socket, the stop in flight) is never copied here.
 */
type ProcessOwners = {
  allocation: { read(): Promise<AllocationState> };
  wrapper: {
    /** The wrapper socket bound to this allocation, or null when none is connected. */
    bound(state: AllocationState): WebSocket | null;
    send(socket: WebSocket, frame: ControlPlaneWrapperFrame): boolean;
  };
  stop: {
    /** True while a workspace stop is in flight. */
    inFlight(): boolean;
  };
  prepare: {
    /** True while the stored workspace is ready on `generation`. */
    ready(generation: string | null | undefined): boolean;
  };
  io: {
    request(
      frame: ControlPlaneSandboxRequestFrame,
      timeoutMs?: number,
      onWrapperReply?: () => void
    ): Promise<ControlPlaneControlResult>;
  };
  workspace: { networkSecretGrants(): readonly NetworkSecretGrant[] | undefined };
};

type ExecCollector = {
  stdout: string[];
  stderr: string[];
  bytes: number;
  truncated: boolean;
  droppedBytes: number;
  withheldBytes: number;
  outputGaps: Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>;
  exitMetadataReceived: boolean;
  settle: (() => void) | null;
};

type ProcessExitFrame = Extract<ControlPlaneWrapperFrame, { type: 'sandbox.process.exit' }>;
type ProcessOutputFrame = Extract<ControlPlaneWrapperFrame, { type: 'sandbox.process.output' }>;

const EXEC_OUTPUT_LIMIT_BYTES = 1024 * 1024;

const sandboxProcessOutputChunksSchema = z
  .object({
    chunks: z
      .array(
        z
          .object({
            seq: z.number().int().nonnegative(),
            stream: z.enum(['stdout', 'stderr']),
            data: z.string().max(96 * 1024),
          })
          .strict()
      )
      .max(1024),
  })
  .strict();

/**
 * The Sandbox v1 process API: durable process starts, signals, output reads and bounded `exec`.
 * Process rows live in the DO's SQLite; the output of an in-flight `exec` is held here in memory.
 */
export class WorkspaceProcesses {
  /** Output collected for the in-flight `exec` calls, keyed by process id. */
  private readonly execOutput = new Map<string, Set<ExecCollector>>();

  constructor(
    private readonly platform: Platform,
    private readonly db: SandboxProcessDatabase,
    private readonly owners: ProcessOwners
  ) {}

  /** Starts one durable process; nothing streams until the caller credits it. */
  async start(input: {
    processId: string;
    argv: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs: number;
    detached?: true;
    idempotencyKey?: string;
    requestSha256?: string;
  }): Promise<
    | { ok: true; processId: string; replayed: boolean }
    | { ok: false; error: ControlPlaneRequestError }
  > {
    const workspace = readWorkspaceSpec(this.db);
    if (workspace?.desiredState === 'deleted')
      return {
        ok: false,
        error: {
          code: 'workspace_deleted',
          message: 'The workspace is being deleted',
          retryable: false,
        },
      };
    // Validate the cwd before reserving a slot: a refused path must not leave a
    // phantom starting row that counts against the process budget.
    let cwd: string | undefined;
    try {
      cwd = workspaceCwd(input.cwd, workspace?.spec.directory ?? '');
    } catch {
      logControlDiagnostic('sandbox_v1_process_refused', {
        sandboxId: this.platform.sandboxId,
        processId: input.processId,
        reason: 'cwd_outside_workspace',
      });
      return {
        ok: false,
        error: {
          code: 'invalid_path',
          message: 'The working directory is not allowed',
          retryable: false,
        },
      };
    }
    const recorded = await this.platform.enqueue(async () => {
      const allocation = await this.owners.allocation.read();
      const start = {
        pid: input.processId,
        argv: input.argv,
        cwd: cwd ?? null,
        allocationGeneration: allocation.allocationId ?? this.platform.sandboxId,
        idempotencyKey: input.idempotencyKey ?? null,
        requestSha256: input.requestSha256 ?? null,
        startedAt: Date.now(),
      };
      const existing = classifySandboxProcessStart(this.db, start);
      if (existing === null) {
        const live = countLiveSandboxProcesses(this.db);
        if (live >= SANDBOX_PROCESS_INVENTORY_MAX) return { kind: 'capacity' as const, live };
      }
      if (
        existing === null &&
        (!this.owners.prepare.ready(workspace?.allocationGeneration) ||
          this.owners.stop.inFlight() ||
          allocation.kind !== 'connected')
      )
        return { kind: 'not_ready' as const };
      const result = existing ?? recordSandboxProcessStart(this.db, start);
      logControlDiagnostic('sandbox_v1_process_admitted', {
        sandboxId: this.platform.sandboxId,
        workspaceId: workspace?.workspaceId,
        processId: input.processId,
        result: result.kind,
      });
      return result;
    });
    if (recorded.kind === 'not_ready') {
      return {
        ok: false,
        error: { code: 'not_ready', message: 'The workspace is not available', retryable: true },
      };
    }
    if (recorded.kind === 'capacity') {
      logControlDiagnostic('sandbox_v1_process_capacity_refused', {
        sandboxId: this.platform.sandboxId,
        live: recorded.live,
      });
      return {
        ok: false,
        error: {
          code: 'capacity',
          message: `At most ${SANDBOX_PROCESS_INVENTORY_MAX} processes can run at once`,
          retryable: true,
        },
      };
    }
    if (recorded.kind === 'conflict') {
      return {
        ok: false,
        error: {
          code: 'idempotency_conflict',
          message: 'The process ID or idempotency key names another request',
          retryable: false,
        },
      };
    }
    const unconfirmed = {
      code: 'unavailable',
      message: 'The wrapper has not confirmed the process start',
      retryable: true,
    };
    if (recorded.kind === 'replayed') {
      const previous = recorded.record;
      if (previous.status === 'starting' || previous.status === 'lost')
        return { ok: false, error: unconfirmed };
      return { ok: true, processId: previous.pid, replayed: true };
    }
    const grants = this.owners.workspace.networkSecretGrants();
    const env =
      grants === undefined ? input.env : { ...input.env, ...networkSecretEnvironment(grants) };
    let wrapperReplied = false;
    const result = await this.owners.io.request(
      {
        type: 'sandbox.process.start',
        requestId: input.processId,
        processId: input.processId,
        argv: input.argv,
        ...(cwd === undefined ? {} : { cwd }),
        ...(env === undefined ? {} : { env }),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        timeoutMs: input.timeoutMs,
        ...(input.detached === true ? { detached: true } : {}),
      },
      undefined,
      () => {
        wrapperReplied = true;
      }
    );
    if (!result.ok) {
      // A conflict means the wrapper already has this process ID.
      const refused = wrapperReplied && result.error.code !== 'conflict';
      if (refused) {
        await this.platform.enqueue(async () => deleteSandboxProcess(this.db, input.processId));
      } else {
        const status = readSandboxProcessStatus(this.db, input.processId)?.status;
        if (status === 'running' || status === 'exited')
          return { ok: true, processId: input.processId, replayed: false };
      }
      logControlDiagnostic(
        'sandbox_v1_process_start_failed',
        { sandboxId: this.platform.sandboxId, processId: input.processId, code: result.error.code },
        'warn'
      );
      return { ok: false, error: refused ? result.error : unconfirmed };
    }
    await this.platform.enqueue(async () => markSandboxProcessRunning(this.db, input.processId));
    return { ok: true, processId: input.processId, replayed: false };
  }

  async signal(input: { processId: string; signal: SandboxProcessSignal }): Promise<{
    ok: boolean;
    error?: ControlPlaneRequestError;
    deferred?: { operationId: string; generation: string };
  }> {
    const expected = await this.owners.allocation.read();
    return this.platform.enqueue(async () => {
      const state = await this.owners.allocation.read();
      if (
        !workspaceMutable(this.db) ||
        this.owners.stop.inFlight() ||
        expected.allocationId !== state.allocationId ||
        expected.connectionId !== state.connectionId
      )
        return {
          ok: false,
          error: {
            code: 'not_ready',
            message: 'The workspace request is no longer current',
            retryable: true,
          },
        };
      const record = readSandboxProcessControl(this.db, input.processId);
      if (
        record === null ||
        state.allocationId === null ||
        (record.status !== 'starting' && record.status !== 'running') ||
        (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
      )
        return {
          ok: false,
          error: { code: 'not_found', message: 'The process does not exist', retryable: false },
        };

      // The durable request ID lets a successful reply acknowledge this intent after eviction.
      const requestId = crypto.randomUUID();
      recordSandboxProcessSignal(this.db, {
        pid: input.processId,
        signal: input.signal,
        expiresAt: Date.now() + 30_000,
        allocationId: state.allocationId,
        requestId,
      });
      const socket = this.owners.wrapper.bound(state);
      const sent =
        socket !== null &&
        this.owners.wrapper.send(socket, {
          type: 'sandbox.process.signal',
          requestId,
          processId: input.processId,
          signal: input.signal,
        });
      logControlDiagnostic('sandbox_v1_process_signalled', {
        sandboxId: this.platform.sandboxId,
        processId: input.processId,
        signal: input.signal,
        delivered: sent,
      });
      await this.platform.reschedule();
      return sent
        ? { ok: true }
        : {
            ok: false,
            deferred: { operationId: requestId, generation: state.allocationId },
          };
    });
  }

  get(processId: string): SandboxProcessRecord | null {
    return readSandboxProcess(this.db, processId);
  }

  list(): SandboxProcessListRecord[] {
    return listSandboxProcesses(this.db);
  }

  async readOutput(input: { processId: string; fromSeq: number; maxBytes?: number }): Promise<
    | {
        ok: true;
        chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }>;
        process: SandboxProcessStatus | null;
      }
    | { ok: false; error: ControlPlaneRequestError }
  > {
    const result = await this.owners.io.request({
      type: 'sandbox.process.output.read',
      requestId: crypto.randomUUID(),
      processId: input.processId,
      fromSeq: input.fromSeq,
      maxBytes: Math.min(Math.max(input.maxBytes ?? 256 * 1024, 1), 1024 * 1024),
    });
    if (!result.ok) return { ok: false, error: result.error };
    const parsed = sandboxProcessOutputChunksSchema.safeParse(result.result);
    return parsed.success
      ? {
          ok: true,
          chunks: parsed.data.chunks,
          process: readSandboxProcessStatus(this.db, input.processId),
        }
      : {
          ok: false,
          error: { code: 'protocol_error', message: 'Invalid output result', retryable: true },
        };
  }

  /**
   * Runs a bounded command and returns its output. Credit is granted once, so
   * the wrapper sends at most the granted window and the DO never buffers an
   * unbounded stream.
   */
  async exec(input: {
    processId: string;
    argv: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    idempotencyKey?: string;
    requestSha256?: string;
  }): Promise<{
    ok: boolean;
    processId: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    truncated: boolean;
    droppedBytes: number;
    outputGaps: Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>;
    exitError?: string;
    error?: ControlPlaneRequestError;
  }> {
    const creditBytes = EXEC_OUTPUT_LIMIT_BYTES;
    const collector = {
      stdout: [] as string[],
      stderr: [] as string[],
      bytes: 0,
      truncated: false,
      droppedBytes: 0,
      withheldBytes: 0,
      outputGaps: [] as Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>,
      exitMetadataReceived: false,
      settle: null as (() => void) | null,
    };
    this.addExecCollector(input.processId, collector);
    let collectorProcessId = input.processId;
    try {
      const started = await this.start({
        processId: input.processId,
        argv: input.argv,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.env === undefined ? {} : { env: input.env }),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        timeoutMs: input.timeoutMs ?? 5 * 60_000,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.requestSha256 === undefined ? {} : { requestSha256: input.requestSha256 }),
      });
      if (!started.ok) {
        return {
          ok: false,
          processId: input.processId,
          exitCode: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          truncated: false,
          droppedBytes: 0,
          outputGaps: [],
          error: started.error,
        };
      }
      const processId = started.processId;
      if (processId !== collectorProcessId) {
        this.rekeyExecCollector(collectorProcessId, processId, collector);
        collectorProcessId = processId;
      }
      await this.sendCredit(processId, creditBytes);
      const deadline = Date.now() + (input.timeoutMs ?? 5 * 60_000) + 5_000;
      const exitStatus = await new Promise<SandboxProcessStatus | null>(resolve => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        let settled = false;
        const finish = (status?: SandboxProcessStatus | null) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          collector.settle = null;
          resolve(status === undefined ? readSandboxProcessStatus(this.db, processId) : status);
        };
        collector.settle = () => finish();
        timer = setTimeout(() => finish(), Math.max(1, deadline - Date.now()));
        const current = readSandboxProcessStatus(this.db, processId);
        if (current === null || current.status === 'exited' || current.status === 'lost')
          finish(current);
      });
      const record = exitStatus;
      const stdout = collector.stdout.join('');
      const stderr = collector.stderr.join('');
      // Output left in the ring behind an exhausted credit window is incomplete
      // just like a dropped range, so the caller must see `truncated`.
      const incomplete =
        collector.truncated ||
        collector.withheldBytes > 0 ||
        collector.droppedBytes > 0 ||
        collector.outputGaps.length > 0 ||
        // Without an exit frame the wrapper's withheld/dropped metadata never
        // arrived; any collected output may have left a withheld record behind.
        (collector.bytes > 0 && !collector.exitMetadataReceived) ||
        record?.error === 'output_drain_timeout' ||
        started.replayed;
      logControlDiagnostic('sandbox_v1_exec_finished', {
        sandboxId: this.platform.sandboxId,
        processId,
        status: record?.status ?? 'unknown',
        exitCode: record?.exitCode ?? null,
        bytes: collector.bytes,
        truncated: incomplete,
        withheldBytes: collector.withheldBytes,
        droppedBytes: collector.droppedBytes,
      });
      if (record === null || record.status !== 'exited') {
        // No terminal frame arrived (disconnect or a lost process): the result is
        // not a success, even if some output was collected.
        logControlDiagnostic('sandbox_v1_exec_missing_terminal', {
          sandboxId: this.platform.sandboxId,
          processId,
          status: record?.status ?? 'missing',
        });
        return {
          ok: false,
          processId,
          exitCode: null,
          signal: null,
          timedOut: false,
          stdout,
          stderr,
          truncated: incomplete,
          droppedBytes: collector.droppedBytes,
          outputGaps: collector.outputGaps,
          error: {
            code: 'terminal_result_missing',
            message: 'The process did not report a terminal result',
            retryable: true,
          },
        };
      }
      return {
        ok: true,
        processId,
        exitCode: record.exitCode,
        signal: record.signal,
        timedOut: record.timedOut,
        stdout,
        stderr,
        truncated: incomplete,
        droppedBytes: collector.droppedBytes,
        outputGaps: collector.outputGaps,
        ...(record.error === null ? {} : { exitError: record.error }),
      };
    } finally {
      // A start or credit that throws must not leave the collector behind, and a
      // concurrent exec for the same process owns only its own collector.
      this.removeExecCollector(collectorProcessId, collector);
    }
  }

  private addExecCollector(processId: string, collector: ExecCollector): void {
    const collectors = this.execOutput.get(processId);
    if (collectors === undefined) this.execOutput.set(processId, new Set([collector]));
    else collectors.add(collector);
  }

  private removeExecCollector(processId: string, collector: ExecCollector): void {
    const collectors = this.execOutput.get(processId);
    if (collectors === undefined) return;
    collectors.delete(collector);
    if (collectors.size === 0) this.execOutput.delete(processId);
  }

  private rekeyExecCollector(from: string, to: string, collector: ExecCollector): void {
    this.removeExecCollector(from, collector);
    this.addExecCollector(to, collector);
  }

  private async sendCredit(processId: string, bytes: number): Promise<void> {
    const state = await this.owners.allocation.read();
    const socket = this.owners.wrapper.bound(state);
    if (socket === null) return;
    const record = readSandboxProcessControl(this.db, processId);
    if (
      record === null ||
      !workspaceMutable(this.db) ||
      (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
    )
      return;
    this.owners.wrapper.send(socket, { type: 'sandbox.process.credit', processId, bytes });
  }
  /** Settles an in-flight `exec` when its process reports a terminal frame. */
  acceptExit(frame: ProcessExitFrame): void {
    const collectors = this.execOutput.get(frame.processId);
    if (collectors === undefined) return;
    for (const collector of collectors) {
      collector.droppedBytes = frame.droppedBytes ?? 0;
      collector.withheldBytes = frame.withheldBytes ?? 0;
      collector.outputGaps = frame.outputGaps ?? [];
      collector.exitMetadataReceived = true;
      collector.settle?.();
    }
  }

  /**
   * Settles in-flight `exec` waiters whose processes reached a terminal state without a
   * `sandbox.process.exit` frame, such as lost-stream inventory reconciliation, stop abandonment or
   * workspace teardown. Call only after the transition that marked them lost has committed.
   */
  settleProcesses(processIds: readonly string[]): void {
    for (const processId of processIds) {
      const collectors = this.execOutput.get(processId);
      if (collectors === undefined) continue;
      for (const collector of collectors) collector.settle?.();
    }
  }

  /**
   * Collects an `exec`'s output inside the window granted when it started. Accepting a frame
   * never returns credit: the wrapper already holds the full output window.
   */
  acceptOutput(data: ProcessOutputFrame): void {
    const collectors = this.execOutput.get(data.processId);
    if (collectors === undefined || collectors.size === 0) return;
    const chunk = Buffer.from(data.data, 'base64');
    const bytes = chunk.byteLength;
    let decoded: string | null = null;
    for (const collector of collectors) {
      if (collector.bytes + bytes > EXEC_OUTPUT_LIMIT_BYTES) {
        collector.truncated = true;
        continue;
      }
      collector.bytes += bytes;
      if (decoded === null) decoded = chunk.toString('utf8');
      if (data.stream === 'stdout') collector.stdout.push(decoded);
      else collector.stderr.push(decoded);
    }
  }

  nextWorkspaceProcessSignalAt(): number | null {
    return nextRunningSandboxProcessSignalExpiry(this.db);
  }

  /**
   * Delivers a signal whose first dispatch may have been interrupted, and
   * clears one whose delivery window expired. A reconnect or heartbeat calls
   * this, so an eviction cannot leave a stop request undelivered.
   */
  reconcileWorkspaceProcessSignals(state: AllocationState): void {
    if (!workspaceMutable(this.db) || this.owners.stop.inFlight()) return;
    const socket = this.owners.wrapper.bound(state);
    const now = Date.now();
    for (const record of pendingSandboxProcessSignals(this.db)) {
      if (record.pendingSignal === null) continue;
      if (
        (record.status !== 'running' && record.status !== 'starting') ||
        (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
      ) {
        clearSandboxProcessSignal(this.db, record.pid);
        continue;
      }
      if (record.pendingSignalExpiresAt !== null && record.pendingSignalExpiresAt <= now) {
        clearSandboxProcessSignal(this.db, record.pid);
        logControlDiagnostic('sandbox_v1_signal_expired', {
          sandboxId: this.platform.sandboxId,
          processId: record.pid,
          signal: record.pendingSignal,
        });
        continue;
      }
      if (socket !== null && socket.readyState === WebSocket.OPEN && state.allocationId !== null) {
        const requestId = record.pendingSignalRequestId ?? crypto.randomUUID();
        if (record.pendingSignalRequestId === null) {
          recordSandboxProcessSignal(this.db, {
            pid: record.pid,
            signal: record.pendingSignal,
            expiresAt: record.pendingSignalExpiresAt ?? now + 30_000,
            allocationId: state.allocationId,
            requestId,
          });
        }
        this.owners.wrapper.send(socket, {
          type: 'sandbox.process.signal',
          requestId,
          processId: record.pid,
          signal: record.pendingSignal as SandboxProcessSignal,
        });
        logControlDiagnostic('sandbox_v1_signal_redelivered', {
          sandboxId: this.platform.sandboxId,
          processId: record.pid,
          signal: record.pendingSignal,
        });
      }
    }
  }
}
