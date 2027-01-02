import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, spyOn } from 'bun:test';
import { PROC_READ_CONCURRENCY } from '../tool-cgroup';
import {
  confirmedWorkloadMembers,
  createOomProtectionCache,
  createOwnedProcessScope,
  isKernelThread,
  migrateWorkloadProcesses,
  PF_KTHREAD,
  processIdentity,
  scanProcessIdentities,
  setupDescendants,
  type ProcessScan,
} from './owned-processes';
import type { WorkloadProcessEntry } from './workload-cgroup';

it('contains a deferred EMFILE error when spawn returns no pipes', () => {
  const script = `
    import {mock} from 'bun:test';
    import {EventEmitter} from 'node:events';
    import * as processes from 'node:child_process';
    const failed = new EventEmitter();
    mock.module('node:child_process',()=>({...processes,spawn:()=>failed}));
    // Load the scope after installing the failed-spawn fixture.
    const {createOwnedProcessScope}=await import(${JSON.stringify(join(import.meta.dir, 'owned-processes.ts'))});
    const scope=createOwnedProcessScope(undefined,{createGroup:()=>undefined});
    try {
      scope.spawn('true',[],{});
      throw new Error('accepted missing pipes');
    } catch (error) {
      if (error.message !== 'Missing owned process pipes') throw error;
    } finally {
      scope.dispose();
    }
    await Promise.resolve();
    failed.emit('error',Object.assign(new Error('too many open files'),{code:'EMFILE'}));
    console.log('survived');
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('survived');
});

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

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected promise to reject');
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

    expect(await rejectionMessage(scanProcessIdentities(input))).toContain('read denied');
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
    expect(
      await rejectionMessage(
        scanProcessIdentities({
          procRoot: '/proc',
          readdir: async () => ['1'],
          readFile: async () => '1 (node) malformed',
        })
      )
    ).toContain('Process identity unavailable');
  });

  it('bounds concurrent stat reads while preserving directory order', async () => {
    const names = Array.from({ length: 48 }, (_, index) => String(1000 + index));
    let inFlight = 0;
    let peak = 0;
    const identities = await scanProcessIdentities({
      procRoot: '/proc',
      readdir: async () => names,
      readFile: async file => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise(resolve => setTimeout(resolve, 1));
          const pid = Number(file.split('/')[2]);
          return stat(pid, 'worker', 0, 5000 + pid);
        } finally {
          inFlight -= 1;
        }
      },
    });

    expect(peak).toBeLessThanOrEqual(PROC_READ_CONCURRENCY);
    expect(peak).toBe(PROC_READ_CONCURRENCY);
    expect(identities.map(identity => identity.pid)).toEqual(names.map(Number));
  });

  it('stops scheduling stat reads after a fail-closed error', async () => {
    const names = Array.from({ length: 64 }, (_, index) => String(2000 + index));
    let started = 0;
    expect(
      await rejectionMessage(
        scanProcessIdentities({
          procRoot: '/proc',
          readdir: async () => names,
          readFile: async file => {
            started += 1;
            if (started === 1) {
              const error = new Error('denied') as NodeJS.ErrnoException;
              error.code = 'EACCES';
              throw error;
            }
            const pid = Number(file.split('/')[2]);
            return stat(pid, 'worker', 0, 6000 + pid);
          },
        })
      )
    ).toContain('denied');
    expect(started).toBeLessThan(names.length);
  });
});

describe('oom protection cache', () => {
  it('caches by pid, start time and score with bounded eviction and expiry', () => {
    let now = 1_000;
    const cache = createOomProtectionCache({ maxEntries: 2, ttlMs: 100, now: () => now });

    expect(cache.get(1, '10', '-1000')).toBe(false);
    cache.remember(1, '10', '-1000');
    cache.remember(2, '20', '0');
    expect(cache.get(1, '10', '-1000')).toBe(true);
    cache.remember(3, '30', '0');

    expect(cache.size).toBe(2);
    expect(cache.get(2, '20', '0')).toBe(false);
    expect(cache.get(1, '10', '-1000')).toBe(true);
    expect(cache.get(3, '30', '0')).toBe(true);
    expect(cache.get(1, '10', '0')).toBe(false);
    expect(cache.get(1, '10', '-1000')).toBe(false);

    cache.remember(4, '40', '0');
    expect(cache.get(4, '41', '0')).toBe(false);
    expect(cache.get(4, '40', '0')).toBe(false);

    cache.remember(5, '50', '0');
    now += 100;
    expect(cache.get(5, '50', '0')).toBe(false);

    cache.remember(6, 'not-a-start-time', '0');
    expect(cache.get(6, 'not-a-start-time', '0')).toBe(false);

    cache.remember(7, '70', '0');
    cache.invalidate(7);
    expect(cache.get(7, '70', '0')).toBe(false);
  });

  it('drops entries for disappeared pids and identity changes on reconcile', () => {
    const cache = createOomProtectionCache({ now: () => 0 });
    cache.remember(1, '10', '-1000');
    cache.remember(2, '20', '0');
    cache.reconcile([
      { pid: 2, startTime: '21' },
      { pid: 3, startTime: '30' },
    ]);
    expect(cache.get(1, '10', '-1000')).toBe(false);
    expect(cache.get(2, '20', '0')).toBe(false);
    cache.remember(4, '40', '0');
    cache.clear();
    expect(cache.size).toBe(0);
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

  it('bounds concurrent uncached OOM checks', async () => {
    const pids = Array.from({ length: 40 }, (_, index) => 100 + index);
    const table = new Map<number, WorkloadProcessEntry>(
      pids.map(pid => [
        pid,
        { pid, ppid: 1, argv: ['tool'], exe: '/usr/bin/tool', startTime: String(pid + 1_000) },
      ])
    );
    let inFlight = 0;
    let peak = 0;
    const run = (oomConcurrency?: number) =>
      migrateWorkloadProcesses({
        pids,
        table,
        members: new Set(pids),
        procRoot: '/proc',
        write: () => undefined,
        readMembers: async () => [],
        oomScoreAdj: '0',
        ...(oomConcurrency === undefined ? {} : { oomConcurrency }),
        ensureOomScoreAdj: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          try {
            await new Promise(resolve => setTimeout(resolve, 1));
            return true;
          } finally {
            inFlight -= 1;
          }
        },
        identityMatches: async () => true,
      });

    await run();
    expect(peak).toBeLessThanOrEqual(PROC_READ_CONCURRENCY);
    expect(peak).toBe(PROC_READ_CONCURRENCY);

    peak = 0;
    await run(10_000);
    expect(peak).toBeLessThanOrEqual(PROC_READ_CONCURRENCY);
  });

  it('caches confirmed protection, loads full entries lazily and revalidates on expiry', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'owned-processes-'));
    try {
      let now = 0;
      const cache = createOomProtectionCache({ now: () => now, ttlMs: 1_000 });
      const pids = [11, 12];
      for (const pid of pids) {
        mkdirSync(join(procRoot, String(pid)));
        writeFileSync(join(procRoot, String(pid), 'oom_score_adj'), '0\n');
      }
      const statTable = new Map<number, WorkloadProcessEntry>(
        pids.map(pid => [
          pid,
          { pid, ppid: 1, argv: [], startTime: String(pid * 50), statOnly: true },
        ])
      );
      const fullEntries = new Map<number, WorkloadProcessEntry>(
        pids.map(pid => [
          pid,
          { pid, ppid: 1, argv: ['tool'], exe: '/usr/bin/tool', startTime: String(pid * 50) },
        ])
      );
      let ensures = 0;
      let loads = 0;
      let matches = 0;
      const run = () =>
        migrateWorkloadProcesses({
          pids,
          table: statTable,
          members: new Set(pids),
          procRoot,
          write: () => undefined,
          readMembers: async () => [],
          oomScoreAdj: '0',
          oomCache: cache,
          ensureOomScoreAdj: async () => {
            ensures += 1;
            return true;
          },
          loadEntry: async pid => {
            loads += 1;
            return fullEntries.get(pid);
          },
          identityMatches: async () => {
            matches += 1;
            return true;
          },
        });

      await run();
      expect(ensures).toBe(2);
      expect(loads).toBe(2);
      expect(matches).toBe(2);
      expect(cache.size).toBe(2);

      await run();
      expect(ensures).toBe(2);
      expect(loads).toBe(2);
      expect(matches).toBe(2);

      now += 1_000;
      await run();
      expect(ensures).toBe(4);
      expect(loads).toBe(4);
      expect(matches).toBe(4);
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('revalidates recycled pids, score changes, failures and membership changes', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'owned-processes-'));
    try {
      const scoreFile = join(procRoot, '11', 'oom_score_adj');
      mkdirSync(join(procRoot, '11'));
      writeFileSync(scoreFile, '0\n');
      const cache = createOomProtectionCache({ now: () => 0, ttlMs: 1_000 });
      let startTime = '500';
      let score = '0';
      let ensures = 0;
      let loads = 0;
      let ensureSucceeds = true;
      let members = new Set([11]);
      const written: number[] = [];
      const protectionFailures: number[] = [];
      const run = () =>
        migrateWorkloadProcesses({
          pids: [11],
          table: new Map<number, WorkloadProcessEntry>([
            [11, { pid: 11, ppid: 1, argv: [], startTime, statOnly: true }],
          ]),
          members,
          procRoot,
          write: pid => written.push(pid),
          readMembers: async () => written,
          oomScoreAdj: score,
          oomCache: cache,
          ensureOomScoreAdj: async (_pid, value) => {
            ensures += 1;
            if (ensureSucceeds) writeFileSync(scoreFile, `${value}\n`);
            return ensureSucceeds;
          },
          loadEntry: async pid => {
            loads += 1;
            return {
              pid,
              ppid: 1,
              argv: ['tool'],
              exe: '/usr/bin/tool',
              startTime,
            };
          },
          identityMatches: async () => true,
          onProtectionFailure: pid => protectionFailures.push(pid),
        });

      await run();
      expect(ensures).toBe(1);
      expect(cache.size).toBe(1);

      score = '-1000';
      await run();
      expect(ensures).toBe(2);
      expect(cache.size).toBe(1);

      startTime = '501';
      await run();
      expect(ensures).toBe(3);

      ensureSucceeds = false;
      score = '0';
      await run();
      expect(protectionFailures).toEqual([11]);
      expect(cache.size).toBe(0);

      ensureSucceeds = true;
      await run();
      expect(cache.size).toBe(1);
      const loadsBeforeMigration = loads;
      members = new Set();
      await run();
      expect(written).toEqual([11]);
      expect(loads).toBe(loadsBeforeMigration + 1);
      expect(cache.size).toBe(0);

      members = new Set([11]);
      await run();
      expect(ensures).toBe(6);
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('does not cache protection when identity verification fails', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'owned-processes-'));
    try {
      mkdirSync(join(procRoot, '11'));
      writeFileSync(join(procRoot, '11', 'oom_score_adj'), '0\n');
      const cache = createOomProtectionCache({ now: () => 0 });
      let verified = false;
      const run = () =>
        migrateWorkloadProcesses({
          pids: [11],
          table: new Map<number, WorkloadProcessEntry>([
            [11, { pid: 11, ppid: 1, argv: [], startTime: '500', statOnly: true }],
          ]),
          members: new Set([11]),
          procRoot,
          write: () => undefined,
          readMembers: async () => [],
          oomScoreAdj: '0',
          oomCache: cache,
          ensureOomScoreAdj: async () => true,
          loadEntry: async pid => ({
            pid,
            ppid: 1,
            argv: ['tool'],
            exe: '/usr/bin/tool',
            startTime: '500',
          }),
          identityMatches: async () => verified,
        });

      await run();
      expect(cache.size).toBe(0);
      verified = true;
      await run();
      expect(cache.size).toBe(1);
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('rechecks oom_score_adj on cache hits and caches only when the score was applied', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'owned-processes-'));
    try {
      const scoreFile = join(procRoot, '11', 'oom_score_adj');
      mkdirSync(join(procRoot, '11'));
      writeFileSync(scoreFile, '0\n');
      const cache = createOomProtectionCache({ now: () => 0, ttlMs: 1_000 });
      let ensures = 0;
      let applyScore = true;
      const run = () =>
        migrateWorkloadProcesses({
          pids: [11],
          table: new Map<number, WorkloadProcessEntry>([
            [11, { pid: 11, ppid: 1, argv: [], startTime: '500', statOnly: true }],
          ]),
          members: new Set([11]),
          procRoot,
          write: () => undefined,
          readMembers: async () => [],
          oomScoreAdj: '-1000',
          oomCache: cache,
          ensureOomScoreAdj: async (_pid, value) => {
            ensures += 1;
            if (applyScore) writeFileSync(scoreFile, `${value}\n`);
            return true;
          },
          loadEntry: async pid => ({
            pid,
            ppid: 1,
            argv: ['tool'],
            exe: '/usr/bin/tool',
            startTime: '500',
          }),
          identityMatches: async () => true,
        });

      applyScore = false;
      await run();
      expect(ensures).toBe(1);
      expect(cache.size).toBe(0);

      applyScore = true;
      await run();
      expect(ensures).toBe(2);
      expect(cache.size).toBe(1);

      writeFileSync(scoreFile, '0\n');
      await run();
      expect(ensures).toBe(3);
      expect(cache.size).toBe(1);
      expect(readFileSync(scoreFile, 'utf8')).toBe('-1000\n');
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('reloads stat-only entries only when start time and parent match', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'owned-processes-'));
    try {
      const scoreFile = join(procRoot, '11', 'oom_score_adj');
      mkdirSync(join(procRoot, '11'));
      const full = {
        pid: 11,
        ppid: 1,
        argv: ['tool'],
        exe: '/usr/bin/tool',
        startTime: '500',
      };
      const run = async (entry: WorkloadProcessEntry, loaded: WorkloadProcessEntry) => {
        writeFileSync(scoreFile, '0\n');
        let loads = 0;
        const cache = createOomProtectionCache({ now: () => 0 });
        await migrateWorkloadProcesses({
          pids: [11],
          table: new Map([[11, entry]]),
          members: new Set([11]),
          procRoot,
          write: () => undefined,
          readMembers: async () => [],
          oomScoreAdj: '-1000',
          oomCache: cache,
          loadEntry: async () => {
            loads += 1;
            return loaded;
          },
          identityMatches: async () => true,
        });
        return { score: readFileSync(scoreFile, 'utf8').trim(), loads, cacheSize: cache.size };
      };

      const missingStart = await run({ pid: 11, ppid: 1, argv: [], statOnly: true }, full);
      expect(missingStart).toEqual({ score: '0', loads: 0, cacheSize: 0 });
      const wrongParent = await run(
        { pid: 11, ppid: 2, argv: [], startTime: '500', statOnly: true },
        full
      );
      expect(wrongParent).toEqual({ score: '0', loads: 1, cacheSize: 0 });
      const matching = await run(
        { pid: 11, ppid: 1, argv: [], startTime: '500', statOnly: true },
        full
      );
      expect(matching).toEqual({ score: '-1000', loads: 1, cacheSize: 1 });
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('reports protection failures before propagating a deadline cancellation', async () => {
    const protectionFailures: number[] = [];
    let cancel = false;
    const cancellation = new Error('deadline');
    const run = migrateWorkloadProcesses({
      pids: [11, 12],
      table: new Map<number, WorkloadProcessEntry>([
        [11, { pid: 11, ppid: 1, argv: ['tool'] }],
        [12, { pid: 12, ppid: 1, argv: ['tool'] }],
      ]),
      members: new Set([11, 12]),
      procRoot: '/proc',
      write: () => undefined,
      readMembers: async () => [],
      oomScoreAdj: '0',
      oomConcurrency: 1,
      ensureOomScoreAdj: async () => false,
      check: () => {
        if (cancel) throw cancellation;
      },
      onProtectionFailure: pid => {
        protectionFailures.push(pid);
        if (pid === 11) cancel = true;
      },
    });

    let caught: unknown;
    try {
      await run;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(cancellation);
    expect(protectionFailures).toEqual([11]);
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

function runUnderAncestor(directory: string, source: string) {
  const script = join(directory, 'builder.ts');
  const ancestor = join(directory, 'ancestor.ts');
  writeFileSync(script, source);
  writeFileSync(
    ancestor,
    [
      "import { spawnSync } from 'node:child_process';",
      `const result = spawnSync(process.execPath, [${JSON.stringify(script)}], { stdio: 'inherit' });`,
      'process.exit(result.status ?? 1);',
    ].join('\n')
  );
  return spawnSync(process.execPath, [ancestor], { encoding: 'utf8', timeout: 10_000 });
}
function runSpawnedTeardownProbe(directory: string, mode: 'scan-count' | 'stale-identity') {
  const moduleUrl = new URL('./owned-processes.ts', import.meta.url).href;
  const script = join(directory, `${mode}.ts`);
  writeFileSync(
    script,
    [
      "import { mock, spyOn } from 'bun:test';",
      `const mode = ${JSON.stringify(mode)};`,
      `const moduleUrl = ${JSON.stringify(moduleUrl)};`,
      "const originalFs = await import('node:fs/promises');",
      "const normalize = (value: unknown) => String(value).replace(/\\/+$/, '') || '/';",
      'const descPid = 900001;',
      'let procScans = 0;',
      'let includeDescendant = false;',
      'let descendantAlive = true;',
      'let descendantStatReads = 0;',
      'let sigkillCount = 0;',
      'const statLine = (pid: number, ppid: number, group: number, startedAt: number) =>',
      '  `${pid} (fake) S ${ppid} ${group} 0 0 -1 0 0 0 0 0 0 0 0 0 0 -20 0 1 ${startedAt} 0 0`;',
      "const gone = () => { const error = new Error('gone') as NodeJS.ErrnoException; error.code = 'ENOENT'; return error; };",
      "await mock.module('node:fs/promises', () => ({",
      '  ...originalFs,',
      '  readdir: async (directory: unknown) => {',
      "    if (normalize(directory) === '/proc') {",
      '      procScans += 1;',
      "      return includeDescendant && descendantAlive ? ['1', String(descPid)] : ['1'];",
      '    }',
      '    return originalFs.readdir(directory as string);',
      '  },',
      '  readFile: async (file: unknown, options: unknown) => {',
      '    const target = normalize(file);',
      "    if (target === '/proc/1/stat') return statLine(1, 0, 1, 1);",
      '    if (target === `/proc/${descPid}/stat`) {',
      '      if (!descendantAlive) throw gone();',
      '      descendantStatReads += 1;',
      "      const startedAt = mode === 'stale-identity' ? descendantStatReads : 100;",
      '      return statLine(descPid, process.pid, descPid, startedAt);',
      '    }',
      '    return originalFs.readFile(file as string, options as never);',
      '  },',
      '}));',
      'const { createOwnedProcessScope } = await import(moduleUrl);',
      'const originalKill = process.kill.bind(process);',
      'const signals: (string | number | undefined)[] = [];',
      "const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {",
      '  if (pid === descPid) {',
      '    signals.push(signal);',
      "    if (signal === 'SIGKILL') {",
      '      sigkillCount += 1;',
      '      if (sigkillCount >= 2) descendantAlive = false;',
      '    }',
      '    return true;',
      '  }',
      '  return originalKill(pid, signal);',
      '});',
      'const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });',
      'let result = false;',
      'try {',
      "  if (!(await scope.captureSpawnBaseline())) throw new Error('baseline unavailable');",
      '  includeDescendant = true;',
      "  const child = scope.spawn('true', [], {});",
      "  await new Promise<void>(resolve => child.once('close', () => resolve()));",
      `  result = await scope.stopSpawned(Date.now() + ${mode === 'stale-identity' ? '150' : '5000'});`,
      '} finally {',
      '  killSpy.mockRestore();',
      '  scope.releaseAbandoned();',
      '}',
      'console.log(`RESULT ${result} SCANS ${procScans} SIGNALS ${JSON.stringify(signals)} STATS ${descendantStatReads}`);',
    ].join('\n')
  );
  return spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 15_000 });
}

function runCgroupSignalGuard(directory: string, scenario: 'identity' | 'membership') {
  const groupDirectory = join(directory, 'group');
  const procsPath = join(groupDirectory, 'cgroup.procs');
  const eventsPath = join(groupDirectory, 'cgroup.events');
  const killPath = join(groupDirectory, 'cgroup.kill');
  mkdirSync(groupDirectory);
  writeFileSync(procsPath, '');
  writeFileSync(eventsPath, 'populated 1\n');
  writeFileSync(killPath, '');
  const moduleUrl = new URL('./owned-processes.ts', import.meta.url).href;
  const script = join(directory, `${scenario}.ts`);
  writeFileSync(
    script,
    [
      "import { mock, spyOn } from 'bun:test';",
      "import { spawn } from 'node:child_process';",
      "import { closeSync, constants, lstatSync, openSync } from 'node:fs';",
      "import { join, normalize } from 'node:path';",
      `const groupDirectory = ${JSON.stringify(groupDirectory)};`,
      "const procsPath = join(groupDirectory, 'cgroup.procs');",
      `const scenario = ${JSON.stringify(scenario)};`,
      "const holder = spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });",
      'const memberPid = await new Promise<number>((resolve, reject) => {',
      "  holder.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));",
      "  holder.once('error', reject);",
      '});',
      'console.log(`PIDS ${memberPid} ${holder.pid ?? 0}`);',
      "const originalFs = await import('node:fs/promises');",
      'const originalReadFile = originalFs.readFile;',
      'const realStat = (await originalReadFile(`/proc/${memberPid}/stat`, "utf8")) as string;',
      'const statPrefix = realStat.slice(0, realStat.lastIndexOf(")") + 2);',
      'const statFields = realStat.slice(realStat.lastIndexOf(")") + 2).trim().split(/\\s+/);',
      'let armed = false;',
      'let statReads = 0;',
      'let procsReads = 0;',
      "await mock.module('node:fs/promises', () => ({",
      '  ...originalFs,',
      '  readFile: async (file: unknown, options: unknown) => {',
      '    const target = normalize(String(file));',
      '    if (target === normalize(procsPath)) {',
      '      procsReads += 1;',
      "      if (scenario === 'identity') {",
      '        if (statReads >= 2) return "";',
      '        armed = true;',
      '        return `${memberPid}\\n`;',
      '      }',
      '      return procsReads === 1 ? `${memberPid}\\n` : "";',
      '    }',
      '    if (target === `/proc/${memberPid}/stat`) {',
      "      if (scenario === 'identity' && armed) {",
      '        statReads += 1;',
      '        const fields = [...statFields];',
      '        fields[19] = String(Number(fields[19]) + statReads);',
      '        return statPrefix + fields.join(" ");',
      '      }',
      '      return originalReadFile(file, options);',
      '    }',
      '    return originalReadFile(file, options);',
      '  },',
      '}));',
      `const { createOwnedProcessScope } = await import(${JSON.stringify(moduleUrl)});`,
      'const stats = lstatSync(groupDirectory);',
      'const procs = openSync(procsPath, constants.O_WRONLY);',
      "const kill = openSync(join(groupDirectory, 'cgroup.kill'), constants.O_WRONLY);",
      'const originalKill = process.kill.bind(process);',
      'const memberSignals: (string | number | undefined)[] = [];',
      "const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {",
      '  if (pid === memberPid) {',
      '    memberSignals.push(signal);',
      '    return true;',
      '  }',
      '  return originalKill(pid, signal);',
      '});',
      'const group = {',
      '  directory: groupDirectory,',
      '  reference: groupDirectory,',
      '  dev: stats.dev,',
      '  ino: stats.ino,',
      '  descriptors: [procs, kill],',
      '  procs,',
      '  procsReference: groupDirectory,',
      '  kill,',
      '};',
      'const scope = createOwnedProcessScope(undefined, { createGroup: () => group });',
      'let result = false;',
      'try {',
      "  if (!(await scope.captureSpawnBaseline())) throw new Error('baseline unavailable');",
      "  const child = scope.spawn('true', [], {});",
      "  await new Promise<void>(resolve => child.once('close', () => resolve()));",
      '  result = await scope.stopSpawned(Date.now() + 5000);',
      '} finally {',
      '  killSpy.mockRestore();',
      '  scope.releaseAbandoned();',
      '  try { closeSync(procs); } catch {}',
      '  try { closeSync(kill); } catch {}',
      "  try { originalKill(memberPid, 'SIGKILL'); } catch {}",
      "  try { holder.kill('SIGKILL'); } catch {}",
      '}',
      'console.log(`RESULT ${result} SIGNALS ${JSON.stringify(memberSignals)} PROCS ${procsReads} STATS ${statReads}`);',
    ].join('\n')
  );
  return spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 15_000 });
}

describe('owned process scope stop', () => {
  it.skipIf(process.platform !== 'linux')(
    'fails closed without cgroup containment or a child subreaper',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-scope-'));
      let descendantPid: number | undefined;
      try {
        const moduleUrl = new URL('./owned-processes.ts', import.meta.url).href;
        const script = join(directory, 'builder.ts');
        const ancestor = join(directory, 'ancestor.ts');
        writeFileSync(
          script,
          [
            `import { createOwnedProcessScope } from ${JSON.stringify(moduleUrl)};`,
            "import { readFileSync } from 'node:fs';",
            "Object.defineProperty(process, 'getBuiltinModule', { value: () => undefined, configurable: true });",
            'const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });',
            "if (!(await scope.captureSpawnBaseline())) throw new Error('baseline unavailable');",
            "const child = scope.spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], {});",
            'const descendant = await new Promise<number>(resolve => {',
            "  child.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));",
            '});',
            'const stopped = await scope.stopSpawned(Date.now() + 3000);',
            'let alive = false;',
            'try {',
            '  const stat = readFileSync(`/proc/${descendant}/stat`, "utf8");',
            '  const state = stat.slice(stat.lastIndexOf(")") + 2).trim()[0];',
            '  alive = state !== "Z" && state !== "X" && state !== "x";',
            '} catch {}',
            'console.log(`RESULT ${stopped} ALIVE ${alive} PID ${descendant}`);',
          ].join('\n')
        );
        writeFileSync(
          ancestor,
          [
            "import { spawnSync } from 'node:child_process';",
            `const result = spawnSync(process.execPath, [${JSON.stringify(script)}], { stdio: 'inherit' });`,
            'process.exit(result.status ?? 1);',
          ].join('\n')
        );
        const result = spawnSync(process.execPath, [ancestor], {
          encoding: 'utf8',
          timeout: 10_000,
        });
        const match = /RESULT (\w+) ALIVE (\w+) PID (\d+)/.exec(result.stdout ?? '');
        descendantPid = match === null ? undefined : Number(match[3]);
        expect(result.status).toBe(0);
        expect(match?.[1]).toBe('false');
        expect(match?.[2]).toBe('false');
      } finally {
        if (descendantPid !== undefined) {
          try {
            process.kill(descendantPid, 'SIGKILL');
          } catch {
            // The descendant may already have stopped.
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'fails closed without a child subreaper even when a containment group exists',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-fail-closed-'));
      const groupDirectory = join(directory, 'group');
      const procsPath = join(groupDirectory, 'cgroup.procs');
      const eventsPath = join(groupDirectory, 'cgroup.events');
      mkdirSync(groupDirectory);
      writeFileSync(procsPath, '');
      writeFileSync(eventsPath, 'populated 0\n');
      let descendantPid: number | undefined;
      try {
        const moduleUrl = new URL('./owned-processes.ts', import.meta.url).href;
        const result = runUnderAncestor(
          directory,
          [
            `import { createOwnedProcessScope } from ${JSON.stringify(moduleUrl)};`,
            "import { constants, lstatSync, openSync, readFileSync } from 'node:fs';",
            "Object.defineProperty(process, 'getBuiltinModule', { value: () => undefined, configurable: true });",
            `const directory = ${JSON.stringify(groupDirectory)};`,
            'const stats = lstatSync(directory);',
            `const procs = openSync(${JSON.stringify(procsPath)}, constants.O_WRONLY);`,
            'const group = {',
            '  directory,',
            '  reference: directory,',
            '  dev: stats.dev,',
            '  ino: stats.ino,',
            '  descriptors: [procs],',
            '  procs,',
            '  procsReference: directory,',
            '};',
            'const scope = createOwnedProcessScope(undefined, { createGroup: () => group });',
            "if (!(await scope.captureSpawnBaseline())) throw new Error('baseline unavailable');",
            "const child = scope.spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], {});",
            'const descendant = await new Promise<number>(resolve => {',
            "  child.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));",
            '});',
            'const stopped = await scope.stopSpawned(Date.now() + 3000);',
            'let alive = false;',
            'try {',
            '  const stat = readFileSync(`/proc/${descendant}/stat`, "utf8");',
            '  const state = stat.slice(stat.lastIndexOf(")") + 2).trim()[0];',
            '  alive = state !== "Z" && state !== "X" && state !== "x";',
            '} catch {}',
            'console.log(`RESULT ${stopped} ALIVE ${alive} PID ${descendant}`);',
          ].join('\n')
        );
        const match = /RESULT (\w+) ALIVE (\w+) PID (\d+)/.exec(result.stdout ?? '');
        descendantPid = match === null ? undefined : Number(match[3]);
        expect(result.status).toBe(0);
        expect(match?.[1]).toBe('false');
        expect(match?.[2]).toBe('false');
      } finally {
        if (descendantPid !== undefined) {
          try {
            process.kill(descendantPid, 'SIGKILL');
          } catch {
            // The descendant may already have stopped.
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'keeps the child subreaper when dispose fails',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-dispose-'));
      let descendantPid: number | undefined;
      try {
        const moduleUrl = new URL('./owned-processes.ts', import.meta.url).href;
        const result = runUnderAncestor(
          directory,
          [
            `import { createOwnedProcessScope } from ${JSON.stringify(moduleUrl)};`,
            "import { readFileSync } from 'node:fs';",
            'const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });',
            "if (!(await scope.captureSpawnBaseline())) throw new Error('baseline unavailable');",
            "const child = scope.spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], {});",
            'const descendant = await new Promise<number>(resolve => {',
            "  child.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));",
            '});',
            'const disposed = scope.dispose();',
            'const stopped = await scope.stopSpawned(Date.now() + 3000);',
            'let alive = false;',
            'try {',
            '  const stat = readFileSync(`/proc/${descendant}/stat`, "utf8");',
            '  const state = stat.slice(stat.lastIndexOf(")") + 2).trim()[0];',
            '  alive = state !== "Z" && state !== "X" && state !== "x";',
            '} catch {}',
            'console.log(`RESULT ${disposed} ${stopped} ALIVE ${alive} PID ${descendant}`);',
          ].join('\n')
        );
        const match = /RESULT (\w+) (\w+) ALIVE (\w+) PID (\d+)/.exec(result.stdout ?? '');
        descendantPid = match === null ? undefined : Number(match[4]);
        expect(result.status).toBe(0);
        expect(match?.[1]).toBe('false');
        expect(match?.[2]).toBe('true');
        expect(match?.[3]).toBe('false');
      } finally {
        if (descendantPid !== undefined) {
          try {
            process.kill(descendantPid, 'SIGKILL');
          } catch {
            // The descendant may already have stopped.
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'deduplicates overlapping pre-spawn baseline captures',
    async () => {
      const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });
      try {
        const first = scope.captureSpawnBaseline();
        const second = scope.captureSpawnBaseline();
        expect(second).toBe(first);
        expect(await first).toBe(true);
      } finally {
        scope.releaseAbandoned();
      }
    }
  );

  it.skipIf(process.platform !== 'linux')(
    'reuses each teardown poll descendant scan while keeping fresh identity checks',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-teardown-scan-'));
      try {
        const result = runSpawnedTeardownProbe(directory, 'scan-count');
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('RESULT true SCANS 6 ');
        expect(result.stdout).toContain('SIGNALS ["SIGTERM","SIGKILL","SIGKILL"]');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'does not signal a descendant whose identity changes before signaling',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-teardown-identity-'));
      try {
        const result = runSpawnedTeardownProbe(directory, 'stale-identity');
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        const output = /RESULT (\w+) SCANS (\d+) SIGNALS (\[[^\]]*\]) STATS (\d+)/.exec(
          result.stdout ?? ''
        );
        expect(output?.[1]).toBe('false');
        expect(output?.[3]).toBe('[]');
        expect(Number(output?.[4])).toBeGreaterThan(2);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'does not signal a cgroup member whose process identity changed before signaling',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-cgroup-identity-'));
      let pids: number[] = [];
      try {
        const result = runCgroupSignalGuard(directory, 'identity');
        const match = /PIDS (\d+) (\d+)/.exec(result.stdout ?? '');
        pids = match === null ? [] : [Number(match[1]), Number(match[2])];
        const output = /SIGNALS (\[[^\]]*\]) PROCS (\d+) STATS (\d+)/.exec(result.stdout ?? '');
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('RESULT true ');
        expect(output?.[1]).toBe('[]');
        expect(Number(output?.[3])).toBeGreaterThanOrEqual(2);
      } finally {
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The process may already have stopped.
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'does not signal a cgroup member that left the group before signaling',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-cgroup-member-'));
      let pids: number[] = [];
      try {
        const result = runCgroupSignalGuard(directory, 'membership');
        const match = /PIDS (\d+) (\d+)/.exec(result.stdout ?? '');
        pids = match === null ? [] : [Number(match[1]), Number(match[2])];
        const output = /SIGNALS (\[[^\]]*\]) PROCS (\d+) STATS (\d+)/.exec(result.stdout ?? '');
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('RESULT true ');
        expect(output?.[1]).toBe('[]');
        expect(Number(output?.[2])).toBeGreaterThanOrEqual(2);
      } finally {
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The process may already have stopped.
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'signals contained cgroup members and requires empty occupancy before stopping',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'owned-processes-cgroup-'));
      const procsPath = join(directory, 'cgroup.procs');
      const eventsPath = join(directory, 'cgroup.events');
      const killPath = join(directory, 'cgroup.kill');
      writeFileSync(procsPath, '');
      writeFileSync(eventsPath, 'populated 0\n');
      writeFileSync(killPath, '');
      const procs = openSync(procsPath, constants.O_WRONLY);
      const kill = openSync(killPath, constants.O_WRONLY);
      const member = spawn('sleep', ['60'], { stdio: 'ignore' });
      await new Promise<void>((resolve, reject) => {
        member.once('spawn', () => resolve());
        member.once('error', reject);
      });
      const memberPid = member.pid;
      if (memberPid === undefined) throw new Error('member unavailable');
      const originalKill = process.kill.bind(process);
      const memberSignals: (string | number | undefined)[] = [];
      let memberKills = 0;
      const killSpy = spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid === memberPid) {
          memberSignals.push(signal);
          if (signal === 'SIGTERM') return true;
          if (signal === 'SIGKILL') {
            memberKills += 1;
            if (memberKills === 1) return true;
            writeFileSync(eventsPath, 'populated 0\n');
            writeFileSync(procsPath, '');
            return originalKill(pid, 'SIGKILL');
          }
        }
        return originalKill(pid, signal as NodeJS.Signals | number | undefined);
      });
      let scope: ReturnType<typeof createOwnedProcessScope> | undefined;
      try {
        const stats = lstatSync(directory);
        const group = {
          directory,
          reference: directory,
          dev: stats.dev,
          ino: stats.ino,
          descriptors: [procs, kill],
          procs,
          procsReference: directory,
          kill,
        };
        scope = createOwnedProcessScope(undefined, { createGroup: () => group });
        expect(await scope.captureSpawnBaseline()).toBe(true);
        const child = scope.spawn('true', [], {});
        await new Promise<void>(resolve => child.once('close', () => resolve()));
        writeFileSync(procsPath, `${memberPid}\n`);
        writeFileSync(eventsPath, 'populated 1\n');

        expect(await scope.stopSpawned(Date.now() + 5_000)).toBe(true);

        expect(memberSignals).toEqual(['SIGTERM', 'SIGKILL', 'SIGKILL']);
        expect(memberKills).toBe(2);
        expect(readFileSync(killPath, 'utf8')).toBe('1');
      } finally {
        killSpy.mockRestore();
        scope?.releaseAbandoned();
        try {
          closeSync(procs);
        } catch {
          // The scope may already have closed the descriptor.
        }
        try {
          closeSync(kill);
        } catch {
          // The scope may already have closed the descriptor.
        }
        if (member.exitCode === null && member.signalCode === null) {
          member.kill('SIGKILL');
          await new Promise<void>(resolve => member.once('exit', () => resolve()));
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000
  );
});

describe('owned process scope ungated spawn environment', () => {
  const collect = async (
    child: ReturnType<ReturnType<typeof createOwnedProcessScope>['spawn']>
  ) => {
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    await new Promise<void>((resolve, reject) => {
      child.once('close', () => resolve());
      child.once('error', reject);
    });
    return stdout;
  };

  it('merges postGateEnv over explicit env without leaking parent env', async () => {
    const saved = process.env.KILO_TEST_PARENT_ONLY;
    process.env.KILO_TEST_PARENT_ONLY = 'parent';
    const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });
    try {
      const child = scope.spawn(
        'sh',
        [
          '-c',
          'printf "%s|%s|%s|%s" "${KILO_TEST_EXPLICIT-unset}" "${KILO_TEST_COLLIDING-unset}" "${KILO_TEST_POST-unset}" "${KILO_TEST_PARENT_ONLY-unset}"',
        ],
        {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            KILO_TEST_EXPLICIT: 'explicit',
            KILO_TEST_COLLIDING: 'from-options',
          },
          postGateEnv: {
            KILO_TEST_COLLIDING: 'from-post',
            KILO_TEST_POST: 'post',
          },
        }
      );
      expect(await collect(child)).toBe('explicit|from-post|post|unset');
    } finally {
      scope.releaseAbandoned();
      if (saved === undefined) delete process.env.KILO_TEST_PARENT_ONLY;
      else process.env.KILO_TEST_PARENT_ONLY = saved;
    }
  });

  it('merges postGateEnv over inherited process env when env is omitted', async () => {
    const savedKeep = process.env.KILO_TEST_PARENT_KEEP;
    const savedColliding = process.env.KILO_TEST_PARENT_COLLIDING;
    process.env.KILO_TEST_PARENT_KEEP = 'parent';
    process.env.KILO_TEST_PARENT_COLLIDING = 'parent-value';
    const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });
    try {
      const child = scope.spawn(
        'sh',
        [
          '-c',
          'printf "%s|%s|%s" "${KILO_TEST_PARENT_KEEP-unset}" "${KILO_TEST_PARENT_COLLIDING-unset}" "${KILO_TEST_POST-unset}"',
        ],
        {
          postGateEnv: {
            KILO_TEST_PARENT_COLLIDING: 'from-post',
            KILO_TEST_POST: 'post',
          },
        }
      );
      expect(await collect(child)).toBe('parent|from-post|post');
    } finally {
      scope.releaseAbandoned();
      if (savedKeep === undefined) delete process.env.KILO_TEST_PARENT_KEEP;
      else process.env.KILO_TEST_PARENT_KEEP = savedKeep;
      if (savedColliding === undefined) delete process.env.KILO_TEST_PARENT_COLLIDING;
      else process.env.KILO_TEST_PARENT_COLLIDING = savedColliding;
    }
  });

  it('keeps explicit and inherited env unchanged when postGateEnv is omitted', async () => {
    const saved = process.env.KILO_TEST_PARENT_KEEP;
    process.env.KILO_TEST_PARENT_KEEP = 'parent';
    const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });
    try {
      const explicit = scope.spawn('sh', ['-c', 'printf "%s" "${KILO_TEST_EXPLICIT-unset}"'], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', KILO_TEST_EXPLICIT: 'explicit' },
      });
      expect(await collect(explicit)).toBe('explicit');

      const inherited = scope.spawn(
        'sh',
        ['-c', 'printf "%s" "${KILO_TEST_PARENT_KEEP-unset}"'],
        {}
      );
      expect(await collect(inherited)).toBe('parent');
    } finally {
      scope.releaseAbandoned();
      if (saved === undefined) delete process.env.KILO_TEST_PARENT_KEEP;
      else process.env.KILO_TEST_PARENT_KEEP = saved;
    }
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
