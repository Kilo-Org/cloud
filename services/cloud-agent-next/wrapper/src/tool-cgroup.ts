/**
 * Sandbox memory partition via dedicated cgroup v2 slices.
 *
 * A runaway tool process (e.g. `tsc` on a large monorepo) can pin the whole
 * container at its memory ceiling, where cache-reclaim thrash freezes every
 * process for hours without ever triggering the kernel OOM killer. This module
 * confines tool subprocesses — and, separately, the kilo server itself — to
 * dedicated cgroups so the offender is killed in seconds with a visible error
 * instead. Design rationale: `MEMORY_CGROUPS_PLAN.md`.
 *
 * Placement: both cgroups are created at the cgroup-fs root as siblings of the
 * platform's container cgroup. The instance memory limit is the microVM's RAM
 * (the platform cgroups are unlimited), so sibling placement escapes nothing.
 *
 * Membership: the kilo server is a child process of the wrapper, and tool
 * subprocesses are its descendants — spawned outside this process, so they
 * cannot be intercepted here. Instead a periodic sweep walks /proc and
 * classifies every strict descendant of the wrapper as either the kilo-server
 * chain or tool work, migrating each into its respective cgroup. Traversal
 * passes through the server chain so tools it spawns are still classified.
 *
 * Two tiers:
 * - `kilo-tools`: `memory.oom.group=1` — the whole tree dies atomically so a
 *   multi-process build cannot escape the cap by splitting memory across
 *   workers. This is the incident class this module was built for.
 * - `kilo-server`: `memory.oom.group=0`, hardcoded — a fresh tool child can
 *   inherit this cgroup for up to one sweep interval before migration; with
 *   group-kill the server would die for a half-second-old tool. With `0` the
 *   kernel kills the biggest resident instead: either the leaking server
 *   (intended) or a fat newborn tool (better — server survives).
 *
 * The tool tier always starts in `enforce` mode — memory.max = MemTotal −
 * reserve. If the cap cannot be applied, it falls back to observe mode. The
 * server tier is independently controlled by `TOOL_CGROUP_SERVER_LIMIT_MB`
 * (unset/0 = observe-only, uncapped).
 *
 * CPU: each slice can carry a `cpu.weight` (`TOOL_CGROUP_CPU_WEIGHT` /
 * `TOOL_CGROUP_SERVER_CPU_WEIGHT`). Weight is proportional priority under
 * contention only — tools still use idle cores freely, but a parallel build
 * pinning every core can no longer starve the kilo server's event loop.
 * Unlike memory.max there are no kill semantics, so like the server memory
 * limit the weights apply in every mode except `off`; unset/0 leaves the
 * kernel default (100).
 */

import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { appendFile, readFile, readdir, readlink } from 'fs/promises';
import { join, posix } from 'path';
import {
  TOOL_CGROUP_CPU_WEIGHT_ENV,
  TOOL_CGROUP_OOM_GROUP_ENV,
  TOOL_CGROUP_RESERVE_MB_ENV,
  TOOL_CGROUP_SERVER_CPU_WEIGHT_ENV,
  TOOL_CGROUP_SERVER_LIMIT_MB_ENV,
  TOOL_CGROUP_SWEEP_INTERVAL_MS_ENV,
} from '../../src/shared/tool-cgroup-env.js';
import { logToFile } from './utils.js';

export type ToolCgroupMode = 'off' | 'observe' | 'enforce';

export type ToolCgroupConfig = {
  mode: ToolCgroupMode;
  reserveBytes: number;
  /** null = unset/0 = server slice stays uncapped (observe-only). */
  serverLimitBytes: number | null;
  /** cpu.weight for the tool slice; null = unset/0 = kernel default (100). */
  cpuWeight: number | null;
  /** cpu.weight for the server slice; null = unset/0 = kernel default (100). */
  serverCpuWeight: number | null;
  sweepIntervalMs: number;
  statsIntervalMs: number;
  /** kilo-tools only; kilo-server always runs with oom.group=0. */
  oomGroup: boolean;
  cgroupRoot: string;
  procRoot: string;
  toolCgroupName: string;
  serverCgroupName: string;
  selfPid: number;
  /** Immutable identities captured before tools spawn; only these may enter the server slice. */
  serverBaselineIdentities?: ReadonlySet<string>;
  /** Injectable executable-file verification; defaults to root-owned regular-file checks. */
  trustedExecutable?: TrustedExecutableCheck;
};

export type SliceHealth = {
  /** Effective limit in bytes; null when running uncapped. */
  memoryMaxBytes: number | null;
  memoryCurrentBytes: number | null;
  memoryPeakBytes: number | null;
  /** Applied cpu.weight; null when left at the kernel default. */
  cpuWeight: number | null;
  /** Cumulative CPU time from cpu.stat usage_usec; null when unavailable. */
  cpuUsageMicros: number | null;
  oomKills: number;
  oomGroupKills: number;
  migratedTotal: number;
  lastOomAt: number | null;
};

export type ToolCgroupHealth = SliceHealth & {
  mode: ToolCgroupMode;
  server: Omit<SliceHealth, 'oomGroupKills' | 'lastOomAt'>;
};

