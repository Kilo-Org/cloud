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
import type { AllocationState } from './allocation.js';
import {
  classifySandboxProcessStart,
  deleteSandboxProcess,
  listSandboxProcesses,
  liveSandboxProcesses,
  markSandboxProcessRunning,
  readSandboxProcess,
  recordSandboxProcessSignal,
  recordSandboxProcessStart,
  type SandboxProcessDatabase,
  type SandboxProcessRecord,
} from './sandbox-processes.js';
import { workspaceCwd } from './workspace-placement.js';
import type { WorkspaceSpecRecord } from './workspace-spec.js';

/**
 * What the Sandbox v1 process API needs from its Sandbox DO. Each port is read when it is used,
 * so the DO's own state (the current socket, the stop in flight) is never copied here.
 */
export type WorkspaceProcessPorts = {
  db: SandboxProcessDatabase;
  sandboxId: string;
  /** The DO's serial queue; not re-entrant, so a task must not enqueue again. */
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  readAllocation(): Promise<AllocationState>;
  workspace(): WorkspaceSpecRecord | null;
  /** False once the workspace is being deleted. */
  mutable(): boolean;
  /** True while a workspace stop is in flight. */
  stopping(): boolean;
  request(
    frame: ControlPlaneSandboxRequestFrame,
    timeoutMs?: number,
    onWrapperReply?: () => void
  ): Promise<ControlPlaneControlResult>;
  /** The wrapper socket bound to this allocation, or null when none is connected. */
  boundSocket(state: AllocationState): WebSocket | null;
  /** The socket the wrapper last streamed on, for returning output credit. */
  streamingSocket(): WebSocket | null;
  send(socket: WebSocket, frame: ControlPlaneWrapperFrame): boolean;
  armAlarm(state: AllocationState): Promise<void>;
  networkSecretGrants(): readonly NetworkSecretGrant[] | undefined;
};

