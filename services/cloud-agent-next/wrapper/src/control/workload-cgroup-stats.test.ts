import { afterEach, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkloadStats, WorkloadStatsEmissionState } from './workload-cgroup.js';

const originalFsPromises = await import('node:fs/promises');
const originalReadFile = originalFsPromises.readFile;
let readPaths: string[] = [];
let countReads = false;
let readFileOverride: ((...args: unknown[]) => unknown) | undefined;
const fsPromisesModule = () => ({
  ...originalFsPromises,
  readFile: ((...args: unknown[]) => {
    if (countReads) readPaths.push(String(args[0]));
    if (readFileOverride) return readFileOverride(...args);
    return Reflect.apply(originalReadFile, originalFsPromises, args);
  }) as typeof originalReadFile,
});
await mock.module('fs/promises', fsPromisesModule);
await mock.module('node:fs/promises', fsPromisesModule);

const {
  completeManagedEmissionStats,
  createWorkloadReporter,
  decideWorkloadStatsEmission,
  readManagedSweepStats,
  readWorkloadStats,
  readWorkloadStatsAsync,
  runWorkloadStatsEmission,
  WORKLOAD_MEMORY_PRESSURE_FRACTION,
  WORKLOAD_MEMORY_PRESSURE_RELEASE_FRACTION,
  WORKLOAD_STATS_EVENT_COOLDOWN_MS,
  WORKLOAD_STATS_INTERVAL_MS,
} = await import('./workload-cgroup.js');
const { workloadStatsFields } = await import('./workload-stats-fields.js');

const directories: string[] = [];

function startReadTracking(): void {
  readPaths = [];
  countReads = true;
}

function stopReadTracking(): string[] {
  countReads = false;
  const paths = readPaths;
  readPaths = [];
  return paths;
}

function writeFullStats(directory: string, offset = 0): void {
  writeFileSync(path.join(directory, 'memory.current'), `${1024 + offset}\n`);
  writeFileSync(path.join(directory, 'memory.peak'), `${2048 + offset}\n`);
  writeFileSync(
    path.join(directory, 'memory.events'),
    'max 4\noom 2\noom_kill 1\noom_group_kill 0\n'
  );
  writeFileSync(
    path.join(directory, 'memory.stat'),
    'anon 700\nfile 300\nshmem 50\ninactive_file 200\n'
  );
  writeFileSync(
    path.join(directory, 'memory.pressure'),
    'some avg10=0 total=50\nfull avg10=0 total=20\n'
  );
  writeFileSync(
    path.join(directory, 'cpu.stat'),
    'usage_usec 900\nnr_throttled 3\nthrottled_usec 75\n'
  );
  writeFileSync(
    path.join(directory, 'io.stat'),
    '8:0 rbytes=100 wbytes=200\n8:1 rbytes=30 wbytes=40\n'
  );
}

function tempDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'workload-stats-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  countReads = false;
  readPaths = [];
  readFileOverride = undefined;
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('readWorkloadStats', () => {
  it('reads CPU, I/O, pressure, memory-split, and memory-limit counters without process content', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'workload-stats-'));
    directories.push(directory);
    writeFileSync(path.join(directory, 'memory.current'), '1024\n');
    writeFileSync(path.join(directory, 'memory.peak'), '2048\n');
    writeFileSync(
      path.join(directory, 'memory.events'),
      'max 4\noom 2\noom_kill 1\noom_group_kill 0\n'
    );
    writeFileSync(
      path.join(directory, 'memory.stat'),
      'anon 700\nfile 300\nshmem 50\ninactive_file 200\n'
    );
    writeFileSync(
      path.join(directory, 'memory.pressure'),
      'some avg10=0 total=50\nfull avg10=0 total=20\n'
    );
    writeFileSync(
      path.join(directory, 'cpu.stat'),
      'usage_usec 900\nnr_throttled 3\nthrottled_usec 75\n'
    );
    writeFileSync(
      path.join(directory, 'io.stat'),
      '8:0 rbytes=100 wbytes=200\n8:1 rbytes=30 wbytes=40\n'
    );

    expect(readWorkloadStats(directory)).toEqual({
      currentBytes: 1024,
      peakBytes: 2048,
      anonBytes: 700,
      fileBytes: 300,
      shmemBytes: 50,
      memoryMaxEvents: 4,
      memoryOomEvents: 2,
      oomKills: 1,
      oomGroupKills: 0,
      pressureAvailable: true,
      pressureSomeTotal: 50,
      pressureFullTotal: 20,
      cpuUsageUsec: 900,
      cpuThrottleCount: 3,
      cpuThrottledUsec: 75,
      ioReadBytes: 130,
      ioWriteBytes: 240,
    });
  });

  it('reports absent PSI as unavailable and omits the split without memory.stat', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'workload-stats-'));
    directories.push(directory);
    writeFileSync(path.join(directory, 'memory.current'), '512\n');

    expect(readWorkloadStats(directory)).toEqual({
      currentBytes: 512,
      oomKills: 0,
      oomGroupKills: 0,
      pressureAvailable: false,
    });
  });
});

