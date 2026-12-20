import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  ControlDiagnosticFields,
  ControlDiagnosticReporter,
} from '../../../src/shared/control-diagnostics.js';
import { isKiloServerProcess, readMemTotalBytes } from '../tool-cgroup.js';

export const CONTROL_WORKLOAD_CGROUP_ENV = 'CONTROL_WORKLOAD_CGROUP';
export const CONTROL_WORKLOAD_RESERVE_MB_ENV = 'CONTROL_WORKLOAD_RESERVE_MB';
export const CONTROL_WORKLOAD_LIMIT_MB_ENV = 'CONTROL_WORKLOAD_LIMIT_MB';

export const DEFAULT_CONTROL_RESERVE_BYTES = 1024 * 1024 * 1024;
/**
 * Part of the aggregate that tools can never take, so a tool at its cap is reclaimed and
 * OOM-killed inside the tools group while Kilo keeps this much room under the shared parent.
 */
export const KILO_SERVER_HEADROOM_BYTES = 1536 * 1024 * 1024;
/** Kilo's `memory.min`: reclaim at the shared cap takes tools and page cache before this. */
export const KILO_SERVER_MIN_BYTES = 1024 * 1024 * 1024;
export const MIN_WORKLOAD_CAP_BYTES = 1024 * 1024 * 1024;
export const WORKLOAD_CPU_WEIGHT = 50;
export const WORKLOAD_SWEEP_INTERVAL_MS = 1000;
/**
 * Stats are observation only, so they sample far slower than the containment
 * sweep. The sweep still runs every second to migrate new processes; emitting
 * its monotonic cpu/io/memory counters at that rate floods the diagnostic stream.
 */
export const WORKLOAD_STATS_INTERVAL_MS = 30_000;
/**
 * Bounds the immediate triggers (throttle/memory-event increases, first
 * pressure crossing). Those counters are monotonic and can increase on
 * consecutive one-second sweeps, so without a cooldown a scope parked at its
 * limit would emit on almost every sweep.
 */
export const WORKLOAD_STATS_EVENT_COOLDOWN_MS = 10_000;
export const WORKLOAD_MEMORY_PRESSURE_FRACTION = 0.9;
/**
 * Pressure latches at `WORKLOAD_MEMORY_PRESSURE_FRACTION` and only releases
 * below this fraction, so `memory.current` oscillating around the threshold
 * cannot re-arm the trigger every sweep.
 */
export const WORKLOAD_MEMORY_PRESSURE_RELEASE_FRACTION = 0.8;
export const WORKLOAD_PARENT_NAME = 'kilo-workloads';
export const WORKLOAD_SERVER_NAME = 'server';
export const WORKLOAD_TOOLS_NAME = 'tools';
export const WORKLOAD_RUNTIME_NAME = 'kilo-runtime';
export const WORKLOAD_DEFAULT_CPU_WEIGHT = 100;
export const CGROUP_FS_MAGIC = 0x63677270;

const MAX_EVACUATION_PASSES = 3;

export type WorkloadFailure =
  | 'flag_off'
  | 'no_finite_limit'
  | 'below_minimum'
  | 'not_delegated'
  | 'occupied'
  | 'controller_unavailable'
  | 'readback_mismatch'
  | 'write_failed'
  | 'oom_score_write_failed'
  | 'unavailable'
  | 'pid_changed'
  | 'membership_unconfirmed';

export type WorkloadPhase =
  | 'probe'
  | 'applied'
  | 'protection'
  | 'migration'
  | 'oom'
  | 'stats'
  | 'rollback'
  | 'failed';

export type WorkloadLimitSource = 'cgroup' | 'explicit' | 'meminfo';

export type WorkloadPlacement = {
  parentFd: number;
  parentDev: number;
  parentIno: number;
  parentReference: string;
  parentDirectory: string;
  aggregateMaxBytes: number;
  toolsMaxBytes: number;
  appliedReadbackBytes: number;
  containerLimitBytes: number;
  limitSource: WorkloadLimitSource;
  cpuWeight: number;
  cpuController: boolean;
  sweepIntervalMs: number;
  report?: ControlDiagnosticReporter;
  /** A writer could have run outside this group. Capture stays disabled for this wrapper. */
  writerContainmentLost?: true;
};

export type ControlWorkload = {
  enabled: boolean;
  placement?: WorkloadPlacement;
  failure?: WorkloadFailure;
};

export type WorkloadProcessEntry = {
  pid: number;
  ppid: number;
  argv: string[];
  exe?: string;
};

export type WorkloadStats = {
  currentBytes?: number;
  peakBytes?: number;
  anonBytes?: number;
  /** Page cache including `shmemBytes`; only the non-shmem part is reclaimable without swap. */
  fileBytes?: number;
  shmemBytes?: number;
  memoryMaxEvents?: number;
  memoryOomEvents?: number;
  oomKills: number;
  oomGroupKills: number;
  /** Whether the kernel exposes cgroup v2 `memory.pressure` (PSI). */
  pressureAvailable: boolean;
  pressureSomeTotal?: number;
  pressureFullTotal?: number;
  cpuUsageUsec?: number;
  cpuThrottledUsec?: number;
  cpuThrottleCount?: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
};

/**
 * The last observed workload state for one scope. Unlike an emitted stats
 * record it is updated on every sweep, so a restart decision made between
 * samples still sees the current attribution.
 */
export type WorkloadSnapshot = {
  scopeId?: string;
  aggregateMaxBytes: number;
  toolsMaxBytes: number;
  containerLimitBytes: number;
  currentBytes?: number;
  peakBytes?: number;
  anonBytes?: number;
  fileBytes?: number;
  shmemBytes?: number;
  toolCurrentBytes?: number;
  toolPeakBytes?: number;
  serverCurrentBytes?: number;
  serverPeakBytes?: number;
  pressureAvailable: boolean;
  memoryMaxEvents?: number;
  memoryOomEvents?: number;
  oomKills: number;
  oomGroupKills: number;
  toolOomKills: number;
  serverOomKills: number;
};

export type WorkloadStatsEmissionState = {
  lastEmittedAtMs: number;
  lastThrottleCount?: number;
  lastMemoryMaxEvents?: number;
  lastMemoryOomEvents?: number;
  highPressure: boolean;
};

export type WorkloadStatsEmissionReason =
  | 'interval'
  | 'throttle_increase'
  | 'memory_events'
  | 'memory_pressure'
  | 'none';

export type WorkloadStatsEmissionDecision = {
  emit: boolean;
  reason: WorkloadStatsEmissionReason;
  state: WorkloadStatsEmissionState;
};

