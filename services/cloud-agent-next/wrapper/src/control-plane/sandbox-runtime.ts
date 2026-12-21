import path from 'node:path';
import type {
  ControlPlaneSandboxResultFrame,
  ControlPlaneWrapperFrame,
  SandboxProcessInventoryEntry,
  SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import { SandboxPrepareError, type PreparationManager } from './prepare.js';
import { SandboxExec } from './sandbox-exec.js';
import { SandboxFiles, pinWorkspaceDirectory } from './sandbox-files.js';
import { SandboxTerminals, type SandboxTerminalResult } from './sandbox-terminals.js';
import { separatesFromWrapper, type WorkloadIdentity } from './workload-identity.js';

export type SandboxRuntime = {
  /** Handles one `sandbox.*` frame; false when the frame belongs elsewhere. */
  handle(frame: ControlPlaneWrapperFrame): boolean;
  /** Live processes only; completed results are replayed by {@link resume}. */
  inventory(): SandboxProcessInventoryEntry[];
  /** Re-sends retained terminal results after a handshake (idempotent). */
  resume(): void;
  /** Aborts uploads whose connection can no longer complete them. */
  disconnected(): void;
  /** True while a process or terminal can still write to the workspace. */
  busy(): boolean;
  /**
   * True while the workspace needs compute: preparation, a live process, or terminal input or
   * output within the activity window. An idle open terminal is busy but not active.
   */
  active(): boolean;
  shutdown(): Promise<void>;
};

export type SandboxRuntimeOptions = {
  preparation: { current?: PreparationManager };
  /** The unprivileged workload identity; null refuses exec and spawn. */
  workload: WorkloadIdentity | null;
  /** Test-only: allow the current uid as a workload stand-in. */
  allowUnseparatedIdentityForTest?: boolean;
  send: (frame: ControlPlaneWrapperFrame) => void;
  log?: (message: string) => void;
  /** The wrapper's control URL; terminal dial-back URLs derive from it. */
  controlUrl: string;
  /** The signed launch credential that admits a terminal dial-back. */
  credential: string;
  proxyUrl?: string;
  /** Largest decoded diff the changes call returns. */
  maxDiffBytes?: number;
};

const MAX_DIFF_BYTES = 2 * 1024 * 1024;

function result(requestId: string, ok: boolean, value: unknown): ControlPlaneSandboxResultFrame {
  return ok
    ? { type: 'sandbox.result', requestId, ok: true, result: value }
    : {
        type: 'sandbox.result',
        requestId,
        ok: false,
        error:
          typeof value === 'object' && value !== null && 'code' in value
            ? (value as { code: string; message: string; retryable: boolean })
            : { code: 'unavailable', message: 'The sandbox operation failed', retryable: true },
      };
}

const notPrepared: SandboxTerminalResult = {
  ok: false,
  code: 'not_ready',
  message: 'The workspace is not prepared',
  retryable: true,
};

function terminalResult(
  requestId: string,
  reply: SandboxTerminalResult
): ControlPlaneSandboxResultFrame {
  return reply.ok
    ? result(requestId, true, { ok: true })
    : result(requestId, false, {
        code: reply.code,
        message: reply.message,
        retryable: reply.retryable,
      });
}

/**
 * The workspace-first runtime: preparation without a chat, durable processes
 * and workspace files. It is created lazily from the first `sandbox.prepare`
 * because only that frame names the workspace directory.
 */
export function createSandboxRuntime(options: SandboxRuntimeOptions): SandboxRuntime {
  let directory: string | null = null;
  let exec: SandboxExec | null = null;
  let files: SandboxFiles | null = null;
  let terminals: SandboxTerminals | null = null;
  let prepared: { directory: string; roots: readonly string[] } | null = null;
  let preparing: Promise<ControlPlaneSandboxResultFrame> | null = null;

  async function ensure(
    directoryValue: string
  ): Promise<{ exec: SandboxExec; files: SandboxFiles }> {
    if (directory !== directoryValue || exec === null || files === null) {
      const previousExec = exec;
      const previousTerminals = terminals;
      files?.abortAll();
      if (previousExec !== null) await previousExec.abortAll();
      if (previousTerminals !== null) await previousTerminals.abortAll();
      directory = directoryValue;
      exec = new SandboxExec({
        workspaceRoot: directoryValue,
        workload: options.workload,
        ...(options.workload === null ? {} : { home: options.workload.home }),
        ...(options.allowUnseparatedIdentityForTest
          ? { allowUnseparatedIdentityForTest: true }
          : {}),
        resolveCwd: input => pinWorkspaceDirectory(directoryValue, input),
        send: frame => {
          options.send(frame);
          return true;
        },
        sendExit: (processId, exit) => {
          options.send({
            type: 'sandbox.process.exit',
            processId,
            ...(exit.exitCode === null ? {} : { exitCode: exit.exitCode }),
            ...(exit.signal === null ? {} : { signal: exit.signal }),
            ...(exit.timedOut ? { timedOut: true } : {}),
            ...(exit.error === undefined ? {} : { error: exit.error }),
            ...(exit.droppedBytes === undefined ? {} : { droppedBytes: exit.droppedBytes }),
            ...(exit.withheldBytes === undefined ? {} : { withheldBytes: exit.withheldBytes }),
            ...(exit.outputGaps === undefined ? {} : { outputGaps: exit.outputGaps }),
          });
        },
        log: options.log,
      });
      terminals = new SandboxTerminals({
        workload: options.workload,
        ...(options.allowUnseparatedIdentityForTest
          ? { allowUnseparatedIdentityForTest: true }
          : {}),
        resolveCwd: input => pinWorkspaceDirectory(directoryValue, input),
        controlUrl: options.controlUrl,
        credential: options.credential,
        ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
        log: options.log,
      });
      files = new SandboxFiles({
        root: directoryValue,
        owner:
          options.workload === null
            ? null
            : { uid: options.workload.uid, gid: options.workload.gid },
      });
    }
    return { exec, files };
  }

  async function prepare(
    spec: SandboxPrepareSpec,
    credentials: Parameters<PreparationManager['prepareSandbox']>[1]
  ): Promise<ControlPlaneSandboxResultFrame> {
    const manager = options.preparation.current;
    if (manager === undefined) {
      return result('', false, {
        code: 'not_ready',
        message: 'The wrapper is not ready',
        retryable: true,
      });
    }
    const workload = options.workload;
    if (
      workload === null ||
      (!options.allowUnseparatedIdentityForTest &&
        (!separatesFromWrapper(workload) || workload.gid === 0 || process.getuid?.() !== 0))
    ) {
      return result('', false, {
        code: 'sandbox_exec_isolation_unavailable',
        message: 'Workload isolation is unavailable',
        retryable: false,
      });
    }
    let outcome: Awaited<ReturnType<PreparationManager['prepareSandbox']>>;
    try {
      outcome = await manager.prepareSandbox(spec, credentials);
    } catch (error) {
      if (
        error instanceof SandboxPrepareError &&
        error.reason === 'sandbox_exec_isolation_unavailable'
      )
        return result('', false, {
          code: error.reason,
          message: 'Workload isolation is unavailable',
          retryable: false,
        });
      throw error;
    }
    await ensure(spec.directory);
    prepared = {
      directory: spec.directory,
      roots: spec.roots?.map(root => root.directory) ?? (spec.git ? [spec.directory] : []),
    };
    options.log?.(`sandbox_prepare_finished:${outcome.outcome}`);
    return result('', true, {
      outcome: outcome.outcome,
      setupExecuted: outcome.setupExecuted,
      commandFailures: outcome.commandFailures,
    });
  }

  return {
    handle(frame) {
      switch (frame.type) {
        case 'sandbox.prepare': {
          if (preparing !== null || (exec?.liveProcesses ?? 0) > 0 || (terminals?.live ?? 0) > 0) {
            options.send(
              result(frame.requestId, false, {
                code: 'busy',
                message: 'A workspace preparation is already running',
                retryable: true,
              })
            );
            return true;
          }
          prepared = null;
          files?.abortAll();
          preparing = prepare(frame.spec, frame.credentials).finally(() => {
            preparing = null;
          });
          void preparing.then(
            reply => options.send({ ...reply, requestId: frame.requestId }),
            () =>
              options.send(
                result(frame.requestId, false, {
                  code: 'workspace_setup_failed',
                  message: 'The workspace could not be prepared',
                  retryable: true,
                })
              )
          );
          return true;
        }
        case 'sandbox.changes': {
          if (prepared === null) {
            options.send(
              result(frame.requestId, false, {
                code: 'not_ready',
                message: 'The workspace is not prepared',
                retryable: true,
              })
            );
            return true;
          }
          void workspaceChanges(
            prepared.directory,
            prepared.roots,
            options.maxDiffBytes ?? MAX_DIFF_BYTES,
            options.workload
          ).then(
            reply => options.send(result(frame.requestId, true, reply)),
            () =>
              options.send(
                result(frame.requestId, false, {
                  code: 'unavailable',
                  message: 'The workspace changes could not be read',
                  retryable: true,
                })
              )
          );
          return true;
        }
        case 'sandbox.process.start': {
          const runtime =
            prepared !== null && exec !== null && files !== null ? { exec, files } : null;
          if (runtime === null) {
            options.send(
              result(frame.requestId, false, {
                code: 'not_ready',
                message: 'The workspace is not prepared',
                retryable: true,
              })
            );
            return true;
          }
          const started = runtime.exec.start(frame);
          options.send(
            result(
              frame.requestId,
              started.ok,
              started.ok
                ? { processId: started.processId }
                : {
                    code: started.code,
                    message: started.message,
                    retryable: started.code === 'unavailable',
                  }
            )
          );
          return true;
        }
        case 'sandbox.process.signal': {
          const signalled = exec?.signal(frame);
          options.send(
            result(
              frame.requestId,
              signalled?.ok === true,
              signalled?.ok === true
                ? null
                : { code: 'not_found', message: 'The process does not exist', retryable: false }
            )
          );
          return true;
        }
        case 'sandbox.process.credit': {
          exec?.credit(frame);
          return true;
        }
        case 'sandbox.process.output.read': {
          try {
            if (exec === null) throw new Error('The workspace is not prepared');
            const chunks = exec.readOutput(frame.processId, frame.fromSeq, frame.maxBytes);
            options.send(result(frame.requestId, true, { chunks }));
          } catch {
            options.send(
              result(frame.requestId, false, {
                code: 'unavailable',
                message: 'The process output is unavailable',
                retryable: true,
              })
            );
          }
          return true;
        }
        case 'sandbox.file.op': {
          const runtime =
            prepared !== null && exec !== null && files !== null ? { exec, files } : null;
          if (runtime === null) {
            options.send(
              result(frame.requestId, false, {
                code: 'not_ready',
                message: 'The workspace is not prepared',
                retryable: true,
              })
            );
            return true;
          }
          void runtime.files
            .operate(frame)
            .then(reply => {
              if ('data' in reply) {
                for (const data of reply.data) options.send(data);
                options.send(reply.result);
              } else options.send(reply);
            })
            .catch(() =>
              options.send(
                result(frame.requestId, false, {
                  code: 'unavailable',
                  message: 'The file operation failed',
                  retryable: true,
                })
              )
            );
          return true;
        }
        case 'sandbox.file.write.begin': {
          const runtime =
            prepared !== null && exec !== null && files !== null ? { exec, files } : null;
          if (runtime === null) {
            options.send(
              result(frame.requestId, false, {
                code: 'not_ready',
                message: 'The workspace is not prepared',
                retryable: true,
              })
            );
            return true;
          }
          options.send(runtime.files.beginWrite(frame));
          return true;
        }
        case 'sandbox.file.write.chunk': {
          try {
            if (prepared !== null) files?.writeChunk(frame);
          } catch {
            options.log?.('sandbox_file_chunk_rejected');
          }
          return true;
        }
        case 'sandbox.file.write.end': {
          const runtime =
            prepared !== null && exec !== null && files !== null ? { exec, files } : null;
          if (runtime === null) return true;
          options.send(runtime.files.endWrite(frame));
          return true;
        }
        case 'sandbox.terminal.create': {
          const current = prepared !== null ? terminals : null;
          options.send(
            terminalResult(frame.requestId, current === null ? notPrepared : current.create(frame))
          );
          return true;
        }
        case 'sandbox.terminal.connect': {
          const current = prepared !== null ? terminals : null;
          if (current === null) {
            options.send(terminalResult(frame.requestId, notPrepared));
            return true;
          }
          void current.connect(frame).then(
            reply => options.send(terminalResult(frame.requestId, reply)),
            () =>
              options.send(
                terminalResult(frame.requestId, {
                  ok: false,
                  code: 'unavailable',
                  message: 'The terminal transport failed',
                  retryable: true,
                })
              )
          );
          return true;
        }
        case 'sandbox.terminal.close_all': {
          void (terminals?.closeAll() ?? Promise.resolve()).then(
            () => options.send(terminalResult(frame.requestId, { ok: true })),
            () =>
              options.send(
                terminalResult(frame.requestId, {
                  ok: false,
                  code: 'unavailable',
                  message: 'The terminals did not close',
                  retryable: true,
                })
              )
          );
          return true;
        }
        case 'sandbox.terminal.close': {
          options.send(
            terminalResult(
              frame.requestId,
              terminals?.close(frame.terminalId) ?? {
                ok: false,
                code: 'not_found',
                message: 'The terminal does not exist',
                retryable: false,
              }
            )
          );
          return true;
        }
        default:
          return false;
      }
    },
    inventory: () => exec?.inventory() ?? [],
    resume: () => {
      for (const terminal of exec?.replayTerminal() ?? []) {
        options.send({
          type: 'sandbox.process.exit',
          processId: terminal.processId,
          ...(terminal.exit.exitCode === null ? {} : { exitCode: terminal.exit.exitCode }),
          ...(terminal.exit.signal === null ? {} : { signal: terminal.exit.signal }),
          ...(terminal.exit.timedOut ? { timedOut: true } : {}),
          ...(terminal.exit.error === undefined ? {} : { error: terminal.exit.error }),
          ...(terminal.exit.droppedBytes === undefined
            ? {}
            : { droppedBytes: terminal.exit.droppedBytes }),
          ...(terminal.exit.withheldBytes === undefined
            ? {}
            : { withheldBytes: terminal.exit.withheldBytes }),
          ...(terminal.exit.outputGaps === undefined
            ? {}
            : { outputGaps: terminal.exit.outputGaps }),
        });
      }
    },
    disconnected: () => files?.abortAll(),
    busy: () => preparing !== null || (exec?.liveProcesses ?? 0) > 0 || (terminals?.live ?? 0) > 0,
    active: () =>
      preparing !== null || (exec?.liveProcesses ?? 0) > 0 || terminals?.recentlyActive() === true,
    async shutdown() {
      prepared = null;
      await preparing?.catch(() => undefined);
      prepared = null;
      await exec?.abortAll();
      exec = null;
      await terminals?.abortAll();
      terminals = null;
      files?.abortAll();
      files = null;
      directory = null;
    },
  };
}

/**
 * The workspace diff for a sandbox with no chat. Content comes from `git diff`;
 * the file count includes untracked files, which `git diff` never shows.
 */
async function workspaceChanges(
  directory: string,
  roots: readonly string[],
  maxBytes: number,
  workload: WorkloadIdentity | null
): Promise<{ diff: string; files: number; truncated: boolean }> {
  if (workload === null) throw new Error('Workload isolation is unavailable');
  if (roots.length === 0) throw new Error('The workspace has no repositories');
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: workload.home,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const identity = { uid: workload.uid, gid: workload.gid };
  const diffs: string[] = [];
  let files = 0;
  let remaining = maxBytes;
  let truncated = false;
  for (const root of roots) {
    const relative = path.relative(directory, root);
    const pin = pinWorkspaceDirectory(directory, relative);
    if (pin === null) throw new Error('The repository directory could not be opened');
    try {
      const prefix = relative === '' ? '' : `${relative}/`;
      const spawn = (args: string[]) =>
        Bun.spawn({
          cmd: ['git', ...args],
          cwd: pin.cwd,
          env,
          ...identity,
          stdout: 'pipe',
          stderr: 'ignore',
        });
      const diff = spawn([
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        `--src-prefix=a/${prefix}`,
        `--dst-prefix=b/${prefix}`,
      ]);
      const status = spawn([
        'status',
        '--porcelain',
        '-z',
        '--no-renames',
        '--untracked-files=all',
      ]);
      const [output, count] = await Promise.all([
        readBoundedDiff(diff.stdout, remaining),
        countStatusEntries(status.stdout),
        diff.exited,
        status.exited,
      ]);
      if (diff.exitCode !== 0 || status.exitCode !== 0) throw new Error('git changes failed');
      remaining -= output.bytes;
      diffs.push(output.diff);
      files += count;
      truncated ||= output.truncated;
    } finally {
      pin.close();
    }
  }
  return { diff: diffs.join(''), files, truncated };
}

async function readBoundedDiff(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<{ diff: string; bytes: number; truncated: boolean }> {
  const decoder = new TextDecoder();
  let remaining = maxBytes;
  let text = '';
  let truncated = false;
  for await (const chunk of stream) {
    const size = Math.min(chunk.byteLength, remaining);
    if (size > 0) text += decoder.decode(chunk.subarray(0, size), { stream: true });
    remaining -= size;
    if (size < chunk.byteLength) truncated = true;
  }
  if (!truncated) text += decoder.decode();
  return {
    diff: text,
    bytes: maxBytes - remaining,
    truncated,
  };
}

async function countStatusEntries(stream: ReadableStream<Uint8Array>): Promise<number> {
  let files = 0;
  for await (const chunk of stream) {
    for (const byte of chunk) if (byte === 0) files += 1;
  }
  return files;
}