describe('readWorkloadStatsAsync', () => {
  it('reads only requested files asynchronously and preserves base counters', async () => {
    const directory = tempDirectory();
    writeFullStats(directory);

    expect(await readWorkloadStatsAsync(directory)).toEqual(readWorkloadStats(directory));

    expect(await readWorkloadStatsAsync(directory, { files: ['memory.current'] })).toEqual({
      currentBytes: 1024,
      oomKills: 0,
      oomGroupKills: 0,
      pressureAvailable: false,
    });

    const base: WorkloadStats = {
      currentBytes: 1,
      peakBytes: 99,
      oomKills: 7,
      oomGroupKills: 3,
      pressureAvailable: true,
      pressureSomeTotal: 11,
    };
    expect(await readWorkloadStatsAsync(directory, { files: ['memory.current'], base })).toEqual({
      ...base,
      currentBytes: 1024,
    });
  });

  it('rejects reads when the signal is already aborted', async () => {
    const directory = tempDirectory();
    writeFullStats(directory);
    const controller = new AbortController();
    controller.abort(new Error('sweep cancelled'));

    const error = await readWorkloadStatsAsync(directory, {
      files: ['memory.current'],
      signal: controller.signal,
    }).catch(caught => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('sweep cancelled');
  });

  it('propagates an abort that occurs while a read is in flight', async () => {
    const directory = tempDirectory();
    writeFullStats(directory);
    const controller = new AbortController();
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => {
      markReadStarted = resolve;
    });
    readFileOverride = (...args: unknown[]) => {
      const options = args[1] as { signal?: AbortSignal } | undefined;
      markReadStarted();
      return new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) {
          reject(new Error('expected an abort signal'));
          return;
        }
        const abort = (): void => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
    };

    const pending = readWorkloadStatsAsync(directory, {
      files: ['memory.current'],
      signal: controller.signal,
    });
    await readStarted;
    controller.abort(new Error('sweep cancelled in flight'));

    const error = await pending.catch(caught => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('sweep cancelled in flight');
  });

  it('propagates AbortError rejections instead of treating them as missing files', async () => {
    const directory = tempDirectory();
    writeFullStats(directory);
    const abortError = new Error('read aborted');
    abortError.name = 'AbortError';
    readFileOverride = () => Promise.reject(abortError);

    const error = await readWorkloadStatsAsync(directory, {
      files: ['memory.current'],
      signal: new AbortController().signal,
    }).catch(caught => caught);

    expect(error).toBe(abortError);
  });

  it('clears base fields for explicitly requested files that cannot be read', async () => {
    const directory = tempDirectory();
    writeFileSync(path.join(directory, 'memory.current'), '512\n');
    const base: WorkloadStats = {
      currentBytes: 1,
      peakBytes: 2,
      oomKills: 7,
      oomGroupKills: 3,
      memoryMaxEvents: 9,
      memoryOomEvents: 4,
      pressureAvailable: true,
      pressureSomeTotal: 11,
      pressureFullTotal: 22,
    };

    expect(
      await readWorkloadStatsAsync(directory, {
        files: ['memory.pressure', 'memory.events'],
        base,
      })
    ).toEqual({
      currentBytes: 1,
      peakBytes: 2,
      oomKills: 0,
      oomGroupKills: 0,
      pressureAvailable: false,
    });

    expect(readWorkloadStats(directory, { files: ['memory.pressure'], base })).toEqual({
      currentBytes: 1,
      peakBytes: 2,
      oomKills: 7,
      oomGroupKills: 3,
      memoryMaxEvents: 9,
      memoryOomEvents: 4,
      pressureAvailable: false,
    });
  });
});