type ExecCollector = {
  stdout: string[];
  stderr: string[];
  bytes: number;
  truncated: boolean;
  droppedBytes: number;
  withheldBytes: number;
  outputGaps: Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>;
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
  private readonly execOutput = new Map<string, ExecCollector>();

  constructor(private readonly ports: WorkspaceProcessPorts) {}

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
    const workspace = this.ports.workspace();
    if (!this.ports.mutable())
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
        sandboxId: this.ports.sandboxId,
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
    const recorded = await this.ports.enqueue(async () => {
      const allocation = await this.ports.readAllocation();
      const start = {
        pid: input.processId,
        argv: input.argv,
        cwd: cwd ?? null,
        allocationGeneration: allocation.allocationId ?? this.ports.sandboxId,
        idempotencyKey: input.idempotencyKey ?? null,
        requestSha256: input.requestSha256 ?? null,
        startedAt: Date.now(),
      };
      const existing = classifySandboxProcessStart(this.ports.db, start);
      if (
        existing === null &&
        liveSandboxProcesses(this.ports.db).length >= SANDBOX_PROCESS_INVENTORY_MAX
      )
        return { kind: 'capacity' as const };
      const current = this.ports.workspace();
      if (
        existing === null &&
        (current?.desiredState !== 'ready' ||
          current.allocationGeneration !== workspace?.allocationGeneration ||
          this.ports.stopping() ||
          allocation.kind !== 'connected')
      )
        return { kind: 'not_ready' as const };
      const result = existing ?? recordSandboxProcessStart(this.ports.db, start);
      logControlDiagnostic('sandbox_v1_process_admitted', {
        sandboxId: this.ports.sandboxId,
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
        sandboxId: this.ports.sandboxId,
        live: liveSandboxProcesses(this.ports.db).length,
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
    const grants = this.ports.networkSecretGrants();
    const env =
      grants === undefined ? input.env : { ...input.env, ...networkSecretEnvironment(grants) };
    let wrapperReplied = false;
    const result = await this.ports.request(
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
        await this.ports.enqueue(async () => deleteSandboxProcess(this.ports.db, input.processId));
      } else {
        const status = readSandboxProcess(this.ports.db, input.processId)?.status;
        if (status === 'running' || status === 'exited')
          return { ok: true, processId: input.processId, replayed: false };
      }
      logControlDiagnostic(
        'sandbox_v1_process_start_failed',
        { sandboxId: this.ports.sandboxId, processId: input.processId, code: result.error.code },
        'warn'
      );
      return { ok: false, error: refused ? result.error : unconfirmed };
    }
    await this.ports.enqueue(async () => markSandboxProcessRunning(this.ports.db, input.processId));
    return { ok: true, processId: input.processId, replayed: false };
  }

  async signal(input: { processId: string; signal: 'TERM' | 'KILL' | 'INT' }): Promise<{
    ok: boolean;
    error?: ControlPlaneRequestError;
    deferred?: { operationId: string; generation: string };
  }> {
    const expected = await this.ports.readAllocation();
    return this.ports.enqueue(async () => {
      const state = await this.ports.readAllocation();
      if (
        !this.ports.mutable() ||
        this.ports.stopping() ||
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
      const record = readSandboxProcess(this.ports.db, input.processId);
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
      recordSandboxProcessSignal(this.ports.db, {
        pid: input.processId,
        signal: input.signal,
        expiresAt: Date.now() + 30_000,
        allocationId: state.allocationId,
        requestId,
      });
      const socket = this.ports.boundSocket(state);
      const sent =
        socket !== null &&
        this.ports.send(socket, {
          type: 'sandbox.process.signal',
          requestId,
          processId: input.processId,
          signal: input.signal,
        });
      logControlDiagnostic('sandbox_v1_process_signalled', {
        sandboxId: this.ports.sandboxId,
        processId: input.processId,
        signal: input.signal,
        delivered: sent,
      });
      await this.ports.armAlarm(state);
      return sent
        ? { ok: true }
        : {
            ok: false,
            deferred: { operationId: requestId, generation: state.allocationId },
          };
    });
  }

  list(): SandboxProcessRecord[] {
    return listSandboxProcesses(this.ports.db);
  }

  async readOutput(input: {
    processId: string;
    fromSeq: number;
    maxBytes?: number;
  }): Promise<
    | { ok: true; chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> }
    | { ok: false; error: ControlPlaneRequestError }
  > {
    const result = await this.ports.request({
      type: 'sandbox.process.output.read',
      requestId: crypto.randomUUID(),
      processId: input.processId,
      fromSeq: input.fromSeq,
      maxBytes: Math.min(Math.max(input.maxBytes ?? 256 * 1024, 1), 1024 * 1024),
    });
    if (!result.ok) return { ok: false, error: result.error };
    const parsed = sandboxProcessOutputChunksSchema.safeParse(result.result);
    return parsed.success
      ? { ok: true, chunks: parsed.data.chunks }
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
      settle: null as (() => void) | null,
    };
    this.execOutput.set(input.processId, collector);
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
      await this.sendCredit(started.processId, creditBytes);
      const deadline = Date.now() + (input.timeoutMs ?? 5 * 60_000) + 5_000;
      const exit = await new Promise<SandboxProcessRecord['status'] | null>(resolve => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (timer !== null) clearTimeout(timer);
          collector.settle = null;
          resolve(readSandboxProcess(this.ports.db, started.processId)?.status ?? null);
        };
        collector.settle = finish;
        timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
        const record = readSandboxProcess(this.ports.db, started.processId);
        if (record !== null && (record.status === 'exited' || record.status === 'lost')) finish();
      });
      const record = readSandboxProcess(this.ports.db, started.processId);
      const stdout = collector.stdout.join('');
      const stderr = collector.stderr.join('');
      // Output left in the ring behind an exhausted credit window is incomplete
      // just like a dropped range, so the caller must see `truncated`.
      const incomplete =
        collector.truncated ||
        collector.withheldBytes > 0 ||
        collector.droppedBytes > 0 ||
        record?.error === 'output_drain_timeout' ||
        started.replayed;
      logControlDiagnostic('sandbox_v1_exec_finished', {
        sandboxId: this.ports.sandboxId,
        processId: input.processId,
        status: exit ?? 'unknown',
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
          sandboxId: this.ports.sandboxId,
          processId: input.processId,
          status: record?.status ?? 'missing',
        });
        return {
          ok: false,
          processId: input.processId,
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
        processId: input.processId,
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
      // A start or credit that throws must not leave the collector behind; an exec that reused
      // the process id since then owns the entry now.
      if (this.execOutput.get(input.processId) === collector)
        this.execOutput.delete(input.processId);
    }
  }

  private async sendCredit(processId: string, bytes: number): Promise<void> {
    const state = await this.ports.readAllocation();
    const socket = this.ports.boundSocket(state);
    const record = readSandboxProcess(this.ports.db, processId);
    if (
      socket === null ||
      record === null ||
      !this.ports.mutable() ||
      (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
    )
      return;
    this.ports.send(socket, { type: 'sandbox.process.credit', processId, bytes });
  }
  /** Settles an in-flight `exec` when its process reports a terminal frame. */
  acceptExit(frame: ProcessExitFrame): void {
    const settled = this.execOutput.get(frame.processId);
    if (settled === undefined) return;
    settled.droppedBytes = frame.droppedBytes ?? 0;
    settled.withheldBytes = frame.withheldBytes ?? 0;
    settled.outputGaps = frame.outputGaps ?? [];
    settled.settle?.();
  }

  /** Collects an `exec`'s output inside its window and returns the credit to the wrapper. */
  acceptOutput(data: ProcessOutputFrame): void {
    const collector = this.execOutput.get(data.processId);
    if (collector === undefined) return;
    const bytes = Buffer.from(data.data, 'base64').byteLength;
    if (collector.bytes + bytes > EXEC_OUTPUT_LIMIT_BYTES) {
      collector.truncated = true;
      return;
    }
    collector.bytes += bytes;
    if (data.stream === 'stdout')
      collector.stdout.push(Buffer.from(data.data, 'base64').toString('utf8'));
    else collector.stderr.push(Buffer.from(data.data, 'base64').toString('utf8'));
    // Return the credit so the wrapper keeps streaming inside the window.
    const socket = this.ports.streamingSocket();
    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      this.ports.send(socket, { type: 'sandbox.process.credit', processId: data.processId, bytes });
    }
  }
}
