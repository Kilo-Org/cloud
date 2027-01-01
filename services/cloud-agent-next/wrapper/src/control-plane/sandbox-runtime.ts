import { existsSync, fstatSync, opendirSync, readSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ControlPlaneSandboxResultFrame,
  ControlPlaneWrapperFrame,
  SandboxProcessInventoryEntry,
  SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import { SandboxPrepareError, type PreparationManager } from './prepare.js';
import type { SetupCgroupAdmission } from '../control/setup-cgroup.js';
import { SandboxExec } from './sandbox-exec.js';
import {
  closePinnedDescriptor,
  lstatPinnedChildAt,
  openPinnedDirectory,
  openPinnedDirectoryAtResult,
  openPinnedFileAtResult,
  pinnedDescriptorPath,
  SandboxFiles,
  pinWorkspaceDirectory,
} from './sandbox-files.js';
import { SandboxTerminals, type SandboxTerminalResult } from './sandbox-terminals.js';
import { separatesFromWrapper, type WorkloadIdentity } from './workload-identity.js';
import { redactSecrets } from '../redact-output.js';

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
  /** The cgroup leaf workspace processes run in; absent on a host without one. */
  workloadCgroup?: () => SetupCgroupAdmission;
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
  /** Overall time limit for reading workspace changes. */
  changesTimeoutMs?: number;
};

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_CHANGES_TIMEOUT_MS = 30_000;
const MAX_GIT_PROBE_BYTES = 16 * 1024;
const MAX_REPOSITORY_ENTRIES = 4096;
const WORKSPACE_ROOT_CONCURRENCY = 4;
const GIT_CHANGES_ARGS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'color.ui=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.autoRefreshIndex=false',
  '-c',
  'core.attributesFile=/dev/null',
] as const;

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
  const logFailure = (event: string, error: unknown): void => {
    const detail = error instanceof Error ? error.message : String(error);
    options.log?.(`${event}:${redactSecrets(detail)}`);
  };
  let directory: string | null = null;
  let exec: SandboxExec | null = null;
  let files: SandboxFiles | null = null;
  let terminals: SandboxTerminals | null = null;
  let prepared: { directory: string; roots: readonly string[] } | null = null;
  let preparing: Promise<ControlPlaneSandboxResultFrame> | null = null;
  const changes = new Set<{ controller: AbortController; done: Promise<void> }>();

  async function abortChanges(): Promise<void> {
    while (changes.size > 0) {
      const active = [...changes];
      for (const entry of active) entry.controller.abort();
      await Promise.allSettled(active.map(entry => entry.done));
    }
  }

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
        ...(options.workloadCgroup === undefined ? {} : { workloadCgroup: options.workloadCgroup }),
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
          preparing = abortChanges()
            .then(() => prepare(frame.spec, frame.credentials))
            .finally(() => {
              preparing = null;
            });
          void preparing.then(
            reply => options.send({ ...reply, requestId: frame.requestId }),
            error => {
              logFailure('sandbox_prepare_failed', error);
              options.send(
                result(frame.requestId, false, {
                  code: 'workspace_setup_failed',
                  message: 'The workspace could not be prepared',
                  retryable: true,
                })
              );
            }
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
          const entry: { controller: AbortController; done: Promise<void> } = {
            controller: new AbortController(),
            done: Promise.resolve(),
          };
          const operation = workspaceChanges(
            prepared.directory,
            prepared.roots,
            options.maxDiffBytes ?? MAX_DIFF_BYTES,
            options.workload,
            entry.controller.signal,
            options.changesTimeoutMs ?? MAX_CHANGES_TIMEOUT_MS
          ).then(
            reply => options.send(result(frame.requestId, true, reply)),
            error => {
              logFailure('sandbox_changes_failed', error);
              options.send(
                result(frame.requestId, false, {
                  code: 'unavailable',
                  message: 'The workspace changes could not be read',
                  retryable: true,
                })
              );
            }
          );
          entry.done = operation
            .finally(() => {
              changes.delete(entry);
            })
            .catch(() => undefined);
          changes.add(entry);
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
          const runtimeExec = exec;
          void (async () => {
            try {
              if (runtimeExec === null) throw new Error('The workspace is not prepared');
              const chunks = await runtimeExec.readOutput(
                frame.processId,
                frame.fromSeq,
                frame.maxBytes
              );
              options.send(result(frame.requestId, true, { chunks }));
            } catch (error) {
              logFailure('sandbox_process_output_read_failed', error);
              options.send(
                result(frame.requestId, false, {
                  code: 'unavailable',
                  message: 'The process output is unavailable',
                  retryable: true,
                })
              );
            }
          })();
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
            .catch(error => {
              logFailure('sandbox_file_op_failed', error);
              options.send(
                result(frame.requestId, false, {
                  code: 'unavailable',
                  message: 'The file operation failed',
                  retryable: true,
                })
              );
            });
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
          } catch (error) {
            logFailure('sandbox_file_chunk_rejected', error);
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
            error => {
              logFailure('sandbox_terminal_connect_failed', error);
              options.send(
                terminalResult(frame.requestId, {
                  ok: false,
                  code: 'unavailable',
                  message: 'The terminal transport failed',
                  retryable: true,
                })
              );
            }
          );
          return true;
        }
        case 'sandbox.terminal.close_all': {
          void (terminals?.closeAll() ?? Promise.resolve()).then(
            () => options.send(terminalResult(frame.requestId, { ok: true })),
            error => {
              logFailure('sandbox_terminal_close_all_failed', error);
              options.send(
                terminalResult(frame.requestId, {
                  ok: false,
                  code: 'unavailable',
                  message: 'The terminals did not close',
                  retryable: true,
                })
              );
            }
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
      await abortChanges();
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

type RunningGitProcess = {
  child: ReturnType<typeof Bun.spawn>;
  terminate: () => void;
};

const HAS_PROC = process.platform === 'linux' && existsSync('/proc');

function killProcessGroup(child: ReturnType<typeof Bun.spawn>): void {
  const pid = child.pid;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to the child when its process group is already gone.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // The process has already exited.
  }
}

async function hasLiveProcessGroupMember(groupId: number): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.readdir('/proc');
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    let stat: string;
    try {
      stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    } catch {
      continue;
    }
    const close = stat.lastIndexOf(')');
    if (close === -1) continue;
    const fields = stat.slice(close + 2).split(' ');
    const state = fields[0];
    if (state === 'Z' || state === 'X') continue;
    if (Number(fields[2]) === groupId) return true;
  }
  return false;
}