type MemoryEvents = { oomKill: number; oomGroupKill: number };

type Logger = (message: string) => void;

const DEFAULT_RESERVE_MB = 1536;
const DEFAULT_CPU_WEIGHT = 100;
const MAX_CPU_WEIGHT = 10000;
const DEFAULT_SWEEP_INTERVAL_MS = 1000;
const MIN_SWEEP_INTERVAL_MS = 200;
const DEFAULT_STATS_INTERVAL_MS = 15 * 1000;
/** Below this cap the box is too small to meaningfully partition; stay uncapped. */
const MIN_CAP_BYTES = 1024 * 1024 * 1024;
/** §2.2 budget check: server cap + this headroom must fit under the tool reserve. */
const SERVER_BUDGET_HEADROOM_BYTES = 512 * 1024 * 1024;

function parseEnvInt(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
  log: Logger
): number {
  const value = env[name];
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed < 0) {
    log(`WARNING: Invalid integer for ${name}: ${value}, using default ${defaultValue}`);
    return defaultValue;
  }
  return parsed;
}

function parseServerLimitBytes(
  env: Record<string, string | undefined>,
  log: Logger
): number | null {
  const mb = parseEnvInt(env, TOOL_CGROUP_SERVER_LIMIT_MB_ENV, 0, log);
  return mb > 0 ? mb * 1024 * 1024 : null;
}

/** cpu.weight accepts 1–10000; unset/0/invalid = leave the kernel default. */
function parseCpuWeight(
  env: Record<string, string | undefined>,
  name: string,
  log: Logger
): number | null {
  const weight = parseEnvInt(env, name, 0, log);
  if (weight === 0) return null;
  if (weight > MAX_CPU_WEIGHT) {
    log(`WARNING: ${name} out of range (1-${MAX_CPU_WEIGHT}): ${weight}, using kernel default`);
    return null;
  }
  return weight;
}

export function parseToolCgroupConfig(
  env: Record<string, string | undefined>,
  log: Logger = logToFile
): ToolCgroupConfig {
  return {
    mode: 'enforce',
    reserveBytes:
      parseEnvInt(env, TOOL_CGROUP_RESERVE_MB_ENV, DEFAULT_RESERVE_MB, log) * 1024 * 1024,
    serverLimitBytes: parseServerLimitBytes(env, log),
    cpuWeight: parseCpuWeight(env, TOOL_CGROUP_CPU_WEIGHT_ENV, log),
    serverCpuWeight: parseCpuWeight(env, TOOL_CGROUP_SERVER_CPU_WEIGHT_ENV, log),
    sweepIntervalMs: Math.max(
      MIN_SWEEP_INTERVAL_MS,
      parseEnvInt(env, TOOL_CGROUP_SWEEP_INTERVAL_MS_ENV, DEFAULT_SWEEP_INTERVAL_MS, log)
    ),
    statsIntervalMs: DEFAULT_STATS_INTERVAL_MS,
    oomGroup: env[TOOL_CGROUP_OOM_GROUP_ENV] !== '0',
    cgroupRoot: '/sys/fs/cgroup',
    procRoot: '/proc',
    toolCgroupName: 'kilo-tools',
    serverCgroupName: 'kilo-server',
    selfPid: process.pid,
  };
}

export function readMemTotalBytes(procRoot: string): number | undefined {
  try {
    const meminfo = readFileSync(join(procRoot, 'meminfo'), 'utf8');
    const match = meminfo.match(/^MemTotal:\s+(\d+)\s*kB/m);
    if (!match) return undefined;
    return parseInt(match[1], 10) * 1024;
  } catch {
    return undefined;
  }
}

export type ProcessEntry = {
  pid: number;
  ppid: number;
  argv: string[];
  /** Field 22 of /proc/<pid>/stat: immutable process start time (clock ticks). */
  startedAt?: string;
  /** Kernel-resolved /proc/<pid>/exe target, or absent when unreadable. */
  exe?: string;
  /** Parsed /proc/<pid>/environ for Kilo server candidates; null when unreadable. */
  environment?: readonly string[] | null;
};

export function parseProcessCmdline(cmdline: string): string[] {
  const argv = cmdline.split('\0');
  if (argv.length > 0 && argv[argv.length - 1] === '') argv.pop();
  return argv;
}

export function parseProcessEnvironment(environment: string): string[] {
  const entries = environment.split('\0');
  if (entries.length > 0 && entries[entries.length - 1] === '') entries.pop();
  return entries;
}

