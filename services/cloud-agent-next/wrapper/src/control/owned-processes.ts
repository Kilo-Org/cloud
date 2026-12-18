import { AsyncLocalStorage } from 'node:async_hooks';
import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statfsSync,
  writeSync,
} from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type * as BunFFI from 'bun:ffi';
import { pidStillMatches, readProcessEntries } from '../tool-cgroup.js';
import { nativeControlPlaneLogsEnabled } from '../../../src/shared/control-diagnostics.js';
import { releaseGate, spawnGated } from './gated-spawn.js';

/**
 * Native stderr is captured as operational logs, so the raw containment error
 * text (paths, syscall detail) must not be projected there. Other wrapper
 * launchers keep the full message.
 */
function warnContainmentUnavailable(label: string, message: string): void {
  if (nativeControlPlaneLogsEnabled(process.env)) {
    console.warn(label);
    return;
  }
  console.warn(`${label}: ${message}`);
}
import {
  applyManagedWorkloadLimits,
  CGROUP_FS_MAGIC,
  classifyWorkloadMembers,
  completeManagedEmissionStats,
  createWorkloadReporter,
  decideWorkloadStatsEmission,
  ensureOomScoreAdj,
  KILO_OOM_SCORE_ADJ,
  readManagedSweepStats,
  runWorkloadStatsEmission,
  TOOL_OOM_SCORE_ADJ,
  WORKLOAD_SERVER_NAME,
  WORKLOAD_SWEEP_INTERVAL_MS,
  WORKLOAD_TOOLS_NAME,
  writeOomScoreAdj,
  type ServerMemoryProtection,
  type WorkloadPlacement,
  type WorkloadProcessEntry,
  type WorkloadSnapshot,
  type WorkloadStatsEmissionState,
} from './workload-cgroup.js';
import { workloadStatsFields } from './workload-stats-fields.js';

export type DirectProcessState = 'absent' | 'reused' | 'alive' | 'unknown';

export type DirectProcessObserver = {
  observe(deadlineAt?: number): Promise<DirectProcessState>;
};

export type OwnedProcessScope = {
  spawn(
    command: string,
    args: string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams;
  observeChild(process: ChildProcessWithoutNullStreams): DirectProcessObserver | undefined;
  releaseAbandoned(): void;
  run<T>(operation: () => T): T;
  seal(): void;
  dispose(): boolean;
  observesOccupancy(): boolean;
  captureBaseline(allowed: (argv: string[]) => boolean, deadlineAt?: number): Promise<void>;
  /**
   * Record the processes already running before this scope spawned anything, so
   * `stopSpawned` can tell provider-managed processes from setup descendants
   * without cgroup delegation. Returns false when no snapshot is available, and
   * `stopSpawned` then refuses to claim the setup is stopped.
   */
  captureSpawnBaseline(): Promise<boolean>;
  verify(baseline?: boolean, deadlineAt?: number): Promise<boolean>;
  stop(deadlineAt: number): Promise<boolean>;
  /**
   * Stop the setup processes this scope started, including descendants that
   * daemonized into another process group or reparented to init. Unlike `stop`,
   * this does not require cgroup delegation or proof over the whole container,
   * so it is safe for a dedicated builder that runs as an exec process rather
   * than PID 1. It refuses when no pre-spawn snapshot is available.
   */
  stopSpawned(deadlineAt: number): Promise<boolean>;
  latestSnapshot(): WorkloadSnapshot | undefined;
};

export type ProcessIdentity = {
  pid: number;
  parent: number;
  group: number;
  identity: string;
  state: string;
  flags: number;
};
type CgroupMember = { identity: ProcessIdentity; directory: string };
export const PF_KTHREAD = 0x00200000;
type OwnedChild = {
  process: ChildProcessWithoutNullStreams;
  identity?: string;
  exited: boolean;
};
export type Cgroup = {
  directory: string;
  reference: string;
  dev: number;
  ino: number;
  descriptors: number[];
  procs: number;
  procsReference: string;
  kill?: number;
  managed?: {
    serverReference: string;
    toolsReference: string;
    toolsProcs: number;
    serverProcs: number;
    cpuController: boolean;
    serverProtection: ServerMemoryProtection;
  };
};

export const OWNED_PROCESS_OBSERVATION_TIMEOUT_MS = 1_000;
const OBSERVATION_TIMEOUT_MS = OWNED_PROCESS_OBSERVATION_TIMEOUT_MS;
const current = new AsyncLocalStorage<OwnedProcessScope>();

export function currentOwnedProcessScope(): OwnedProcessScope | undefined {
  return current.getStore();
}

function assertBefore(deadlineAt: number): void {
  if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt) {
    throw new Error('Owned process deadline expired');
  }
}

function createDeadline(initialDeadlineAt: number) {
  let deadlineAt = initialDeadlineAt;
  const controller = new AbortController();
  const expiration = Promise.withResolvers<never>();
  void expiration.promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expire = (): void => {
    controller.abort();
    expiration.reject(new Error('Owned process deadline expired'));
  };
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt) expire();
    else timer = setTimeout(expire, deadlineAt - Date.now());
  };
  const check = (): void => {
    assertBefore(deadlineAt);
    controller.signal.throwIfAborted();
  };
  arm();
  return {
    check,
    get deadlineAt() {
      return deadlineAt;
    },
    shorten(next: number) {
      deadlineAt = Math.min(deadlineAt, next);
      if (!controller.signal.aborted) arm();
    },
    async wait<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      check();
      const value = await Promise.race([operation(controller.signal), expiration.promise]);
      check();
      return value;
    },
    close() {
      if (timer !== undefined) clearTimeout(timer);
      expire();
    },
  };
}

type Deadline = ReturnType<typeof createDeadline>;

function parsePids(value: string): number[] {
  return value
    .split('\n')
    .filter(Boolean)
    .map(value => {
      const pid = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(pid) || pid <= 0) {
        throw new Error('Invalid process membership');
      }
      return pid;
    });
}

function population(value: string): number {
  const entries = value.split('\n').filter(line => line.startsWith('populated '));
  if (entries.length !== 1 || !/^populated [01]$/.test(entries[0])) {
    throw new Error('Process containment unavailable');
  }
  return Number(entries[0].slice('populated '.length));
}

export function processIdentity(pid: number, value: string): ProcessIdentity {
  if (!value.startsWith(`${pid} (`) || !value.includes(') ')) {
    throw new Error('Process identity unavailable');
  }
  const fields = value
    .slice(value.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const startedAt = fields[19];
  const parent = Number(fields[1]);
  const group = Number(fields[2]);
  const flags = Number(fields[6]);
  const kernelThread = Number.isSafeInteger(flags) && (flags & PF_KTHREAD) !== 0;
  if (
    !state ||
    !/^[A-Za-z]$/.test(state) ||
    !startedAt ||
    !/^\d+$/.test(startedAt) ||
    !Number.isSafeInteger(parent) ||
    parent < 0 ||
    !Number.isSafeInteger(group) ||
    group < 0 ||
    (!kernelThread && group <= 0) ||
    !fields[6] ||
    !/^\d+$/.test(fields[6]) ||
    !Number.isSafeInteger(flags)
  ) {
    throw new Error('Process identity unavailable');
  }
  return { pid, parent, group, identity: `${pid}:${startedAt}`, state, flags };
}

export function isKernelThread(identity: ProcessIdentity): boolean {
  return (identity.flags & PF_KTHREAD) !== 0;
}

function isDefinitelyGone(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ESRCH')
  );
}

