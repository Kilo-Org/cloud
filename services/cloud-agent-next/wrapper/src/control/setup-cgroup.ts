import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { ProcessSpawn } from '../utils.js';
import { releaseGate, spawnGated } from './gated-spawn.js';
import { isKernelThread, processIdentity } from './owned-processes.js';
import {
  admitControlWorkload,
  type ControlWorkload,
  type WorkloadPlacement,
} from './workload-cgroup.js';

export const WORKLOAD_SETUP_NAME = 'kilo-setup';

export type SetupCgroup = {
  procs: number;
  procsPath: string;
  /** Creates a private sibling leaf for one command on a managed cgroup host. */
  createExecLeaf?: () => ExecCgroupLeaf | undefined;
};

export type ExecCgroupLeaf = {
  procs: number;
  procsPath: string;
  directory: string;
  reference: string;
  dev: number;
  ino: number;
  descriptors: number[];
  kill?: number;
};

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
    const leaf: SetupCgroup = {
      procs: openSync(procsPath, constants.O_WRONLY | constants.O_NOFOLLOW),
      procsPath,
      createExecLeaf: () => openExecCgroup(placement),
    };
    return leaf;
  } catch {
    if (descriptor !== undefined) closeSync(descriptor);
    return undefined;
  }
}

function openExecCgroup(placement: WorkloadPlacement): ExecCgroupLeaf | undefined {
  const descriptors: number[] = [];
  let directory: string | undefined;
  let created: { dev: number; ino: number } | undefined;
  try {
    const name = `kilo-exec-${crypto.randomUUID()}`;
    const parent = placement.parentReference;
    mkdirSync(path.join(parent, name));
    directory = path.join(placement.parentDirectory, name);
    const directoryFd = openSync(
      path.join(parent, name),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    descriptors.push(directoryFd);
    const stat = fstatSync(directoryFd);
    created = { dev: stat.dev, ino: stat.ino };
    const reference = `/proc/self/fd/${directoryFd}`;
    const procsPath = path.join(reference, 'cgroup.procs');
    const procs = openSync(procsPath, constants.O_WRONLY | constants.O_NOFOLLOW);
    descriptors.push(procs);
    let kill: number | undefined;
    try {
      kill = openSync(
        path.join(reference, 'cgroup.kill'),
        constants.O_WRONLY | constants.O_NOFOLLOW
      );
      descriptors.push(kill);
    } catch {
      // Older kernels expose no cgroup.kill; members are signaled individually.
    }
    return {
      procs,
      procsPath,
      directory,
      reference,
      dev: stat.dev,
      ino: stat.ino,
      descriptors,
      ...(kill === undefined ? {} : { kill }),
    };
  } catch {
    closeDescriptors(descriptors);
    if (directory !== undefined) removeDirectoryIfIdentity(directory, created);
    return undefined;
  }
}

function closeDescriptors(descriptors: number[]): void {
  for (const descriptor of descriptors.splice(0).reverse()) {
    try {
      closeSync(descriptor);
    } catch {
      // The descriptor is already closed.
    }
  }
}

function removeDirectoryIfIdentity(
  directory: string,
  expected: { dev: number; ino: number } | undefined
): void {
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory()) return;
    if (expected !== undefined && (stat.dev !== expected.dev || stat.ino !== expected.ino)) return;
    try {
      rmdirSync(directory);
    } catch (error) {
      if (!isErrno(error, 'ENOTEMPTY')) return;
      for (const name of readdirSync(directory)) {
        const target = path.join(directory, name);
        const entry = lstatSync(target);
        if (!entry.isFile()) return;
        unlinkSync(target);
      }
      rmdirSync(directory);
    }
  } catch {
    // Best-effort cleanup; identity was checked before touching the directory.
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function directoryMatches(leaf: ExecCgroupLeaf): boolean {
  try {
    const stat = lstatSync(leaf.directory);
    return stat.isDirectory() && stat.dev === leaf.dev && stat.ino === leaf.ino;
  } catch {
    return false;
  }
}

function readLeafPids(leaf: ExecCgroupLeaf): number[] {
  try {
    return readFileSync(leaf.procsPath, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => /^\d+$/.test(line))
      .map(Number);
  } catch {
    return [];
  }
}

function isLiveState(state: string): boolean {
  return state !== 'Z' && state !== 'X' && state !== 'x';
}

/** True while the leaf still contains a live process. */
export function execCgroupHasLiveMembers(leaf: ExecCgroupLeaf): boolean {
  if (!directoryMatches(leaf)) return false;
  for (const pid of readLeafPids(leaf)) {
    if (pid <= 1) continue;
    try {
      const identity = processIdentity(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!isKernelThread(identity) && isLiveState(identity.state)) return true;
    } catch {
      // The process is gone or unreadable; it cannot keep the leaf populated.
    }
  }
  return false;
}

/** Signals verified live members that are still listed by the leaf. */
export function signalExecCgroupMembers(leaf: ExecCgroupLeaf, signal: NodeJS.Signals): void {
  if (!directoryMatches(leaf)) return;
  for (const pid of readLeafPids(leaf)) {
    if (pid <= 1 || pid === process.pid) continue;
    try {
      const before = processIdentity(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (isKernelThread(before) || !isLiveState(before.state)) continue;
      if (!readLeafPids(leaf).includes(pid)) continue;
      const fresh = processIdentity(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (fresh.identity !== before.identity || !isLiveState(fresh.state)) continue;
      try {
        process.kill(pid, signal);
      } catch {
        // The member exited between verification and the signal.
      }
    } catch {
      // The member is gone or changed identity; never signal an unverified PID.
    }
  }
}

/** Kills the leaf through cgroup.kill when available, else verified members. */
export function killExecCgroupLeaf(leaf: ExecCgroupLeaf, signal: NodeJS.Signals): void {
  if (signal === 'SIGKILL' && leaf.kill !== undefined && directoryMatches(leaf)) {
    try {
      writeSync(leaf.kill, '1', 0, 'utf8');
      return;
    } catch {
      // Fall back to verified member signals.
    }
  }
  signalExecCgroupMembers(leaf, signal);
}

/** Removes an empty, identity-verified leaf and closes its descriptors once. */
export function removeExecCgroupLeaf(leaf: ExecCgroupLeaf): boolean {
  if (!directoryMatches(leaf) || execCgroupHasLiveMembers(leaf)) return false;
  try {
    rmdirSync(leaf.directory);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      closeExecCgroupLeaf(leaf);
      return true;
    }
    if (!isErrno(error, 'ENOTEMPTY')) return false;
    try {
      if (!directoryMatches(leaf)) return false;
      for (const name of readdirSync(leaf.directory)) {
        if (!directoryMatches(leaf)) return false;
        const target = path.join(leaf.directory, name);
        const stat = lstatSync(target);
        if (!stat.isFile()) return false;
        unlinkSync(target);
      }
      if (!directoryMatches(leaf)) return false;
      rmdirSync(leaf.directory);
    } catch {
      return false;
    }
  }
  closeExecCgroupLeaf(leaf);
  return true;
}

/** Closes an exec leaf's descriptors exactly once. */
export function closeExecCgroupLeaf(leaf: ExecCgroupLeaf): void {
  if (leaf.descriptors.length > 0) {
    closeDescriptors(leaf.descriptors);
  } else {
    for (const descriptor of [leaf.kill, leaf.procs]) {
      if (descriptor !== undefined && descriptor >= 0) {
        try {
          closeSync(descriptor);
        } catch {
          // The descriptor is already closed.
        }
      }
    }
  }
  leaf.procs = -1;
  if (leaf.kill !== undefined) leaf.kill = -1;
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
