import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { RUNTIME_HARNESSES } from '../../src/shared/control-plane-runtime-contract.js';
import {
  PROC_READ_CONCURRENCY,
  isKiloServerProcess,
  isTrustedKiloServerExe,
  kiloServerBasenames,
  parseTcpListeners,
  pidStillMatches,
  readListenerIdentities,
  readListenerOwnership,
  readListeningSocketInodes,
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

type FakeProcess = {
  pid: number;
  ppid: number;
  argv: string[];
  exe?: string;
  cgroup?: string;
  startTime?: string;
  socketInodes?: number[];
};

function statLine(proc: FakeProcess): string {
  if (proc.startTime === undefined) {
    return `${proc.pid} (${proc.argv[0] ?? 'x'}) S ${proc.ppid} 1 1 0`;
  }
  const zeros = '0 '.repeat(15);
  return `${proc.pid} (${proc.argv[0] ?? 'x'}) S ${proc.ppid} 1 1 ${zeros}${proc.startTime}`;
}

function makeProcRoot(processes: FakeProcess[], memTotalKb = MEM_TOTAL_KB): string {
  const root = makeTempDir();
  writeFileSync(join(root, 'meminfo'), `MemTotal:        ${memTotalKb} kB\nMemFree: 1 kB\n`);
  for (const proc of processes) {
    const dir = join(root, String(proc.pid));
    mkdirSync(dir);
    writeFileSync(join(dir, 'stat'), statLine(proc));
    writeFileSync(join(dir, 'cmdline'), proc.argv.join('\0') + '\0');
    writeFileSync(join(dir, 'cgroup'), proc.cgroup ?? '0::/cloudchamber_v2/abc_oci');
    if (proc.exe !== undefined) symlinkSync(proc.exe, join(dir, 'exe'));
    if (proc.socketInodes !== undefined) {
      mkdirSync(join(dir, 'fd'));
      for (const [index, inode] of proc.socketInodes.entries()) {
        symlinkSync(`socket:[${inode}]`, join(dir, 'fd', String(index + 3)));
      }
    }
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
  {
    pid: 103,
    ppid: 102,
    argv: ['bash', '-c', 'pnpm --filter web typecheck'],
    exe: '/usr/bin/bash',
  },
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
  it('matches a Kilo server executable with serve argv', () => {
    expect(
      isKiloServerProcess(['/usr/local/bin/kilo', 'serve', '--port=0'], '/usr/local/bin/kilo')
    ).toBe(true);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/kilo')).toBe(true);
    expect(
      isKiloServerProcess(['/usr/local/lib/kilo/.kilo', 'serve'], '/usr/local/lib/kilo/.kilo')
    ).toBe(true);
    expect(
      isKiloServerProcess(['/opt/kilo-cloud/cli/kilo2', 'serve'], '/opt/kilo-cloud/cli/kilo2')
    ).toBe(true);
    expect(isKiloServerProcess(['/usr/bin/.kilo2', 'serve'], '/usr/bin/.kilo2')).toBe(true);
  });

  it('recognizes every harness in the shared runtime contract in both basename forms', () => {
    for (const harness of RUNTIME_HARNESSES) {
      for (const basename of [harness, `.${harness}`]) {
        const exe = `/usr/local/bin/${basename}`;
        expect(isKiloServerProcess([exe, 'serve'], exe)).toBe(true);
        expect(isTrustedKiloServerExe(exe)).toBe(true);
      }
    }
  });

  it('derives accepted basenames from any runtime harness list', () => {
    const basenames = kiloServerBasenames(['kilo', 'kilo2', 'kilo3']);
    expect(basenames).toEqual(new Set(['kilo', '.kilo', 'kilo2', '.kilo2', 'kilo3', '.kilo3']));
  });

  it('rejects argv forms, interpreters, and unlisted or missing executable paths', () => {
    // interpreter shims execute the interpreter kernel-side, not the script
    expect(isKiloServerProcess(['node', '/usr/local/bin/kilo', 'serve'], '/usr/bin/node')).toBe(
      false
    );
    // argv overrides with a Kilo-looking name
    expect(isKiloServerProcess(['kilo', 'serve'], '/tmp/kilo')).toBe(false);
    expect(isKiloServerProcess(['/workspace/kilo', 'serve'], '/workspace/kilo')).toBe(false);
    // missing, deleted, and traversal executable paths fail closed
    expect(isKiloServerProcess(['kilo', 'serve'], undefined)).toBe(false);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/kilo (deleted)')).toBe(false);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/../bin/kilo')).toBe(false);
    expect(isKiloServerProcess(['kilo', 'serve'], '/usr/local/bin/kilo\0')).toBe(false);
    // argv[0] must itself be the Kilo server basename before `serve`
    expect(isKiloServerProcess(['bash', 'serve'], '/usr/local/bin/kilo')).toBe(false);
    expect(
      isKiloServerProcess(['node', '/usr/local/bin/kilo', 'serve'], '/usr/local/bin/kilo')
    ).toBe(false);
    expect(isKiloServerProcess(['bash', '-c', 'echo kilo serve'], '/usr/local/bin/kilo')).toBe(
      false
    );
    expect(isKiloServerProcess(['bash', '-c', 'echo kilo2 serve'], '/usr/bin/bash')).toBe(false);
    expect(isKiloServerProcess(['npx', 'serve'], '/usr/bin/npx')).toBe(false);
    expect(
      isKiloServerProcess(['/usr/local/bin/kilo', '--flag', 'serve'], '/usr/local/bin/kilo')
    ).toBe(false);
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

  it('resolves /proc/<pid>/exe and start time and omits missing fields', async () => {
    const table = await readProcessEntries(
      makeProcRoot([
        {
          pid: 10,
          ppid: 1,
          argv: ['/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/kilo',
          startTime: '12345',
        },
        { pid: 11, ppid: 1, argv: ['bash'] },
      ]),
      [10, 11]
    );
    expect(table.get(10)?.exe).toBe('/usr/local/bin/kilo');
    expect(table.get(10)?.startTime).toBe('12345');
    expect('exe' in (table.get(11) ?? {})).toBe(false);
    expect('startTime' in (table.get(11) ?? {})).toBe(false);
  });

  it('does no filesystem work for an empty pid list', async () => {
    expect((await readProcessEntries(join(makeTempDir(), 'missing'), [])).size).toBe(0);
  });

  it('reads only stat fields in stat-only mode and rejects partial entries for identity checks', async () => {
    const procRoot = makeProcRoot([
      {
        pid: 42,
        ppid: 7,
        argv: ['git', 'status'],
        exe: '/usr/bin/git',
        startTime: '123',
      },
    ]);
    let cmdlineReads = 0;
    let exeReads = 0;
    const table = await readProcessEntries(procRoot, [42], {
      statOnly: true,
      readFile: async path => {
        if (path.endsWith('/cmdline')) cmdlineReads += 1;
        return readFile(path, 'utf8');
      },
      readLink: async () => {
        exeReads += 1;
        throw new Error('stat-only read accessed exe');
      },
    });
    const entry = table.get(42);
    expect(entry).toEqual({
      pid: 42,
      ppid: 7,
      argv: [],
      startTime: '123',
      statOnly: true,
    });
    expect(cmdlineReads).toBe(0);
    expect(exeReads).toBe(0);
    expect(await pidStillMatches(procRoot, entry!)).toBe(false);
  });

  it('bounds peak in-flight readFile concurrency to PROC_READ_CONCURRENCY', async () => {
    const processes: FakeProcess[] = Array.from({ length: 48 }, (_, index) => ({
      pid: 1000 + index,
      ppid: 1,
      argv: ['worker'],
    }));
    const procRoot = makeProcRoot(processes);
    let inFlight = 0;
    let peak = 0;
    const trackedReadFile = async (path: string): Promise<string> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise(resolve => setTimeout(resolve, 1));
        return await readFile(path, 'utf8');
      } finally {
        inFlight -= 1;
      }
    };
    const table = await readProcessEntries(
      procRoot,
      processes.map(process => process.pid),
      { readFile: trackedReadFile }
    );
    expect(table.size).toBe(processes.length);
    expect(peak).toBeLessThanOrEqual(PROC_READ_CONCURRENCY);
    expect(peak).toBe(PROC_READ_CONCURRENCY);
  });

  it('honors a custom concurrency limit', async () => {
    const processes: FakeProcess[] = Array.from({ length: 20 }, (_, index) => ({
      pid: 2000 + index,
      ppid: 1,
      argv: ['worker'],
    }));
    const procRoot = makeProcRoot(processes);
    let inFlight = 0;
    let peak = 0;
    const table = await readProcessEntries(
      procRoot,
      processes.map(process => process.pid),
      {
        concurrency: 3,
        readFile: async path => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          try {
            await new Promise(resolve => setTimeout(resolve, 1));
            return await readFile(path, 'utf8');
          } finally {
            inFlight -= 1;
          }
        },
      }
    );
    expect(table.size).toBe(processes.length);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBe(3);
  });

  it('deduplicates pids and skips processes that exit mid-read', async () => {
    const procRoot = makeProcRoot([
      { pid: 10, ppid: 1, argv: ['live'] },
      { pid: 11, ppid: 1, argv: ['gone'] },
    ]);
    const statReads = new Map<string, number>();
    const table = await readProcessEntries(procRoot, [10, 10, 11], {
      concurrency: 2,
      readFile: async path => {
        statReads.set(path, (statReads.get(path) ?? 0) + 1);
        if (path.endsWith('/11/stat')) {
          throw new Error('ENOENT');
        }
        return readFile(path, 'utf8');
      },
    });
    expect([...table.keys()]).toEqual([10]);
    expect(statReads.get(join(procRoot, '10', 'stat'))).toBe(1);
  });

  it('parses only listening TCP entries with hex ports and positive inodes', () => {
    const header =
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode';
    const line = (local: string, state: string, inode: string) =>
      `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 0 0 ${inode} 1 0000000000000000 100 0 0 10 0`;
    expect(
      parseTcpListeners(
        [
          header,
          line('0100007F:1388', '0A', '30'),
          line('00000000000000000000000000000000:1F90', '0A', '31'),
          line('0100007F:1388', '01', '32'),
          line('0100007F:0000', '0A', '33'),
          line('0100007F:10000', '0A', '34'),
          line('0100007F:1388', '0A', '0'),
          'malformed',
        ].join('\n')
      )
    ).toEqual([
      { inode: 30, port: 5000 },
      { inode: 31, port: 8080 },
    ]);
  });

  it('reads listening socket inodes for the requested port only', async () => {
    const root = makeTempDir();
    mkdirSync(join(root, 'net'));
    writeFileSync(
      join(root, 'net', 'tcp'),
      [
        '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
        '   0: 0100007F:1388 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 30 1 0000000000000000 100 0 0 10 0',
        '   1: 0100007F:1388 0100007F:9999 01 00000000:00000000 00:00000000 00000000 0 0 31 1 0000000000000000 100 0 0 10 0',
        '   2: 0100007F:1389 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 32 1 0000000000000000 100 0 0 10 0',
      ].join('\n')
    );
    expect([...(await readListeningSocketInodes(root, 5000))]).toEqual([30]);
  });
});

