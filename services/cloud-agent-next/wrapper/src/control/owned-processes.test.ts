import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  confirmedWorkloadMembers,
  createManagedSweepRunner,
  isKernelThread,
  migrateWorkloadProcesses,
  PF_KTHREAD,
  processIdentity,
  scanProcessIdentities,
  selectServerBaseline,
  setupDescendants,
  stableWorkloadEntry,
  type ProcessScan,
} from './owned-processes';
import { classifyWorkloadMembers } from './workload-cgroup';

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
  const entry = (pid: number) => ({
    pid,
    ppid: 1,
    argv: ['tool'],
    exe: '/usr/bin/tool',
    startTime: String(pid),
  });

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
  const entry = (pid: number, argv: string[]) => ({
    pid,
    ppid: 1,
    argv,
    exe: '/usr/bin/tool',
    startTime: String(pid),
  });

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

describe('workload member classification', () => {
  const entry = (pid: number, ppid: number, argv: string[], exe: string, startTime: string) => ({
    pid,
    ppid,
    argv,
    exe,
    startTime,
  });

  it('protects only pinned server-chain identities and keeps spoofed processes in tools', () => {
    const table = new Map([
      // Trusted-looking direct child whose identity is not in the startup baseline.
      [101, entry(101, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/bin/node', '1')],
      // Legitimate direct shim child pinned by captureBaseline.
      [102, entry(102, 100, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/bin/node', '2')],
      // Legitimate single-hop native server child pinned by captureBaseline.
      [
        103,
        entry(103, 102, ['/usr/local/lib/kilo/.kilo', 'serve'], '/usr/local/lib/kilo/.kilo', '3'),
      ],
      // Tool child of the shim whose argv/lookalike executable is not pinned.
      [104, entry(104, 102, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '4')],
      // Pinned identity whose parent is a tool, not on the server chain.
      [105, entry(105, 104, ['node', '/usr/local/bin/kilo', 'serve'], '/usr/bin/node', '5')],
      // Pinned identity outside the root descendant chain.
      [106, entry(106, 999, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '6')],
    ]);
    const baseline = new Set(['102:2', '103:3', '105:5', '106:6']);

    const result = classifyWorkloadMembers([101, 102, 103, 104, 105, 106], table, 100, baseline);

    expect(result.serverPids.sort((a, b) => a - b)).toEqual([102, 103]);
    expect(result.toolPids.sort((a, b) => a - b)).toEqual([101, 104, 105, 106]);
  });

  it('classifies every member as tool work when no server baseline was captured', () => {
    const table = new Map([
      [102, entry(102, 100, ['/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo', '2')],
    ]);

    const result = classifyWorkloadMembers([102], table, 100);

    expect(result).toEqual({ serverPids: [], toolPids: [102] });
  });
});

describe('workload baseline capture', () => {
  const identity = (pid: number, parent: number, startedAt: number) => ({
    pid,
    parent,
    group: pid,
    identity: `${pid}:${startedAt}`,
    state: 'S',
    flags: 0,
  });

  const baselineEntry = (
    pid: number,
    parent: number,
    startedAt: number,
    config: { allowed: boolean; kind: 'shim' | 'native' | 'tool' }
  ) => {
    const base = {
      ...identity(pid, parent, startedAt),
      ppid: parent,
      startTime: String(startedAt),
      allowed: config.allowed,
    };
    if (config.kind === 'shim') {
      return {
        ...base,
        argv: ['node', '/usr/local/bin/kilo', 'serve'],
        exe: '/usr/bin/node',
      };
    }
    if (config.kind === 'native') {
      return {
        ...base,
        argv: ['/usr/local/lib/kilo/.kilo', 'serve'],
        exe: '/usr/local/lib/kilo/.kilo',
      };
    }
    return { ...base, argv: ['bash'], exe: '/usr/bin/bash' };
  };

  it('requires stable stat identity, parent, argv and kernel executable between reads', () => {
    const before = identity(42, 7, 4242);
    const argv = ['node', '/usr/local/bin/kilo', 'serve'];
    const stable = {
      pid: 42,
      before,
      after: before,
      argvBefore: argv,
      argvAfter: argv,
      exeBefore: '/usr/bin/node',
      exeAfter: '/usr/bin/node',
    };

    expect(stableWorkloadEntry(stable)).toEqual({
      pid: 42,
      ppid: 7,
      argv,
      exe: '/usr/bin/node',
      startTime: '4242',
    });
    expect(stableWorkloadEntry({ ...stable, exeAfter: '/usr/local/bin/kilo' })).toBeUndefined();
    expect(stableWorkloadEntry({ ...stable, argvAfter: [...argv, '--port=0'] })).toBeUndefined();
    expect(stableWorkloadEntry({ ...stable, after: identity(42, 7, 9999) })).toBeUndefined();
    expect(stableWorkloadEntry({ ...stable, after: identity(42, 8, 4242) })).toBeUndefined();
  });

  it('captures only the direct wrapper child and one native hop beneath a shim', () => {
    const entries = [
      baselineEntry(100, 10, 1, { allowed: true, kind: 'shim' }),
      baselineEntry(101, 100, 2, { allowed: true, kind: 'native' }),
      // Descendants of a native server never enter the server baseline.
      baselineEntry(102, 101, 3, { allowed: true, kind: 'native' }),
      baselineEntry(103, 101, 4, { allowed: true, kind: 'shim' }),
      // A tool child of the shim is ignored even if its arguments look trusted.
      baselineEntry(104, 100, 5, { allowed: false, kind: 'tool' }),
    ];

    expect([...selectServerBaseline({ entries, rootPid: 100 })]).toEqual(['100:1', '101:2']);
  });

  it('stops at a native server and rejects a second shim or ambiguous native child', () => {
    const nativeRoot = [
      baselineEntry(200, 10, 1, { allowed: true, kind: 'native' }),
      baselineEntry(201, 200, 2, { allowed: true, kind: 'native' }),
    ];
    expect([...selectServerBaseline({ entries: nativeRoot, rootPid: 200 })]).toEqual(['200:1']);

    const secondShim = [
      baselineEntry(300, 10, 1, { allowed: true, kind: 'shim' }),
      baselineEntry(301, 300, 2, { allowed: true, kind: 'shim' }),
    ];
    expect([...selectServerBaseline({ entries: secondShim, rootPid: 300 })]).toEqual(['300:1']);

    const ambiguous = [
      baselineEntry(400, 10, 1, { allowed: true, kind: 'shim' }),
      baselineEntry(401, 400, 2, { allowed: true, kind: 'native' }),
      baselineEntry(402, 400, 3, { allowed: true, kind: 'native' }),
    ];
    expect(() => selectServerBaseline({ entries: ambiguous, rootPid: 400 })).toThrow(
      'Native process ownership is ambiguous'
    );
    expect(() =>
      selectServerBaseline({
        entries: [baselineEntry(500, 10, 1, { allowed: false, kind: 'tool' })],
        rootPid: 500,
      })
    ).toThrow('Native process identity unavailable');
  });

  it('skips overlapping periodic sweeps and reconciles after the active sweep settles', async () => {
    let release!: () => void;
    const events: string[] = [];
    let runs = 0;
    const runner = createManagedSweepRunner(async () => {
      const run = ++runs;
      events.push(`start${run}`);
      if (run === 1) await new Promise<void>(resolve => (release = resolve));
      events.push(`end${run}`);
    });

    const first = runner.sweep();
    await runner.sweep();
    expect(runs).toBe(1);

    const reconcile = runner.reconcile();
    expect(runs).toBe(1);
    release();
    await first;
    await reconcile;
    expect(events).toEqual(['start1', 'end1', 'start2', 'end2']);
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
