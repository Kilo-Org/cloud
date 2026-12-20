import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  isKiloServerProcess,
  isTrustedKiloServerExe,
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

type FakeProcess = { pid: number; ppid: number; argv: string[]; exe?: string; cgroup?: string };

function makeProcRoot(processes: FakeProcess[], memTotalKb = MEM_TOTAL_KB): string {
  const root = makeTempDir();
  writeFileSync(join(root, 'meminfo'), `MemTotal:        ${memTotalKb} kB\nMemFree: 1 kB\n`);
  for (const proc of processes) {
    const dir = join(root, String(proc.pid));
    mkdirSync(dir);
    writeFileSync(join(dir, 'stat'), `${proc.pid} (${proc.argv[0] ?? 'x'}) S ${proc.ppid} 1 1 0`);
    writeFileSync(join(dir, 'cmdline'), proc.argv.join('\0') + '\0');
    writeFileSync(join(dir, 'cgroup'), proc.cgroup ?? '0::/cloudchamber_v2/abc_oci');
    if (proc.exe !== undefined) symlinkSync(proc.exe, join(dir, 'exe'));
  }
  return root;
}

/** Wrapper (100) → kilo shim (101) → kilo server (102) → bash (103) → tsc (104); wrapper → git (105). */
const PROCESS_TREE: FakeProcess[] = [
  { pid: 1, ppid: 0, argv: ['sandbox'], exe: '/usr/local/bin/sandbox' },
  { pid: 100, ppid: 1, argv: ['bun', '/usr/local/bin/kilocode-wrapper.js'], exe: '/usr/bin/bun' },
  {
    pid: 101,
    ppid: 100,
    argv: ['node', '/usr/local/bin/kilo', 'serve', '--hostname=127.0.0.1'],
    exe: '/usr/local/bin/kilo',
  },
  {
    pid: 102,
    ppid: 101,
    argv: ['/usr/local/lib/kilo/.kilo', 'serve', '--hostname=127.0.0.1'],
    exe: '/usr/local/lib/kilo/.kilo',
  },
  { pid: 103, ppid: 102, argv: ['bash', '-c', 'pnpm --filter web typecheck'], exe: '/usr/bin/bash' },
  {
    pid: 104,
    ppid: 103,
    argv: ['node', '/repo/node_modules/.bin/tsc', '--noEmit'],
    exe: '/usr/local/bin/node',
  },
  { pid: 105, ppid: 100, argv: ['git', 'commit', '-m', 'x'], exe: '/usr/bin/git' },
  { pid: 200, ppid: 1, argv: ['bash'], exe: '/usr/bin/bash' },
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
  it('matches a trusted Kilo server executable with serve argv', () => {
    expect(
      isKiloServerProcess(['/usr/local/bin/kilo', 'serve', '--port=0'], '/usr/local/bin/kilo')
    ).toBe(true);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/kilo')).toBe(true);
    expect(isKiloServerProcess(['/usr/local/lib/kilo/.kilo', 'serve'], '/usr/local/lib/kilo/.kilo')).toBe(
      true
    );
    expect(
      isKiloServerProcess(['/opt/kilo-cloud/cli/kilo2', 'serve'], '/opt/kilo-cloud/cli/kilo2')
    ).toBe(true);
    expect(isKiloServerProcess(['/usr/bin/.kilo2', 'serve'], '/usr/bin/.kilo2')).toBe(true);
  });

  it('rejects spoofed argv, interpreters, and untrusted or missing exe', () => {
    // interpreter shims execute the interpreter kernel-side, not the script
    expect(isKiloServerProcess(['node', '/usr/local/bin/kilo', 'serve'], '/usr/bin/node')).toBe(false);
    // exec -a / process.title spoofing with a trusted-looking argv
    expect(isKiloServerProcess(['kilo', 'serve'], '/tmp/kilo')).toBe(false);
    expect(isKiloServerProcess(['/workspace/kilo', 'serve'], '/workspace/kilo')).toBe(false);
    // missing, deleted, and traversal exe paths fail closed
    expect(isKiloServerProcess(['kilo', 'serve'], undefined)).toBe(false);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/kilo (deleted)')).toBe(false);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/../bin/kilo')).toBe(false);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/kilo\0')).toBe(false);
    // argv[0] must itself be the Kilo server basename before `serve`
    expect(isKiloServerProcess(['bash', 'serve'], '/usr/local/bin/kilo')).toBe(false);
    expect(isKiloServerProcess(['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo')).toBe(
      false
    );
    expect(isKiloServerProcess(['bash', '-c', 'echo kilo serve'], '/usr/local/bin/kilo')).toBe(false);
    expect(isKiloServerProcess(['bash', '-c', 'echo kilo2 serve'], '/usr/bin/bash')).toBe(false);
    expect(isKiloServerProcess(['npx', 'serve'], '/usr/bin/npx')).toBe(false);
    expect(isKiloServerProcess(['/usr/local/bin/kilo', '--flag', 'serve'], '/usr/local/bin/kilo')).toBe(
      false
    );
    expect(isKiloServerProcess([], '/usr/local/bin/kilo')).toBe(false);
  });
});