describe('readListenerIdentities', () => {
  function listenerProcRoot(processes: FakeProcess[], tcpLines: string[]): string {
    const root = makeProcRoot(processes);
    mkdirSync(join(root, 'net'));
    writeFileSync(join(root, 'net', 'tcp'), tcpLines.join('\n'));
    return root;
  }

  function tcpLine(port: number, inode: number): string {
    const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
    return `   0: 0100007F:${hexPort} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 ${inode} 1 0000000000000000 100 0 0 10 0`;
  }

  it('records only descendants holding the runtime listener port', async () => {
    const procRoot = listenerProcRoot(
      [
        {
          pid: 100,
          ppid: 1,
          argv: ['node', '/usr/local/bin/kilo', 'serve'],
          exe: '/usr/bin/node',
          startTime: '400',
        },
        {
          pid: 101,
          ppid: 100,
          argv: ['/usr/local/lib/kilo/.kilo', 'serve'],
          exe: '/usr/local/lib/kilo/.kilo',
          startTime: '500',
          socketInodes: [30],
        },
        {
          pid: 102,
          ppid: 100,
          argv: ['/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/kilo',
          startTime: '501',
          socketInodes: [31],
        },
        {
          pid: 103,
          ppid: 100,
          argv: ['bash', '-c', 'true'],
          exe: '/usr/bin/bash',
          startTime: '502',
        },
        {
          pid: 200,
          ppid: 1,
          argv: ['/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/kilo',
          startTime: '503',
          socketInodes: [30],
        },
      ],
      [tcpLine(5000, 30), tcpLine(3000, 31)]
    );
    const table = await readProcessEntries(procRoot, [100, 101, 102, 103, 200]);

    expect(await readListenerIdentities({ procRoot, port: 5000, rootPid: 100, table })).toEqual([
      '101:500',
    ]);
  });

  it('does not record the root process or an unrelated listening process', async () => {
    const procRoot = listenerProcRoot(
      [
        {
          pid: 100,
          ppid: 1,
          argv: ['/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/kilo',
          startTime: '400',
          socketInodes: [30],
        },
        {
          pid: 200,
          ppid: 1,
          argv: ['node', 'server.js'],
          exe: '/usr/bin/node',
          startTime: '500',
          socketInodes: [30],
        },
      ],
      [tcpLine(5000, 30)]
    );
    const table = await readProcessEntries(procRoot, [100, 200]);

    expect(await readListenerIdentities({ procRoot, port: 5000, rootPid: 100, table })).toEqual([]);
    expect(await readListenerOwnership({ procRoot, port: 5000, rootPid: 100, table })).toEqual({
      identities: [],
      rootOwnsListener: true,
      ambiguous: false,
    });
  });

  it('leaves the server chain unset when two descendants hold the listener socket', async () => {
    const procRoot = listenerProcRoot(
      [
        {
          pid: 100,
          ppid: 1,
          argv: ['node', '/usr/local/bin/kilo', 'serve'],
          exe: '/usr/bin/node',
          startTime: '400',
        },
        {
          pid: 101,
          ppid: 100,
          argv: ['/usr/local/lib/kilo/.kilo', 'serve'],
          exe: '/usr/local/lib/kilo/.kilo',
          startTime: '500',
          socketInodes: [30],
        },
        {
          pid: 102,
          ppid: 100,
          argv: ['/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/kilo',
          startTime: '501',
          socketInodes: [30],
        },
      ],
      [tcpLine(5000, 30)]
    );
    const table = await readProcessEntries(procRoot, [100, 101, 102]);

    expect(await readListenerIdentities({ procRoot, port: 5000, rootPid: 100, table })).toEqual([]);
    expect(await readListenerOwnership({ procRoot, port: 5000, rootPid: 100, table })).toEqual({
      identities: [],
      rootOwnsListener: false,
      ambiguous: true,
    });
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

  it('pidStillMatches rejects a reused pid with a different start time', async () => {
    const procRoot = makeProcRoot([
      { pid: 42, ppid: 7, argv: ['git', 'status'], startTime: '100' },
    ]);
    const snapshot = (await readProcessEntries(procRoot, [42])).get(42)!;
    writeFileSync(
      join(procRoot, '42', 'stat'),
      statLine({ pid: 42, ppid: 7, argv: ['git', 'status'], startTime: '200' })
    );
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