async function readProcessEntry(procRoot: string, pid: number): Promise<ProcessEntry | undefined> {
  try {
    const stat = await readFile(join(procRoot, String(pid), 'stat'), 'utf8');
    // Format: `pid (comm) state ppid ...` — comm may contain spaces/parens.
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2);
    const fields = afterComm.split(' ');
    const ppid = parseInt(fields[1], 10);
    if (isNaN(ppid)) return undefined;
    const startedAtField = fields[19];
    const startedAt =
      startedAtField !== undefined && /^\d+$/.test(startedAtField) ? startedAtField : undefined;
    const cmdline = await readFile(join(procRoot, String(pid), 'cmdline'), 'utf8');
    let exe: string | undefined;
    try {
      exe = await readlink(join(procRoot, String(pid), 'exe'));
    } catch {
      exe = undefined;
    }
    let environment: readonly string[] | null | undefined;
    const executableBasename = exe === undefined ? undefined : posix.basename(exe);
    if (
      executableBasename !== undefined &&
      (TRUSTED_INTERPRETER_BASENAMES.has(executableBasename) ||
        KILO_SERVER_BASENAMES.has(executableBasename))
    ) {
      try {
        environment = parseProcessEnvironment(
          await readFile(join(procRoot, String(pid), 'environ'), 'utf8')
        );
      } catch {
        environment = null;
      }
    }
    return {
      pid,
      ppid,
      argv: parseProcessCmdline(cmdline),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(exe !== undefined ? { exe } : {}),
      ...(environment !== undefined ? { environment } : {}),
    };
  } catch {
    return undefined; // process exited mid-read
  }
}

/** Reads only the requested process entries, avoiding a container-wide /proc scan. */
export async function readProcessEntries(
  procRoot: string,
  pids: Iterable<number>
): Promise<Map<number, ProcessEntry>> {
  const table = new Map<number, ProcessEntry>();
  const uniquePids = [...new Set(pids)];
  const entries = await Promise.all(uniquePids.map(pid => readProcessEntry(procRoot, pid)));
  for (const entry of entries) {
    if (entry) table.set(entry.pid, entry);
  }
  return table;
}

/** Async so the periodic sweep never blocks the wrapper's single event-loop thread. */
export async function readProcessTable(procRoot: string): Promise<Map<number, ProcessEntry>> {
  let names: string[];
  try {
    names = await readdir(procRoot);
  } catch {
    return new Map();
  }
  const pids = names.filter(name => /^\d+$/.test(name)).map(name => parseInt(name, 10));
  return readProcessEntries(procRoot, pids);
}

/** Basenames of the real kilo server entrypoint (script or re-exec shim). */
const KILO_SERVER_BASENAMES = new Set(['kilo', '.kilo', 'kilo2', '.kilo2']);
const TRUSTED_INTERPRETER_BASENAMES = new Set(['node', 'bun']);
/** Root-owned install prefixes that may ship the real Kilo binaries and scripts. */
const TRUSTED_KILO_DIRECTORIES = [
  '/opt/kilo-cloud/cli/',
  '/usr/local/bin/',
  '/usr/local/lib/',
  '/usr/bin/',
  '/usr/lib/',
];

export type TrustedExecutableCheck = (path: string) => boolean;