function isLiveProcessState(state: string): boolean {
  return state !== 'Z' && state !== 'X' && state !== 'x';
}

const PR_SET_CHILD_SUBREAPER = 36;
const PR_GET_CHILD_SUBREAPER = 37;
const LIBC_NAMES = ['libc.so.6', 'libc.so', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1'];
type Prctl = (
  option: number,
  arg2: number | bigint,
  arg3: number,
  arg4: number,
  arg5: number
) => number;
type PrctlApi = { prctl: Prctl; ptr: (view: NodeJS.TypedArray) => number };
let cachedPrctl: PrctlApi | null | undefined;
let subreaperReferences = 0;
let subreaperEnabled = false;
let subreaperPreexisting = false;

function loadPrctl(): PrctlApi | null {
  if (cachedPrctl !== undefined) return cachedPrctl;
  let ffi: typeof BunFFI | undefined;
  try {
    ffi = process.getBuiltinModule?.('bun:ffi') as typeof BunFFI | undefined;
  } catch {
    ffi = undefined;
  }
  if (ffi === undefined) {
    cachedPrctl = null;
    return null;
  }
  const { dlopen, FFIType, ptr } = ffi;
  for (const name of LIBC_NAMES) {
    try {
      const lib = dlopen(name, {
        prctl: {
          args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
          returns: FFIType.i32,
        },
      });
      cachedPrctl = {
        prctl: lib.symbols.prctl as unknown as Prctl,
        ptr: view => Number(ptr(view)),
      };
      return cachedPrctl;
    } catch {
      continue;
    }
  }
  cachedPrctl = null;
  return null;
}

function acquireChildSubreaper(): boolean {
  if (process.platform !== 'linux') return false;
  if (subreaperReferences > 0) {
    subreaperReferences += 1;
    return subreaperEnabled;
  }
  const api = loadPrctl();
  if (api === null) return false;
  try {
    const previous = new Int32Array(1);
    if (api.prctl(PR_GET_CHILD_SUBREAPER, api.ptr(previous), 0, 0, 0) === 0) {
      subreaperPreexisting = previous[0] !== 0;
    } else {
      subreaperPreexisting = false;
    }
    if (!subreaperPreexisting && api.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) {
      return false;
    }
  } catch {
    return false;
  }
  subreaperEnabled = true;
  subreaperReferences = 1;
  return true;
}

function releaseChildSubreaper(): void {
  if (subreaperReferences === 0) return;
  subreaperReferences -= 1;
  if (subreaperReferences > 0 || !subreaperEnabled) return;
  subreaperEnabled = false;
  if (subreaperPreexisting) return;
  const api = loadPrctl();
  if (api === null) return;
  try {
    api.prctl(PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0);
  } catch {
    // Restoration is best-effort; the process is exiting the builder scope.
  }
}

export type ProcessScan = {
  procRoot: string;
  readdir: (directory: string) => Promise<string[]>;
  readFile: (file: string) => Promise<string>;
};

/**
 * Read process identities from a proc root. Kernel threads are excluded because
 * a microVM can start workers after the builder's baseline. An unreadable or
 * malformed stat for a process that is not definitely gone is an error rather
 * than evidence that the process no longer exists.
 */
export async function scanProcessIdentities(input: ProcessScan): Promise<ProcessIdentity[]> {
  const names = await input.readdir(input.procRoot);
  const entries = await Promise.all(
    names
      .filter(name => /^\d+$/.test(name))
      .map(async name => {
        const pid = Number(name);
        try {
          return processIdentity(
            pid,
            await input.readFile(path.join(input.procRoot, name, 'stat'))
          );
        } catch (error) {
          if (isDefinitelyGone(error)) return undefined;
          throw error;
        }
      })
  );
  return entries.filter(
    (entry): entry is ProcessIdentity => entry !== undefined && !isKernelThread(entry)
  );
}

/**
 * Live processes that appeared after the pre-spawn baseline and descend from
 * this scope. A new process belongs to setup when its chain of new ancestors
 * reaches `selfPid`, or ends at init or an exited parent (a setup daemon that
 * reparented). A new process under another pre-existing process, such as a
 * provider agent that started a command after the baseline, is not touched.
 */
export function setupDescendants(
  entries: readonly ProcessIdentity[],
  baseline: ReadonlySet<string>,
  selfPid: number
): ProcessIdentity[] {
  const byPid = new Map(entries.map(entry => [entry.pid, entry]));
  const isNew = (entry: ProcessIdentity) => !baseline.has(entry.identity);
  const ownedBySetup = (entry: ProcessIdentity): boolean => {
    let current = entry;
    for (let depth = 0; depth < entries.length; depth += 1) {
      const parentPid = current.parent;
      if (parentPid === selfPid || parentPid <= 1) return true;
      const parent = byPid.get(parentPid);
      if (parent === undefined) return true;
      if (!isNew(parent)) return false;
      current = parent;
    }
    return false;
  };
  return entries.filter(
    entry =>
      entry.pid !== selfPid &&
      isLiveProcessState(entry.state) &&
      isNew(entry) &&
      ownedBySetup(entry)
  );
}

export function classifyDirectProcessState(input: {
  exited: boolean;
  pid: number | undefined;
  platform: NodeJS.Platform;
  storedIdentity: string | undefined;
  statText?: string;
  probeError?: NodeJS.ErrnoException;
}): DirectProcessState {
  if (input.exited || input.pid === undefined) return 'absent';
  if (input.platform !== 'linux') {
    if (!input.probeError) return 'alive';
    return input.probeError.code === 'ESRCH' ? 'absent' : 'unknown';
  }
  if (input.probeError) {
    return input.probeError.code === 'ENOENT' ? 'absent' : 'unknown';
  }
  try {
    const fresh = processIdentity(input.pid, input.statText ?? '');
    if (!isLiveProcessState(fresh.state)) return 'absent';
    if (!input.storedIdentity) return 'unknown';
    return fresh.identity === input.storedIdentity ? 'alive' : 'reused';
  } catch {
    return 'unknown';
  }
}

function closeDescriptors(descriptors: number[]): void {
  for (const descriptor of descriptors.splice(0)) {
    try {
      closeSync(descriptor);
    } catch {
      console.warn('Owned process descriptor close failed; continuing descriptor cleanup');
    }
  }
}

function releaseChildStreams(child: OwnedChild): void {
  for (const stream of [child.process.stdin, child.process.stdout, child.process.stderr]) {
    try {
      stream.destroy();
    } catch {
      console.warn('Owned process child stream release failed; continuing stream cleanup');
    }
  }
}

function isErofs(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EROFS';
}

function remountCgroupWritable(target: string): void {
  spawnSync('mount', ['-o', 'remount,rw', target], { stdio: 'ignore' });
}

function createCgroup(): Cgroup | undefined {
  const descriptors: number[] = [];
  let created: { directory: string; dev: number; ino: number } | undefined;
  try {
    if (process.platform !== 'linux') return undefined;
    const membership = readFileSync('/proc/self/cgroup', 'utf8')
      .split('\n')
      .find(line => line.startsWith('0::'))
      ?.slice(3);
    if (
      !membership ||
      !path.posix.isAbsolute(membership) ||
      path.posix.normalize(membership) !== membership
    ) {
      return undefined;
    }
    const parent = path.join('/sys/fs/cgroup', membership);
    const parentFd = openSync(
      parent,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    descriptors.push(parentFd);
    const parentReference = `/proc/self/fd/${parentFd}`;
    if (
      statfsSync(parentReference).type !== 0x63677270 ||
      !parsePids(readFileSync(path.join(parentReference, 'cgroup.procs'), 'utf8')).includes(
        process.pid
      )
    ) {
      throw new Error('Process containment root unavailable');
    }
    const parentProcs = path.join(parentReference, 'cgroup.procs');
    try {
      descriptors.push(openSync(parentProcs, constants.O_WRONLY | constants.O_NOFOLLOW));
    } catch (error) {
      if (!isErofs(error)) throw error;
      remountCgroupWritable(parent);
      descriptors.push(openSync(parentProcs, constants.O_WRONLY | constants.O_NOFOLLOW));
    }
    const name = `kilo-control-${crypto.randomUUID()}`;
    try {
      mkdirSync(path.join(parentReference, name));
    } catch (error) {
      if (!isErofs(error)) throw error;
      remountCgroupWritable(parent);
      mkdirSync(path.join(parentReference, name));
    }
    const directory = path.join(parent, name);
    const descriptor = openSync(
      path.join(parentReference, name),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    descriptors.push(descriptor);
    const { dev, ino } = fstatSync(descriptor);
    created = { directory, dev, ino };
    const reference = `/proc/self/fd/${descriptor}`;
    if (population(readFileSync(path.join(reference, 'cgroup.events'), 'utf8')) !== 0) {
      throw new Error('Owned process containment is occupied');
    }
    const procs = openSync(
      path.join(reference, 'cgroup.procs'),
      constants.O_WRONLY | constants.O_NOFOLLOW
    );
    descriptors.push(procs);
    let kill: number | undefined;
    try {
      kill = openSync(
        path.join(reference, 'cgroup.kill'),
        constants.O_WRONLY | constants.O_NOFOLLOW
      );
      descriptors.push(kill);
    } catch {
      console.warn('Owned process cgroup.kill unavailable; using verified child signals');
    }
    closeDescriptors(descriptors.splice(0, 2));
    return { directory, reference, dev, ino, descriptors, procs, procsReference: reference, kill };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    warnContainmentUnavailable('Owned process containment unavailable', message);
    if (created) {
      try {
        const fresh = lstatSync(created.directory);
        if (fresh.dev === created.dev && fresh.ino === created.ino) rmdirSync(created.directory);
      } catch {
        console.warn('Owned process containment creation cleanup failed');
      }
    }
    closeDescriptors(descriptors);
    return undefined;
  }
}

function sameDirectory(group: Cgroup, value: { dev: number; ino: number }): boolean {
  return value.dev === group.dev && value.ino === group.ino;
}

export type WorkloadMigrationOutcome =
  | 'migrated'
  | 'pid_changed'
  | 'write_failed'
  | 'membership_unconfirmed';

export type WorkloadMigrationFailure = Exclude<WorkloadMigrationOutcome, 'migrated'>;

export async function migrateWorkloadProcess(input: {
  pid: number;
  entry: WorkloadProcessEntry | undefined;
  procRoot: string;
  write: (pid: number) => void;
  confirmMembership: () => Promise<boolean>;
  identityMatches?: (procRoot: string, entry: WorkloadProcessEntry) => Promise<boolean>;
}): Promise<WorkloadMigrationOutcome> {
  const matches = input.identityMatches ?? pidStillMatches;
  if (!input.entry || !(await matches(input.procRoot, input.entry))) return 'pid_changed';
  try {
    input.write(input.pid);
  } catch {
    return 'write_failed';
  }
  try {
    return (await input.confirmMembership()) ? 'migrated' : 'membership_unconfirmed';
  } catch {
    return 'membership_unconfirmed';
  }
}

export async function migrateWorkloadProcesses(input: {
  pids: Iterable<number>;
  table?: ReadonlyMap<number, WorkloadProcessEntry>;
  entries?: ReadonlyMap<number, WorkloadProcessEntry>;
  members: Iterable<number>;
  procRoot: string;
  write: (pid: number) => void;
  readMembers: () => Promise<string | Iterable<number>>;
  identityMatches?: (procRoot: string, entry: WorkloadProcessEntry) => Promise<boolean>;
  oomScoreAdj?: string;
  ensureOomScoreAdj?: (pid: number, value: string) => Promise<boolean>;
  ensureOom?: (pid: number, value: string) => Promise<boolean>;
  check?: () => void;
  onProtectionFailure?: (pid: number) => void;
  onMigrationFailure?: (pid: number, outcome: WorkloadMigrationFailure) => void;
  onOutcome?: (pid: number, outcome: WorkloadMigrationOutcome) => void;
}): Promise<number> {
  const table = input.table ?? input.entries ?? new Map<number, WorkloadProcessEntry>();
  const memberSet = new Set(input.members);
  const matches = input.identityMatches ?? pidStillMatches;
  const identityMatches = async (entry: WorkloadProcessEntry): Promise<boolean> => {
    try {
      return await matches(input.procRoot, entry);
    } catch {
      return false;
    }
  };
  const ensure = input.ensureOomScoreAdj ?? input.ensureOom;
  const written: number[] = [];
  const report = (pid: number, outcome: WorkloadMigrationOutcome): void => {
    input.onOutcome?.(pid, outcome);
    if (outcome === 'write_failed' || outcome === 'membership_unconfirmed') {
      input.onMigrationFailure?.(pid, outcome);
    }
  };

  for (const pid of input.pids) {
    input.check?.();
    const entry = table.get(pid);
    if (!entry) continue;

    if (input.oomScoreAdj !== undefined) {
      let protectedOkay: boolean;
      if (ensure) {
        protectedOkay = await ensure(pid, input.oomScoreAdj).catch(() => false);
      } else {
        protectedOkay = await ensureOomScoreAdj(pid, input.oomScoreAdj, {
          procRoot: input.procRoot,
          verify: () => identityMatches(entry),
        });
      }
      if (!protectedOkay) input.onProtectionFailure?.(pid);
    }

    if (memberSet.has(pid)) continue;
    // Re-check freshly after the awaited OOM score read/write: the PID may have
    // exited and been reused while that turn yielded to the event loop.
    if (!(await identityMatches(entry))) continue;
    try {
      input.write(pid);
    } catch {
      report(pid, 'write_failed');
      continue;
    }
    written.push(pid);
  }

  if (written.length === 0) return 0;
  let confirmed: Set<number>;
  try {
    const current = await input.readMembers();
    if (typeof current === 'string') confirmed = new Set(parsePids(current));
    else confirmed = new Set(current);
  } catch {
    confirmed = new Set();
  }
  let migrated = 0;
  for (const pid of written) {
    if (confirmed.has(pid)) {
      migrated += 1;
      input.onOutcome?.(pid, 'migrated');
    } else {
      report(pid, 'membership_unconfirmed');
    }
  }
  return migrated;
}

/**
 * Drops snapshot members whose PID did not survive until after the process
 * table was built. Without this, a PID that exited after `snapshotCgroup` and
 * was reused before `readProcessEntries` would pair the recycled process with
 * its own table entry, pass identity matching, and be migrated out of its
 * cgroup (or have its OOM score rewritten).
 */
export function confirmedWorkloadMembers<T extends WorkloadProcessEntry>(input: {
  pids: readonly number[];
  confirmedPids: Iterable<number>;
  table: ReadonlyMap<number, T>;
  rootPid: number;
}): { pids: number[]; table: Map<number, T> } {
  const confirmed = new Set(input.confirmedPids);
  const pids = input.pids.filter(pid => pid === input.rootPid || confirmed.has(pid));
  const active = new Set(pids);
  const table = new Map<number, T>();
  for (const [pid, entry] of input.table) {
    if (active.has(pid)) table.set(pid, entry);
  }
  return { pids, table };
}

function removeDirectories(directory: string): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    removeDirectories(path.join(directory, entry.name));
  }
  try {
    rmdirSync(directory);
  } catch {
    console.warn('Owned process containment creation cleanup failed');
  }
}

function createManagedCgroup(placement: WorkloadPlacement): Cgroup | undefined {
  const descriptors: number[] = [];
  let created: { directory: string; dev: number; ino: number } | undefined;
  try {
    if (process.platform !== 'linux') return undefined;
    if (statfsSync(placement.parentReference).type !== CGROUP_FS_MAGIC) {
      throw new Error('Workload parent is not a cgroup');
    }
    const parent = fstatSync(placement.parentFd);
    if (parent.dev !== placement.parentDev || parent.ino !== placement.parentIno) {
      throw new Error('Workload parent changed');
    }
    const name = `kilo-control-${crypto.randomUUID()}`;
    try {
      mkdirSync(path.join(placement.parentReference, name));
    } catch (error) {
      if (!isErofs(error)) throw error;
      remountCgroupWritable(placement.parentDirectory);
      mkdirSync(path.join(placement.parentReference, name));
    }
    const directory = path.join(placement.parentDirectory, name);
    const descriptor = openSync(
      path.join(placement.parentReference, name),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    descriptors.push(descriptor);
    const { dev, ino } = fstatSync(descriptor);
    created = { directory, dev, ino };
    const reference = `/proc/self/fd/${descriptor}`;
    if (population(readFileSync(path.join(reference, 'cgroup.events'), 'utf8')) !== 0) {
      throw new Error('Owned process containment is occupied');
    }

    mkdirSync(path.join(reference, WORKLOAD_SERVER_NAME));
    mkdirSync(path.join(reference, WORKLOAD_TOOLS_NAME));
    const serverFd = openSync(
      path.join(reference, WORKLOAD_SERVER_NAME),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    descriptors.push(serverFd);
    const toolsFd = openSync(
      path.join(reference, WORKLOAD_TOOLS_NAME),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    descriptors.push(toolsFd);
    const serverReference = `/proc/self/fd/${serverFd}`;
    const toolsReference = `/proc/self/fd/${toolsFd}`;

    const { cpuController, serverProtection } = applyManagedWorkloadLimits({
      parentReference: reference,
      serverReference,
      toolsReference,
      toolsMaxBytes: placement.toolsMaxBytes,
    });

    const procs = openSync(
      path.join(serverReference, 'cgroup.procs'),
      constants.O_WRONLY | constants.O_NOFOLLOW
    );
    descriptors.push(procs);
    const toolsProcs = openSync(
      path.join(toolsReference, 'cgroup.procs'),
      constants.O_WRONLY | constants.O_NOFOLLOW
    );
    descriptors.push(toolsProcs);
    let kill: number | undefined;
    try {
      kill = openSync(
        path.join(reference, 'cgroup.kill'),
        constants.O_WRONLY | constants.O_NOFOLLOW
      );
      descriptors.push(kill);
    } catch {
      console.warn('Owned process cgroup.kill unavailable; using verified child signals');
    }
    return {
      directory,
      reference,
      dev,
      ino,
      descriptors,
      procs,
      procsReference: serverReference,
      managed: {
        serverReference,
        toolsReference,
        toolsProcs,
        serverProcs: procs,
        cpuController,
        serverProtection,
      },
      ...(kill !== undefined ? { kill } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    warnContainmentUnavailable('Owned process workload containment unavailable', message);
    if (created) {
      try {
        const fresh = lstatSync(created.directory);
        if (fresh.dev === created.dev && fresh.ino === created.ino)
          removeDirectories(created.directory);
      } catch {
        console.warn('Owned process containment creation cleanup failed');
      }
    }
    closeDescriptors(descriptors);
    return undefined;
  }
}

async function assertDirectory(group: Cgroup, deadline: Deadline): Promise<void> {
  if (group.descriptors.length === 0) throw new Error('Owned process containment is closed');
  const value = await deadline.wait(() => lstat(group.directory));
  if (group.descriptors.length === 0 || !value.isDirectory() || !sameDirectory(group, value)) {
    throw new Error('Owned process containment changed');
  }
}

function readText(file: string, deadline: Deadline): Promise<string> {
  return deadline.wait(signal => readFile(file, { encoding: 'utf8', signal }));
}

async function snapshotCgroup(group: Cgroup, deadline: Deadline) {
  await assertDirectory(group, deadline);
  const pids = new Set<number>();
  const directories: { path: string; dev: number; ino: number; pids: Set<number> }[] = [];
  const visit = async (directory: string): Promise<void> => {
    const before = await deadline.wait(() => lstat(directory));
    if (!before.isDirectory() || before.dev !== group.dev) {
      throw new Error('Owned process containment changed');
    }
    const members = new Set(
      parsePids(await readText(path.join(directory, 'cgroup.procs'), deadline))
    );
    for (const pid of members) pids.add(pid);
    const entries = await deadline.wait(() => readdir(directory, { withFileTypes: true }));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error('Owned process containment changed');
      if (entry.isDirectory()) await visit(path.join(directory, entry.name));
    }
    const after = await deadline.wait(() => lstat(directory));
    if (before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Owned process containment changed');
    }
    directories.push({ path: directory, dev: after.dev, ino: after.ino, pids: members });
  };
  await visit(`${group.reference}/.`);
  await assertDirectory(group, deadline);
  const membership = new Map(
    directories.map(directory => [path.normalize(directory.path), directory.pids])
  );
  return { pids: [...pids], directories, membership };
}

async function removeCgroupBeforeDeadline(group: Cgroup, deadline: Deadline): Promise<boolean> {
  try {
    const snapshot = await snapshotCgroup(group, deadline);
    if (snapshot.pids.length > 0) return false;
    for (const directory of snapshot.directories) {
      await assertDirectory(group, deadline);
      const fresh = await deadline.wait(() => lstat(directory.path));
      if (fresh.dev !== directory.dev || fresh.ino !== directory.ino) return false;
      deadline.check();
      if (group.descriptors.length === 0) return true;
      rmdirSync(directory.path === `${group.reference}/.` ? group.directory : directory.path);
    }
    closeDescriptors(group.descriptors);
    return true;
  } catch {
    return false;
  }
}

function removeCgroup(group: Cgroup, deadlineAt: number): boolean {
  try {
    const check = (): void => {
      assertBefore(deadlineAt);
      if (!sameDirectory(group, lstatSync(group.directory))) {
        throw new Error('Owned process containment changed');
      }
      assertBefore(deadlineAt);
    };
    check();
    if (population(readFileSync(path.join(group.reference, 'cgroup.events'), 'utf8')) !== 0)
      return false;
    check();
    const removeChildren = (directory: string): void => {
      check();
      const entries = readdirSync(directory, { withFileTypes: true });
      for (const entry of entries) {
        check();
        if (entry.isSymbolicLink()) throw new Error('Owned process containment changed');
        if (!entry.isDirectory()) continue;
        const child = path.join(directory, entry.name);
        const before = lstatSync(child);
        removeChildren(child);
        check();
        const after = lstatSync(child);
        if (before.dev !== after.dev || before.ino !== after.ino) {
          throw new Error('Owned process containment changed');
        }
        check();
        rmdirSync(child);
      }
    };
    removeChildren(group.reference);
    check();
    rmdirSync(group.directory);
    closeDescriptors(group.descriptors);
    return true;
  } catch {
    return false;
  }
}

export function createOwnedProcessScope(
  placement?: WorkloadPlacement,
  dependencies?: { createGroup?: () => Cgroup | undefined }
): OwnedProcessScope {
  let group: Cgroup | undefined;
  let activePlacement = placement;
  let attempted = false;
  let contained = true;
  let sealed = false;
  let removed = false;
  let used = false;
  let stopping: Promise<boolean> | undefined;
  let stopResult: boolean | undefined;
  let stopDeadline: Deadline | undefined;
  let stopped = false;
  let abandoned = false;
  let cgroupRemoval: Promise<boolean> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let sweeping = false;
  let lastOomKills = 0;
  let lastOomGroupKills = 0;
  let statsEmission: WorkloadStatsEmissionState = {
    lastEmittedAtMs: 0,
    highPressure: false,
  };
  let workloadSnapshot: WorkloadSnapshot | undefined;
  const children = new Set<OwnedChild>();
  const baseline = new Set<string>();
  const preSpawnIdentities = new Set<string>();
  let preSpawnCaptured = false;
  let subreaperAcquired = false;
  let subreaperHeld = false;
  let spawnBaselineCapture: Promise<boolean> | undefined;
  const observations = new Set<Deadline>();
  const workloadReporter = placement?.report ? createWorkloadReporter(placement.report) : undefined;
  const live = (child: OwnedChild): boolean => !child.exited && child.process.pid !== undefined;
  const occupancyGroup = (): Cgroup | undefined =>
    group !== undefined && contained ? group : undefined;
  const occupancyObservable = (): boolean => occupancyGroup() !== undefined;
  const releaseSubreaper = (): void => {
    if (!subreaperHeld) return;
    subreaperHeld = false;
    subreaperAcquired = false;
    releaseChildSubreaper();
  };
  const selfHasIntermediateAncestor = (): boolean => {
    try {
      return processIdentity(process.pid, readFileSync('/proc/self/stat', 'utf8')).parent > 1;
    } catch {
      return true;
    }
  };

  const stopSweep = (): void => {
    if (sweepTimer !== undefined) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
  };

  const sweepManaged = async (): Promise<void> => {
    const managed = group?.managed;
    if (sweeping || !managed || !group || removed || stopped) return;
    sweeping = true;
    const deadline = createDeadline(Date.now() + OBSERVATION_TIMEOUT_MS);
    observations.add(deadline);
    let serverPids: number[] = [];
    let toolPids: number[] = [];
    let migrated = 0;
    try {
      const root = [...children].find(live)?.process.pid;
      if (root === undefined) return;
      const scopeId = path.basename(group.directory);
      const groupReference = group.reference;
      try {
        const snapshot = await snapshotCgroup(group, deadline);
        const table = await readProcessEntries(
          '/proc',
          snapshot.pids.filter(pid => pid !== root)
        );
        const confirmed = await snapshotCgroup(group, deadline);
        const confirmedInPlace = new Set<number>();
        for (const [directory, pids] of snapshot.membership) {
          const current = confirmed.membership.get(directory);
          if (!current) continue;
          for (const pid of pids) {
            if (current.has(pid)) confirmedInPlace.add(pid);
          }
        }
        const reconciled = confirmedWorkloadMembers({
          pids: snapshot.pids,
          confirmedPids: confirmedInPlace,
          table,
          rootPid: root,
        });
        ({ serverPids, toolPids } = classifyWorkloadMembers(
          reconciled.pids,
          reconciled.table,
          root
        ));
        const membersFor = (name: string): Set<number> =>
          confirmed.membership.get(path.normalize(path.join(groupReference, name))) ??
          new Set<number>();
        const migrateInto = async (
          pids: number[],
          members: Set<number>,
          procs: number,
          reference: string,
          oomScoreAdj: string
        ): Promise<number> =>
          migrateWorkloadProcesses({
            pids,
            table: reconciled.table,
            members,
            procRoot: '/proc',
            write: pid => writeSync(procs, String(pid), 0, 'utf8'),
            readMembers: async () =>
              parsePids(await readText(path.join(reference, 'cgroup.procs'), deadline)),
            oomScoreAdj,
            check: () => deadline.check(),
            onProtectionFailure: () => {
              workloadReporter?.emit(scopeId, {
                phase: 'failed',
                workloadPhase: 'protection',
                workloadFailure: 'oom_score_write_failed',
              });
            },
            onMigrationFailure: (_pid, outcome) => {
              workloadReporter?.emit(scopeId, {
                phase: 'failed',
                workloadPhase: 'migration',
                workloadFailure: outcome,
              });
            },
          });
        const serverMembers = membersFor(WORKLOAD_SERVER_NAME);
        const toolsMembers = membersFor(WORKLOAD_TOOLS_NAME);
        migrated =
          (await migrateInto(
            serverPids,
            serverMembers,
            managed.serverProcs,
            managed.serverReference,
            KILO_OOM_SCORE_ADJ
          )) +
          (await migrateInto(
            toolPids,
            toolsMembers,
            managed.toolsProcs,
            managed.toolsReference,
            TOOL_OOM_SCORE_ADJ
          ));
        if (migrated > 0) {
          workloadReporter?.emit(scopeId, {
            phase: 'completed',
            workloadPhase: 'migration',
            migratedCount: migrated,
          });
        }
      } catch {
        workloadReporter?.emit(scopeId, {
          phase: 'failed',
          workloadPhase: 'migration',
          workloadFailure: 'unavailable',
        });
        return;
      }
      const sweepStats = await deadline.wait(signal =>
        readManagedSweepStats({
          parentReference: groupReference,
          toolsReference: managed.toolsReference,
          serverReference: managed.serverReference,
          signal,
        })
      );
      const stats = sweepStats.parent;
      const toolStats = sweepStats.tools;
      const serverStats = sweepStats.server;
      if (placement !== undefined) {
        workloadSnapshot = {
          scopeId,
          aggregateMaxBytes: placement.aggregateMaxBytes,
          toolsMaxBytes: placement.toolsMaxBytes,
          containerLimitBytes: placement.containerLimitBytes,
          oomKills: stats.oomKills,
          oomGroupKills: stats.oomGroupKills,
          toolOomKills: toolStats.oomKills,
          serverOomKills: serverStats.oomKills,
          pressureAvailable: stats.pressureAvailable,
          ...(stats.currentBytes !== undefined ? { currentBytes: stats.currentBytes } : {}),
          ...(stats.peakBytes !== undefined ? { peakBytes: stats.peakBytes } : {}),
          ...(stats.anonBytes !== undefined ? { anonBytes: stats.anonBytes } : {}),
          ...(stats.fileBytes !== undefined ? { fileBytes: stats.fileBytes } : {}),
          ...(stats.shmemBytes !== undefined ? { shmemBytes: stats.shmemBytes } : {}),
          ...(toolStats.currentBytes !== undefined
            ? { toolCurrentBytes: toolStats.currentBytes }
            : {}),
          ...(toolStats.peakBytes !== undefined ? { toolPeakBytes: toolStats.peakBytes } : {}),
          ...(serverStats.currentBytes !== undefined
            ? { serverCurrentBytes: serverStats.currentBytes }
            : {}),
          ...(serverStats.peakBytes !== undefined
            ? { serverPeakBytes: serverStats.peakBytes }
            : {}),
          ...(stats.memoryMaxEvents !== undefined
            ? { memoryMaxEvents: stats.memoryMaxEvents }
            : {}),
          ...(stats.memoryOomEvents !== undefined
            ? { memoryOomEvents: stats.memoryOomEvents }
            : {}),
        };
      }
      if (stats.oomKills > lastOomKills || stats.oomGroupKills > lastOomGroupKills) {
        lastOomKills = Math.max(lastOomKills, stats.oomKills);
        lastOomGroupKills = Math.max(lastOomGroupKills, stats.oomGroupKills);
        workloadReporter?.emit(scopeId, {
          phase: 'failed',
          workloadPhase: 'oom',
          oomKills: stats.oomKills,
          oomGroupKills: stats.oomGroupKills,
          toolOomKills: toolStats.oomKills,
          serverOomKills: serverStats.oomKills,
        });
      }
      const decision = decideWorkloadStatsEmission({
        nowMs: Date.now(),
        stats,
        limitBytes: activePlacement?.aggregateMaxBytes,
        state: statsEmission,
      });
      await runWorkloadStatsEmission({
        decision,
        commit: state => {
          statsEmission = state;
        },
        complete: () =>
          deadline.wait(signal =>
            completeManagedEmissionStats({
              parentReference: groupReference,
              toolsReference: managed.toolsReference,
              serverReference: managed.serverReference,
              stats: sweepStats,
              signal,
            })
          ),
        deliver: emissionStats => {
          workloadReporter?.emit(scopeId, {
            phase: 'completed',
            workloadPhase: 'stats',
            toolCount: toolPids.length,
            serverCount: serverPids.length,
            migratedCount: migrated,
            cpuController: managed.cpuController,
            ...workloadStatsFields(emissionStats),
          });
        },
      });
    } catch {
      // Stats are best-effort observation after migration completed, so a
      // deadline expiry or stop() cancellation is not a migration failure.
    } finally {
      sweeping = false;
      observations.delete(deadline);
      deadline.close();
    }
  };

  const startSweep = (): void => {
    if (sweepTimer !== undefined || !activePlacement) return;
    sweepTimer = setInterval(() => void sweepManaged(), WORKLOAD_SWEEP_INTERVAL_MS);
    sweepTimer.unref?.();
  };

  const verify = async (allowBaseline: boolean, deadline: Deadline): Promise<boolean> => {
    try {
      deadline.check();
      if (!used || removed || stopped) return true;
      const observed = occupancyGroup();
      if (!observed) return false;
      await assertDirectory(observed, deadline);
      const populated = population(
        await readText(path.join(observed.reference, 'cgroup.events'), deadline)
      );
      await assertDirectory(observed, deadline);
      if (populated === 0) return ![...children].some(live);
      if (!allowBaseline || baseline.size === 0) {
        if (allowBaseline || [...children].some(live)) return false;
        for (const pid of (await snapshotCgroup(observed, deadline)).pids) {
          const { state } = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
          if (isLiveProcessState(state)) return false;
        }
        return true;
      }
      const identities = new Set<string>();
      for (const pid of (await snapshotCgroup(observed, deadline)).pids) {
        const { identity } = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
        if (!baseline.has(identity)) return false;
        identities.add(identity);
      }
      await assertDirectory(observed, deadline);
      return (
        identities.size > 0 &&
        [...children]
          .filter(live)
          .every(child => child.identity !== undefined && identities.has(child.identity))
      );
    } catch {
      return false;
    }
  };

  const signalChildren = async (signal: NodeJS.Signals, deadline: Deadline): Promise<void> => {
    for (const child of children) {
      deadline.check();
      const pid = child.process.pid;
      if (!live(child) || pid === undefined) continue;
      try {
        if (process.platform === 'linux') {
          const fresh = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
          if (!child.identity || fresh.identity !== child.identity || fresh.parent !== process.pid)
            continue;
          deadline.check();
          if (!live(child)) continue;
          if (fresh.group === pid) {
            process.kill(-pid, signal);
            continue;
          }
        }
        deadline.check();
        if (live(child)) child.process.kill(signal);
      } catch {
        console.warn('Owned process child signal failed; cleanup still requires verification');
      }
    }
  };

  const capturePreSpawnIdentities = async (): Promise<boolean> => {
    if (!subreaperHeld && acquireChildSubreaper()) {
      subreaperHeld = true;
      subreaperAcquired = true;
    }
    preSpawnIdentities.clear();
    preSpawnCaptured = false;
    try {
      const identities = await scanProcessIdentities({
        procRoot: '/proc',
        readdir: () => readdir('/proc'),
        readFile: file => readFile(file, 'utf8'),
      });
      if (identities.length === 0) {
        releaseSubreaper();
        return false;
      }
      for (const identity of identities) preSpawnIdentities.add(identity.identity);
      preSpawnCaptured = true;
      return true;
    } catch {
      releaseSubreaper();
      return false;
    }
  };

  const unbaselinedProcesses = async (deadline: Deadline): Promise<ProcessIdentity[]> => {
    const entries = await scanProcessIdentities({
      procRoot: '/proc',
      readdir: () => deadline.wait(() => readdir('/proc')),
      readFile: file => readText(file, deadline),
    });
    return setupDescendants(entries, preSpawnIdentities, process.pid);
  };

  const signalUnbaselinedProcesses = async (
    signal: NodeJS.Signals,
    deadline: Deadline
  ): Promise<void> => {
    for (const entry of await unbaselinedProcesses(deadline)) {
      deadline.check();
      let fresh: ProcessIdentity;
      try {
        fresh = processIdentity(entry.pid, await readText(`/proc/${entry.pid}/stat`, deadline));
      } catch (error) {
        deadline.check();
        if (isDefinitelyGone(error)) continue;
        throw error;
      }
      if (fresh.identity !== entry.identity || !isLiveProcessState(fresh.state)) continue;
      try {
        process.kill(entry.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          console.warn('Owned process descendant signal failed; cleanup requires verification');
        }
      }
    }
  };

  const liveCgroupMembers = async (
    observed: Cgroup,
    deadline: Deadline
  ): Promise<CgroupMember[]> => {
    const snapshot = await snapshotCgroup(observed, deadline);
    const directoryForPid = new Map<number, string>();
    for (const directory of snapshot.directories) {
      for (const pid of directory.pids) directoryForPid.set(pid, directory.path);
    }
    const live: CgroupMember[] = [];
    for (const pid of snapshot.pids) {
      try {
        const identity = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
        const directory = directoryForPid.get(pid);
        if (isLiveProcessState(identity.state) && directory !== undefined) {
          live.push({ identity, directory });
        }
      } catch (error) {
        deadline.check();
        if (isDefinitelyGone(error)) continue;
        throw error;
      }
    }
    return live;
  };

  const signalCgroupMembers = async (
    observed: Cgroup,
    signal: NodeJS.Signals,
    deadline: Deadline
  ): Promise<void> => {
    for (const member of await liveCgroupMembers(observed, deadline)) {
      const pid = member.identity.pid;
      deadline.check();
      try {
        const fresh = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
        if (fresh.identity !== member.identity.identity || !isLiveProcessState(fresh.state)) {
          continue;
        }
        const members = parsePids(
          await readText(path.join(member.directory, 'cgroup.procs'), deadline)
        );
        if (!members.includes(pid)) continue;
        deadline.check();
        process.kill(pid, signal);
      } catch (error) {
        deadline.check();
        if (isDefinitelyGone(error)) continue;
        console.warn('Owned process cgroup signal failed; cleanup requires verification');
      }
    }
  };

  const killCgroup = async (observed: Cgroup, deadline: Deadline): Promise<void> => {
    if (observed.kill === undefined) return;
    try {
      await assertDirectory(observed, deadline);
      deadline.check();
      if (!removed && observed.descriptors.includes(observed.kill)) {
        writeSync(observed.kill, '1', 0, 'utf8');
      }
    } catch {
      console.warn('Owned process cgroup kill failed; using verified child signals');
    }
  };

  const scope: OwnedProcessScope = {
    spawn(command, args, options) {
      if (sealed) throw new Error('Owned process admission is closed');
      if (activePlacement && options.shell !== undefined && options.shell !== false) {
        throw new Error('Owned process placement rejects shell spawn');
      }
      if (!attempted) {
        attempted = true;
        group = activePlacement
          ? createManagedCgroup(activePlacement)
          : (dependencies?.createGroup ?? createCgroup)();
        const protection = group?.managed?.serverProtection;
        if (group && protection) {
          workloadReporter?.emit(
            path.basename(group.directory),
            protection.ok
              ? {
                  phase: 'completed',
                  workloadPhase: 'protection',
                  serverMinBytes: protection.bytes,
                }
              : {
                  phase: 'failed',
                  workloadPhase: 'protection',
                  workloadFailure: protection.failure,
                }
          );
        }
      }
      if (activePlacement && !group) {
        workloadReporter?.emit(undefined, {
          phase: 'failed',
          workloadPhase: 'failed',
          workloadFailure: 'unavailable',
        });
        activePlacement = undefined;
      }
      const gated =
        group !== undefined && options.shell !== true && typeof options.shell !== 'string';

      const spawnChild = (gatedChild: boolean): OwnedChild => {
        if (!gatedChild && placement) placement.writerContainmentLost = true;
        const child = gatedChild
          ? spawnGated(command, args, { ...options, detached: true, stdio: 'pipe' })
          : spawn(command, args, { ...options, detached: true, stdio: 'pipe' });
        const record: OwnedChild = { process: child, exited: false };
        children.add(record);
        child.once('exit', () => {
          record.exited = true;
        });
        child.once('error', () => {
          if (child.pid === undefined) record.exited = true;
        });
        if (child.pid !== undefined) {
          used = true;
          try {
            const fresh = processIdentity(
              child.pid,
              readFileSync(`/proc/${child.pid}/stat`, 'utf8')
            );
            if (fresh.parent === process.pid) record.identity = fresh.identity;
          } catch {
            console.warn(
              'Owned process child identity unavailable; verified child signals disabled'
            );
          }
          if (!gatedChild) contained = false;
        }
        return record;
      };

      const record = spawnChild(gated);
      if (!gated) {
        startSweep();
        return record.process;
      }
      const gate = record.process.stdin;
      try {
        const pid = record.process.pid;
        if (
          !(gate instanceof Writable) ||
          !group ||
          pid === undefined ||
          !record.identity ||
          !sameDirectory(group, lstatSync(group.directory))
        ) {
          throw new Error('Owned child identity unavailable');
        }
        const fresh = processIdentity(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
        if (fresh.identity !== record.identity || fresh.parent !== process.pid) {
          throw new Error('Owned child changed');
        }
        writeSync(group.procs, String(pid), 0, 'utf8');
        if (
          !sameDirectory(group, lstatSync(group.directory)) ||
          !parsePids(
            readFileSync(path.join(group.procsReference, 'cgroup.procs'), 'utf8')
          ).includes(pid)
        ) {
          throw new Error('Owned child containment unavailable');
        }
        const activated = processIdentity(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
        if (activated.identity !== record.identity || activated.parent !== process.pid) {
          throw new Error('Owned child changed');
        }
        if (group.managed && !writeOomScoreAdj(pid, KILO_OOM_SCORE_ADJ)) {
          console.warn('Owned process OOM protection unavailable');
        }
        releaseGate(gate);
      } catch {
        contained = false;
        if (gate instanceof Writable) {
          gate.on('error', () => undefined);
          gate.end();
        }
        activePlacement = undefined;
        workloadReporter?.emit(group ? path.basename(group.directory) : undefined, {
          phase: 'failed',
          workloadPhase: 'failed',
          workloadFailure: 'unavailable',
        });
        try {
          record.process.kill('SIGKILL');
        } catch {
          console.warn('Owned process gated child kill failed; continuing unmanaged');
        }
        return spawnChild(false).process;
      }
      startSweep();
      return record.process;
    },
    observeChild(child) {
      const record = [...children].find(candidate => candidate.process === child);
      if (!record) return undefined;
      return {
        observe(deadlineAt = Date.now() + OBSERVATION_TIMEOUT_MS) {
          const deadline = createDeadline(deadlineAt);
          observations.add(deadline);
          return (async (): Promise<DirectProcessState> => {
            if (record.exited || record.process.pid === undefined) return 'absent';
            const pid = record.process.pid;
            if (process.platform !== 'linux') {
              try {
                process.kill(pid, 0);
                return classifyDirectProcessState({
                  exited: false,
                  pid,
                  platform: process.platform,
                  storedIdentity: record.identity,
                });
              } catch (error) {
                return classifyDirectProcessState({
                  exited: false,
                  pid,
                  platform: process.platform,
                  storedIdentity: record.identity,
                  probeError: error as NodeJS.ErrnoException,
                });
              }
            }
            try {
              const text = await readText(`/proc/${pid}/stat`, deadline);
              return classifyDirectProcessState({
                exited: false,
                pid,
                platform: process.platform,
                storedIdentity: record.identity,
                statText: text,
              });
            } catch (error) {
              return classifyDirectProcessState({
                exited: false,
                pid,
                platform: process.platform,
                storedIdentity: record.identity,
                probeError: error as NodeJS.ErrnoException,
              });
            }
          })().finally(() => {
            observations.delete(deadline);
            deadline.close();
          });
        },
      };
    },
    // Call only after stop() has settled; it releases streams for an unproven scope.
    releaseAbandoned() {
      if (stopped || removed || abandoned) return;
      abandoned = true;
      stopSweep();
      releaseSubreaper();
      for (const child of children) releaseChildStreams(child);
      if (group) closeDescriptors(group.descriptors);
    },
    run: operation => current.run(scope, operation),
    observesOccupancy: occupancyObservable,
    latestSnapshot: () => workloadSnapshot,
    seal() {
      sealed = true;
    },
    dispose() {
      sealed = true;
      stopSweep();
      if (removed || stopped) {
        releaseSubreaper();
        return true;
      }
      if (abandoned) return false;
      if (used && (!occupancyObservable() || [...children].some(live))) return false;
      if (
        group &&
        !removeCgroup(group, stopDeadline?.deadlineAt ?? Date.now() + OBSERVATION_TIMEOUT_MS)
      )
        return false;
      removed = true;
      children.clear();
      releaseSubreaper();
      return true;
    },
    captureSpawnBaseline() {
      if (process.platform !== 'linux' || used || children.size > 0 || sealed) {
        return Promise.resolve(false);
      }
      if (spawnBaselineCapture) return spawnBaselineCapture;
      const capture = capturePreSpawnIdentities();
      spawnBaselineCapture = capture;
      const clear = (): void => {
        if (spawnBaselineCapture === capture) spawnBaselineCapture = undefined;
      };
      void capture.then(clear, clear);
      return capture;
    },
    async captureBaseline(allowed, deadlineAt = Date.now() + OBSERVATION_TIMEOUT_MS) {
      baseline.clear();
      const deadline = createDeadline(Math.min(deadlineAt, stopDeadline?.deadlineAt ?? Infinity));
      observations.add(deadline);
      try {
        const observed = occupancyGroup();
        if (!observed || sealed) return;
        const entries: (ProcessIdentity & { allowed: boolean })[] = [];
        for (const pid of (await snapshotCgroup(observed, deadline)).pids) {
          const before = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
          const argv = (await readText(`/proc/${pid}/cmdline`, deadline))
            .split('\0')
            .filter(Boolean);
          const after = processIdentity(pid, await readText(`/proc/${pid}/stat`, deadline));
          if (before.identity !== after.identity || before.parent !== after.parent) {
            throw new Error('Native process identity changed');
          }
          entries.push({ ...after, allowed: allowed(argv) });
        }
        const roots = [...children].filter(live);
        const root = roots[0];
        if (roots.length !== 1 || !root) {
          throw new Error('Native process ownership is ambiguous');
        }
        if (entries.find(entry => entry.pid === root.process.pid)?.identity !== root.identity) {
          contained = false;
          if (placement) placement.writerContainmentLost = true;
          throw new Error('Native process containment changed');
        }
        let pid = root.process.pid;
        const captured = new Set<string>();
        while (pid !== undefined) {
          const entry = entries.find(entry => entry.pid === pid);
          if (!entry?.allowed || captured.has(entry.identity)) {
            throw new Error('Native process identity unavailable');
          }
          captured.add(entry.identity);
          const descendants = entries.filter(
            candidate => candidate.parent === pid && candidate.allowed
          );
          if (descendants.length > 1) throw new Error('Native process ownership is ambiguous');
          pid = descendants[0]?.pid;
        }
        deadline.check();
        if (!sealed) {
          for (const identity of captured) baseline.add(identity);
        }
      } catch {
        baseline.clear();
      } finally {
        observations.delete(deadline);
        deadline.close();
      }
    },
    async verify(allowBaseline = false, deadlineAt = Date.now() + OBSERVATION_TIMEOUT_MS) {
      if (stopped || removed || !used) return true;
      if (stopping && stopResult !== false) return false;
      const deadline = createDeadline(deadlineAt);
      observations.add(deadline);
      try {
        return await verify(allowBaseline, deadline);
      } catch {
        return false;
      } finally {
        observations.delete(deadline);
        deadline.close();
      }
    },
    stop(deadlineAt) {
      sealed = true;
      stopSweep();
      for (const observation of observations) observation.shorten(deadlineAt);
      if (stopping) {
        if (!stopped) stopDeadline?.shorten(deadlineAt);
        return stopping;
      }
      const deadline = createDeadline(deadlineAt);
      stopDeadline = deadline;
      let deathProven = false;
      const run = async (): Promise<boolean> => {
        if (await verify(false, deadline)) {
          deathProven = true;
          return true;
        }
        await signalChildren('SIGTERM', deadline);
        if ([...children].some(live)) {
          const graceMs = Math.min(250, Math.max(0, (deadline.deadlineAt - Date.now()) / 2));
          await deadline.wait(signal => delay(graceMs, undefined, { signal }));
        }
        if (group) await killCgroup(group, deadline);
        await signalChildren('SIGKILL', deadline);
        if (!occupancyObservable()) return false;
        while (true) {
          if (await verify(false, deadline)) {
            deathProven = true;
            return true;
          }
          await deadline.wait(signal => delay(25, undefined, { signal }));
        }
      };
      const removeCgroupAfterDeath = (): void => {
        if (!group || removed || cgroupRemoval) return;
        const removalDeadline = createDeadline(deadline.deadlineAt);
        cgroupRemoval = removeCgroupBeforeDeadline(group, removalDeadline)
          .catch(() => false)
          .then(result => {
            if (result) removed = true;
            return result;
          })
          .finally(() => removalDeadline.close());
      };
      stopping = deadline
        .wait(run)
        .catch(() => deathProven)
        .then(result => {
          if (!result) return false;
          stopped = true;
          children.clear();
          removeCgroupAfterDeath();
          return true;
        })
        .catch(() => false)
        .then(result => {
          stopResult = result;
          return result;
        })
        .finally(() => {
          deadline.close();
          releaseSubreaper();
        });
      return stopping;
    },
    stopSpawned(deadlineAt) {
      sealed = true;
      stopSweep();
      for (const observation of observations) observation.shorten(deadlineAt);
      if (stopping) {
        if (!stopped) stopDeadline?.shorten(deadlineAt);
        return stopping;
      }
      const deadline = createDeadline(deadlineAt);
      stopDeadline = deadline;
      const run = async (): Promise<boolean> => {
        if (!used) return true;
        if (!preSpawnCaptured) return false;
        const observed = occupancyGroup();
        // A delegated cgroup does not prevent a member from moving to a writable
        // parent cgroup, so the child subreaper is the only reliable guarantee.
        const failClosed = !subreaperAcquired && selfHasIntermediateAncestor();
        await signalUnbaselinedProcesses('SIGTERM', deadline);
        if (group) await signalCgroupMembers(group, 'SIGTERM', deadline);
        const pending =
          (await unbaselinedProcesses(deadline)).length > 0 ||
          (group !== undefined && (await liveCgroupMembers(group, deadline)).length > 0);
        if (pending) {
          const graceMs = Math.min(250, Math.max(0, (deadline.deadlineAt - Date.now()) / 2));
          await deadline.wait(signal => delay(graceMs, undefined, { signal })).catch(() => false);
        }
        if (group) await killCgroup(group, deadline);
        await signalUnbaselinedProcesses('SIGKILL', deadline);
        if (group) await signalCgroupMembers(group, 'SIGKILL', deadline);
        while (true) {
          const descendants = await unbaselinedProcesses(deadline);
          const cgroupLive =
            group !== undefined && (await liveCgroupMembers(group, deadline)).length > 0;
          const containedEmpty = observed === undefined || (await verify(false, deadline));
          if (descendants.length === 0 && !cgroupLive && containedEmpty) return !failClosed;
          if (descendants.length > 0) await signalUnbaselinedProcesses('SIGKILL', deadline);
          if (group) {
            await killCgroup(group, deadline);
            if (cgroupLive) await signalCgroupMembers(group, 'SIGKILL', deadline);
          }
          await deadline.wait(signal => delay(25, undefined, { signal }));
        }
      };
      stopping = deadline
        .wait(run)
        .catch(() => false)
        .then(result => {
          if (result) {
            stopped = true;
            children.clear();
            if (group && !removed && !cgroupRemoval) {
              const removalDeadline = createDeadline(deadline.deadlineAt);
              cgroupRemoval = removeCgroupBeforeDeadline(group, removalDeadline)
                .catch(() => false)
                .then(removedNow => {
                  if (removedNow) removed = true;
                  return removedNow;
                })
                .finally(() => removalDeadline.close());
            }
          }
          stopResult = result;
          return result;
        })
        .finally(() => {
          deadline.close();
          releaseSubreaper();
        });
      return stopping;
    },
  };
  return scope;
}