/**
 * Periodic stats are capped to `WORKLOAD_STATS_INTERVAL_MS`, but an actionable
 * change (a new throttle or memory-event counter, or the first crossing into
 * high memory pressure) emits sooner so the signal is not delayed to the next
 * sample. Immediate emissions share `WORKLOAD_STATS_EVENT_COOLDOWN_MS` because
 * the underlying counters are monotonic and would otherwise fire on every
 * one-second sweep. Emission baselines advance only when a record is emitted,
 * so an increase observed between samples still surfaces on the next decision.
 */
export function decideWorkloadStatsEmission(input: {
  nowMs: number;
  stats: WorkloadStats;
  limitBytes?: number;
  state: WorkloadStatsEmissionState;
}): WorkloadStatsEmissionDecision {
  const { nowMs, stats, limitBytes, state } = input;
  const current = stats.currentBytes;
  const abovePressure =
    limitBytes !== undefined &&
    current !== undefined &&
    current >= limitBytes * WORKLOAD_MEMORY_PRESSURE_FRACTION;
  const highPressure =
    abovePressure ||
    (state.highPressure &&
      limitBytes !== undefined &&
      current !== undefined &&
      current >= limitBytes * WORKLOAD_MEMORY_PRESSURE_RELEASE_FRACTION);
  const throttleIncreased =
    stats.cpuThrottleCount !== undefined &&
    state.lastThrottleCount !== undefined &&
    stats.cpuThrottleCount > state.lastThrottleCount;
  const memoryEventsIncreased =
    (stats.memoryMaxEvents !== undefined &&
      state.lastMemoryMaxEvents !== undefined &&
      stats.memoryMaxEvents > state.lastMemoryMaxEvents) ||
    (stats.memoryOomEvents !== undefined &&
      state.lastMemoryOomEvents !== undefined &&
      stats.memoryOomEvents > state.lastMemoryOomEvents);
  const sinceEmittedMs = nowMs - state.lastEmittedAtMs;
  const reason: WorkloadStatsEmissionReason =
    sinceEmittedMs >= WORKLOAD_STATS_INTERVAL_MS
      ? 'interval'
      : sinceEmittedMs < WORKLOAD_STATS_EVENT_COOLDOWN_MS
        ? 'none'
        : throttleIncreased
          ? 'throttle_increase'
          : memoryEventsIncreased
            ? 'memory_events'
            : abovePressure && !state.highPressure
              ? 'memory_pressure'
              : 'none';
  if (reason === 'none') {
    return { emit: false, reason, state: { ...state, highPressure } };
  }
  return {
    emit: true,
    reason,
    state: {
      lastEmittedAtMs: nowMs,
      lastThrottleCount: stats.cpuThrottleCount,
      lastMemoryMaxEvents: stats.memoryMaxEvents,
      lastMemoryOomEvents: stats.memoryOomEvents,
      highPressure,
    },
  };
}

export class WorkloadUnavailableError extends Error {
  constructor(readonly failure: WorkloadFailure) {
    super(`Control workload unavailable: ${failure}`);
    this.name = 'WorkloadUnavailableError';
  }
}

type WorkloadEmission = ControlDiagnosticFields & {
  phase: 'started' | 'completed' | 'failed';
  workloadPhase: WorkloadPhase;
  workloadFailure?: WorkloadFailure;
};

export type WorkloadReporter = {
  emit(scopeId: string | undefined, fields: WorkloadEmission): void;
};

export type ControlWorkloadOptions = {
  env: Record<string, string | undefined>;
  report?: ControlDiagnosticReporter;
  cgroupRoot?: string;
  selfCgroupFile?: string;
  procRoot?: string;
  isCgroupMount?: (root: string) => boolean;
  handlePath?: (descriptor: number, directory: string) => string;
  platform?: NodeJS.Platform;
};

type ProbeResult =
  | { ok: true; placement: WorkloadPlacement }
  | { ok: false; failure: WorkloadFailure };

export function createWorkloadReporter(report?: ControlDiagnosticReporter): WorkloadReporter {
  const last = new Map<string, string>();
  return {
    emit(scopeId, fields) {
      if (!report) return;
      const key = JSON.stringify(fields);
      const bucket = scopeId ?? 'global';
      if (last.get(bucket) === key) return;
      last.set(bucket, key);
      try {
        report('control.workload', scopeId ? { ...fields, scopeId } : { ...fields });
      } catch {
        return;
      }
    },
  };
}

function parsePositiveMb(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function computeWorkloadBudget(input: {
  limits: (number | undefined)[];
  explicitLimitBytes?: number;
  memTotalBytes?: number;
  reserveBytes: number;
}):
  | {
      ok: true;
      containerLimitBytes: number;
      aggregateMaxBytes: number;
      toolsMaxBytes: number;
      source: WorkloadLimitSource;
    }
  | { ok: false; failure: WorkloadFailure } {
  const finite = input.limits.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
  );
  let limit: number;
  let source: WorkloadLimitSource;
  if (finite.length > 0) {
    limit = Math.min(...finite);
    source = 'cgroup';
    if (input.explicitLimitBytes !== undefined && input.explicitLimitBytes < limit) {
      limit = input.explicitLimitBytes;
      source = 'explicit';
    }
  } else if (input.explicitLimitBytes !== undefined) {
    limit = input.explicitLimitBytes;
    source = 'explicit';
  } else if (
    typeof input.memTotalBytes === 'number' &&
    Number.isFinite(input.memTotalBytes) &&
    input.memTotalBytes > 0
  ) {
    limit = input.memTotalBytes;
    source = 'meminfo';
  } else {
    return { ok: false, failure: 'no_finite_limit' };
  }
  const aggregateMaxBytes = limit - input.reserveBytes;
  const toolsMaxBytes = aggregateMaxBytes - KILO_SERVER_HEADROOM_BYTES;
  if (toolsMaxBytes < MIN_WORKLOAD_CAP_BYTES) {
    return { ok: false, failure: 'below_minimum' };
  }
  return { ok: true, containerLimitBytes: limit, aggregateMaxBytes, toolsMaxBytes, source };
}

export function classifyWorkloadMembers(
  members: Iterable<number>,
  table: Map<number, WorkloadProcessEntry>,
  rootPid: number
): { serverPids: number[]; toolPids: number[] } {
  const memberSet = new Set(members);
  const serverPids: number[] = [];
  const toolPids: number[] = [];
  const root = table.get(rootPid);
  if (root && isKiloServerProcess(root.argv, root.exe)) {
    // The root is already a kernel-verified Kilo server: every descendant is
    // workload, so a tool cannot promote itself into the uncapped server slice.
    for (const pid of memberSet) {
      if (pid !== rootPid) toolPids.push(pid);
    }
    return { serverPids, toolPids };
  }

  // When the root is a shim, only its direct children can be the native
  // server. Descendants of tools or of the native server never qualify.
  const classified = new Set<number>([rootPid]);
  for (const entry of table.values()) {
    if (!memberSet.has(entry.pid) || classified.has(entry.pid)) continue;
    classified.add(entry.pid);
    if (entry.ppid === rootPid && isKiloServerProcess(entry.argv, entry.exe)) {
      serverPids.push(entry.pid);
    } else {
      toolPids.push(entry.pid);
    }
  }
  for (const pid of memberSet) {
    if (classified.has(pid)) continue;
    toolPids.push(pid);
  }
  return { serverPids, toolPids };
}