describe('isTrustedKiloServerExe', () => {
  it('accepts only normalized platform-owned Kilo server binaries', () => {
    expect(isTrustedKiloServerExe('/usr/local/bin/kilo')).toBe(true);
    expect(isTrustedKiloServerExe('/usr/local/lib/kilo/.kilo2')).toBe(true);
    expect(isTrustedKiloServerExe('/usr/bin/kilo')).toBe(true);
    expect(isTrustedKiloServerExe('/opt/kilo-cloud/cli/kilo')).toBe(true);
    expect(isTrustedKiloServerExe('relative/kilo')).toBe(false);
    expect(isTrustedKiloServerExe('/tmp/kilo')).toBe(false);
    expect(isTrustedKiloServerExe('/workspace/kilo')).toBe(false);
    expect(isTrustedKiloServerExe('/usr/local/bin/other')).toBe(false);
    expect(isTrustedKiloServerExe('/usr/local/bin/kilo (deleted)')).toBe(false);
  });
});

describe('readProcessEntries', () => {
  it('reads only the requested pids', async () => {
    const table = await readProcessEntries(makeProcRoot(PROCESS_TREE), [103, 105]);
    expect([...table.keys()].sort((a, b) => a - b)).toEqual([103, 105]);
    expect(table.get(105)).toEqual({
      pid: 105,
      ppid: 100,
      argv: ['git', 'commit', '-m', 'x'],
      exe: '/usr/bin/git',
    });
  });

  it('resolves /proc/<pid>/exe and omits it when unreadable', async () => {
    const table = await readProcessEntries(
      makeProcRoot([
        { pid: 10, ppid: 1, argv: ['/usr/local/bin/kilo', 'serve'], exe: '/usr/local/bin/kilo' },
        { pid: 11, ppid: 1, argv: ['bash'] },
      ]),
      [10, 11]
    );
    expect(table.get(10)?.exe).toBe('/usr/local/bin/kilo');
    expect('exe' in (table.get(11) ?? {})).toBe(false);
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
  it('reads pid, ppid, argv, and exe from /proc', async () => {
    const table = await readProcessTable(makeProcRoot(PROCESS_TREE));
    expect(table.size).toBe(PROCESS_TREE.length);
    expect(table.get(103)).toEqual({
      pid: 103,
      ppid: 102,
      argv: ['bash', '-c', 'pnpm --filter web typecheck'],
      exe: '/usr/bin/bash',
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

  it('pidStillMatches rejects an exe swap that kept ppid and argv', async () => {
    const procRoot = makeProcRoot([
      { pid: 42, ppid: 7, argv: ['/usr/local/bin/kilo', 'serve'], exe: '/usr/local/bin/kilo' },
    ]);
    const table = await readProcessEntries(procRoot, [42]);
    const snapshot = table.get(42)!;
    expect(await pidStillMatches(procRoot, snapshot)).toBe(true);
    rmSync(join(procRoot, '42', 'exe'));
    symlinkSync('/tmp/kilo', join(procRoot, '42', 'exe'));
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
