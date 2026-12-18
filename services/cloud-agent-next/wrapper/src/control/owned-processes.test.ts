import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyWorkloadMembers, type WorkloadPlacement } from './workload-cgroup.js';
import {
  confirmedWorkloadMembers,
  createOwnedProcessScope,
  isKernelThread,
  migrateWorkloadProcesses,
  PF_KTHREAD,
  processIdentity,
  scanProcessIdentities,
  selectBaselineIdentities,
  setupDescendants,
  ensureWorkloadBaselineReady,
  workloadBaselineAllowsMigration,
  workloadBaselineFailure,
  type ProcessIdentity,
  type WorkloadBaselineState,
  type ProcessScan,
} from './owned-processes';

function stat(pid: number, comm: string, flags: number, startedAt: number): string {
  const kernelThread = (flags & PF_KTHREAD) !== 0;
  const parent = kernelThread ? 2 : 1;
  const group = kernelThread ? 0 : pid;
  return `${pid} (${comm}) S ${parent} ${group} 0 0 -1 ${flags} 0 0 0 0 0 0 0 0 0 -20 0 1 ${startedAt} 0 0`;
}

function gone(code: 'ENOENT' | 'ESRCH'): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function scan(files: Map<string, string>, names: string[]): ProcessScan {
  return {
    procRoot: '/proc',
    readdir: async () => names,
    readFile: async file => {
      const value = files.get(file);
      if (value === undefined) throw gone('ENOENT');
      return value;
    },
  };
}

describe('process stat identity', () => {
  it('recognises the PF_KTHREAD flag from a /proc stat fixture', () => {
    const kernel = processIdentity(2, stat(2, 'kworker/0:1', PF_KTHREAD, 4_001));
    const user = processIdentity(3, stat(3, 'node', 0, 4_002));

    expect(kernel.flags & PF_KTHREAD).toBe(PF_KTHREAD);
    expect(isKernelThread(kernel)).toBe(true);
    expect(isKernelThread(user)).toBe(false);
  });

  it('rejects a malformed flags field instead of guessing', () => {
    expect(() => processIdentity(4, stat(4, 'node', Number.NaN, 4_003))).toThrow(
      'Process identity unavailable'
    );
  });
});

describe('process identity scan', () => {
  it('excludes kernel threads and skips processes that definitely disappeared', async () => {
    const files = new Map([
      ['/proc/1/stat', stat(1, 'init', 0, 1_001)],
      ['/proc/2/stat', stat(2, 'kworker/0:1', PF_KTHREAD, 1_002)],
      ['/proc/3/stat', stat(3, 'node', 0, 1_003)],
    ]);

    const identities = await scanProcessIdentities(
      scan(files, ['1', '2', '3', '4', 'self', 'thread-self'])
    );

    expect(identities.map(identity => identity.pid)).toEqual([1, 3]);
  });

  it('fails the scan when a stat read is denied', async () => {
    const input: ProcessScan = {
      procRoot: '/proc',
      readdir: async () => ['1'],
      readFile: async () => {
        const error = new Error('read denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      },
    };

    await expect(scanProcessIdentities(input)).rejects.toThrow('read denied');
  });

  it('skips ESRCH as a definite process disappearance', async () => {
    const identities = await scanProcessIdentities({
      procRoot: '/proc',
      readdir: async () => ['1'],
      readFile: async () => {
        throw gone('ESRCH');
      },
    });

    expect(identities).toEqual([]);
  });

  it('fails the scan when a present process has a malformed stat', async () => {
    await expect(
      scanProcessIdentities({
        procRoot: '/proc',
        readdir: async () => ['1'],
        readFile: async () => '1 (node) malformed',
      })
    ).rejects.toThrow('Process identity unavailable');
  });
});

describe('workload process migration', () => {
  const entry = (pid: number) => ({ pid, ppid: 1, argv: ['tool'] });

  it('confirms a batch of migrated pids with one cgroup.procs read', async () => {
    const written: number[] = [];
    let reads = 0;
    const migrated = await migrateWorkloadProcesses({
      pids: [11, 12, 13],
      table: new Map([11, 12, 13].map(pid => [pid, entry(pid)])),
      members: new Set(),
      procRoot: '/proc',
      write: pid => written.push(pid),
      readMembers: async () => {
        reads += 1;
        return written;
      },
      identityMatches: async () => true,
    });

    expect(written).toEqual([11, 12, 13]);
    expect(reads).toBe(1);
    expect(migrated).toBe(3);
  });

  it('reads no membership when no pid was written', async () => {
    let reads = 0;
    let writes = 0;
    const migrated = await migrateWorkloadProcesses({
      pids: [11, 12],
      table: new Map([11, 12].map(pid => [pid, entry(pid)])),
      members: new Set(),
      procRoot: '/proc',
      write: () => {
        writes += 1;
      },
      readMembers: async () => {
        reads += 1;
        return [];
      },
      identityMatches: async () => false,
    });

    expect(reads).toBe(0);
    expect(writes).toBe(0);
    expect(migrated).toBe(0);
  });

  it('re-checks identity freshly after an awaited OOM score update before writing', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'owned-processes-'));
    try {
      const dir = join(procRoot, '11');
      mkdirSync(dir);
      writeFileSync(join(dir, 'oom_score_adj'), '-1000\n');
      let checks = 0;
      const written: number[] = [];
      await migrateWorkloadProcesses({
        pids: [11],
        table: new Map([[11, entry(11)]]),
        members: new Set(),
        procRoot,
        write: pid => written.push(pid),
        readMembers: async () => [],
        identityMatches: async () => {
          checks += 1;
          return checks === 1;
        },
        oomScoreAdj: '0',
      });

      expect(checks).toBe(2);
      expect(written).toEqual([]);
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  });
});