type TrustedFileStat = {
  uid: number;
  mode: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

export type TrustedExecutableFileOptions = {
  directories?: readonly string[];
  lstat?: (path: string) => TrustedFileStat;
  realpath?: (path: string) => string;
};

function withinTrustedDirectory(normalized: string, directories: readonly string[]): boolean {
  return directories.some(directory => {
    const prefix = directory.endsWith('/') ? directory : `${directory}/`;
    return normalized.startsWith(prefix) && normalized.length > prefix.length;
  });
}

/**
 * Lexical prefix check only. Every production predicate pairs this with
 * `isTrustedExecutableFile`, which verifies the live filesystem entry.
 */
function normalizedTrustedPath(
  value: string | undefined,
  directories: readonly string[] = TRUSTED_KILO_DIRECTORIES
): string | undefined {
  if (value === undefined || !value.startsWith('/')) return undefined;
  const normalized = posix.normalize(value);
  return withinTrustedDirectory(normalized, directories) ? normalized : undefined;
}

function isRootOwnedDirectory(entry: TrustedFileStat): boolean {
  return entry.isDirectory() && entry.uid === 0 && (entry.mode & 0o022) === 0;
}

function trustedPathComponents(
  normalized: string,
  stat: (path: string) => TrustedFileStat
): boolean {
  let current = '/';
  for (const part of normalized.split('/').slice(1, -1)) {
    current = posix.join(current, part);
    const entry = stat(current);
    if (entry.isSymbolicLink()) {
      if (entry.uid !== 0) return false;
      continue;
    }
    if (!isRootOwnedDirectory(entry)) return false;
  }
  return true;
}

/**
 * Verifies a normalized trusted-path candidate against the live filesystem:
 * every path component is root-owned and not group/other writable, intermediate
 * symlinks must themselves be root-owned, and the resolved target must be a
 * root-owned non-writable regular file under a trusted directory prefix.
 */
export function isTrustedExecutableFile(
  value: string,
  options: TrustedExecutableFileOptions = {}
): boolean {
  if (value.includes('\0') || value.endsWith(' (deleted)')) return false;
  const normalized = normalizedTrustedPath(value, options.directories);
  if (normalized === undefined || normalized !== value) return false;
  const stat = options.lstat ?? (path => lstatSync(path));
  const realpath = options.realpath ?? (path => realpathSync(path));
  try {
    if (!trustedPathComponents(normalized, stat)) return false;
    const resolved = realpath(normalized);
    const canonical = normalizedTrustedPath(resolved, options.directories);
    if (canonical === undefined || canonical !== resolved) return false;
    if (!trustedPathComponents(canonical, stat)) return false;
    const entry = stat(normalized);
    if (entry.uid !== 0) return false;
    const target = entry.isSymbolicLink() ? stat(canonical) : entry;
    return (
      target.isFile() && !target.isSymbolicLink() && target.uid === 0 && (target.mode & 0o022) === 0
    );
  } catch {
    return false;
  }
}

function trustedBinaryBasename(
  value: string | undefined,
  trustedExecutable: TrustedExecutableCheck
): string | undefined {
  const normalized = normalizedTrustedPath(value);
  if (normalized === undefined || normalized !== value || !trustedExecutable(value)) {
    return undefined;
  }
  return posix.basename(value);
}

function isTrustedKiloBinaryPath(
  value: string | undefined,
  trustedExecutable: TrustedExecutableCheck
): boolean {
  const basename = trustedBinaryBasename(value, trustedExecutable);
  return basename !== undefined && KILO_SERVER_BASENAMES.has(basename);
}

function interpreterBasename(
  value: string | undefined,
  trustedExecutable: TrustedExecutableCheck
): string | undefined {
  const basename = trustedBinaryBasename(value, trustedExecutable);
  return basename !== undefined && TRUSTED_INTERPRETER_BASENAMES.has(basename)
    ? basename
    : undefined;
}

function argumentBasename(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const basename = value.slice(value.lastIndexOf('/') + 1);
  return basename.length > 0 ? basename : undefined;
}

const LOADER_ENVIRONMENT_OVERRIDES = new Set([
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  'LD_PRELOAD',
  'LD_AUDIT',
  'LD_LIBRARY_PATH',
]);

function hasProcessEnvironmentOverrides(environment: readonly string[]): boolean {
  return environment.some(entry => {
    const separator = entry.indexOf('=');
    const name = separator === -1 ? entry : entry.slice(0, separator);
    if (!LOADER_ENVIRONMENT_OVERRIDES.has(name)) return false;
    const value = separator === -1 ? '' : entry.slice(separator + 1);
    return value.trim().length > 0;
  });
}

/** Removes process-loader overrides before a platform-spawned server environment is used. */
export function stripProcessEnvironmentOverrides(
  env: Record<string, string>
): Record<string, string> {
  let stripped: Record<string, string> | undefined;
  for (const name of LOADER_ENVIRONMENT_OVERRIDES) {
    if (!Object.hasOwn(env, name)) continue;
    stripped ??= { ...env };
    delete stripped[name];
  }
  return stripped ?? env;
}

/** True when the kernel /proc/<pid>/exe itself is a trusted native Kilo binary. */
export function isNativeKiloServerBinary(
  entry: Pick<ProcessEntry, 'exe'>,
  trustedExecutable: TrustedExecutableCheck = isTrustedExecutableFile
): boolean {
  return isTrustedKiloBinaryPath(entry.exe, trustedExecutable);
}

/**
 * The kilo-server chain must never be group-killed under the tool cap: an OOM
 * group kill there would take the session runtime down with the tool. Matches
 * `kilo serve` invocations through interpreter shims and re-execs (`node
 * /usr/local/bin/kilo serve …`, `.kilo serve …`). Classification fails closed
 * unless /proc/<pid>/exe and any script path resolve to trusted root-owned
 * non-writable regular files under a trusted install prefix: either the real
 * Kilo binary itself or a trusted node/bun interpreter running a trusted Kilo
 * script with `serve` immediately after the script. argv alone is
 * user-controlled and never sufficient; callers also pin server lineage to
 * immutable baseline identities.
 */
export function isKiloServerProcess(
  entry: Pick<ProcessEntry, 'argv' | 'exe' | 'environment'>,
  trustedExecutable: TrustedExecutableCheck = isTrustedExecutableFile
): boolean {
  const { argv, exe } = entry;
  const trustedNative = isTrustedKiloBinaryPath(exe, trustedExecutable);
  const interpreter = trustedNative
    ? undefined
    : interpreterBasename(exe, trustedExecutable);
  if (!trustedNative && interpreter === undefined) return false;
  if (
    entry.environment === undefined ||
    entry.environment === null ||
    hasProcessEnvironmentOverrides(entry.environment)
  ) {
    return false;
  }
  if (trustedNative) {
    const program = argv[0];
    if (program === undefined) return false;
    return KILO_SERVER_BASENAMES.has(argumentBasename(program) ?? '') && argv[1] === 'serve';
  }
  if (argumentBasename(argv[0]) !== interpreter) return false;
  const script = argv[1];
  if (script === undefined || argv[2] !== 'serve') return false;
  return isTrustedKiloBinaryPath(script, trustedExecutable);
}

/**
 * True when /proc still shows the same identity (ppid, start time, exe, argv)
 * for `snapshot.pid`. Checked immediately before migrating a pid: it may have
 * exited after the sweep's /proc snapshot and been reused by an unrelated
 * process, which the cgroup.procs write would then silently capture into the
 * wrong slice. Start time and exe catch PID reuse and exec races even when
 * argv is unchanged; a process that exec()ed since the snapshot is skipped and
 * picked up on the next sweep. The residual read→write race is accepted —
 * reuse that fast would mean cycling the whole pid space in microseconds, and
 * a wrongly captured wrapper descendant is re-migrated to its correct slice by
 * the next sweep anyway.
 */
export async function pidStillMatches(procRoot: string, snapshot: ProcessEntry): Promise<boolean> {
  const fresh = await readProcessEntry(procRoot, snapshot.pid);
  return (
    fresh !== undefined &&
    fresh.ppid === snapshot.ppid &&
    (snapshot.startedAt === undefined || fresh.startedAt === snapshot.startedAt) &&
    (snapshot.exe === undefined || fresh.exe === snapshot.exe) &&
    fresh.argv.length === snapshot.argv.length &&
    fresh.argv.every((arg, index) => arg === snapshot.argv[index])
  );
}

/**
 * Classifies strict descendants of `rootPid` into tool work vs. the
 * kilo-server chain. Traversal continues through server-chain processes so
 * tools they spawn are still classified as tool work.
 */
export function classifyProcesses(
  table: Map<number, ProcessEntry>,
  rootPid: number,
  baselineIdentities?: ReadonlySet<string>,
  trustedExecutable: TrustedExecutableCheck = isTrustedExecutableFile
): { toolPids: number[]; serverPids: number[] } {
  const childrenByPpid = new Map<number, ProcessEntry[]>();
  for (const entry of table.values()) {
    const siblings = childrenByPpid.get(entry.ppid);
    if (siblings) {
      siblings.push(entry);
    } else {
      childrenByPpid.set(entry.ppid, [entry]);
    }
  }

  const toolPids: number[] = [];
  const serverPids: number[] = [];
  const baselineServer = (entry: ProcessEntry): boolean =>
    baselineIdentities !== undefined &&
    entry.startedAt !== undefined &&
    baselineIdentities.has(`${entry.pid}:${entry.startedAt}`);
  const rootEntry = table.get(rootPid);
  const rootIsNative =
    rootEntry !== undefined && isNativeKiloServerBinary(rootEntry, trustedExecutable);
  const queue: { pid: number; serverChain: boolean }[] = [
    { pid: rootPid, serverChain: !rootIsNative },
  ];
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i];
    for (const child of childrenByPpid.get(parent.pid) ?? []) {
      const server =
        parent.serverChain &&
        baselineServer(child) &&
        isKiloServerProcess(child, trustedExecutable);
      if (server) {
        serverPids.push(child.pid);
        // A native Kilo binary ends the server chain: its descendants are tools.
        queue.push({
          pid: child.pid,
          serverChain: !isNativeKiloServerBinary(child, trustedExecutable),
        });
      } else {
        toolPids.push(child.pid);
        queue.push({ pid: child.pid, serverChain: false });
      }
    }
  }
  return { toolPids, serverPids };
}

