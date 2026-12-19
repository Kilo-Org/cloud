import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  isKiloServerProcess,
  pidStillMatches,
  readMemTotalBytes,
  readProcessEntries,
  readProcessTable,
} from './tool-cgroup';
import { ensureOomScoreAdj } from './control/workload-cgroup';

const MEM_TOTAL_KB = 6333912;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tool-cgroup-test-'));
  tempDirs.push(dir);
  return dir;
}

type FakeProcess = { pid: number; ppid: number; argv: string[]; cgroup?: string };

function makeProcRoot(processes: FakeProcess[], memTotalKb = MEM_TOTAL_KB): string {
  const root = makeTempDir();
  writeFileSync(join(root, 'meminfo'), `MemTotal:        ${memTotalKb} kB\nMemFree: 1 kB\n`);
  for (const proc of processes) {
    const dir = join(root, String(proc.pid));
    mkdirSync(dir);
    writeFileSync(join(dir, 'stat'), `${proc.pid} (${proc.argv[0] ?? 'x'}) S ${proc.ppid} 1 1 0`);
    writeFileSync(join(dir, 'cmdline'), proc.argv.join('\0') + '\0');
    writeFileSync(join(dir, 'cgroup'), proc.cgroup ?? '0::/cloudchamber_v2/abc_oci');
  }
  return root;
}

/** Wrapper (100) → kilo shim (101) → kilo server (102) → bash (103) → tsc (104); wrapper → git (105). */
const PROCESS_TREE: FakeProcess[] = [
  { pid: 1, ppid: 0, argv: ['sandbox'] },
  { pid: 100, ppid: 1, argv: ['bun', '/usr/local/bin/kilocode-wrapper.js'] },
  { pid: 101, ppid: 100, argv: ['node', '/usr/local/bin/kilo', 'serve', '--hostname=127.0.0.1'] },
  { pid: 102, ppid: 101, argv: ['/usr/local/lib/kilo/.kilo', 'serve', '--hostname=127.0.0.1'] },
  { pid: 103, ppid: 102, argv: ['bash', '-c', 'pnpm --filter web typecheck'] },
  { pid: 104, ppid: 103, argv: ['node', '/repo/node_modules/.bin/tsc', '--noEmit'] },
  { pid: 105, ppid: 100, argv: ['git', 'commit', '-m', 'x'] },
  { pid: 200, ppid: 1, argv: ['bash'] },
];

describe('readMemTotalBytes', () => {
  it('parses MemTotal from meminfo', () => {
    const procRoot = makeProcRoot([]);
    expect(readMemTotalBytes(procRoot)).toBe(MEM_TOTAL_KB * 1024);
  });

  it('returns undefined when meminfo is missing', () => {
    expect(readMemTotalBytes(makeTempDir())).toBeUndefined();
  });
});

describe('isKiloServerProcess', () => {
  it('matches the kilo serve chain through shims and re-execs', () => {
    expect(isKiloServerProcess(['node', '/usr/local/bin/kilo', 'serve', '--port=0'])).toBe(true);
    expect(isKiloServerProcess(['/usr/local/lib/kilo/.kilo', 'serve'])).toBe(true);
    expect(isKiloServerProcess(['kilo', 'serve'])).toBe(true);
    expect(isKiloServerProcess(['/usr/local/bin/kilo2', 'serve', '--port=0'])).toBe(true);
    expect(isKiloServerProcess(['node', '/usr/local/bin/.kilo2', 'serve'])).toBe(true);
  });

  it('does not match tool commands', () => {
    expect(isKiloServerProcess(['bash', '-c', 'pnpm typecheck'])).toBe(false);
    expect(isKiloServerProcess(['npx', 'serve'])).toBe(false);
    // 'serve' inside a shell string is not a standalone argv token
    expect(isKiloServerProcess(['bash', '-c', 'echo kilo serve'])).toBe(false);
    expect(isKiloServerProcess(['bash', '-c', 'echo kilo2 serve'])).toBe(false);
    // 'kilo' beyond the executable/script positions does not qualify
    expect(isKiloServerProcess(['node', 'tool.js', 'build', 'serve', '--dir=/kilo'])).toBe(false);
    // a script merely named after kilo is not the real binary basename
    expect(isKiloServerProcess(['node', '/tmp/my-kilo-tool.js', 'serve'])).toBe(false);
    // 'serve' must immediately follow the binary, not just appear somewhere in argv
    expect(isKiloServerProcess(['/usr/local/bin/kilo', '--flag', 'serve'])).toBe(false);
    expect(isKiloServerProcess([])).toBe(false);
  });
});