describe('confirmed workload members', () => {
  const entry = (pid: number, argv: string[]) => ({ pid, ppid: 1, argv });

  it('drops a recycled pid that left the cgroup before the process table was read', () => {
    const table = new Map([
      [10, entry(10, ['root'])],
      [20, entry(20, ['unrelated'])],
      [21, entry(21, ['tool'])],
    ]);
    const confirmed = confirmedWorkloadMembers({
      pids: [10, 20, 21],
      confirmedPids: new Set([10, 21]),
      table,
      rootPid: 10,
    });

    expect(confirmed.pids).toEqual([10, 21]);
    expect([...confirmed.table.keys()]).toEqual([10, 21]);
  });

  it('keeps the root even when it is not itself a cgroup member', () => {
    const table = new Map([[21, entry(21, ['tool'])]]);
    const confirmed = confirmedWorkloadMembers({
      pids: [10, 21],
      confirmedPids: new Set([21]),
      table,
      rootPid: 10,
    });

    expect(confirmed.pids).toEqual([10, 21]);
    expect([...confirmed.table.keys()]).toEqual([21]);
  });
});

describe('setup descendants', () => {
  const proc = (pid: number, parent: number, state = 'S') => ({
    pid,
    parent,
    group: pid,
    identity: `${pid}:1`,
    state,
    flags: 0,
  });
  const self = 100;
  const baseline = new Set(['1:1', '50:1', '100:1']);

  it('selects new children, their descendants and reparented daemons only', () => {
    const entries = [
      proc(1, 0),
      proc(50, 1),
      proc(100, 50),
      proc(201, self),
      proc(202, 201),
      proc(203, 1),
      proc(204, 999),
      proc(301, 50),
      proc(302, 301),
      proc(205, self, 'Z'),
    ];

    expect(setupDescendants(entries, baseline, self).map(entry => entry.pid)).toEqual([
      201, 202, 203, 204,
    ]);
  });
});

describe('baseline capture state', () => {
  it('defers migration until a valid baseline is captured', () => {
    expect(workloadBaselineAllowsMigration('pending')).toBe(false);
    expect(workloadBaselineAllowsMigration('failed')).toBe(false);
    expect(workloadBaselineAllowsMigration('ready')).toBe(true);
  });

  it('reports the first failure once and keeps a valid baseline on later failures', () => {
    expect(workloadBaselineFailure('pending')).toEqual({
      state: 'failed',
      clearIdentities: true,
      report: true,
    });
    expect(workloadBaselineFailure('failed')).toEqual({
      state: 'failed',
      clearIdentities: true,
      report: false,
    });
    expect(workloadBaselineFailure('ready')).toEqual({
      state: 'ready',
      clearIdentities: false,
      report: false,
    });
  });

  it('defers when no capture is available and does not recapture a ready baseline', async () => {
    let captures = 0;
    const capture = async () => {
      captures += 1;
      return true;
    };
    expect(
      await ensureWorkloadBaselineReady({ state: () => 'pending', capture: undefined })
    ).toBe(false);
    expect(await ensureWorkloadBaselineReady({ state: () => 'ready', capture })).toBe(true);
    expect(captures).toBe(0);
  });

  it('retries a failed baseline capture on a later sweep', async () => {
    let state: WorkloadBaselineState = 'failed';
    let captures = 0;
    const ready = await ensureWorkloadBaselineReady({
      state: () => state,
      capture: async () => {
        captures += 1;
        state = 'ready';
        return true;
      },
    });
    expect(ready).toBe(true);
    expect(captures).toBe(1);
  });

  it('keeps deferring when a retry does not reach a ready baseline', async () => {
    let captures = 0;
    const ready = await ensureWorkloadBaselineReady({
      state: () => 'failed',
      capture: async () => {
        captures += 1;
        return false;
      },
    });
    expect(ready).toBe(false);
    expect(captures).toBe(1);
  });
});

describe('baseline capture availability', () => {
  it('returns false without reporting when no process cgroup is available or sealed', async () => {
    const reports: unknown[] = [];
    const placement: WorkloadPlacement = {
      parentFd: -1,
      parentDev: 0,
      parentIno: 0,
      parentReference: '/nonexistent',
      parentDirectory: '/nonexistent',
      aggregateMaxBytes: 1,
      toolsMaxBytes: 1,
      appliedReadbackBytes: 1,
      containerLimitBytes: 1,
      limitSource: 'cgroup',
      cpuWeight: 100,
      cpuController: false,
      sweepIntervalMs: 1000,
      report: (event, fields) => {
        reports.push({ event, fields });
      },
    };
    const scope = createOwnedProcessScope(placement);
    expect(await scope.captureBaseline(() => true)).toBe(false);
    scope.seal();
    expect(await scope.captureBaseline(() => true)).toBe(false);
    expect(reports).toEqual([]);
  });
});