/**
 * One cgroup v2 memory slice: creation, limit, membership, OOM-event
 * tracking. Parameterized so the tool and server tiers share behavior while
 * differing in name, limit, and `oom.group`.
 */
class CgroupSlice {
  private readonly dir: string;
  private memoryMaxBytes: number | null = null;
  private cpuWeight: number | null = null;
  private eventsBaseline: MemoryEvents = { oomKill: 0, oomGroupKill: 0 };
  private eventsSeen: MemoryEvents = { oomKill: 0, oomGroupKill: 0 };
  private migratedTotal = 0;
  private lastOomAt: number | null = null;
  private lastMigrateFailureCode: string | undefined;

  constructor(
    cgroupRoot: string,
    private readonly name: string,
    private readonly oomGroup: boolean,
    private readonly oomLogTag: string,
    private readonly log: Logger
  ) {
    this.dir = join(cgroupRoot, name);
  }

  /**
   * Create (idempotent) and apply the memory limit (null = uncapped) and cpu
   * weight (null = kernel default). The weight is always written so a stale
   * value left by a previous wrapper generation in a reused container
   * self-neutralizes.
   */
  setup(memoryMaxBytes: number | null, cpuWeight: number | null): void {
    try {
      mkdirSync(this.dir);
    } catch (error) {
      // Reuse a cgroup left by a previous wrapper generation in this container.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    this.memoryMaxBytes = memoryMaxBytes;
    this.cpuWeight = cpuWeight;
    // memory.max must apply for enforce to be real; the others are best-effort.
    writeFileSync(
      join(this.dir, 'memory.max'),
      memoryMaxBytes === null ? 'max' : String(memoryMaxBytes)
    );
    this.writeBestEffort('memory.oom.group', this.oomGroup ? '1' : '0');
    this.writeBestEffort('memory.swap.max', memoryMaxBytes === null ? 'max' : '0');
    this.writeBestEffort('cpu.weight', String(cpuWeight ?? DEFAULT_CPU_WEIGHT));
    this.eventsBaseline = this.readMemoryEvents();
    this.eventsSeen = this.eventsBaseline;
  }

  /** Current cgroup members, read once per sweep so migrate() need not stat each pid. */
  async currentMembers(): Promise<Set<number>> {
    try {
      const content = await readFile(join(this.dir, 'cgroup.procs'), 'utf8');
      return new Set(
        content
          .split('\n')
          .filter(Boolean)
          .map(line => parseInt(line, 10))
      );
    } catch {
      return new Set();
    }
  }

  /** `stillCurrent` re-checks a pid against the /proc snapshot right before the write (pid reuse). */
  async migrate(
    pids: number[],
    members: Set<number>,
    stillCurrent: (pid: number) => Promise<boolean>
  ): Promise<void> {
    for (const pid of pids) {
      if (members.has(pid)) continue;
      if (!(await stillCurrent(pid))) continue;
      try {
        await appendFile(join(this.dir, 'cgroup.procs'), `${pid}\n`);
        this.migratedTotal++;
      } catch (error) {
        this.logMigrateFailure(pid, error);
      }
    }
  }

  /**
   * ESRCH is the expected race (the process exited between the /proc walk and
   * the write) and stays silent. Anything else (EACCES, EROFS, removed dir)
   * means migration — the point of this module — has stopped working and must
   * be visible; deduped by code so a persistent failure logs once rather than
   * once per pid per sweep.
   */
  private logMigrateFailure(pid: number, error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code !== undefined && code === this.lastMigrateFailureCode) return;
    this.lastMigrateFailureCode = code;
    this.log(
      `tool_cgroup_migrate_failed cgroup=${this.name} pid=${pid} error=${error instanceof Error ? error.message : String(error)}`
    );
  }