describe('managed workload stats', () => {
  it('sweeps snapshot files and completes emission-only fields on demand', async () => {
    const parent = tempDirectory();
    const tools = tempDirectory();
    const server = tempDirectory();
    writeFullStats(parent);
    writeFullStats(tools, 1000);
    writeFullStats(server, 2000);

    const sweep = await readManagedSweepStats({
      parentReference: parent,
      toolsReference: tools,
      serverReference: server,
    });
    expect(sweep.parent).toEqual({
      currentBytes: 1024,
      peakBytes: 2048,
      anonBytes: 700,
      fileBytes: 300,
      shmemBytes: 50,
      memoryMaxEvents: 4,
      memoryOomEvents: 2,
      oomKills: 1,
      oomGroupKills: 0,
      pressureAvailable: true,
      pressureSomeTotal: 50,
      pressureFullTotal: 20,
      cpuUsageUsec: 900,
      cpuThrottleCount: 3,
      cpuThrottledUsec: 75,
    });
    const expectedChild = (offset: number): WorkloadStats => ({
      currentBytes: 1024 + offset,
      peakBytes: 2048 + offset,
      memoryMaxEvents: 4,
      memoryOomEvents: 2,
      oomKills: 1,
      oomGroupKills: 0,
      pressureAvailable: false,
    });
    expect(sweep.tools).toEqual(expectedChild(1000));
    expect(sweep.server).toEqual(expectedChild(2000));

    const completed = await completeManagedEmissionStats({
      parentReference: parent,
      toolsReference: tools,
      serverReference: server,
      stats: sweep,
    });
    expect(completed.parent.ioReadBytes).toBe(130);
    expect(completed.tools.ioReadBytes).toBe(130);
    expect(completed.server.ioReadBytes).toBeUndefined();
    expect(workloadStatsFields(completed)).toEqual(
      workloadStatsFields({
        parent: readWorkloadStats(parent),
        tools: readWorkloadStats(tools),
        server: readWorkloadStats(server),
      })
    );
  });
});

describe('selective workload stats reads', () => {
  const basenamesIn = (directory: string, paths: string[]): string[] =>
    paths
      .filter(file => file.startsWith(`${directory}${path.sep}`))
      .map(file => path.basename(file))
      .sort();

  it('reads only the requested files through async reads', async () => {
    const directory = tempDirectory();
    writeFullStats(directory);

    startReadTracking();
    await readWorkloadStatsAsync(directory, {
      files: ['memory.current', 'memory.events'],
    });

    expect(
      stopReadTracking()
        .map(file => path.basename(file))
        .sort()
    ).toEqual(['memory.current', 'memory.events']);
  });

  it('sweeps only snapshot files and fetches only emission-only files on demand', async () => {
    const parent = tempDirectory();
    const tools = tempDirectory();
    const server = tempDirectory();
    writeFullStats(parent);
    writeFullStats(tools, 1000);
    writeFullStats(server, 2000);

    startReadTracking();
    const sweep = await readManagedSweepStats({
      parentReference: parent,
      toolsReference: tools,
      serverReference: server,
    });
    const sweepReads = stopReadTracking();
    expect(sweepReads).toHaveLength(12);
    expect(basenamesIn(parent, sweepReads)).toEqual([
      'cpu.stat',
      'memory.current',
      'memory.events',
      'memory.peak',
      'memory.pressure',
      'memory.stat',
    ]);
    expect(basenamesIn(tools, sweepReads)).toEqual([
      'memory.current',
      'memory.events',
      'memory.peak',
    ]);
    expect(basenamesIn(server, sweepReads)).toEqual([
      'memory.current',
      'memory.events',
      'memory.peak',
    ]);

    startReadTracking();
    await completeManagedEmissionStats({
      parentReference: parent,
      toolsReference: tools,
      serverReference: server,
      stats: sweep,
    });
    const emissionReads = stopReadTracking();
    expect(emissionReads).toHaveLength(6);
    expect(basenamesIn(parent, emissionReads)).toEqual(['io.stat']);
    expect(basenamesIn(tools, emissionReads)).toEqual(['cpu.stat', 'io.stat', 'memory.stat']);
    expect(basenamesIn(server, emissionReads)).toEqual(['cpu.stat', 'memory.stat']);
  });
});

