import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { ProcessSpawn } from '../utils.js';
import { releaseGate, spawnGated } from './gated-spawn.js';
import {
  admitControlWorkload,
  type ControlWorkload,
  type WorkloadPlacement,
} from './workload-cgroup.js';

export const WORKLOAD_SETUP_NAME = 'kilo-setup';

export type SetupCgroup = { procs: number; procsPath: string };

/**
 * `unmanaged`: workload cgroups are off, or this host gives the wrapper none.
 * `unavailable`: the host has one that cannot be used.
 */
export type SetupCgroupAdmission = SetupCgroup | 'unmanaged' | 'unavailable';

/** Opens the setup leaf on first use; a failed open is tried again on the next use. */
export function createSetupCgroup(workload: ControlWorkload): () => SetupCgroupAdmission {
  let leaf: SetupCgroup | undefined;
  return () => {
    if (leaf) return leaf;
    if (!workload.enabled || workload.unsupported || workload.failure === 'not_delegated') {
      return 'unmanaged';
    }
    const placement = workload.placement && admitControlWorkload(workload);
    leaf = placement && openSetupCgroup(placement);
    return leaf ?? 'unavailable';
  };
}

/**
 * Setup commands run in one leaf under the workload parent, so setup, Kilo and tools together stay
 * within the parent's cap and the wrapper keeps its reserve for the connection. The leaf outlives
 * each command: daemons a setup command starts keep running, and counting, there.
 */
export function createSetupSpawn(
  workload: ControlWorkload,
  admit: () => SetupCgroupAdmission = createSetupCgroup(workload)
): ProcessSpawn {
  const recordContainmentLoss = () => {
    if (workload.placement) workload.placement.writerContainmentLost = true;
  };
  return (command, args, options) => {
    const leaf = admit();
    if (leaf === 'unmanaged') return spawn(command, args, options);
    if (leaf === 'unavailable') {
      recordContainmentLoss();
      console.warn('Setup command cgroup unavailable; running unmanaged');
      return spawn(command, args, options);
    }
    return spawnInCgroup(leaf, command, args, options, recordContainmentLoss);
  };
}

function openSetupCgroup(placement: WorkloadPlacement): SetupCgroup | undefined {
  let descriptor: number | undefined;
  try {
    const directory = path.join(placement.parentReference, WORKLOAD_SETUP_NAME);
    try {
      mkdirSync(directory);
    } catch (error) {
      // A restarted wrapper reuses the leaf its predecessor created.
      if (!isEexist(error)) throw error;
    }
    descriptor = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    const reference = `/proc/self/fd/${descriptor}`;
    applySetupLimits(reference);
    const procsPath = path.join(reference, 'cgroup.procs');
    return { procs: openSync(procsPath, constants.O_WRONLY | constants.O_NOFOLLOW), procsPath };
  } catch {
    if (descriptor !== undefined) closeSync(descriptor);
    return undefined;
  }
}

export function applySetupLimits(reference: string): void {
  // 0: an OOM kills the largest setup process, not the daemons earlier setup commands started.
  writeFileSync(path.join(reference, 'memory.oom.group'), '0');
  try {
    writeFileSync(path.join(reference, 'memory.swap.max'), '0');
  } catch {
    // Swap accounting is optional.
  }
}

/**
 * Moves a gated child into the leaf, then lets it exec with `input` as its stdin. Kills the child
 * and throws when the kernel does not confirm the placement, so the command never runs outside.
 */
export function releaseIntoCgroup(leaf: SetupCgroup, child: ChildProcess, input?: string): void {
  const gate = child.stdin;
  try {
    const pid = child.pid;
    if (pid === undefined || !(gate instanceof Writable)) {
      throw new Error('Workload command gate unavailable');
    }
    writeSync(leaf.procs, String(pid), 0, 'utf8');
    if (!readFileSync(leaf.procsPath, 'utf8').split('\n').includes(String(pid))) {
      throw new Error('Workload command placement unconfirmed');
    }
    releaseGate(gate);
    gate.end(input);
  } catch (error) {
    child.on('error', () => undefined);
    if (gate instanceof Writable) {
      gate.on('error', () => undefined);
      gate.end();
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.kill('SIGKILL');
    throw new Error('Workload command placement failed', { cause: error });
  }
}

/**
 * Moves the gated child into the leaf before it execs; a placement failure falls back to a plain
 * spawn. The gate is the command's stdin and closes after `start`, so the command reads EOF as with
 * `ignore`. A setup command takes no other stdin: any other `stdio[0]` throws, because running it
 * unmanaged would drop containment without a signal.
 */
export function spawnInCgroup(
  leaf: SetupCgroup,
  command: string,
  args: string[],
  options: SpawnOptions,
  recordContainmentLoss?: () => void
): ChildProcess {
  const [stdin, stdout, stderr] = Array.isArray(options.stdio)
    ? options.stdio
    : (['ignore', 'pipe', 'pipe'] as const);
  if (stdin !== 'ignore') throw new Error('A setup command takes no stdin');
  const child = spawnGated(command, args, { ...options, stdio: ['pipe', stdout, stderr] });
  try {
    releaseIntoCgroup(leaf, child);
    return child;
  } catch {
    recordContainmentLoss?.();
    console.warn('Setup command cgroup placement failed; running unmanaged');
    return spawn(command, args, options);
  }
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}