  /** Logs `oomLogTag` when a new OOM (group) kill happened since the last check. */
  checkOomEvents(): void {
    const events = this.readMemoryEvents();
    if (
      events.oomKill > this.eventsSeen.oomKill ||
      events.oomGroupKill > this.eventsSeen.oomGroupKill
    ) {
      this.lastOomAt = Date.now();
      this.log(
        `${this.oomLogTag} oomKills=${events.oomKill - this.eventsBaseline.oomKill} oomGroupKills=${events.oomGroupKill - this.eventsBaseline.oomGroupKill} memoryMaxBytes=${this.memoryMaxBytes ?? 'none'}`
      );
    }
    this.eventsSeen = events;
  }

  health(): SliceHealth {
    return {
      memoryMaxBytes: this.memoryMaxBytes,
      memoryCurrentBytes: this.readByteCount('memory.current'),
      memoryPeakBytes: this.readByteCount('memory.peak'),
      cpuWeight: this.cpuWeight,
      cpuUsageMicros: this.readCpuUsageMicros(),
      oomKills: this.eventsSeen.oomKill - this.eventsBaseline.oomKill,
      oomGroupKills: this.eventsSeen.oomGroupKill - this.eventsBaseline.oomGroupKill,
      migratedTotal: this.migratedTotal,
      lastOomAt: this.lastOomAt,
    };
  }