export function parsePressureTotal(
  text: string | undefined,
  kind: 'some' | 'full'
): number | undefined {
  if (text === undefined) return undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${kind} `)) continue;
    const match = /(?:^|\s)total=(\d+)(?:\s|$)/.exec(line);
    if (!match) return undefined;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

export type WorkloadStatsFile =
  | 'memory.current'
  | 'memory.peak'
  | 'memory.pressure'
  | 'memory.events'
  | 'memory.stat'
  | 'cpu.stat'
  | 'io.stat';

export type WorkloadStatsReadOptions = {
  files?: readonly WorkloadStatsFile[];
  base?: WorkloadStats;
};

export type WorkloadStatsAsyncReadOptions = WorkloadStatsReadOptions & {
  signal?: AbortSignal;
};

export type ManagedWorkloadStats = {
  parent: WorkloadStats;
  tools: WorkloadStats;
  server: WorkloadStats;
};

const ALL_WORKLOAD_STATS_FILES: readonly WorkloadStatsFile[] = [
  'memory.current',
  'memory.peak',
  'memory.pressure',
  'memory.events',
  'memory.stat',
  'cpu.stat',
  'io.stat',
];

const MANAGED_SWEEP_PARENT_FILES: readonly WorkloadStatsFile[] = [
  'memory.current',
  'memory.peak',
  'memory.pressure',
  'memory.events',
  'memory.stat',
  'cpu.stat',
];

const MANAGED_SWEEP_CHILD_FILES: readonly WorkloadStatsFile[] = [
  'memory.current',
  'memory.peak',
  'memory.events',
];

function emptyWorkloadStats(base?: WorkloadStats): WorkloadStats {
  return base ? { ...base } : { oomKills: 0, oomGroupKills: 0, pressureAvailable: false };
}

function keyIs(text: string, start: number, end: number, key: string): boolean {
  if (end - start !== key.length) return false;
  for (let index = 0; index < key.length; index++) {
    if (text.charCodeAt(start + index) !== key.charCodeAt(index)) return false;
  }
  return true;
}

function parseNonNegativeInt(text: string, start: number, end: number): number | undefined {
  if (start >= end) return undefined;
  let value = 0;
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index);
    if (code < 48 || code > 57) return undefined;
    value = value * 10 + (code - 48);
    if (!Number.isSafeInteger(value)) return undefined;
  }
  return value;
}

function parseTrimmedNonNegativeInt(text: string): number | undefined {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 32) start++;
  while (end > start && text.charCodeAt(end - 1) <= 32) end--;
  return parseNonNegativeInt(text, start, end);
}

function forEachKeyValue(
  text: string,
  visit: (keyStart: number, keyEnd: number, valueStart: number, valueEnd: number) => void
): void {
  const length = text.length;
  let pos = 0;
  while (pos < length) {
    while (pos < length && text.charCodeAt(pos) <= 32) pos++;
    if (pos >= length) break;
    const keyStart = pos;
    while (pos < length && text.charCodeAt(pos) > 32) pos++;
    const keyEnd = pos;
    while (pos < length && (text.charCodeAt(pos) === 32 || text.charCodeAt(pos) === 9)) pos++;
    const valueStart = pos;
    while (pos < length && text.charCodeAt(pos) > 32) pos++;
    const valueEnd = pos;
    if (valueEnd > valueStart) visit(keyStart, keyEnd, valueStart, valueEnd);
  }
}

function applyMemoryStat(stats: WorkloadStats, text: string): void {
  forEachKeyValue(text, (keyStart, keyEnd, valueStart, valueEnd) => {
    const key = keyIs(text, keyStart, keyEnd, 'anon')
      ? 'anon'
      : keyIs(text, keyStart, keyEnd, 'file')
        ? 'file'
        : keyIs(text, keyStart, keyEnd, 'shmem')
          ? 'shmem'
          : undefined;
    if (key === undefined) return;
    const parsed = parseNonNegativeInt(text, valueStart, valueEnd);
    if (parsed === undefined) return;
    if (key === 'anon') stats.anonBytes = parsed;
    else if (key === 'file') stats.fileBytes = parsed;
    else stats.shmemBytes = parsed;
  });
}

function applyMemoryEvents(stats: WorkloadStats, text: string): void {
  let oomKills = 0;
  let oomGroupKills = 0;
  forEachKeyValue(text, (keyStart, keyEnd, valueStart, valueEnd) => {
    const key = keyIs(text, keyStart, keyEnd, 'oom_kill')
      ? 'oom_kill'
      : keyIs(text, keyStart, keyEnd, 'oom_group_kill')
        ? 'oom_group_kill'
        : keyIs(text, keyStart, keyEnd, 'max')
          ? 'max'
          : keyIs(text, keyStart, keyEnd, 'oom')
            ? 'oom'
            : undefined;
    if (key === undefined) return;
    const parsed = parseNonNegativeInt(text, valueStart, valueEnd);
    if (parsed === undefined) return;
    if (key === 'oom_kill') oomKills = parsed;
    else if (key === 'oom_group_kill') oomGroupKills = parsed;
    else if (key === 'max') stats.memoryMaxEvents = parsed;
    else stats.memoryOomEvents = parsed;
  });
  stats.oomKills = oomKills;
  stats.oomGroupKills = oomGroupKills;
}

function applyCpuStat(stats: WorkloadStats, text: string): void {
  forEachKeyValue(text, (keyStart, keyEnd, valueStart, valueEnd) => {
    const key = keyIs(text, keyStart, keyEnd, 'usage_usec')
      ? 'usage_usec'
      : keyIs(text, keyStart, keyEnd, 'throttled_usec')
        ? 'throttled_usec'
        : keyIs(text, keyStart, keyEnd, 'nr_throttled')
          ? 'nr_throttled'
          : undefined;
    if (key === undefined) return;
    const parsed = parseNonNegativeInt(text, valueStart, valueEnd);
    if (parsed === undefined) return;
    if (key === 'usage_usec') stats.cpuUsageUsec = parsed;
    else if (key === 'throttled_usec') stats.cpuThrottledUsec = parsed;
    else stats.cpuThrottleCount = parsed;
  });
}

function applyIoStat(stats: WorkloadStats, text: string): void {
  let readBytes = 0;
  let writeBytes = 0;
  const length = text.length;
  let pos = 0;
  while (pos < length) {
    while (pos < length && text.charCodeAt(pos) <= 32) pos++;
    if (pos >= length) break;
    const tokenStart = pos;
    while (pos < length && text.charCodeAt(pos) > 32) pos++;
    const tokenEnd = pos;
    let equals = -1;
    for (let index = tokenStart; index < tokenEnd; index++) {
      if (text.charCodeAt(index) === 61) {
        equals = index;
        break;
      }
    }
    if (equals === -1) continue;
    const parsed = parseNonNegativeInt(text, equals + 1, tokenEnd);
    if (parsed === undefined) continue;
    if (keyIs(text, tokenStart, equals, 'rbytes')) readBytes += parsed;
    else if (keyIs(text, tokenStart, equals, 'wbytes')) writeBytes += parsed;
  }
  if (Number.isSafeInteger(readBytes)) stats.ioReadBytes = readBytes;
  if (Number.isSafeInteger(writeBytes)) stats.ioWriteBytes = writeBytes;
}

function clearWorkloadStatsFile(stats: WorkloadStats, file: WorkloadStatsFile): void {
  switch (file) {
    case 'memory.current':
      delete stats.currentBytes;
      break;
    case 'memory.peak':
      delete stats.peakBytes;
      break;
    case 'memory.pressure':
      stats.pressureAvailable = false;
      delete stats.pressureSomeTotal;
      delete stats.pressureFullTotal;
      break;
    case 'memory.events':
      stats.oomKills = 0;
      stats.oomGroupKills = 0;
      delete stats.memoryMaxEvents;
      delete stats.memoryOomEvents;
      break;
    case 'memory.stat':
      delete stats.anonBytes;
      delete stats.fileBytes;
      delete stats.shmemBytes;
      break;
    case 'cpu.stat':
      delete stats.cpuUsageUsec;
      delete stats.cpuThrottleCount;
      delete stats.cpuThrottledUsec;
      break;
    case 'io.stat':
      delete stats.ioReadBytes;
      delete stats.ioWriteBytes;
      break;
  }
}

function applyWorkloadStatsText(stats: WorkloadStats, file: WorkloadStatsFile, text: string): void {
  clearWorkloadStatsFile(stats, file);
  switch (file) {
    case 'memory.current': {
      const parsed = parseTrimmedNonNegativeInt(text);
      if (parsed !== undefined) stats.currentBytes = parsed;
      break;
    }
    case 'memory.peak': {
      const parsed = parseTrimmedNonNegativeInt(text);
      if (parsed !== undefined) stats.peakBytes = parsed;
      break;
    }
    case 'memory.pressure': {
      stats.pressureAvailable = true;
      const some = parsePressureTotal(text, 'some');
      const full = parsePressureTotal(text, 'full');
      if (some !== undefined) stats.pressureSomeTotal = some;
      if (full !== undefined) stats.pressureFullTotal = full;
      break;
    }
    case 'memory.events':
      applyMemoryEvents(stats, text);
      break;
    case 'memory.stat':
      applyMemoryStat(stats, text);
      break;
    case 'cpu.stat':
      applyCpuStat(stats, text);
      break;
    case 'io.stat':
      applyIoStat(stats, text);
      break;
  }
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR' || candidate.code === 20;
}

export function readWorkloadStats(
  reference: string,
  options?: WorkloadStatsReadOptions
): WorkloadStats {
  const stats = emptyWorkloadStats(options?.base);
  const files = options?.files ?? ALL_WORKLOAD_STATS_FILES;
  for (const file of files) {
    const read = readControl(path.join(reference, file));
    if (read.ok) applyWorkloadStatsText(stats, file, read.text);
    else clearWorkloadStatsFile(stats, file);
  }
  return stats;
}

export async function readWorkloadStatsAsync(
  reference: string,
  options?: WorkloadStatsAsyncReadOptions
): Promise<WorkloadStats> {
  const signal = options?.signal;
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
  const stats = emptyWorkloadStats(options?.base);
  const files = options?.files ?? ALL_WORKLOAD_STATS_FILES;
  const reads = await Promise.all(
    files.map(async file => {
      try {
        const text = await readFile(path.join(reference, file), { encoding: 'utf8', signal });
        return { file, ok: true as const, text };
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (isAbortError(error)) throw error;
        return { file, ok: false as const };
      }
    })
  );
  for (const read of reads) {
    if (read.ok) applyWorkloadStatsText(stats, read.file, read.text);
    else clearWorkloadStatsFile(stats, read.file);
  }
  return stats;
}

export async function readManagedSweepStats(input: {
  parentReference: string;
  toolsReference: string;
  serverReference: string;
  signal?: AbortSignal;
}): Promise<ManagedWorkloadStats> {
  const [parent, tools, server] = await Promise.all([
    readWorkloadStatsAsync(input.parentReference, {
      files: MANAGED_SWEEP_PARENT_FILES,
      signal: input.signal,
    }),
    readWorkloadStatsAsync(input.toolsReference, {
      files: MANAGED_SWEEP_CHILD_FILES,
      signal: input.signal,
    }),
    readWorkloadStatsAsync(input.serverReference, {
      files: MANAGED_SWEEP_CHILD_FILES,
      signal: input.signal,
    }),
  ]);
  return { parent, tools, server };
}

export async function completeManagedEmissionStats(input: {
  parentReference: string;
  toolsReference: string;
  serverReference: string;
  stats: ManagedWorkloadStats;
  signal?: AbortSignal;
}): Promise<ManagedWorkloadStats> {
  const [parent, tools, server] = await Promise.all([
    readWorkloadStatsAsync(input.parentReference, {
      files: ['io.stat'],
      base: input.stats.parent,
      signal: input.signal,
    }),
    readWorkloadStatsAsync(input.toolsReference, {
      files: ['memory.stat', 'cpu.stat', 'io.stat'],
      base: input.stats.tools,
      signal: input.signal,
    }),
    readWorkloadStatsAsync(input.serverReference, {
      files: ['memory.stat', 'cpu.stat'],
      base: input.stats.server,
      signal: input.signal,
    }),
  ]);
  return { parent, tools, server };
}

/**
 * Commits a skipped decision immediately, but advances the emission state for
 * an emitting decision only after its async completion succeeds, so a failed
 * completion retries the same trigger on the next sweep instead of dropping it.
 */
export async function runWorkloadStatsEmission<T>(input: {
  decision: WorkloadStatsEmissionDecision;
  commit: (state: WorkloadStatsEmissionState) => void;
  complete: () => Promise<T>;
  deliver: (completed: T) => void;
}): Promise<void> {
  if (!input.decision.emit) {
    input.commit(input.decision.state);
    return;
  }
  const completed = await input.complete();
  input.commit(input.decision.state);
  input.deliver(completed);
}

export function readWorkloadMembership(selfCgroupFile: string): string | undefined {
  const read = readControl(selfCgroupFile);
  if (!read.ok) return undefined;
  const line = read.text.split('\n').find(candidate => candidate.startsWith('0::'));
  const membership = line?.slice(3);
  if (
    !membership ||
    !path.posix.isAbsolute(membership) ||
    path.posix.normalize(membership) !== membership
  ) {
    return undefined;
  }
  return membership;
}

export function workloadAncestors(membership: string): string[] {
  const ancestors: string[] = [];
  let current = path.posix.dirname(membership);
  while (current !== membership) {
    ancestors.push(current);
    const next = path.posix.dirname(current);
    if (next === current) break;
    current = next;
  }
  return ancestors;
}

type ControlRead = { ok: true; text: string } | { ok: false; missing: boolean };

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function readControl(pathname: string): ControlRead {
  try {
    return { ok: true, text: readFileSync(pathname, 'utf8') };
  } catch (error) {
    return { ok: false, missing: isEnoent(error) };
  }
}

function writeControlOptional(pathname: string, value: string): void {
  try {
    writeFileSync(pathname, value);
  } catch {
    return;
  }
}

type TokenSetRead = { ok: true; tokens: Set<string> } | { ok: false; missing: boolean };

function readTokenSet(pathname: string): TokenSetRead {
  const read = readControl(pathname);
  if (!read.ok) return { ok: false, missing: read.missing };
  return {
    ok: true,
    tokens: new Set(
      read.text
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(token => token.replace(/^[+-]/, ''))
    ),
  };
}

type MemoryMaxRead =
  | { kind: 'limit'; bytes: number }
  | { kind: 'unbounded' }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

function readMemoryMax(pathname: string): MemoryMaxRead {
  const read = readControl(pathname);
  if (!read.ok) return read.missing ? { kind: 'missing' } : { kind: 'unreadable' };
  const trimmed = read.text.trim();
  if (trimmed === 'max') return { kind: 'unbounded' };
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { kind: 'limit', bytes: parsed }
    : { kind: 'unreadable' };
}

function parsePopulation(pathname: string): number | undefined {
  const read = readControl(pathname);
  if (!read.ok) return undefined;
  const entries = read.text.split('\n').filter(line => line.startsWith('populated '));
  if (entries.length !== 1 || !/^populated [01]$/.test(entries[0])) return undefined;
  return Number(entries[0].slice('populated '.length));
}

function isErofs(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EROFS';
}

function remountCgroupWritable(target: string): void {
  spawnSync('mount', ['-o', 'remount,rw', target], { stdio: 'ignore' });
}

function defaultIsCgroupMount(root: string): boolean {
  try {
    return statfsSync(root).type === CGROUP_FS_MAGIC;
  } catch {
    return false;
  }
}

function defaultHandlePath(descriptor: number): string {
  return `/proc/self/fd/${descriptor}`;
}

type AncestorLookup =
  | { ok: true; relative: string; directory: string }
  | { ok: false; failure: 'not_delegated' | 'unavailable' };

/**
 * Cgroups this wrapper may create or reset workload directories in. A delegated runtime
 * subgroup may use its enclosing owner, but an ordinary membership never climbs into an
 * arbitrary ancestor (for example `/system.slice` from `kilo-sandbox.service`).
 */
function workloadParentCandidates(membership: string): string[] {
  const parent = path.posix.dirname(membership);
  if (path.posix.basename(membership) === WORKLOAD_RUNTIME_NAME && parent !== membership) {
    return [membership, parent];
  }
  return [membership];
}

function candidateDirectory(cgroupRoot: string, relative: string): string {
  return relative === '/' ? cgroupRoot : path.join(cgroupRoot, relative);
}

function scanDelegatingCgroup(cgroupRoot: string, candidates: string[]): AncestorLookup {
  for (const relative of candidates) {
    const directory = candidateDirectory(cgroupRoot, relative);
    const control = readTokenSet(path.join(directory, 'cgroup.subtree_control'));
    if (!control.ok) {
      if (control.missing) continue;
      return { ok: false, failure: 'unavailable' };
    }
    if (control.tokens.has('memory')) return { ok: true, relative, directory };
  }
  return { ok: false, failure: 'not_delegated' };
}

function enableSubtreeControllers(directory: string): void {
  const controlPath = path.join(directory, 'cgroup.subtree_control');
  try {
    const enabled = new Set(readFileSync(controlPath, 'utf8').trim().split(/\s+/).filter(Boolean));
    const missing = ['memory', 'cpu'].filter(controller => !enabled.has(controller));
    if (missing.length === 0) return;
    try {
      writeFileSync(controlPath, missing.map(controller => `+${controller}`).join(' '));
    } catch {
      if (!missing.includes('memory')) return;
      try {
        writeFileSync(controlPath, '+memory');
      } catch {
        // The caller's rescan reports whether memory became available.
      }
    }
  } catch {
    return;
  }
}

function enableMountRootControllers(cgroupRoot: string): void {
  enableSubtreeControllers(cgroupRoot);
}

function readPids(pathname: string): number[] | undefined {
  const read = readControl(pathname);
  if (!read.ok) return undefined;
  const pids: number[] = [];
  for (const token of read.text.split(/\s+/)) {
    if (!token) continue;
    const pid = Number.parseInt(token, 10);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

type RuntimeDirectory = { ok: true; directory: string } | { ok: false };

function prepareRuntimeDirectory(cgroupRoot: string): RuntimeDirectory {
  const directory = path.join(cgroupRoot, WORKLOAD_RUNTIME_NAME);
  let stat;
  try {
    stat = lstatSync(directory);
  } catch {
    try {
      mkdirSync(directory);
    } catch (error) {
      if (!isErofs(error)) return { ok: false };
      remountCgroupWritable(cgroupRoot);
      try {
        mkdirSync(directory);
      } catch {
        return { ok: false };
      }
    }
    return { ok: true, directory };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false };
  const memory = readMemoryMax(path.join(directory, 'memory.max'));
  if (memory.kind === 'limit' || memory.kind === 'unreadable') return { ok: false };
  const procs = readControl(path.join(directory, 'cgroup.procs'));
  if (!procs.ok || procs.text.trim() !== '') return { ok: false };
  return { ok: true, directory };
}

function evacuateMountRoot(cgroupRoot: string): boolean {
  let remaining = readPids(path.join(cgroupRoot, 'cgroup.procs'));
  if (remaining === undefined || remaining.length === 0) return false;
  const runtime = prepareRuntimeDirectory(cgroupRoot);
  if (!runtime.ok) return false;
  for (let pass = 0; pass < MAX_EVACUATION_PASSES && remaining.length > 0; pass += 1) {
    for (const pid of remaining) {
      try {
        writeFileSync(path.join(runtime.directory, 'cgroup.procs'), String(pid));
      } catch {
        return false;
      }
    }
    remaining = readPids(path.join(cgroupRoot, 'cgroup.procs'));
    if (remaining === undefined) return false;
  }
  return remaining.length === 0;
}

function findUsableParent(cgroupRoot: string, membership: string): AncestorLookup {
  const candidates = workloadParentCandidates(membership);
  const direct = scanDelegatingCgroup(cgroupRoot, candidates);
  if (direct.ok || direct.failure === 'unavailable') return direct;

  // Only an owning parent of a delegated runtime subgroup may have controllers enabled.
  const owner = candidates.length > 1 ? candidates[1] : membership === '/' ? '/' : undefined;
  if (owner !== undefined) {
    enableSubtreeControllers(candidateDirectory(cgroupRoot, owner));
  }

  const enabled = scanDelegatingCgroup(cgroupRoot, candidates);
  if (enabled.ok || enabled.failure === 'unavailable') return enabled;
  if (membership !== '/') return enabled;

  if (!evacuateMountRoot(cgroupRoot)) return enabled;

  enableMountRootControllers(cgroupRoot);
  return scanDelegatingCgroup(cgroupRoot, ['/']);
}

function probeWorkloadParent(input: {
  usable: { relative: string; directory: string };
  budget: {
    containerLimitBytes: number;
    aggregateMaxBytes: number;
    toolsMaxBytes: number;
    source: WorkloadLimitSource;
  };
  handlePath: (descriptor: number, directory: string) => string;
  report?: ControlDiagnosticReporter;
}): ProbeResult {
  const parentDirectory = path.join(input.usable.directory, WORKLOAD_PARENT_NAME);
  let parentFd: number | undefined;
  let retained = false;
  try {
    let exists = false;
    try {
      const stat = lstatSync(parentDirectory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, failure: 'occupied' };
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      const populated = parsePopulation(path.join(parentDirectory, 'cgroup.events'));
      if (populated !== 0) return { ok: false, failure: 'occupied' };
    } else {
      try {
        mkdirSync(parentDirectory);
      } catch (error) {
        if (!isErofs(error)) return { ok: false, failure: 'write_failed' };
        remountCgroupWritable(input.usable.directory);
        try {
          mkdirSync(parentDirectory);
        } catch {
          return { ok: false, failure: 'write_failed' };
        }
      }
    }
    try {
      parentFd = openSync(
        parentDirectory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
      );
    } catch {
      return { ok: false, failure: 'unavailable' };
    }
    const reference = input.handlePath(parentFd, parentDirectory);
    const { dev, ino } = fstatSync(parentFd);

    try {
      writeFileSync(path.join(reference, 'memory.max'), String(input.budget.aggregateMaxBytes));
    } catch {
      return { ok: false, failure: 'write_failed' };
    }
    const applied = readMemoryMax(path.join(reference, 'memory.max'));
    if (applied.kind !== 'limit' || applied.bytes !== input.budget.aggregateMaxBytes) {
      return { ok: false, failure: 'readback_mismatch' };
    }
    const appliedReadbackBytes = applied.bytes;
    try {
      writeFileSync(path.join(reference, 'memory.oom.group'), '0');
    } catch {
      return { ok: false, failure: 'write_failed' };
    }
    const oomGroup = readControl(path.join(reference, 'memory.oom.group'));
    if (!oomGroup.ok || oomGroup.text.trim() !== '0') {
      return { ok: false, failure: 'readback_mismatch' };
    }
    try {
      writeFileSync(path.join(reference, 'memory.swap.max'), '0');
    } catch {
      // memory.swap.max is optional on kernels without swap accounting.
    }
    const swap = readControl(path.join(reference, 'memory.swap.max'));
    if (swap.ok ? swap.text.trim() !== '0' : !swap.missing) {
      return { ok: false, failure: 'readback_mismatch' };
    }

    let cpuController = false;
    try {
      writeFileSync(path.join(reference, 'cpu.weight'), String(WORKLOAD_CPU_WEIGHT));
      const cpu = readControl(path.join(reference, 'cpu.weight'));
      cpuController = cpu.ok && cpu.text.trim() === String(WORKLOAD_CPU_WEIGHT);
    } catch {
      cpuController = false;
    }

    try {
      writeFileSync(path.join(reference, 'cgroup.subtree_control'), '+memory +cpu');
    } catch {
      try {
        writeFileSync(path.join(reference, 'cgroup.subtree_control'), '+memory');
      } catch {
        return { ok: false, failure: 'controller_unavailable' };
      }
    }
    const subtree = readTokenSet(path.join(reference, 'cgroup.subtree_control'));
    if (!subtree.ok || !subtree.tokens.has('memory')) {
      return { ok: false, failure: 'controller_unavailable' };
    }

    const placement: WorkloadPlacement = {
      parentFd,
      parentDev: dev,
      parentIno: ino,
      parentReference: reference,
      parentDirectory,
      aggregateMaxBytes: input.budget.aggregateMaxBytes,
      toolsMaxBytes: input.budget.toolsMaxBytes,
      appliedReadbackBytes,
      containerLimitBytes: input.budget.containerLimitBytes,
      limitSource: input.budget.source,
      cpuWeight: WORKLOAD_CPU_WEIGHT,
      cpuController,
      sweepIntervalMs: WORKLOAD_SWEEP_INTERVAL_MS,
      ...(input.report ? { report: input.report } : {}),
    };
    retained = true;
    return { ok: true, placement };
  } catch {
    return { ok: false, failure: 'unavailable' };
  } finally {
    if (!retained && parentFd !== undefined) {
      try {
        closeSync(parentFd);
      } catch {
        // Descriptor close failures are not fatal here.
      }
    }
  }
}

function resetWorkloadDirectory(reference: string): boolean {
  let ok = true;
  try {
    const current = readControl(path.join(reference, 'memory.max'));
    if (!current.ok || current.text.trim() !== 'max') {
      writeFileSync(path.join(reference, 'memory.max'), 'max');
    }
  } catch {
    ok = false;
  }
  try {
    const current = readControl(path.join(reference, 'cpu.weight'));
    if (!current.ok || current.text.trim() !== String(WORKLOAD_DEFAULT_CPU_WEIGHT)) {
      writeFileSync(path.join(reference, 'cpu.weight'), String(WORKLOAD_DEFAULT_CPU_WEIGHT));
    }
  } catch {
    ok = false;
  }
  return ok;
}

function resetWorkloadTree(
  directory: string,
  depth: number,
  handlePath: (descriptor: number, directory: string) => string
): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
  } catch {
    return false;
  }
  try {
    const reference = handlePath(descriptor, directory);
    let ok = resetWorkloadDirectory(reference);
    if (depth <= 0) return ok;
    let entries;
    try {
      entries = readdirSync(reference, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!resetWorkloadTree(path.join(reference, entry.name), depth - 1, handlePath)) ok = false;
    }
    return ok;
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // Descriptor close failures are not fatal here.
    }
  }
}

function neutralizeControlWorkload(input: {
  cgroupRoot: string;
  membership: string;
  handlePath: (descriptor: number, directory: string) => string;
  report?: ControlDiagnosticReporter;
}): void {
  const reporter = createWorkloadReporter(input.report);
  for (const relative of workloadParentCandidates(input.membership)) {
    const candidate = path.join(
      candidateDirectory(input.cgroupRoot, relative),
      WORKLOAD_PARENT_NAME
    );
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const ok = resetWorkloadTree(candidate, 2, input.handlePath);
    reporter.emit(undefined, {
      phase: ok ? 'completed' : 'failed',
      workloadPhase: 'rollback',
      ...(ok ? {} : { workloadFailure: 'write_failed' as const }),
    });
  }
}

export function initializeControlWorkload(options: ControlWorkloadOptions): ControlWorkload {
  const env = options.env;
  const platform = options.platform ?? process.platform;
  const enabled = env[CONTROL_WORKLOAD_CGROUP_ENV] !== '0';
  const reporter = createWorkloadReporter(options.report);
  if (platform !== 'linux') {
    if (!enabled) return { enabled: false };
    reporter.emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: 'unavailable',
    });
    return { enabled: true, failure: 'unavailable' };
  }

  const cgroupRoot = options.cgroupRoot ?? '/sys/fs/cgroup';
  const selfCgroupFile = options.selfCgroupFile ?? '/proc/self/cgroup';
  const procRoot = options.procRoot ?? '/proc';
  const isCgroupMount = options.isCgroupMount ?? defaultIsCgroupMount;
  const handlePath = options.handlePath ?? defaultHandlePath;
  const membership = readWorkloadMembership(selfCgroupFile);
  if (membership === undefined) {
    if (!enabled) return { enabled: false };
    reporter.emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: 'unavailable',
    });
    return { enabled: true, failure: 'unavailable' };
  }

  if (!enabled) {
    if (isCgroupMount(cgroupRoot)) {
      neutralizeControlWorkload({
        cgroupRoot,
        membership,
        handlePath,
        ...(options.report ? { report: options.report } : {}),
      });
    }
    return { enabled: false };
  }

  if (!isCgroupMount(cgroupRoot)) {
    reporter.emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: 'unavailable',
    });
    return { enabled: true, failure: 'unavailable' };
  }

  const usable = findUsableParent(cgroupRoot, membership);
  if (!usable.ok) {
    reporter.emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: usable.failure,
    });
    return { enabled: true, failure: usable.failure };
  }

  const budgetDirectories = [
    usable.directory,
    ...workloadAncestors(usable.relative).map(ancestor => path.join(cgroupRoot, ancestor)),
  ];
  const limits: (number | undefined)[] = [];
  for (const directory of budgetDirectories) {
    const read = readMemoryMax(path.join(directory, 'memory.max'));
    if (read.kind === 'unreadable') {
      reporter.emit(undefined, {
        phase: 'failed',
        workloadPhase: 'failed',
        workloadFailure: 'unavailable',
      });
      return { enabled: true, failure: 'unavailable' };
    }
    limits.push(read.kind === 'limit' ? read.bytes : undefined);
  }
  const budget = computeWorkloadBudget({
    limits,
    explicitLimitBytes: (() => {
      const mb = parsePositiveMb(env[CONTROL_WORKLOAD_LIMIT_MB_ENV]);
      return mb === undefined ? undefined : mb * 1024 * 1024;
    })(),
    memTotalBytes: readMemTotalBytes(procRoot),
    reserveBytes: (() => {
      const mb = parsePositiveMb(env[CONTROL_WORKLOAD_RESERVE_MB_ENV]);
      return mb === undefined ? DEFAULT_CONTROL_RESERVE_BYTES : mb * 1024 * 1024;
    })(),
  });
  if (!budget.ok) {
    reporter.emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: budget.failure,
    });
    return { enabled: true, failure: budget.failure };
  }

  const probe = probeWorkloadParent({
    usable,
    budget,
    handlePath,
    ...(options.report ? { report: options.report } : {}),
  });
  if (!probe.ok) {
    reporter.emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: probe.failure,
    });
    return { enabled: true, failure: probe.failure };
  }

  reporter.emit(undefined, {
    phase: 'started',
    workloadPhase: 'applied',
    containerLimitBytes: budget.containerLimitBytes,
    aggregateMaxBytes: budget.aggregateMaxBytes,
    toolsMaxBytes: budget.toolsMaxBytes,
    reserveBytes: budget.containerLimitBytes - budget.aggregateMaxBytes,
    appliedMaxBytes: budget.aggregateMaxBytes,
    readbackMaxBytes: probe.placement.appliedReadbackBytes,
    cpuController: probe.placement.cpuController,
    siblingProtection: false,
    workloadLimitSource: budget.source,
  });
  return { enabled: true, placement: probe.placement };
}

/** `memory.min` the kernel honoured on the Kilo server, or why it could not be applied. */
export type ServerMemoryProtection =
  | { ok: true; bytes: number }
  | { ok: false; failure: 'write_failed' | 'readback_mismatch' };

function writeMemoryMin(
  reference: string,
  bytes: number
): 'ok' | 'write_failed' | 'readback_mismatch' {
  try {
    writeFileSync(path.join(reference, 'memory.min'), String(bytes));
  } catch {
    return 'write_failed';
  }
  const read = readControl(path.join(reference, 'memory.min'));
  return read.ok && read.text.trim() === String(bytes) ? 'ok' : 'readback_mismatch';
}

/**
 * Reclaim at the shared parent's cap takes tool and page-cache memory before Kilo's first
 * `KILO_SERVER_MIN_BYTES`. A child's `memory.min` counts only up to its parent's, so the
 * scope group carries the same value. Optional: an unsupported kernel keeps the hard caps.
 */
function protectServerMemory(input: {
  parentReference: string;
  serverReference: string;
}): ServerMemoryProtection {
  const bytes = KILO_SERVER_MIN_BYTES;
  for (const reference of [input.parentReference, input.serverReference]) {
    const outcome = writeMemoryMin(reference, bytes);
    if (outcome !== 'ok') return { ok: false, failure: outcome };
  }
  return { ok: true, bytes };
}

export function applyManagedWorkloadLimits(input: {
  parentReference: string;
  serverReference: string;
  toolsReference: string;
  toolsMaxBytes: number;
}): { cpuController: boolean; serverProtection: ServerMemoryProtection } {
  try {
    writeFileSync(path.join(input.parentReference, 'cgroup.subtree_control'), '+memory +cpu');
  } catch {
    writeFileSync(path.join(input.parentReference, 'cgroup.subtree_control'), '+memory');
  }
  const subtree = readTokenSet(path.join(input.parentReference, 'cgroup.subtree_control'));
  if (!subtree.ok || !subtree.tokens.has('memory')) {
    throw new Error('Managed workload memory controller unavailable');
  }

  writeFileSync(path.join(input.toolsReference, 'memory.max'), String(input.toolsMaxBytes));
  // 0: an OOM kills the largest tool process, not every tool, MCP server and LSP of the runtime.
  writeFileSync(path.join(input.toolsReference, 'memory.oom.group'), '0');
  writeFileSync(path.join(input.serverReference, 'memory.oom.group'), '0');
  writeControlOptional(path.join(input.toolsReference, 'memory.swap.max'), '0');
  writeControlOptional(path.join(input.toolsReference, 'cpu.weight'), String(WORKLOAD_CPU_WEIGHT));

  const toolsMax = readMemoryMax(path.join(input.toolsReference, 'memory.max'));
  if (toolsMax.kind !== 'limit' || toolsMax.bytes !== input.toolsMaxBytes) {
    throw new Error('Managed workload tool memory.max readback mismatch');
  }
  const toolsOomGroup = readControl(path.join(input.toolsReference, 'memory.oom.group'));
  if (!toolsOomGroup.ok || toolsOomGroup.text.trim() !== '0') {
    throw new Error('Managed workload tool memory.oom.group readback mismatch');
  }
  const serverOomGroup = readControl(path.join(input.serverReference, 'memory.oom.group'));
  if (!serverOomGroup.ok || serverOomGroup.text.trim() !== '0') {
    throw new Error('Managed workload server memory.oom.group readback mismatch');
  }
  const serverMax = readControl(path.join(input.serverReference, 'memory.max'));
  if (serverMax.ok ? serverMax.text.trim() !== 'max' : !serverMax.missing) {
    throw new Error('Managed workload server memory.max readback mismatch');
  }
  const toolsSwap = readControl(path.join(input.toolsReference, 'memory.swap.max'));
  if (toolsSwap.ok ? toolsSwap.text.trim() !== '0' : !toolsSwap.missing) {
    throw new Error('Managed workload tool memory.swap.max readback mismatch');
  }
  return { ...readCpuWeight(input.toolsReference), serverProtection: protectServerMemory(input) };
}

/**
 * Kilo is never an OOM victim, wherever its children's early memory is charged. Its children
 * inherit this until the sweep makes them killable, independently of cgroup migration.
 */
export const KILO_OOM_SCORE_ADJ = '-1000';
export const TOOL_OOM_SCORE_ADJ = '0';

export function writeOomScoreAdj(pid: number, value: string): boolean {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, value);
    return true;
  } catch {
    return false;
  }
}

function isGoneProcessError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ESRCH')
  );
}

/**
 * Keeps the OOM score at `value` without rewriting steady-state processes.
 * Returns false only for a real failure; a process that disappeared mid-sweep
 * is treated as already settled so the sweep does not report a spurious error.
 */
export async function ensureOomScoreAdj(
  pid: number,
  value: string,
  options: string | { procRoot?: string; verify?: () => Promise<boolean> } = '/proc'
): Promise<boolean> {
  const procRoot = typeof options === 'string' ? options : (options.procRoot ?? '/proc');
  const verify = typeof options === 'string' ? undefined : options.verify;
  const file = path.join(procRoot, String(pid), 'oom_score_adj');
  try {
    if ((await readFile(file, 'utf8')).trim() === value) return true;
  } catch (error) {
    return isGoneProcessError(error);
  }
  if (verify) {
    let matches = false;
    try {
      matches = await verify();
    } catch {
      matches = false;
    }
    if (!matches) return true;
  }
  try {
    await writeFile(file, value);
    return true;
  } catch (error) {
    return isGoneProcessError(error);
  }
}

function readCpuWeight(toolsReference: string): { cpuController: boolean } {
  const cpu = readControl(path.join(toolsReference, 'cpu.weight'));
  return { cpuController: cpu.ok && cpu.text.trim() === String(WORKLOAD_CPU_WEIGHT) };
}

export function verifyWorkloadParent(placement: WorkloadPlacement): void {
  const stat = fstatSync(placement.parentFd);
  if (stat.dev !== placement.parentDev || stat.ino !== placement.parentIno) {
    throw new WorkloadUnavailableError('readback_mismatch');
  }
  const applied = readMemoryMax(path.join(placement.parentReference, 'memory.max'));
  if (applied.kind !== 'limit' || applied.bytes !== placement.aggregateMaxBytes) {
    throw new WorkloadUnavailableError('readback_mismatch');
  }
  const oomGroup = readControl(path.join(placement.parentReference, 'memory.oom.group'));
  if (!oomGroup.ok || oomGroup.text.trim() !== '0') {
    throw new WorkloadUnavailableError('readback_mismatch');
  }
  const swap = readControl(path.join(placement.parentReference, 'memory.swap.max'));
  if (swap.ok ? swap.text.trim() !== '0' : !swap.missing) {
    throw new WorkloadUnavailableError('readback_mismatch');
  }
}

export function admitControlWorkload(
  workload: ControlWorkload | undefined
): WorkloadPlacement | undefined {
  if (!workload || !workload.enabled) return undefined;
  if (!workload.placement) return undefined;
  try {
    verifyWorkloadParent(workload.placement);
  } catch (error) {
    workload.placement.writerContainmentLost = true;
    createWorkloadReporter(workload.placement.report).emit(undefined, {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: error instanceof WorkloadUnavailableError ? error.failure : 'unavailable',
    });
    return undefined;
  }
  return workload.placement;
}

export function closeControlWorkload(workload: ControlWorkload | undefined): void {
  if (!workload?.placement) return;
  try {
    closeSync(workload.placement.parentFd);
  } catch {
    return;
  }
}
