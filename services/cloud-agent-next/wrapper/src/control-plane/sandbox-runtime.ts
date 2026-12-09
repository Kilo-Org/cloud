import type {
  ControlPlaneSandboxResultFrame,
  ControlPlaneWrapperFrame,
  SandboxProcessInventoryEntry,
  SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import type { PreparationManager } from './prepare.js';
import { SandboxExec } from './sandbox-exec.js';
import { SandboxFiles, pinWorkspaceDirectory } from './sandbox-files.js';
import {
  ensureWorkloadHome,
  handOverWorkspace,
  protectWrapperState,
  type WorkloadIdentity,
} from './workload-identity.js';

export type SandboxRuntime = {
  /** Handles one `sandbox.*` frame; false when the frame belongs elsewhere. */
  handle(frame: ControlPlaneWrapperFrame): boolean;
  /** Live processes only; completed results are replayed by {@link resume}. */
  inventory(): SandboxProcessInventoryEntry[];
  /** Re-sends retained terminal results after a handshake (idempotent). */
  resume(): void;
  /** True while a process can still write to the workspace. */
  busy(): boolean;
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

/**
 * The workspace-first runtime: preparation without a chat, durable processes
 * and workspace files. It is created lazily from the first `sandbox.prepare`
 * because only that frame names the workspace directory.
 */
export function createSandboxRuntime(options: SandboxRuntimeOptions): SandboxRuntime {
  let directory: string | null = null;
  let exec: SandboxExec | null = null;
  let files: SandboxFiles | null = null;
  let preparing: Promise<ControlPlaneSandboxResultFrame> | null = null;

  function ensure(directoryValue: string): { exec: SandboxExec; files: SandboxFiles } {
    if (directory !== directoryValue || exec === null || files === null) {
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
    const outcome = await manager.prepareSandbox(spec, credentials);
    ensure(spec.directory);
    const workload = options.workload;
    if (workload !== null) {
      ensureWorkloadHome(workload);
      try {
        await handOverWorkspace(workload, spec.directory);
        await protectWrapperState([outcome.home]);
      } catch (error) {
        options.log?.('sandbox_workload_handover_failed');
        // A workspace the workload cannot write is not prepared: fail instead
        // of returning a sandbox whose exec will fail every write.
        throw error;
      }
    }
    options.log?.(`sandbox_prepare_finished:${outcome.outcome}`);
    // `home` is wrapper-private; the wire result carries only the public fields.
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
          if (preparing !== null) {
            options.send(
              result(frame.requestId, false, {
                code: 'busy',
                message: 'A workspace preparation is already running',
                retryable: true,
              })
            );
            return true;
          }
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
          const root = directory;
          if (root === null) {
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
            root,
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
          const runtime = directory === null ? null : ensure(directory);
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
          const read = frame;
          options.send(
            result(frame.requestId, true, {
              chunks: exec?.readOutput(read.processId, read.fromSeq, read.maxBytes) ?? [],
            })
          );
          return true;
        }
        case 'sandbox.file.op': {
          const runtime = directory === null ? null : ensure(directory);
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
          const runtime = directory === null ? null : ensure(directory);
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
            files?.writeChunk(frame);
          } catch {
            options.log?.('sandbox_file_chunk_rejected');
          }
          return true;
        }
        case 'sandbox.file.write.end': {
          const runtime = directory === null ? null : ensure(directory);
          if (runtime === null) return true;
          options.send(runtime.files.endWrite(frame));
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
    busy: () => (exec?.liveProcesses ?? 0) > 0,
    async shutdown() {
      await exec?.abortAll();
      exec = null;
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
  root: string,
  maxBytes: number,
  workload: WorkloadIdentity | null
): Promise<{ diff: string; files: number; truncated: boolean }> {
  // The workspace belongs to the workload after prepare; Git runs under that
  // identity with its own HOME and no wrapper environment, so a trusted
  // checkout's repository configuration never enters a privileged command.
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: workload?.home ?? process.env.HOME ?? '/',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const identity = workload === null ? {} : { uid: workload.uid, gid: workload.gid };
  const diff = Bun.spawn({
    cmd: ['git', '-C', root, 'diff', '--no-color', '--no-ext-diff', '--no-textconv'],
    env,
    ...identity,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const status = Bun.spawn({
    cmd: ['git', '-C', root, 'status', '--porcelain', '-z', '--untracked-files=all'],
    env,
    ...identity,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const [text, porcelain] = await Promise.all([
    new Response(diff.stdout).text(),
    new Response(status.stdout).text(),
    diff.exited,
    status.exited,
  ]);
  if (diff.exitCode !== 0) throw new Error('git diff failed');
  const files = porcelain.split('\0').filter(entry => entry.trim() !== '').length;
  return {
    diff: text.length > maxBytes ? text.slice(0, maxBytes) : text,
    files,
    truncated: text.length > maxBytes,
  };
}