describe('runWorkloadStatsEmission', () => {
  const quietStats: WorkloadStats = {
    oomKills: 0,
    oomGroupKills: 0,
    pressureAvailable: false,
  };

  it('commits an emitting decision state only after the async completion resolves', async () => {
    const decision = decideWorkloadStatsEmission({
      nowMs: 1_000_000,
      stats: quietStats,
      state: { lastEmittedAtMs: 0, highPressure: false },
    });
    expect(decision.emit).toBe(true);
    const commits: WorkloadStatsEmissionState[] = [];
    const delivered: number[] = [];
    const input = {
      decision,
      commit: (state: WorkloadStatsEmissionState) => commits.push(state),
      complete: async (): Promise<number> => {
        throw new Error('sweep deadline exceeded');
      },
      deliver: (value: number) => delivered.push(value),
    };

    const error = await runWorkloadStatsEmission(input).catch(caught => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('sweep deadline exceeded');
    expect(commits).toEqual([]);
    expect(delivered).toEqual([]);

    await runWorkloadStatsEmission({ ...input, complete: async () => 42 });
    expect(commits).toEqual([decision.state]);
    expect(delivered).toEqual([42]);
  });

  it('commits a skipped decision immediately without completing emission', async () => {
    const decision = decideWorkloadStatsEmission({
      nowMs: 1,
      stats: quietStats,
      state: { lastEmittedAtMs: 1_000_000, highPressure: false },
    });
    expect(decision.emit).toBe(false);
    const commits: WorkloadStatsEmissionState[] = [];
    let completed = false;

    await runWorkloadStatsEmission({
      decision,
      commit: state => commits.push(state),
      complete: async () => {
        completed = true;
        return 0;
      },
      deliver: () => undefined,
    });

    expect(commits).toEqual([decision.state]);
    expect(completed).toBe(false);
  });
});

describe('decideWorkloadStatsEmission', () => {
  const baseStats: WorkloadStats = { oomKills: 0, oomGroupKills: 0, pressureAvailable: false };
  const emitted: WorkloadStatsEmissionState = {
    lastEmittedAtMs: 1_000_000,
    lastThrottleCount: 0,
    lastMemoryMaxEvents: 0,
    lastMemoryOomEvents: 0,
    highPressure: false,
  };

  it('emits an initial sample and then holds the periodic cadence', () => {
    const first = decideWorkloadStatsEmission({
      nowMs: 1_000_000,
      stats: baseStats,
      state: { lastEmittedAtMs: 0, highPressure: false },
    });
    expect(first).toMatchObject({ emit: true, reason: 'interval' });

    const quiet = decideWorkloadStatsEmission({
      nowMs: 1_000_000 + WORKLOAD_STATS_INTERVAL_MS - 1,
      stats: baseStats,
      state: first.state,
    });
    expect(quiet).toMatchObject({ emit: false, reason: 'none' });

    const due = decideWorkloadStatsEmission({
      nowMs: 1_000_000 + WORKLOAD_STATS_INTERVAL_MS,
      stats: baseStats,
      state: quiet.state,
    });
    expect(due).toMatchObject({ emit: true, reason: 'interval' });
  });

  it('emits as soon as a throttle counter increases', () => {
    const decision = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, cpuThrottleCount: 4 },
      state: emitted,
    });
    expect(decision).toMatchObject({ emit: true, reason: 'throttle_increase' });
  });

  it('holds immediate triggers to the cooldown under sustained pressure', () => {
    const first = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, cpuThrottleCount: 4 },
      state: emitted,
    });
    expect(first).toMatchObject({ emit: true, reason: 'throttle_increase' });

    const tooSoon = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS + 1000,
      stats: { ...baseStats, cpuThrottleCount: 9 },
      state: first.state,
    });
    expect(tooSoon).toMatchObject({ emit: false, reason: 'none' });

    const later = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + 2 * WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, cpuThrottleCount: 9 },
      state: tooSoon.state,
    });
    expect(later).toMatchObject({ emit: true, reason: 'throttle_increase' });
  });

  it('emits as soon as a memory-event counter increases', () => {
    const decision = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, memoryMaxEvents: 2 },
      state: emitted,
    });
    expect(decision).toMatchObject({ emit: true, reason: 'memory_events' });
  });

  it('emits once when the group first crosses the memory-pressure threshold', () => {
    const limitBytes = 1_000_000;
    const pressured = Math.ceil(limitBytes * WORKLOAD_MEMORY_PRESSURE_FRACTION);
    const crossed = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, currentBytes: pressured },
      limitBytes,
      state: emitted,
    });
    expect(crossed).toMatchObject({ emit: true, reason: 'memory_pressure' });
    expect(crossed.state.highPressure).toBe(true);

    const held = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + 2 * WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, currentBytes: pressured + 1000 },
      limitBytes,
      state: crossed.state,
    });
    expect(held).toMatchObject({ emit: false, reason: 'none' });
    expect(held.state.highPressure).toBe(true);
  });

  it('releases pressure only below the release fraction before it can re-arm', () => {
    const limitBytes = 1_000_000;
    const pressured = Math.ceil(limitBytes * WORKLOAD_MEMORY_PRESSURE_FRACTION);
    const released = Math.floor(limitBytes * WORKLOAD_MEMORY_PRESSURE_RELEASE_FRACTION) - 1;
    const latched: WorkloadStatsEmissionState = { ...emitted, highPressure: true };

    const below = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, currentBytes: released },
      limitBytes,
      state: latched,
    });
    expect(below).toMatchObject({ emit: false, reason: 'none' });
    expect(below.state.highPressure).toBe(false);

    const rearmed = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, currentBytes: pressured },
      limitBytes,
      state: below.state,
    });
    expect(rearmed).toMatchObject({ emit: true, reason: 'memory_pressure' });
  });

  it('does not treat elevated memory as pressure without a known limit', () => {
    const decision = decideWorkloadStatsEmission({
      nowMs: emitted.lastEmittedAtMs + WORKLOAD_STATS_EVENT_COOLDOWN_MS,
      stats: { ...baseStats, currentBytes: Number.MAX_SAFE_INTEGER },
      state: emitted,
    });
    expect(decision).toMatchObject({ emit: false, reason: 'none' });
  });
});

describe('createWorkloadReporter', () => {
  it('reports a stats record when only a per-child counter changes', () => {
    const reported: Array<Record<string, unknown>> = [];
    const reporter = createWorkloadReporter((_event, fields) => reported.push(fields));
    const stats = { phase: 'completed', workloadPhase: 'stats', currentBytes: 100 } as const;

    reporter.emit('scope', { ...stats, toolCurrentBytes: 60, serverCurrentBytes: 40 });
    reporter.emit('scope', { ...stats, toolCurrentBytes: 60, serverCurrentBytes: 40 });
    reporter.emit('scope', { ...stats, toolCurrentBytes: 30, serverCurrentBytes: 70 });

    expect(reported.map(fields => fields.serverCurrentBytes)).toEqual([40, 70]);
  });
});