  private writeBestEffort(file: string, value: string): void {
    try {
      writeFileSync(join(this.dir, file), value);
    } catch (error) {
      this.log(
        `tool_cgroup_write_failed cgroup=${this.name} file=${file} error=${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private readMemoryEvents(): MemoryEvents {
    const events: MemoryEvents = { oomKill: 0, oomGroupKill: 0 };
    try {
      const content = readFileSync(join(this.dir, 'memory.events'), 'utf8');
      for (const line of content.split('\n')) {
        const [key, value] = line.split(' ');
        if (key === 'oom_kill') events.oomKill = parseInt(value, 10) || 0;
        if (key === 'oom_group_kill') events.oomGroupKill = parseInt(value, 10) || 0;
      }
    } catch {
      // memory.events missing (old kernel) — counters stay zero.
    }
    return events;
  }

  private readByteCount(file: string): number | null {
    try {
      const value = parseInt(readFileSync(join(this.dir, file), 'utf8'), 10);
      return isNaN(value) ? null : value;
    } catch {
      return null;
    }
  }

  private readCpuUsageMicros(): number | null {
    try {
      const content = readFileSync(join(this.dir, 'cpu.stat'), 'utf8');
      const match = content.match(/^usage_usec (\d+)$/m);
      return match ? parseInt(match[1], 10) : null;
    } catch {
      return null;
    }
  }
}

/**
 * Rollback hygiene (W2): a container reused across wrapper generations may
 * carry controls written by a previous generation. Best-effort neutralize
 * them so `mode=off` truly means unrestricted, without requiring the dir to
 * exist.
 */
function resetStaleControl(
  cgroupRoot: string,
  name: string,
  file: string,
  neutral: string,
  log: Logger
): void {
  const path = join(cgroupRoot, name, file);
  try {
    const current = readFileSync(path, 'utf8').trim();
    if (current !== neutral) {
      writeFileSync(path, neutral);
      log(`tool_cgroup_stale_cap_reset cgroup=${name} file=${file} previous=${current}`);
    }
  } catch {
    // Dir doesn't exist or unreadable — nothing to reset.
  }
}

type ToolBaselineState = 'pending' | 'ready' | 'failed';

export class ToolCgroupManager {
  private readonly config: ToolCgroupConfig;
  private readonly log: Logger;
  private readonly toolSlice: CgroupSlice;
  private readonly serverSlice: CgroupSlice;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private statsTimer: ReturnType<typeof setInterval> | undefined;
  private toolMemoryMaxBytes: number | null = null;
  private serverBaselineIdentities: ReadonlySet<string> | undefined;
  private baselineState: ToolBaselineState;
  private baselineUnavailableLogged = false;

  constructor(config: ToolCgroupConfig, log: Logger = logToFile) {
    this.config = config;
    this.log = log;
    const configured = config.serverBaselineIdentities;
    this.serverBaselineIdentities =
      configured !== undefined && configured.size > 0 ? new Set(configured) : undefined;
    this.baselineState = this.serverBaselineIdentities === undefined ? 'pending' : 'ready';
    this.toolSlice = new CgroupSlice(
      config.cgroupRoot,
      config.toolCgroupName,
      config.oomGroup,
      'tool_cgroup_oom_kill',
      log
    );
    // kilo-server never group-kills (§2.1): a fresh tool inherited by
    // migration lag would otherwise take the server down with it.
    this.serverSlice = new CgroupSlice(
      config.cgroupRoot,
      config.serverCgroupName,
      false,
      'tool_cgroup_server_oom_kill',
      log
    );
  }

  /** Create and configure both slices. Returns false when unavailable. */
  setup(): boolean {
    try {
      this.enableControllers();
      this.toolMemoryMaxBytes = this.computeToolCap();
      this.toolSlice.setup(this.toolMemoryMaxBytes, this.config.cpuWeight);
      this.serverSlice.setup(this.config.serverLimitBytes, this.config.serverCpuWeight);
      this.warnIfBudgetExceeded();
      this.log(
        `tool_cgroup_ready mode=${this.effectiveMode()} memoryMaxBytes=${this.toolMemoryMaxBytes ?? 'none'} serverLimitBytes=${this.config.serverLimitBytes ?? 'none'} cpuWeight=${this.config.cpuWeight ?? 'default'} serverCpuWeight=${this.config.serverCpuWeight ?? 'default'} cgroupRoot=${this.config.cgroupRoot}`
      );
      return true;
    } catch (error) {
      this.log(
        `tool_cgroup_setup_failed error=${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  }

  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep(), this.config.sweepIntervalMs);
    this.sweepTimer.unref?.();
    this.statsTimer = setInterval(() => this.logStats(), this.config.statsIntervalMs);
    this.statsTimer.unref?.();
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.sweepTimer = undefined;
    this.statsTimer = undefined;
  }

  /** Captures the live server chain rooted at `expectedServerPid` as immutable identities. */
  async captureServerBaseline(expectedServerPid: number): Promise<boolean> {
    try {
      const table = await readProcessTable(this.config.procRoot);
      const root = table.get(expectedServerPid);
      if (
        root === undefined ||
        root.ppid !== this.config.selfPid ||
        root.startedAt === undefined ||
        !isKiloServerProcess(root, this.config.trustedExecutable)
      ) {
        this.failServerBaseline();
        return false;
      }
      const identities = new Set<string>();
      let current: ProcessEntry | undefined = root;
      while (current !== undefined) {
        if (current.startedAt === undefined) {
          this.failServerBaseline();
          return false;
        }
        const currentPid: number = current.pid;
        identities.add(`${currentPid}:${current.startedAt}`);
        if (isNativeKiloServerBinary(current, this.config.trustedExecutable)) break;
        const children: ProcessEntry[] = [...table.values()].filter(
          entry =>
            entry.ppid === currentPid &&
            isKiloServerProcess(entry, this.config.trustedExecutable)
        );
        if (children.length > 1) {
          this.failServerBaseline();
          return false;
        }
        current = children[0];
      }
      return this.updateServerBaselineIdentities(identities);
    } catch {
      this.failServerBaseline();
      return false;
    }
  }

  /** Replaces the captured server baseline; empty identity sets are rejected. */
  updateServerBaselineIdentities(identities: Iterable<string>): boolean {
    const next = new Set(identities);
    if (next.size === 0) {
      this.failServerBaseline();
      return false;
    }
    this.serverBaselineIdentities = next;
    this.baselineState = 'ready';
    this.baselineUnavailableLogged = false;
    return true;
  }

  private failServerBaseline(): void {
    this.serverBaselineIdentities = undefined;
    this.baselineState = 'failed';
  }

  private logBaselineUnavailable(): void {
    if (this.baselineUnavailableLogged) return;
    this.baselineUnavailableLogged = true;
    this.log(
      'tool_cgroup_baseline_unavailable — deferring migration until identities are captured'
    );
  }

  /** One sweep tick: classify + migrate pids into their slice, then check OOM events. */
  async sweep(): Promise<void> {
    try {
      const baselineIdentities = this.serverBaselineIdentities;
      if (
        this.baselineState !== 'ready' ||
        baselineIdentities === undefined ||
        baselineIdentities.size === 0
      ) {
        this.logBaselineUnavailable();
        return;
      }
      const table = await readProcessTable(this.config.procRoot);
      const baselineLive = [...baselineIdentities].some(identity => {
        const separator = identity.indexOf(':');
        if (separator <= 0) return false;
        const pid = Number(identity.slice(0, separator));
        const startedAt = identity.slice(separator + 1);
        return Number.isSafeInteger(pid) && table.get(pid)?.startedAt === startedAt;
      });
      if (!baselineLive) {
        this.logBaselineUnavailable();
        return;
      }
      const { toolPids, serverPids } = classifyProcesses(
        table,
        this.config.selfPid,
        baselineIdentities,
        this.config.trustedExecutable
      );
      const [toolMembers, serverMembers] = await Promise.all([
        this.toolSlice.currentMembers(),
        this.serverSlice.currentMembers(),
      ]);
      const stillCurrent = (pid: number) => {
        const snapshot = table.get(pid);
        return snapshot ? pidStillMatches(this.config.procRoot, snapshot) : Promise.resolve(false);
      };
      await Promise.all([
        this.toolSlice.migrate(toolPids, toolMembers, stillCurrent),
        this.serverSlice.migrate(serverPids, serverMembers, stillCurrent),
      ]);
      this.toolSlice.checkOomEvents();
      this.serverSlice.checkOomEvents();
    } catch (error) {
      this.log(
        `tool_cgroup_sweep_failed error=${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  health(): ToolCgroupHealth {
    const tool = this.toolSlice.health();
    const server = this.serverSlice.health();
    return {
      mode: this.effectiveMode(),
      ...tool,
      server: {
        memoryMaxBytes: server.memoryMaxBytes,
        memoryCurrentBytes: server.memoryCurrentBytes,
        memoryPeakBytes: server.memoryPeakBytes,
        cpuWeight: server.cpuWeight,
        cpuUsageMicros: server.cpuUsageMicros,
        oomKills: server.oomKills,
        migratedTotal: server.migratedTotal,
      },
    };
  }

  private logStats(): void {
    const tool = this.toolSlice.health();
    const server = this.serverSlice.health();
    this.log(
      `tool_cgroup_stats toolsCurrent=${tool.memoryCurrentBytes ?? 'unknown'} toolsPeak=${tool.memoryPeakBytes ?? 'unknown'} toolsCpuUsageMicros=${tool.cpuUsageMicros ?? 'unknown'} serverCurrent=${server.memoryCurrentBytes ?? 'unknown'} serverPeak=${server.memoryPeakBytes ?? 'unknown'} serverCpuUsageMicros=${server.cpuUsageMicros ?? 'unknown'}`
    );
  }

  private effectiveMode(): ToolCgroupMode {
    if (this.config.mode === 'enforce' && this.toolMemoryMaxBytes === null) return 'observe';
    return this.config.mode;
  }

  private computeToolCap(): number | null {
    if (this.config.mode !== 'enforce') return null;
    const memTotal = readMemTotalBytes(this.config.procRoot);
    const cap = memTotal === undefined ? undefined : memTotal - this.config.reserveBytes;
    if (cap === undefined || cap < MIN_CAP_BYTES) {
      this.log(
        `tool_cgroup_cap_unavailable memTotalBytes=${memTotal ?? 'unknown'} reserveBytes=${this.config.reserveBytes} — falling back to observe`
      );
      return null;
    }
    return cap;
  }

  /** §2.2 — caps must sum under MemTotal or a thrash corner survives both caps. */
  private warnIfBudgetExceeded(): void {
    const serverLimit = this.config.serverLimitBytes;
    if (serverLimit === null) return;
    if (serverLimit + SERVER_BUDGET_HEADROOM_BYTES > this.config.reserveBytes) {
      this.log(
        `tool_cgroup_budget_warning serverLimitBytes=${serverLimit} headroomBytes=${SERVER_BUDGET_HEADROOM_BYTES} reserveBytes=${this.config.reserveBytes} — server cap plus headroom exceeds the tool reserve`
      );
    }
  }

  private enableControllers(): void {
    const controlPath = join(this.config.cgroupRoot, 'cgroup.subtree_control');
    try {
      // Token match — a substring check would mistake `cpuset` for `cpu`.
      const enabled = new Set(readFileSync(controlPath, 'utf8').trim().split(/\s+/));
      const missing = ['memory', 'cpu'].filter(controller => !enabled.has(controller));
      if (missing.length > 0) {
        writeFileSync(controlPath, missing.map(controller => `+${controller}`).join(' '));
      }
    } catch {
      // Leave it to the slice setup to fail if the controller is truly absent.
    }
  }
}

/**
 * Parse tuning config from env, configure both slices, and start the sweeper.
 * Returns null when unavailable (e.g. read-only cgroup fs).
 *
 * When mode is `off`, best-effort neutralizes any stale cap left by a
 * previous wrapper generation in a reused container (W2) before returning.
 */
export function startToolCgroup(
  env: Record<string, string | undefined>,
  log: Logger = logToFile,
  overrides?: Partial<ToolCgroupConfig>
): ToolCgroupManager | null {
  const config = { ...parseToolCgroupConfig(env, log), ...overrides };
  if (config.mode === 'off') {
    for (const name of [config.toolCgroupName, config.serverCgroupName]) {
      resetStaleControl(config.cgroupRoot, name, 'memory.max', 'max', log);
      resetStaleControl(config.cgroupRoot, name, 'cpu.weight', String(DEFAULT_CPU_WEIGHT), log);
    }
    return null;
  }
  const manager = new ToolCgroupManager(config, log);
  if (!manager.setup()) return null;
  manager.start();
  return manager;
}
