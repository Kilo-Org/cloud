import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import type { Writable } from 'node:stream';
import { EXECUTION_RESERVED_ENV_VAR_PREFIXES } from '../../../src/shared/runtime-environment.js';

const GATE_SCRIPT = 'IFS= read -r start && [ "$start" = start ] && exec "$@"';
const POST_GATE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type GatedSpawnOptions = SpawnOptions & {
  /**
   * Non-secret environment variables injected only at `exec` time after the gate
   * has been placed in its cgroup and released. Absent from the pre-gate
   * `/bin/sh` environment and passed via positional argv (`$@` /
   * `/proc/<pid>/cmdline`), so callers must pass only non-secret values (such as
   * startup hook paths or flags).
   */
  postGateEnv?: Readonly<Record<string, string>>;
};

export type GatedSpawnOptionsWithoutStdio = SpawnOptionsWithoutStdio & {
  /**
   * Non-secret environment variables injected only at `exec` time after the gate
   * has been placed in its cgroup and released. Absent from the pre-gate
   * `/bin/sh` environment and passed via positional argv (`$@` /
   * `/proc/<pid>/cmdline`), so callers must pass only non-secret values (such as
   * startup hook paths or flags).
   */
  postGateEnv?: Readonly<Record<string, string>>;
};

/**
 * Shell-startup, option, and interpreter-loader variables stripped before
 * spawning the pre-placement `/bin/sh` gate so untrusted environment values
 * cannot execute code prior to cgroup placement.
 */
const GATED_SHELL_STRIPPED_ENV_VARS: Readonly<Record<string, true>> = {
  ENV: true,
  BASH_ENV: true,
  SHINIT: true,
  SHELLOPTS: true,
  BASHOPTS: true,
  PS4: true,
  PROMPT_COMMAND: true,
  IFS: true,
  CDPATH: true,
  ZDOTDIR: true,
  FPATH: true,
  GLOBIGNORE: true,
  BUN_OPTIONS: true,
  NODE_OPTIONS: true,
  PYTHONSTARTUP: true,
  PERL5OPT: true,
  RUBYOPT: true,
  GCONV_PATH: true,
};

export function sanitizeGatedSpawnEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (
      Object.hasOwn(GATED_SHELL_STRIPPED_ENV_VARS, key) ||
      EXECUTION_RESERVED_ENV_VAR_PREFIXES.some(prefix => key.startsWith(prefix))
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function formatPostGateEnvAssignments(
  postGateEnv: Readonly<Record<string, string>> | undefined
): string[] {
  if (postGateEnv === undefined) return [];
  const assignments: string[] = [];
  for (const [key, value] of Object.entries(postGateEnv)) {
    if (!POST_GATE_ENV_KEY.test(key) || value.includes('\0')) {
      throw new Error(`Invalid post-gate environment variable: ${key}`);
    }
    assignments.push(`${key}=${value}`);
  }
  return assignments;
}

/**
 * Starts `command` behind a shell that waits for `start` on stdin, so the caller can move the
 * child into a cgroup before it execs or forks. `options.stdio` must make stdin a pipe; the
 * command keeps it as its stdin. The gate is not an extra pipe: Bun 1.3 closes the parent end of
 * a pipe at fd 3 or above again when it collects the subprocess, which closes whatever
 * descriptor has reused that number by then (fixed in Bun 1.4, oven-sh/bun#33828).
 */
export function spawnGated(
  command: string,
  args: string[],
  options: GatedSpawnOptionsWithoutStdio
): ChildProcessWithoutNullStreams;
export function spawnGated(
  command: string,
  args: string[],
  options: GatedSpawnOptions
): ChildProcess;
export function spawnGated(
  command: string,
  args: string[],
  options: GatedSpawnOptions
): ChildProcess {
  if (command.length === 0 || command.startsWith('-') || command.includes('\0')) {
    throw new Error(`Invalid gated spawn command: ${command}`);
  }
  const { postGateEnv, ...spawnOptions } = options;
  const assignments = formatPostGateEnvAssignments(postGateEnv);
  if (assignments.length > 0 && command.includes('=')) {
    throw new Error(`Invalid gated spawn command with postGateEnv: ${command}`);
  }
  const execArgs =
    assignments.length > 0
      ? ['/usr/bin/env', ...assignments, command, ...args]
      : [command, ...args];
  return spawn('/bin/sh', ['-c', GATE_SCRIPT, 'kilo-owned', ...execArgs], {
    ...spawnOptions,
    shell: false,
    env: sanitizeGatedSpawnEnv(spawnOptions.env),
  });
}

/** Opens the gate. The pipe stays open as the command's stdin. */
export function releaseGate(gate: Writable): void {
  gate.on('error', () => undefined);
  gate.write('start\n');
}