describe('readProcessEntries', () => {
  it('reads only the requested pids', async () => {
    const table = await readProcessEntries(makeProcRoot(PROCESS_TREE), [103, 105]);
    expect([...table.keys()].sort((a, b) => a - b)).toEqual([103, 105]);
    expect(table.get(105)).toEqual({ pid: 105, ppid: 100, argv: ['git', 'commit', '-m', 'x'] });
  });

  it('does no filesystem work for an empty pid list', async () => {
    expect((await readProcessEntries(join(makeTempDir(), 'missing'), [])).size).toBe(0);
  });
});

describe('ensureOomScoreAdj', () => {
  it('writes asynchronously only when the value changes', async () => {
    const procRoot = makeTempDir();
    const dir = join(procRoot, '42');
    mkdirSync(dir);
    const file = join(dir, 'oom_score_adj');
    writeFileSync(file, '-1000\n');
    let verifies = 0;

    expect(
      await ensureOomScoreAdj(42, '-1000', {
        procRoot,
        verify: async () => {
          verifies += 1;
          return true;
        },
      })
    ).toBe(true);
    expect(verifies).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('-1000\n');

    expect(
      await ensureOomScoreAdj(42, '0', {
        procRoot,
        verify: async () => {
          verifies += 1;
          return true;
        },
      })
    ).toBe(true);
    expect(verifies).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('0');
  });

  it('does not write when identity verification fails', async () => {
    const procRoot = makeTempDir();
    const dir = join(procRoot, '42');
    mkdirSync(dir);
    const file = join(dir, 'oom_score_adj');
    writeFileSync(file, '-1000\n');

    expect(
      await ensureOomScoreAdj(42, '0', {
        procRoot,
        verify: async () => false,
      })
    ).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('-1000\n');
  });
});

describe('readProcessTable', () => {
  it('reads pid, ppid and argv from /proc', async () => {
    const table = await readProcessTable(makeProcRoot(PROCESS_TREE));
    expect(table.size).toBe(PROCESS_TREE.length);
    expect(table.get(103)).toEqual({
      pid: 103,
      ppid: 102,
      argv: ['bash', '-c', 'pnpm --filter web typecheck'],
    });
  });

  it('pidStillMatches accepts an unchanged process and rejects reuse, exec and exit', async () => {
    const procRoot = makeProcRoot([{ pid: 42, ppid: 7, argv: ['git', 'status'] }]);
    const snapshot = { pid: 42, ppid: 7, argv: ['git', 'status'] };
    expect(await pidStillMatches(procRoot, snapshot)).toBe(true);
    // pid reused by a child of a different parent
    writeFileSync(join(procRoot, '42', 'stat'), '42 (git) S 9 1 1 0');
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
    // exec()ed into a different command since the snapshot
    writeFileSync(join(procRoot, '42', 'stat'), '42 (git) S 7 1 1 0');
    writeFileSync(join(procRoot, '42', 'cmdline'), 'node\0tsc\0');
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
    // exited
    rmSync(join(procRoot, '42'), { recursive: true, force: true });
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
  });

  it('handles a comm containing spaces and parens', async () => {
    const procRoot = makeTempDir();
    const dir = join(procRoot, '42');
    mkdirSync(dir);
    writeFileSync(join(dir, 'stat'), '42 (weird (name) x) S 7 1 1 0');
    writeFileSync(join(dir, 'cmdline'), 'weird\0');
    const table = await readProcessTable(procRoot);
    expect(table.get(42)?.ppid).toBe(7);
  });
});