describe('baseline chain selection', () => {
  const identity = (
    pid: number,
    parent: number,
    exe: string,
    allowed = true
  ): ProcessIdentity & { allowed: boolean; exe: string } => ({
    pid,
    parent,
    group: pid,
    identity: `${pid}:${pid + 1}`,
    state: 'S',
    flags: 0,
    allowed,
    exe,
  });
  const isNative = (entry: { exe?: string }): boolean => entry.exe === '/usr/local/bin/kilo';

  it('stops at a native Kilo binary root and excludes its children', () => {
    const entries = [
      identity(101, 1, '/usr/local/bin/kilo'),
      identity(102, 101, '/usr/local/bin/kilo'),
    ];
    expect(selectBaselineIdentities(101, entries, isNative)).toEqual(new Set(['101:102']));
  });

  it('includes a native binary child and excludes its descendants', () => {
    const entries = [
      identity(101, 1, '/usr/local/bin/node'),
      identity(102, 101, '/usr/local/bin/kilo'),
      identity(103, 102, '/usr/local/bin/kilo'),
    ];
    expect(selectBaselineIdentities(101, entries, isNative)).toEqual(
      new Set(['101:102', '102:103'])
    );
  });

  it('rejects unavailable or ambiguous baseline chains', () => {
    expect(() =>
      selectBaselineIdentities(101, [identity(101, 1, '/usr/local/bin/node', false)], isNative)
    ).toThrow('Native process identity unavailable');
    const ambiguous = [
      identity(101, 1, '/usr/local/bin/node'),
      identity(102, 101, '/usr/local/bin/node'),
      identity(103, 101, '/usr/local/bin/node'),
    ];
    expect(() => selectBaselineIdentities(101, ambiguous, isNative)).toThrow(
      'Native process ownership is ambiguous'
    );
  });
});

describe('workload member classification', () => {
  const entry = (pid: number, ppid: number, argv: string[], exe: string, startedAt = '1') => ({
    pid,
    ppid,
    argv,
    exe,
    startedAt,
    environment: [],
  });
  const trustedExecutable = () => true;
  const options = { trustedExecutable };

  it('only allows baseline server identities along a contiguous server chain', () => {
    const table = new Map([
      [100, entry(100, 1, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node')],
      [101, entry(101, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node', '2')],
      [102, entry(102, 100, ['bash', '-c', 'tool'], '/usr/bin/bash')],
      [103, entry(103, 102, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo')],
      [104, entry(104, 100, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '9')],
      [105, entry(105, 101, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '5')],
      [106, entry(106, 105, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '6')],
      [107, entry(107, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node', '7')],
    ]);
    const result = classifyWorkloadMembers(
      [100, 101, 102, 103, 104, 105, 106, 107],
      table,
      100,
      new Set(['100:1', '101:2', '105:5', '106:6', '107:6']),
      options
    );

    // 105 is a baselined native Kilo binary: it stays in the server slice, while
    // its own `kilo serve` grandchild becomes tool work once the chain ends.
    // 107 is absent from the baseline identity (PID present, start time differs).
    expect(result.serverPids).toEqual([101, 105]);
    expect(result.toolPids.sort((a, b) => a - b)).toEqual([102, 103, 104, 106, 107]);
  });

  it('ends the server chain at a native child and requires a matching start time', () => {
    const table = new Map([
      [100, entry(100, 1, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node')],
      [101, entry(101, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node', '2')],
      [102, entry(102, 101, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '3')],
      [103, entry(103, 102, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '4')],
      [104, entry(104, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node', '5')],
    ]);
    const result = classifyWorkloadMembers(
      [100, 101, 102, 103, 104],
      table,
      100,
      new Set(['100:1', '101:2', '102:3', '103:4', '104:99']),
      options
    );
    expect(result.serverPids).toEqual([101, 102]);
    expect(result.toolPids.sort((a, b) => a - b)).toEqual([103, 104]);
  });

  it('keeps descendants as tool work when no baseline identities are available', () => {
    const table = new Map([
      [100, entry(100, 1, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node')],
      [101, entry(101, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/node', '2')],
    ]);
    const result = classifyWorkloadMembers([100, 101], table, 100, undefined, options);
    expect(result.serverPids).toEqual([]);
    expect(result.toolPids).toEqual([101]);
  });

  it('does not extend the server chain through a native root binary', () => {
    const table = new Map([
      [100, entry(100, 1, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo')],
      [101, entry(101, 100, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '2')],
    ]);
    const result = classifyWorkloadMembers(
      [100, 101],
      table,
      100,
      new Set(['100:1', '101:2']),
      options
    );
    expect(result.serverPids).toEqual([]);
    expect(result.toolPids).toEqual([101]);
  });
});