const PROCESS_GROUP_EXIT_TIMEOUT_MS = 5_000;
const PROCESS_GROUP_EXIT_INITIAL_POLL_MS = 10;
const PROCESS_GROUP_EXIT_MAX_POLL_MS = 100;

async function waitForProcessGroupExit(groupId: number): Promise<void> {
  if (!Number.isInteger(groupId) || groupId <= 1 || groupId === process.pid) return;
  const deadline = Date.now() + PROCESS_GROUP_EXIT_TIMEOUT_MS;
  let pollMs = PROCESS_GROUP_EXIT_INITIAL_POLL_MS;
  for (;;) {
    try {
      process.kill(-groupId, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
    if (HAS_PROC && !(await hasLiveProcessGroupMember(groupId))) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
    pollMs = Math.min(pollMs * 2, PROCESS_GROUP_EXIT_MAX_POLL_MS);
  }
}

async function waitForGitProcessExit(running: RunningGitProcess): Promise<void> {
  const pid = running.child.pid;
  await running.child.exited;
  // SIGKILL reaches the whole group, but the leader's exit event can arrive before
  // background descendants finish exiting; preparation must wait for every member.
  if (Number.isInteger(pid)) await waitForProcessGroupExit(pid);
}

async function workspaceRoots(directory: string, signal: AbortSignal): Promise<string[]> {
  if (signal.aborted) throw new Error('Workspace changes were aborted');
  const roots = new Set([path.resolve(directory)]);
  try {
    const resolved = await new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(new Error('Workspace changes were aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      fs.realpath(directory).then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
    roots.add(resolved);
  } catch (error) {
    if (signal.aborted) throw error;
    // The pinned open below reports a missing or unreadable workspace.
  }
  if (signal.aborted) throw new Error('Workspace changes were aborted');
  return [...roots];
}

function workspaceRelativePath(directory: string, target: string): string | null {
  const relative = path.relative(directory, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

function isSafeEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function listPinnedDirectoryNames(
  fd: number,
  signal: AbortSignal,
  include: (name: string) => boolean
): string[] {
  const directory = opendirSync(pinnedDescriptorPath(fd));
  try {
    const names: string[] = [];
    let total = 0;
    for (;;) {
      if (signal.aborted) throw new Error('Workspace changes were aborted');
      const entry = directory.readSync();
      if (entry === null) break;
      total += 1;
      if (total > MAX_REPOSITORY_ENTRIES) throw new Error('Invalid repository metadata');
      if (isSafeEntryName(entry.name) && include(entry.name)) names.push(entry.name);
    }
    return names;
  } finally {
    directory.closeSync();
  }
}

function readPinnedSmallFile(parentFd: number, name: string, maxBytes = 4096): Buffer {
  const opened = openPinnedFileAtResult(parentFd, name);
  if (!opened.ok) throw new Error('Invalid repository metadata');
  try {
    const stat = fstatSync(opened.fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid repository metadata');
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(opened.fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    closePinnedDescriptor(opened.fd);
  }
}

async function linkPinnedIfPresent(
  parentFd: number,
  name: string,
  target: string,
  linkPath: string,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) throw new Error('Workspace changes were aborted');
  const pinned = lstatPinnedChildAt(parentFd, name);
  if (!pinned.ok) {
    if (pinned.code === 'ENOENT') return false;
    throw new Error('Invalid repository metadata');
  }
  if (pinned.stat.isSymbolicLink()) throw new Error('Invalid repository metadata');
  await fs.symlink(target, linkPath);
  return true;
}

/**
 * A temporary git directory with the repository's object and ref stores but
 * without repository-controlled attribute, config, or hook lookup paths.
 */
async function createIsolatedGitDir(
  roots: readonly string[],
  gitDir: string,
  commonDir: string,
  objectFormat: 'sha1' | 'sha256',
  signal: AbortSignal
): Promise<string> {
  if (signal.aborted) throw new Error('Workspace changes were aborted');
  const shadow = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-workspace-git-'));
  let gitDirFd: number | null = null;
  let commonDirFd: number | null = null;
  let infoFd: number | null = null;
  try {
    await fs.chmod(shadow, 0o755);
    if (signal.aborted) throw new Error('Workspace changes were aborted');
    const locate = (target: string): { root: string; relative: string } | null => {
      for (const root of roots) {
        const relative = workspaceRelativePath(root, target);
        if (relative !== null) return { root, relative };
      }
      return null;
    };
    const gitLocation = locate(gitDir);
    const commonLocation = locate(commonDir);
    if (gitLocation === null || commonLocation === null) {
      throw new Error('Invalid repository metadata');
    }
    gitDirFd = openPinnedDirectory(gitLocation.root, gitLocation.relative);
    commonDirFd = openPinnedDirectory(commonLocation.root, commonLocation.relative);
    if (gitDirFd === null || commonDirFd === null) {
      throw new Error('Invalid repository metadata');
    }
    const headPath = path.join(shadow, 'HEAD');
    await fs.writeFile(headPath, readPinnedSmallFile(gitDirFd, 'HEAD'), { mode: 0o644 });
    await fs.chmod(headPath, 0o644);
    const reftable = await linkPinnedIfPresent(
      commonDirFd,
      'reftable',
      path.join(commonDir, 'reftable'),
      path.join(shadow, 'reftable'),
      signal
    );
    const config = ['[core]', '\trepositoryformatversion = 1'];
    if (objectFormat === 'sha256' || reftable) {
      config.push('[extensions]');
      if (objectFormat === 'sha256') config.push('\tobjectformat = sha256');
      if (reftable) config.push('\trefstorage = reftable');
    }
    const configPath = path.join(shadow, 'config');
    await fs.writeFile(configPath, `${config.join('\n')}\n`, { mode: 0o644 });
    await fs.chmod(configPath, 0o644);
    for (const name of ['objects', 'refs', 'packed-refs', 'shallow']) {
      await linkPinnedIfPresent(
        commonDirFd,
        name,
        path.join(commonDir, name),
        path.join(shadow, name),
        signal
      );
    }
    await linkPinnedIfPresent(
      gitDirFd,
      'index',
      path.join(gitDir, 'index'),
      path.join(shadow, 'index'),
      signal
    );
    const hashLength = objectFormat === 'sha256' ? 64 : 40;
    const sharedIndexes = listPinnedDirectoryNames(gitDirFd, signal, name => {
      if (!name.startsWith('sharedindex.')) return false;
      const hash = name.slice('sharedindex.'.length);
      return hash.length === hashLength && /^[0-9a-f]+$/.test(hash);
    });
    for (const name of sharedIndexes) {
      await linkPinnedIfPresent(
        gitDirFd,
        name,
        path.join(gitDir, name),
        path.join(shadow, name),
        signal
      );
    }
    const info = path.join(shadow, 'info');
    await fs.mkdir(info, { mode: 0o755 });
    await fs.chmod(info, 0o755);
    const openedInfo = openPinnedDirectoryAtResult(commonDirFd, 'info');
    if (openedInfo.ok) {
      infoFd = openedInfo.fd;
      const infoEntries = listPinnedDirectoryNames(infoFd, signal, name => name !== 'attributes');
      for (const name of infoEntries) {
        await linkPinnedIfPresent(
          infoFd,
          name,
          path.join(commonDir, 'info', name),
          path.join(info, name),
          signal
        );
      }
    } else if (openedInfo.code !== 'ENOENT') {
      throw new Error('Invalid repository metadata');
    }
    if (signal.aborted) throw new Error('Workspace changes were aborted');
    return shadow;
  } catch (error) {
    await fs.rm(shadow, { recursive: true, force: true });
    throw error;
  } finally {
    if (infoFd !== null) closePinnedDescriptor(infoFd);
    if (commonDirFd !== null) closePinnedDescriptor(commonDirFd);
    if (gitDirFd !== null) closePinnedDescriptor(gitDirFd);
  }
}

type DiffBuffer = {
  chunks: Uint8Array[];
  length: number;
  overflow: boolean;
};

type AppliedDiff = { diff: string; rawBytes: number; decodedBytes: number; truncated: boolean };

type RootDiffOutcome =
  | { kind: 'skipped' }
  | { kind: 'error'; error: unknown }
  | {
      kind: 'buffer';
      buffer: DiffBuffer;
      exitCode: number | null;
    };

type RootChangesOutcome = {
  diff: RootDiffOutcome;
  files: number;
};

type RootTaskOutcome = { ok: true; result: RootChangesOutcome } | { ok: false; error: unknown };

/**
 * The workspace diff for a sandbox with no chat. Content comes from `git diff`;
 * the file count includes untracked files, which `git diff` never shows.
 */
async function workspaceChanges(
  directory: string,
  roots: readonly string[],
  maxBytes: number,
  workload: WorkloadIdentity | null,
  signal: AbortSignal,
  timeoutMs: number
): Promise<{ diff: string; files: number; truncated: boolean }> {
  if (workload === null) throw new Error('Workload isolation is unavailable');
  if (roots.length === 0) throw new Error('The workspace has no repositories');
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: workload.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const identity = { uid: workload.uid, gid: workload.gid };
  let rootPaths: string[] = [];
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onParentAbort, { once: true });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
  }
  const active = new Set<RunningGitProcess>();
  const terminateAll = () => {
    for (const running of active) running.terminate();
  };
  controller.signal.addEventListener('abort', terminateAll, { once: true });
  if (controller.signal.aborted) terminateAll();
  let fatalError: unknown = null;
  const fail = (error: unknown): void => {
    if (fatalError !== null) return;
    fatalError = error;
    controller.abort();
  };
  let diffCutoff: number | null = null;
  const runningDiffs = new Map<number, RunningGitProcess>();
  const skipDiff = (index: number): boolean => diffCutoff !== null && index > diffCutoff;
  const setDiffCutoff = (index: number): void => {
    if (diffCutoff !== null && index >= diffCutoff) return;
    diffCutoff = index;
    for (const [diffIndex, running] of runningDiffs) {
      if (diffIndex > index) running.terminate();
    }
  };
  const tasks = new Set<Promise<void>>();
  const outcomes: (Promise<RootTaskOutcome> | undefined)[] = [];
  let nextStart = 0;
  let consumed = 0;
  const spawn = (
    cwd: string,
    spawnEnv: Record<string, string>,
    args: readonly string[],
    safeDirectory?: string
  ): RunningGitProcess => {
    if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
    const child = Bun.spawn({
      cmd: [
        'git',
        ...GIT_CHANGES_ARGS,
        ...(safeDirectory === undefined ? [] : ['-c', `safe.directory=${safeDirectory}`]),
        ...args,
      ],
      cwd,
      env: spawnEnv,
      ...identity,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      detached: true,
    });
    const running = {
      child,
      terminate: () => killProcessGroup(child),
    };
    active.add(running);
    if (controller.signal.aborted) running.terminate();
    return running;
  };
  const processRoot = async (index: number): Promise<RootChangesOutcome> => {
    const root = roots[index];
    let pin: ReturnType<typeof pinWorkspaceDirectory> = null;
    let diffProcess: RunningGitProcess | null = null;
    let statusProcess: RunningGitProcess | null = null;
    let shadow: string | null = null;
    try {
      if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
      const relative = path.relative(directory, root);
      pin = pinWorkspaceDirectory(directory, relative);
      if (pin === null) throw new Error('The repository directory could not be opened');
      const probe = spawn(pin.cwd, env, [
        'rev-parse',
        '--path-format=absolute',
        '--absolute-git-dir',
        '--git-common-dir',
        '--show-object-format',
      ]);
      let probeText: string;
      try {
        const output = await readBoundedDiff(
          probe.child.stdout as ReadableStream<Uint8Array>,
          MAX_GIT_PROBE_BYTES,
          MAX_GIT_PROBE_BYTES,
          controller.signal,
          probe.terminate
        );
        probeText = output.diff;
        if (output.truncated) throw new Error('The repository metadata could not be read');
        await probe.child.exited;
        if (probe.child.exitCode !== 0) throw new Error('git changes failed');
      } finally {
        probe.terminate();
        active.delete(probe);
        await Promise.allSettled([waitForGitProcessExit(probe)]);
      }
      const probeLines = probeText.split(/\r?\n/);
      if (probeLines.length !== 4 || probeLines[3] !== '') throw new Error('git changes failed');
      const [gitDir, commonDir, objectFormat] = probeLines;
      if (
        !path.isAbsolute(gitDir) ||
        !path.isAbsolute(commonDir) ||
        (objectFormat !== 'sha1' && objectFormat !== 'sha256')
      )
        throw new Error('git changes failed');
      shadow = await createIsolatedGitDir(
        rootPaths,
        gitDir,
        commonDir,
        objectFormat,
        controller.signal
      );
      const isolatedEnv = { ...env, GIT_DIR: shadow };
      const prefix = relative === '' ? '' : `${relative}/`;
      let diffSpawnError: unknown = null;
      if (!skipDiff(index)) {
        try {
          diffProcess = spawn(
            pin.cwd,
            isolatedEnv,
            [
              'diff',
              '--ignore-submodules=all',
              '--no-color',
              '--no-ext-diff',
              '--no-textconv',
              '--no-renames',
              `--src-prefix=a/${prefix}`,
              `--dst-prefix=b/${prefix}`,
            ],
            shadow
          );
          runningDiffs.set(index, diffProcess);
        } catch (error) {
          if (controller.signal.aborted) throw error;
          diffSpawnError = error;
        }
      }
      statusProcess = spawn(
        pin.cwd,
        isolatedEnv,
        [
          'status',
          '--porcelain',
          '-z',
          '--no-renames',
          '--ignore-submodules=all',
          '--untracked-files=all',
        ],
        shadow
      );
      const diff = diffProcess;
      const status = statusProcess;
      const diffReadPromise: Promise<
        { ok: true; buffer: DiffBuffer } | { ok: false; error: unknown }
      > =
        diff === null
          ? Promise.resolve({ ok: true, buffer: { chunks: [], length: 0, overflow: false } })
          : readDiffBuffer(
              diff.child.stdout as ReadableStream<Uint8Array>,
              maxBytes,
              controller.signal,
              diff.terminate
            ).then(
              buffer => ({ ok: true as const, buffer }),
              (error: unknown) => ({ ok: false as const, error })
            );
      const [diffRead, count] = await Promise.all([
        diffReadPromise,
        countStatusEntries(
          status.child.stdout as ReadableStream<Uint8Array>,
          controller.signal,
          status.terminate
        ),
      ]);
      let diffOutcome: RootDiffOutcome;
      if (diff === null) {
        diffOutcome = { kind: 'skipped' };
      } else {
        if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
        if (skipDiff(index) || !diffRead.ok) diff.terminate();
        await diff.child.exited;
        if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
        if (skipDiff(index)) {
          diffOutcome = { kind: 'skipped' };
        } else if (!diffRead.ok) {
          diffOutcome = { kind: 'error', error: diffRead.error };
        } else {
          // Raw overflow is already known here and cancels speculative later diffs early;
          // decoded expansion is checked once the ordered consumer applies the budget.
          if (diffRead.buffer.overflow) setDiffCutoff(index);
          diffOutcome = {
            kind: 'buffer',
            buffer: diffRead.buffer,
            exitCode: diff.child.exitCode,
          };
        }
      }
      await status.child.exited;
      if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
      if (status.child.exitCode !== 0) throw new Error('git changes failed');
      if (diffSpawnError !== null && !skipDiff(index)) {
        diffOutcome = { kind: 'error', error: diffSpawnError };
      }
      return { diff: diffOutcome, files: count };
    } catch (error) {
      if (!controller.signal.aborted) fail(error);
      throw error;
    } finally {
      if (diffProcess !== null) {
        diffProcess.terminate();
        runningDiffs.delete(index);
        active.delete(diffProcess);
      }
      if (statusProcess !== null) {
        statusProcess.terminate();
        active.delete(statusProcess);
      }
      await Promise.allSettled([
        diffProcess === null ? Promise.resolve() : waitForGitProcessExit(diffProcess),
        statusProcess === null ? Promise.resolve() : waitForGitProcessExit(statusProcess),
      ]);
      if (shadow !== null) await fs.rm(shadow, { recursive: true, force: true });
      pin?.close();
    }
  };
  const schedule = (): void => {
    while (
      !controller.signal.aborted &&
      nextStart < roots.length &&
      nextStart < consumed + WORKSPACE_ROOT_CONCURRENCY
    ) {
      const index = nextStart;
      nextStart += 1;
      let resolveOutcome: (outcome: RootTaskOutcome) => void = () => undefined;
      const outcome = new Promise<RootTaskOutcome>(resolve => {
        resolveOutcome = resolve;
      });
      outcomes[index] = outcome;
      const task = processRoot(index).then(
        result => {
          resolveOutcome({ ok: true, result });
        },
        error => {
          resolveOutcome({ ok: false, error });
        }
      );
      tasks.add(task);
      void task.then(() => {
        tasks.delete(task);
      });
    }
  };
  const diffs: string[] = [];
  let files = 0;
  let remainingRaw = maxBytes;
  let remainingDecoded = maxBytes;
  let truncated = false;
  let completed = false;
  try {
    rootPaths = await workspaceRoots(directory, controller.signal);
    schedule();
    for (let index = 0; index < roots.length; index += 1) {
      if (fatalError !== null) throw fatalError;
      if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
      const pending = outcomes[index];
      if (pending === undefined) throw new Error('The repository task was not scheduled');
      outcomes[index] = undefined;
      const outcome = await pending;
      if (fatalError !== null) throw fatalError;
      if (!outcome.ok) {
        if (!controller.signal.aborted) fail(outcome.error);
        throw fatalError ?? outcome.error;
      }
      const { diff: diffOutcome, files: count } = outcome.result;
      let output: AppliedDiff;
      if (skipDiff(index) || diffOutcome.kind === 'skipped') {
        output = { diff: '', rawBytes: 0, decodedBytes: 0, truncated: false };
      } else if (diffOutcome.kind === 'error') {
        fail(diffOutcome.error);
        throw diffOutcome.error;
      } else {
        output = applyDiffBudget(diffOutcome.buffer, remainingRaw, remainingDecoded);
        if (!output.truncated && diffOutcome.exitCode !== 0) {
          const error = new Error('git changes failed');
          fail(error);
          throw error;
        }
      }
      if (output.truncated) setDiffCutoff(index);
      remainingRaw = output.truncated ? 0 : remainingRaw - output.rawBytes;
      remainingDecoded = output.truncated ? 0 : remainingDecoded - output.decodedBytes;
      diffs.push(output.diff);
      files += count;
      truncated ||= output.truncated;
      consumed = index + 1;
      schedule();
    }
    if (controller.signal.aborted) throw new Error('Workspace changes were aborted');
    completed = true;
    return { diff: diffs.join(''), files, truncated };
  } catch (error) {
    throw fatalError ?? error;
  } finally {
    if (!completed) controller.abort();
    if (tasks.size > 0) await Promise.allSettled([...tasks]);
    if (timeout !== undefined) clearTimeout(timeout);
    signal.removeEventListener('abort', onParentAbort);
    controller.signal.removeEventListener('abort', terminateAll);
    terminateAll();
    const remainingProcesses = [...active];
    active.clear();
    await Promise.allSettled(remainingProcesses.map(waitForGitProcessExit));
  }
}

async function withAbortableReader<T>(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  terminate: () => void,
  consume: (
    read: () => Promise<{ done: true; value?: undefined } | { done: false; value: Uint8Array }>,
    stop: () => void
  ) => Promise<T>
): Promise<T> {
  const reader = stream.getReader();
  let cancellation: Promise<void> | null = null;
  const stop = () => {
    terminate();
    cancellation ??= reader.cancel().catch(() => undefined);
  };
  const pendingCancellation = () => cancellation;
  const onAbort = () => stop();
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) stop();
  try {
    return await consume(() => reader.read(), stop);
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) stop();
    const pending = pendingCancellation();
    if (pending !== null) await pending;
    reader.releaseLock();
  }
}

function takeUtf8Prefix(value: string, maxBytes: number): { text: string; bytes: number } {
  if (maxBytes <= 0) return { text: '', bytes: 0 };
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const width = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += char.length;
  }
  return { text: value.slice(0, end), bytes };
}

async function readBoundedDiff(
  stream: ReadableStream<Uint8Array>,
  maxRawBytes: number,
  maxDecodedBytes: number,
  signal: AbortSignal,
  terminate: () => void
): Promise<AppliedDiff> {
  const buffer = await readDiffBuffer(stream, maxRawBytes, signal, terminate);
  return applyDiffBudget(buffer, maxRawBytes, maxDecodedBytes);
}

async function readDiffBuffer(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  terminate: () => void
): Promise<DiffBuffer> {
  return withAbortableReader(stream, signal, terminate, async (read, stop) => {
    const chunks: Uint8Array[] = [];
    let length = 0;
    let overflow = false;
    while (!signal.aborted) {
      const { done, value } = await read();
      if (signal.aborted) break;
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      if (length < maxBytes) {
        const take = Math.min(value.byteLength, maxBytes - length);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        length += take;
        if (take < value.byteLength) {
          overflow = true;
          stop();
          break;
        }
      } else {
        overflow = true;
        stop();
        break;
      }
    }
    if (signal.aborted) throw new Error('Workspace changes were aborted');
    return { chunks, length, overflow };
  });
}

function applyDiffBudget(
  buffer: DiffBuffer,
  maxRawBytes: number,
  maxDecodedBytes: number
): AppliedDiff {
  const decoder = new TextDecoder();
  let remainingDecoded = maxDecodedBytes;
  let decodedBytes = 0;
  let text = '';
  let truncated = false;
  const append = (chunk: string): boolean => {
    if (chunk.length === 0) return true;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (chunkBytes <= remainingDecoded) {
      text += chunk;
      remainingDecoded -= chunkBytes;
      decodedBytes += chunkBytes;
      return true;
    }
    const prefix = takeUtf8Prefix(chunk, remainingDecoded);
    text += prefix.text;
    remainingDecoded -= prefix.bytes;
    decodedBytes += prefix.bytes;
    truncated = true;
    return false;
  };
  const rawTruncated =
    buffer.length > maxRawBytes || (buffer.overflow && buffer.length >= maxRawBytes);
  const prefixLength = Math.min(buffer.length, maxRawBytes);
  let consumed = 0;
  for (const chunk of buffer.chunks) {
    if (consumed >= prefixLength) break;
    const part =
      consumed + chunk.byteLength <= prefixLength
        ? chunk
        : chunk.subarray(0, prefixLength - consumed);
    consumed += part.byteLength;
    const decoded = decoder.decode(part, { stream: true });
    if (!append(decoded)) break;
  }
  if (!truncated) {
    if (rawTruncated) truncated = true;
    else append(decoder.decode());
  }
  return { diff: text, rawBytes: consumed, decodedBytes, truncated };
}

async function countStatusEntries(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  terminate: () => void
): Promise<number> {
  return withAbortableReader(stream, signal, terminate, async read => {
    let files = 0;
    while (!signal.aborted) {
      const { done, value } = await read();
      if (signal.aborted) throw new Error('Workspace changes were aborted');
      if (done) break;
      for (const byte of value) if (byte === 0) files += 1;
    }
    if (signal.aborted) throw new Error('Workspace changes were aborted');
    return files;
  });
}
