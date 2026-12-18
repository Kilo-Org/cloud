import { afterEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  classifyProcesses,
  isKiloServerProcess,
  isTrustedExecutableFile,
  parseToolCgroupConfig,
  pidStillMatches,
  readMemTotalBytes,
  readProcessEntries,
  readProcessTable,
  startToolCgroup,
  stripProcessEnvironmentOverrides,
  ToolCgroupManager,
  type ToolCgroupConfig,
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

function makeCgroupRoot(): string {
  const root = makeTempDir();
  writeFileSync(join(root, 'cgroup.subtree_control'), 'cpuset cpu io memory pids');
  return root;
}

type FakeProcess = {
  pid: number;
  ppid: number;
  argv: string[];
  cgroup?: string;
  exe?: string;
  startedAt?: number;
  environment?: string[];
};

function statLine(pid: number, ppid: number, comm: string, startedAt: number): string {
  const fields = [
    'S',
    String(ppid),
    '1',
    '1',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    String(startedAt),
    '0',
    '0',
  ];
  return `${pid} (${comm}) ${fields.join(' ')}`;
}

function makeProcRoot(processes: FakeProcess[], memTotalKb = MEM_TOTAL_KB): string {
  const root = makeTempDir();
  writeFileSync(join(root, 'meminfo'), `MemTotal:        ${memTotalKb} kB\nMemFree: 1 kB\n`);
  for (const proc of processes) {
    const dir = join(root, String(proc.pid));
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'stat'),
      statLine(proc.pid, proc.ppid, proc.argv[0] ?? 'x', proc.startedAt ?? 1000 + proc.pid)
    );
    writeFileSync(join(dir, 'cmdline'), proc.argv.join('\0') + '\0');
    writeFileSync(join(dir, 'cgroup'), proc.cgroup ?? '0::/cloudchamber_v2/abc_oci');
    writeFileSync(join(dir, 'environ'), proc.environment?.join('\0') ?? '');
    if (proc.exe !== undefined) symlinkSync(proc.exe, join(dir, 'exe'));
  }
  return root;
}

/** Wrapper (100) → kilo shim (101) → kilo server (102) → bash (103) → tsc (104); wrapper → git (105). */
const PROCESS_TREE: FakeProcess[] = [
  { pid: 1, ppid: 0, argv: ['sandbox'] },
  { pid: 100, ppid: 1, argv: ['bun', '/usr/local/bin/kilocode-wrapper.js'] },
  {
    pid: 101,
    ppid: 100,
    argv: ['node', '/usr/local/bin/kilo', 'serve', '--hostname=127.0.0.1'],
    exe: '/usr/local/bin/node',
  },
  {
    pid: 102,
    ppid: 101,
    argv: ['/usr/local/lib/kilo/.kilo', 'serve', '--hostname=127.0.0.1'],
    exe: '/usr/local/lib/kilo/.kilo',
  },
  { pid: 103, ppid: 102, argv: ['bash', '-c', 'pnpm --filter web typecheck'] },
  { pid: 104, ppid: 103, argv: ['node', '/repo/node_modules/.bin/tsc', '--noEmit'] },
  { pid: 105, ppid: 100, argv: ['git', 'commit', '-m', 'x'] },
  { pid: 200, ppid: 1, argv: ['bash'] },
];

const trustAllFakeExecutables = () => true;

function makeConfig(overrides: Partial<ToolCgroupConfig>): ToolCgroupConfig {
  return {
    mode: 'enforce',
    reserveBytes: 1536 * 1024 * 1024,
    serverLimitBytes: null,
    cpuWeight: null,
    serverCpuWeight: null,
    sweepIntervalMs: 1000,
    statsIntervalMs: 5 * 60 * 1000,
    oomGroup: true,
    cgroupRoot: makeCgroupRoot(),
    procRoot: makeProcRoot(PROCESS_TREE),
    toolCgroupName: 'kilo-tools',
    serverCgroupName: 'kilo-server',
    selfPid: 100,
    serverBaselineIdentities: new Set(['101:1101', '102:1102']),
    trustedExecutable: trustAllFakeExecutables,
    ...overrides,
  };
}

function readCgroupFile(config: ToolCgroupConfig, name: string, file: string): string {
  return readFileSync(join(config.cgroupRoot, name, file), 'utf8');
}

function migratedPids(config: ToolCgroupConfig, name: string): number[] {
  let content: string;
  try {
    content = readCgroupFile(config, name, 'cgroup.procs');
  } catch {
    return [];
  }
  return content
    .split('\n')
    .filter(Boolean)
    .map(line => parseInt(line, 10))
    .sort((a, b) => a - b);
}

describe('parseToolCgroupConfig', () => {
  it('defaults to enforce mode with standard knobs', () => {
    const config = parseToolCgroupConfig({}, () => {});
    expect(config.mode).toBe('enforce');
    expect(config.reserveBytes).toBe(1536 * 1024 * 1024);
    expect(config.serverLimitBytes).toBeNull();
    expect(config.cpuWeight).toBeNull();
    expect(config.serverCpuWeight).toBeNull();
    expect(config.sweepIntervalMs).toBe(1000);
    expect(config.oomGroup).toBe(true);
  });

  it('honors tuning env overrides', () => {
    const config = parseToolCgroupConfig(
      {
        TOOL_CGROUP_RESERVE_MB: '2048',
        TOOL_CGROUP_SERVER_LIMIT_MB: '1280',
        TOOL_CGROUP_SWEEP_INTERVAL_MS: '500',
        TOOL_CGROUP_OOM_GROUP: '0',
        TOOL_CGROUP_CPU_WEIGHT: '50',
        TOOL_CGROUP_SERVER_CPU_WEIGHT: '300',
      },
      () => {}
    );
    expect(config.mode).toBe('enforce');
    expect(config.reserveBytes).toBe(2048 * 1024 * 1024);
    expect(config.serverLimitBytes).toBe(1280 * 1024 * 1024);
    expect(config.sweepIntervalMs).toBe(500);
    expect(config.oomGroup).toBe(false);
    expect(config.cpuWeight).toBe(50);
    expect(config.serverCpuWeight).toBe(300);
  });

  it('treats an unset or zero cpu weight as kernel default', () => {
    expect(parseToolCgroupConfig({}, () => {}).cpuWeight).toBeNull();
    expect(parseToolCgroupConfig({ TOOL_CGROUP_CPU_WEIGHT: '0' }, () => {}).cpuWeight).toBeNull();
  });

  it('rejects out-of-range or invalid cpu weights with a warning', () => {
    const logs: string[] = [];
    const config = parseToolCgroupConfig(
      { TOOL_CGROUP_CPU_WEIGHT: '20000', TOOL_CGROUP_SERVER_CPU_WEIGHT: 'abc' },
      message => logs.push(message)
    );
    expect(config.cpuWeight).toBeNull();
    expect(config.serverCpuWeight).toBeNull();
    expect(logs.length).toBe(2);
  });

  it('treats an unset or zero server limit as observe-only', () => {
    expect(parseToolCgroupConfig({}, () => {}).serverLimitBytes).toBeNull();
    expect(
      parseToolCgroupConfig({ TOOL_CGROUP_SERVER_LIMIT_MB: '0' }, () => {}).serverLimitBytes
    ).toBeNull();
  });

  it('keeps enforce mode while handling invalid tuning values', () => {
    const logs: string[] = [];
    const config = parseToolCgroupConfig(
      {
        TOOL_CGROUP_RESERVE_MB: 'abc',
        TOOL_CGROUP_SWEEP_INTERVAL_MS: '1',
      },
      message => logs.push(message)
    );
    expect(config.mode).toBe('enforce');
    expect(config.reserveBytes).toBe(1536 * 1024 * 1024);
    expect(config.sweepIntervalMs).toBe(200);
    expect(logs.length).toBe(1);
  });
});

describe('readMemTotalBytes', () => {
  it('parses MemTotal from meminfo', () => {
    const procRoot = makeProcRoot([]);
    expect(readMemTotalBytes(procRoot)).toBe(MEM_TOTAL_KB * 1024);
  });

  it('returns undefined when meminfo is missing', () => {
    expect(readMemTotalBytes(makeTempDir())).toBeUndefined();
  });
});

describe('isTrustedExecutableFile', () => {
  const rootDirectory = {
    uid: 0,
    mode: 0o755,
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
  };

  function fixture() {
    const base = realpathSync(makeTempDir());
    const bin = join(base, 'bin');
    mkdirSync(bin);
    chmodSync(base, 0o755);
    chmodSync(bin, 0o755);
    const file = join(bin, 'kilo');
    writeFileSync(file, '');
    chmodSync(file, 0o755);
    const options = (uid: (path: string) => number = () => 0) => ({
      directories: [`${bin}/`],
      lstat: (path: string) => {
        if (path === '/' || path === '/tmp' || path === tmpdir()) return rootDirectory;
        const entry = lstatSync(path);
        return {
          uid: uid(path),
          mode: entry.mode,
          isDirectory: () => entry.isDirectory(),
          isFile: () => entry.isFile(),
          isSymbolicLink: () => entry.isSymbolicLink(),
        };
      },
      realpath: (path: string) => realpathSync(path),
    });
    return { base, bin, file, options };
  }

  it('accepts a root-owned non-writable regular file in a root-owned directory', () => {
    const { file, options } = fixture();
    expect(isTrustedExecutableFile(file, options())).toBe(true);
  });

  it('accepts root-owned symlinks to trusted files and rejects links outside them', () => {
    const { base, bin, file, options } = fixture();
    const link = join(bin, 'link');
    symlinkSync(file, link);
    expect(isTrustedExecutableFile(link, options())).toBe(true);
    expect(
      isTrustedExecutableFile(
        link,
        options(path => (path === link ? 1000 : 0))
      )
    ).toBe(false);
    const outside = join(base, 'outside');
    writeFileSync(outside, '');
    chmodSync(outside, 0o755);
    const escape = join(bin, 'escape');
    symlinkSync(outside, escape);
    expect(isTrustedExecutableFile(escape, options())).toBe(false);
  });

  it('accepts symlinked directories whose resolved target is trusted', () => {
    const { base, bin, options } = fixture();
    const alias = join(base, 'bin-alias');
    symlinkSync(bin, alias);
    const withAlias = {
      ...options(),
      directories: [`${bin}/`, `${alias}/`],
    };
    expect(isTrustedExecutableFile(join(alias, 'kilo'), withAlias)).toBe(true);
    expect(
      isTrustedExecutableFile(join(alias, 'kilo'), {
        ...withAlias,
        directories: [`${alias}/`],
      })
    ).toBe(false);
  });

  it('rejects directories and paths outside trusted directories', () => {
    const { base, bin, options } = fixture();
    const directory = join(bin, 'directory');
    mkdirSync(directory);
    chmodSync(directory, 0o755);
    expect(isTrustedExecutableFile(directory, options())).toBe(false);
    expect(isTrustedExecutableFile(join(base, 'kilo'), options())).toBe(false);
  });

  it('rejects writable directories, writable files and non-root owners', () => {
    const { bin, file, options } = fixture();
    chmodSync(file, 0o775);
    expect(isTrustedExecutableFile(file, options())).toBe(false);
    chmodSync(file, 0o755);
    expect(isTrustedExecutableFile(file, options())).toBe(true);

    chmodSync(bin, 0o775);
    expect(isTrustedExecutableFile(file, options())).toBe(false);
    chmodSync(bin, 0o755);
    expect(isTrustedExecutableFile(file, options())).toBe(true);

    expect(
      isTrustedExecutableFile(
        file,
        options(path => (path === file ? 1000 : 0))
      )
    ).toBe(false);
    expect(
      isTrustedExecutableFile(
        file,
        options(path => (path === bin ? 1000 : 0))
      )
    ).toBe(false);
  });

  it('rejects deleted suffixes and non-normalized paths', () => {
    const { bin, file, options } = fixture();
    expect(isTrustedExecutableFile(`${file} (deleted)`, options())).toBe(false);
    expect(isTrustedExecutableFile(`${bin}/../bin/kilo`, options())).toBe(false);
  });

  it('treats trusted directories without a trailing separator as directory prefixes', () => {
    const { base, bin, file, options } = fixture();
    const sibling = `${bin}-extra`;
    mkdirSync(sibling);
    chmodSync(sibling, 0o755);
    const siblingFile = join(sibling, 'kilo');
    writeFileSync(siblingFile, '');
    chmodSync(siblingFile, 0o755);
    const directoryOptions = { ...options(), directories: [bin] };
    expect(isTrustedExecutableFile(file, directoryOptions)).toBe(true);
    expect(isTrustedExecutableFile(siblingFile, directoryOptions)).toBe(false);
    expect(
      isTrustedExecutableFile(siblingFile, {
        ...options(),
        directories: [`${base}/`],
      })
    ).toBe(true);
  });
});

describe('isKiloServerProcess', () => {
  const matches = (entry: Parameters<typeof isKiloServerProcess>[0]) =>
    isKiloServerProcess({ environment: [], ...entry }, trustAllFakeExecutables);

  it('matches the kilo serve chain through shims and re-execs', () => {
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', '/usr/local/bin/kilo', 'serve', '--port=0'],
      })
    ).toBe(true);
    expect(
      matches({
        exe: '/usr/local/lib/kilo/.kilo',
        argv: ['/usr/local/lib/kilo/.kilo', 'serve'],
      })
    ).toBe(true);
    expect(matches({ exe: '/usr/local/bin/kilo', argv: ['kilo', 'serve'] })).toBe(true);
    expect(
      matches({
        exe: '/usr/local/bin/kilo2',
        argv: ['/usr/local/bin/kilo2', 'serve', '--port=0'],
      })
    ).toBe(true);
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', '/usr/local/bin/.kilo2', 'serve'],
      })
    ).toBe(true);
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', '/usr/local/bin/../bin/kilo', 'serve'],
      })
    ).toBe(false);
  });

  it('does not match tool commands', () => {
    expect(matches({ exe: '/usr/bin/bash', argv: ['bash', '-c', 'pnpm typecheck'] })).toBe(false);
    expect(matches({ exe: '/usr/bin/npx', argv: ['npx', 'serve'] })).toBe(false);
    // 'serve' inside a shell string is not a standalone argv token
    expect(matches({ exe: '/usr/bin/bash', argv: ['bash', '-c', 'echo kilo serve'] })).toBe(false);
    expect(matches({ exe: '/usr/bin/bash', argv: ['bash', '-c', 'echo kilo2 serve'] })).toBe(false);
    // 'kilo' beyond the executable/script positions does not qualify
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', 'tool.js', 'build', 'serve', '--dir=/kilo'],
      })
    ).toBe(false);
    // a script merely named after kilo is not the real binary basename
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', '/tmp/my-kilo-tool.js', 'serve'],
      })
    ).toBe(false);
    // 'serve' must immediately follow the binary, not just appear somewhere in argv
    expect(
      matches({
        exe: '/usr/local/bin/kilo',
        argv: ['/usr/local/bin/kilo', '--flag', 'serve'],
      })
    ).toBe(false);
    expect(matches({ exe: '/usr/local/bin/kilo', argv: [] })).toBe(false);
  });

  it('rejects mismatched arguments and missing or untrusted executable targets', () => {
    // exec -a /usr/local/bin/kilo python3 serve
    expect(matches({ exe: '/usr/bin/python3', argv: ['/usr/local/bin/kilo', 'serve'] })).toBe(
      false
    );
    // Missing /proc/<pid>/exe fails closed.
    expect(matches({ argv: ['/usr/local/bin/kilo', 'serve'] })).toBe(false);
    // An empty argv[0] must not shift positional arguments into the script slot.
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['', 'node', '/usr/local/bin/kilo', 'serve'],
      })
    ).toBe(false);
    // User-writable copies and traversals outside trusted install prefixes.
    expect(matches({ exe: '/tmp/kilo', argv: ['/tmp/kilo', 'serve'] })).toBe(false);
    expect(matches({ exe: '/usr/local/bin/node', argv: ['node', '/tmp/kilo', 'serve'] })).toBe(
      false
    );
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', '/usr/local/bin/../../tmp/kilo', 'serve'],
      })
    ).toBe(false);
    // node -e ... /usr/local/bin/kilo serve does not execute the script.
    expect(
      matches({
        exe: '/usr/local/bin/node',
        argv: ['node', '-e', 'console.log(1)', '/usr/local/bin/kilo', 'serve'],
      })
    ).toBe(false);
    // An arbitrary interpreter under a trusted prefix is not node/bun.
    expect(matches({ exe: '/usr/bin/perl', argv: ['perl', '/usr/local/bin/kilo', 'serve'] })).toBe(
      false
    );
    // Non-normalized script paths are rejected before the trust check runs.
    const checkedPaths: string[] = [];
    expect(
      isKiloServerProcess(
        {
          exe: '/usr/local/bin/node',
          argv: ['node', '/usr/local/bin/../bin/kilo', 'serve'],
          environment: [],
        },
        path => {
          checkedPaths.push(path);
          return true;
        }
      )
    ).toBe(false);
    expect(checkedPaths).not.toContain('/usr/local/bin/../bin/kilo');
    // The executable and script files must both pass the trust check.
    expect(
      isKiloServerProcess(
        {
          exe: '/usr/local/bin/node',
          argv: ['node', '/usr/local/bin/kilo', 'serve'],
          environment: [],
        },
        path => path !== '/usr/local/bin/kilo'
      )
    ).toBe(false);
    expect(
      isKiloServerProcess(
        {
          exe: '/usr/local/bin/node',
          argv: ['node', '/usr/local/bin/kilo', 'serve'],
          environment: [],
        },
        path => path !== '/usr/local/bin/node'
      )
    ).toBe(false);
  });

  it('rejects interpreter startup overrides and unreadable environment', () => {
    const entry = {
      exe: '/usr/local/bin/node',
      argv: ['node', '/usr/local/bin/kilo', 'serve'],
      environment: [] as string[],
    };
    expect(matches(entry)).toBe(true);
    expect(matches({ ...entry, environment: null })).toBe(false);
    expect(matches({ ...entry, environment: undefined })).toBe(false);
    expect(matches({ ...entry, environment: ['PATH=/usr/local/bin'] })).toBe(true);
    expect(matches({ ...entry, environment: ['NODE_OPTIONS=--require /tmp/x.js'] })).toBe(false);
    expect(matches({ ...entry, environment: ['BUN_OPTIONS=--preload /tmp/x.js'] })).toBe(false);
    expect(matches({ ...entry, environment: ['LD_PRELOAD=/tmp/lib.so'] })).toBe(false);
    expect(matches({ ...entry, environment: ['LD_AUDIT=/tmp/audit.so'] })).toBe(false);
    expect(matches({ ...entry, environment: ['LD_LIBRARY_PATH=/tmp/lib'] })).toBe(false);
    expect(matches({ ...entry, environment: ['NODE_OPTIONS='] })).toBe(true);
  });

  it('rejects loader overrides and unreadable environment for native binaries', () => {
    const entry = {
      exe: '/usr/local/bin/kilo',
      argv: ['/usr/local/bin/kilo', 'serve'],
      environment: [] as string[],
    };
    expect(matches(entry)).toBe(true);
    expect(matches({ ...entry, environment: null })).toBe(false);
    expect(matches({ ...entry, environment: undefined })).toBe(false);
    expect(matches({ ...entry, environment: ['LD_PRELOAD=/tmp/lib.so'] })).toBe(false);
    expect(matches({ ...entry, environment: ['LD_AUDIT=/tmp/audit.so'] })).toBe(false);
    expect(matches({ ...entry, environment: ['LD_LIBRARY_PATH=/tmp/lib'] })).toBe(false);
    expect(matches({ ...entry, environment: ['BUN_OPTIONS=--preload /tmp/x.js'] })).toBe(false);
  });

  it('strips process-loader overrides from a server spawn environment', () => {
    const env = {
      PATH: '/usr/local/bin',
      NODE_OPTIONS: '--require /tmp/x.js',
      BUN_OPTIONS: '--preload /tmp/x.js',
      LD_PRELOAD: '/tmp/lib.so',
      LD_AUDIT: '/tmp/audit.so',
      LD_LIBRARY_PATH: '/tmp/lib',
    };
    expect(stripProcessEnvironmentOverrides(env)).toEqual({ PATH: '/usr/local/bin' });
    expect(env.NODE_OPTIONS).toBe('--require /tmp/x.js');
    const clean = { PATH: '/usr/local/bin' };
    expect(stripProcessEnvironmentOverrides(clean)).toBe(clean);
  });

  it('accepts a symlinked Kilo shim through the filesystem trust check', () => {
    const directory = {
      uid: 0,
      mode: 0o755,
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    };
    const regularFile = { ...directory, isDirectory: () => false, isFile: () => true };
    let shimTarget = '/usr/local/lib/kilo';
    const files = new Map<string, typeof directory>([
      ['/usr', directory],
      ['/usr/local', directory],
      ['/usr/local/bin', directory],
      ['/usr/local/lib', directory],
      ['/usr/local/bin/node', regularFile],
      ['/usr/local/bin/kilo', { ...regularFile, isSymbolicLink: () => true }],
      ['/usr/local/lib/kilo', regularFile],
    ]);
    const options = {
      lstat: (path: string) => {
        const entry = files.get(path);
        if (entry === undefined) throw new Error(`ENOENT: ${path}`);
        return entry;
      },
      realpath: (path: string) => (path === '/usr/local/bin/kilo' ? shimTarget : path),
    };
    const trust = (path: string) => isTrustedExecutableFile(path, options);
    const node = '/usr/local/bin/node';
    const shim = '/usr/local/bin/kilo';
    expect(
      isKiloServerProcess({ exe: node, argv: ['node', shim, 'serve'], environment: [] }, trust)
    ).toBe(true);
    shimTarget = '/tmp/kilo';
    files.set('/tmp', directory);
    files.set('/tmp/kilo', regularFile);
    expect(
      isKiloServerProcess({ exe: node, argv: ['node', shim, 'serve'], environment: [] }, trust)
    ).toBe(false);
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
      startedAt: '1105',
    });
  });

  it('preserves empty argv tokens from cmdline', async () => {
    const procRoot = makeProcRoot([
      {
        pid: 42,
        ppid: 7,
        argv: ['', 'node', '/usr/local/bin/kilo', 'serve'],
      },
    ]);
    const table = await readProcessEntries(procRoot, [42]);
    expect(table.get(42)?.argv).toEqual(['', 'node', '/usr/local/bin/kilo', 'serve']);
  });

  it('reads interpreter environment and records unreadable environments', async () => {
    const procRoot = makeProcRoot([
      {
        pid: 41,
        ppid: 7,
        argv: ['node', '/usr/local/bin/kilo', 'serve'],
        exe: '/usr/local/bin/node',
        environment: ['PATH=/usr/local/bin', 'NODE_OPTIONS=--import /tmp/x.js'],
      },
      {
        pid: 42,
        ppid: 7,
        argv: ['node', '/usr/local/bin/kilo', 'serve'],
        exe: '/usr/local/bin/node',
      },
    ]);
    rmSync(join(procRoot, '42', 'environ'));
    const table = await readProcessEntries(procRoot, [41, 42]);
    expect(table.get(41)?.environment).toEqual([
      'PATH=/usr/local/bin',
      'NODE_OPTIONS=--import /tmp/x.js',
    ]);
    expect(table.get(42)?.environment).toBeNull();
    expect(isKiloServerProcess(table.get(41)!, trustAllFakeExecutables)).toBe(false);
    expect(isKiloServerProcess(table.get(42)!, trustAllFakeExecutables)).toBe(false);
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

describe('readProcessTable / classifyProcesses', () => {
  it('reads pid, ppid and argv from /proc', async () => {
    const table = await readProcessTable(makeProcRoot(PROCESS_TREE));
    expect(table.size).toBe(PROCESS_TREE.length);
    expect(table.get(103)).toEqual({
      pid: 103,
      ppid: 102,
      argv: ['bash', '-c', 'pnpm --filter web typecheck'],
      startedAt: '1103',
    });
  });

  it('classifies descendants of the wrapper into tool work vs. the kilo-server chain', async () => {
    const table = await readProcessTable(makeProcRoot(PROCESS_TREE));
    const { toolPids, serverPids } = classifyProcesses(
      table,
      100,
      new Set(['101:1101', '102:1102']),
      trustAllFakeExecutables
    );
    expect(toolPids.sort((a, b) => a - b)).toEqual([103, 104, 105]);
    expect(serverPids.sort((a, b) => a - b)).toEqual([101, 102]);
  });

  it('does not promote server-like children without a baseline identity', async () => {
    const table = await readProcessTable(makeProcRoot(PROCESS_TREE));
    const { toolPids, serverPids } = classifyProcesses(table, 100);
    expect(serverPids).toEqual([]);
    expect(toolPids.sort((a, b) => a - b)).toEqual([101, 102, 103, 104, 105]);
  });

  it('never extends the server chain through a native root binary', async () => {
    const table = await readProcessTable(
      makeProcRoot([
        { pid: 100, ppid: 1, argv: ['/usr/local/bin/kilo', 'serve'], exe: '/usr/local/bin/kilo' },
        {
          pid: 101,
          ppid: 100,
          argv: ['/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/kilo',
        },
      ])
    );
    const { toolPids, serverPids } = classifyProcesses(
      table,
      100,
      new Set(['100:1100', '101:1101']),
      trustAllFakeExecutables
    );
    expect(serverPids).toEqual([]);
    expect(toolPids).toEqual([101]);
  });

  it('does not promote a server-shaped descendant that is absent from the baseline', async () => {
    const table = await readProcessTable(
      makeProcRoot([
        { pid: 100, ppid: 1, argv: ['bun', '/usr/local/bin/kilocode-wrapper.js'] },
        {
          pid: 101,
          ppid: 100,
          argv: ['node', '/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/node',
        },
        {
          pid: 102,
          ppid: 101,
          argv: ['/usr/local/lib/kilo/.kilo', 'serve'],
          exe: '/usr/local/lib/kilo/.kilo',
        },
        { pid: 103, ppid: 102, argv: ['bash', '-c', 'pnpm typecheck'], exe: '/usr/bin/bash' },
      ])
    );
    const { toolPids, serverPids } = classifyProcesses(
      table,
      100,
      new Set(['101:1101']),
      trustAllFakeExecutables
    );
    expect(serverPids).toEqual([101]);
    expect(toolPids.sort((a, b) => a - b)).toEqual([102, 103]);
  });

  it('never promotes tool or post-native descendants into the server chain', async () => {
    const table = await readProcessTable(
      makeProcRoot([
        { pid: 100, ppid: 1, argv: ['bun', '/usr/local/bin/kilocode-wrapper.js'] },
        { pid: 101, ppid: 100, argv: ['bash', '-c', 'run-tool'], exe: '/usr/bin/bash' },
        { pid: 102, ppid: 101, argv: ['/usr/local/bin/kilo', 'serve'], exe: '/usr/local/bin/kilo' },
        {
          pid: 103,
          ppid: 100,
          argv: ['node', '/usr/local/bin/kilo', 'serve'],
          exe: '/usr/local/bin/node',
        },
        { pid: 104, ppid: 103, argv: ['/usr/local/bin/kilo', 'serve'], exe: '/usr/local/bin/kilo' },
        { pid: 105, ppid: 104, argv: ['/usr/local/bin/kilo', 'serve'], exe: '/usr/local/bin/kilo' },
      ])
    );
    const { toolPids, serverPids } = classifyProcesses(
      table,
      100,
      new Set(['103:1103', '104:1104', '105:1105']),
      trustAllFakeExecutables
    );
    expect(serverPids.sort((a, b) => a - b)).toEqual([103, 104]);
    expect(toolPids.sort((a, b) => a - b)).toEqual([101, 102, 105]);
  });

  it('rejects an exec that changes only the executable while start time and cmdline stay fixed', async () => {
    const procRoot = makeProcRoot([
      { pid: 42, ppid: 7, argv: ['git', 'status'], exe: '/usr/bin/git', startedAt: 1042 },
    ]);
    const snapshot = {
      pid: 42,
      ppid: 7,
      argv: ['git', 'status'],
      exe: '/usr/bin/git',
      startedAt: '1042',
    };
    rmSync(join(procRoot, '42', 'exe'));
    symlinkSync('/usr/local/bin/node', join(procRoot, '42', 'exe'));
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
  });

  it('pidStillMatches accepts an unchanged process and rejects reuse, exec and exit', async () => {
    const procRoot = makeProcRoot([
      { pid: 42, ppid: 7, argv: ['git', 'status'], exe: '/usr/bin/git', startedAt: 1042 },
    ]);
    const snapshot = {
      pid: 42,
      ppid: 7,
      argv: ['git', 'status'],
      exe: '/usr/bin/git',
      startedAt: '1042',
    };
    expect(await pidStillMatches(procRoot, snapshot)).toBe(true);
    // pid reused by a child of a different parent
    writeFileSync(join(procRoot, '42', 'stat'), statLine(42, 9, 'git', 1042));
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
    // pid reused by the same parent with a new start time
    writeFileSync(join(procRoot, '42', 'stat'), statLine(42, 7, 'git', 9999));
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
    // exec()ed into a different binary while ppid, start time and cmdline stay unchanged
    writeFileSync(join(procRoot, '42', 'stat'), statLine(42, 7, 'git', 1042));
    rmSync(join(procRoot, '42', 'exe'));
    symlinkSync('/usr/local/bin/node', join(procRoot, '42', 'exe'));
    expect(await pidStillMatches(procRoot, snapshot)).toBe(false);
    // exec()ed into a different command since the snapshot
    rmSync(join(procRoot, '42', 'exe'));
    symlinkSync('/usr/bin/git', join(procRoot, '42', 'exe'));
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

describe('ToolCgroupManager.setup', () => {
  it('enforce mode caps the tool slice at MemTotal minus the reserve', () => {
    const config = makeConfig({});
    expect(new ToolCgroupManager(config, () => {}).setup()).toBe(true);
    expect(readCgroupFile(config, 'kilo-tools', 'memory.max')).toBe(
      String(MEM_TOTAL_KB * 1024 - config.reserveBytes)
    );
    expect(readCgroupFile(config, 'kilo-tools', 'memory.oom.group')).toBe('1');
    expect(readCgroupFile(config, 'kilo-tools', 'memory.swap.max')).toBe('0');
  });

  it('observe mode leaves the tool slice uncapped', () => {
    const config = makeConfig({ mode: 'observe' });
    const manager = new ToolCgroupManager(config, () => {});
    expect(manager.setup()).toBe(true);
    expect(readCgroupFile(config, 'kilo-tools', 'memory.max')).toBe('max');
    expect(readCgroupFile(config, 'kilo-tools', 'memory.swap.max')).toBe('max');
    expect(manager.health().memoryMaxBytes).toBeNull();
  });

  it('falls back to observe when the computed tool cap is too small', () => {
    const logs: string[] = [];
    const config = makeConfig({ procRoot: makeProcRoot(PROCESS_TREE, 1024 * 1024) });
    const manager = new ToolCgroupManager(config, message => logs.push(message));
    expect(manager.setup()).toBe(true);
    expect(readCgroupFile(config, 'kilo-tools', 'memory.max')).toBe('max');
    expect(manager.health().mode).toBe('observe');
    expect(logs.some(line => line.includes('tool_cgroup_cap_unavailable'))).toBe(true);
  });

  describe('cpu weight', () => {
    it('writes configured weights to both slices', () => {
      const config = makeConfig({ cpuWeight: 50, serverCpuWeight: 300 });
      const manager = new ToolCgroupManager(config, () => {});
      expect(manager.setup()).toBe(true);
      expect(readCgroupFile(config, 'kilo-tools', 'cpu.weight')).toBe('50');
      expect(readCgroupFile(config, 'kilo-server', 'cpu.weight')).toBe('300');
      expect(manager.health().cpuWeight).toBe(50);
      expect(manager.health().server.cpuWeight).toBe(300);
    });

    it('writes the kernel default when unset, neutralizing a stale weight', () => {
      const config = makeConfig({});
      mkdirSync(join(config.cgroupRoot, 'kilo-tools'), { recursive: true });
      writeFileSync(join(config.cgroupRoot, 'kilo-tools', 'cpu.weight'), '25');
      const manager = new ToolCgroupManager(config, () => {});
      expect(manager.setup()).toBe(true);
      expect(readCgroupFile(config, 'kilo-tools', 'cpu.weight')).toBe('100');
      expect(readCgroupFile(config, 'kilo-server', 'cpu.weight')).toBe('100');
      expect(manager.health().cpuWeight).toBeNull();
    });

    it('applies weights in observe mode too', () => {
      const config = makeConfig({ mode: 'observe', cpuWeight: 50 });
      expect(new ToolCgroupManager(config, () => {}).setup()).toBe(true);
      expect(readCgroupFile(config, 'kilo-tools', 'cpu.weight')).toBe('50');
    });

    it('enables missing controllers by token, not substring', () => {
      // `cpuset` present but `cpu` absent must still enable +cpu.
      const config = makeConfig({});
      writeFileSync(join(config.cgroupRoot, 'cgroup.subtree_control'), 'cpuset io pids');
      expect(new ToolCgroupManager(config, () => {}).setup()).toBe(true);
      expect(readFileSync(join(config.cgroupRoot, 'cgroup.subtree_control'), 'utf8')).toBe(
        '+memory +cpu'
      );
    });

    it('leaves subtree_control untouched when both controllers are enabled', () => {
      const config = makeConfig({});
      expect(new ToolCgroupManager(config, () => {}).setup()).toBe(true);
      expect(readFileSync(join(config.cgroupRoot, 'cgroup.subtree_control'), 'utf8')).toBe(
        'cpuset cpu io memory pids'
      );
    });
  });

  it('is idempotent when the cgroups already exist', () => {
    const config = makeConfig({});
    expect(new ToolCgroupManager(config, () => {}).setup()).toBe(true);
    expect(new ToolCgroupManager(config, () => {}).setup()).toBe(true);
  });

  it('fails cleanly when the cgroup root is not writable', () => {
    const logs: string[] = [];
    const config = makeConfig({ cgroupRoot: join(makeTempDir(), 'missing') });
    expect(new ToolCgroupManager(config, message => logs.push(message)).setup()).toBe(false);
    expect(logs.some(line => line.includes('tool_cgroup_setup_failed'))).toBe(true);
  });

  describe('server slice', () => {
    it('stays uncapped and oom.group=0 when TOOL_CGROUP_SERVER_LIMIT_MB is unset', () => {
      const config = makeConfig({});
      const manager = new ToolCgroupManager(config, () => {});
      expect(manager.setup()).toBe(true);
      expect(readCgroupFile(config, 'kilo-server', 'memory.max')).toBe('max');
      expect(readCgroupFile(config, 'kilo-server', 'memory.oom.group')).toBe('0');
      expect(manager.health().server.memoryMaxBytes).toBeNull();
    });

    it('enforces the configured limit with oom.group=0 regardless of TOOL_CGROUP_OOM_GROUP', () => {
      const serverLimitBytes = 256 * 1024 * 1024;
      const config = makeConfig({ serverLimitBytes, oomGroup: true });
      const manager = new ToolCgroupManager(config, () => {});
      expect(manager.setup()).toBe(true);
      expect(readCgroupFile(config, 'kilo-server', 'memory.max')).toBe(String(serverLimitBytes));
      expect(readCgroupFile(config, 'kilo-server', 'memory.oom.group')).toBe('0');
      expect(manager.health().server.memoryMaxBytes).toBe(serverLimitBytes);
    });

    it('warns at startup when the server budget does not fit under the tool reserve', () => {
      const logs: string[] = [];
      const config = makeConfig({
        reserveBytes: 1024 * 1024 * 1024,
        serverLimitBytes: 900 * 1024 * 1024,
      });
      new ToolCgroupManager(config, message => logs.push(message)).setup();
      expect(logs.some(line => line.includes('tool_cgroup_budget_warning'))).toBe(true);
    });

    it('does not warn when the server budget fits under the tool reserve', () => {
      const logs: string[] = [];
      const config = makeConfig({
        reserveBytes: 2048 * 1024 * 1024,
        serverLimitBytes: 1280 * 1024 * 1024,
      });
      new ToolCgroupManager(config, message => logs.push(message)).setup();
      expect(logs.some(line => line.includes('tool_cgroup_budget_warning'))).toBe(false);
    });

    it('does not warn when the server slice is observe-only', () => {
      const logs: string[] = [];
      const config = makeConfig({ reserveBytes: 1024, serverLimitBytes: null });
      new ToolCgroupManager(config, message => logs.push(message)).setup();
      expect(logs.some(line => line.includes('tool_cgroup_budget_warning'))).toBe(false);
    });
  });
});

describe('ToolCgroupManager.sweep', () => {
  it('defers when the server baseline identity set is empty or stale', async () => {
    const logs: string[] = [];
    for (const identities of [new Set<string>(), new Set(['999:1'])]) {
      const config = makeConfig({ serverBaselineIdentities: identities });
      const manager = new ToolCgroupManager(config, message => logs.push(message));
      manager.setup();
      await manager.sweep();
      expect(migratedPids(config, 'kilo-tools')).toEqual([]);
      expect(migratedPids(config, 'kilo-server')).toEqual([]);
    }
    expect(logs.filter(line => line.includes('tool_cgroup_baseline_unavailable'))).toHaveLength(2);
  });

  it('captures the live server chain and migrates once the baseline is ready', async () => {
    const config = makeConfig({ serverBaselineIdentities: undefined });
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    await manager.sweep();
    expect(manager.health().migratedTotal).toBe(0);
    expect(await manager.captureServerBaseline(101)).toBe(true);
    await manager.sweep();
    expect(migratedPids(config, 'kilo-tools')).toEqual([103, 104, 105]);
    expect(migratedPids(config, 'kilo-server')).toEqual([101, 102]);
  });

  it('rejects baseline updates without identities and non-server capture targets', async () => {
    const config = makeConfig({ serverBaselineIdentities: undefined });
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    expect(manager.updateServerBaselineIdentities([])).toBe(false);
    expect(await manager.captureServerBaseline(103)).toBe(false);
    expect(await manager.captureServerBaseline(101)).toBe(true);
    await manager.sweep();
    expect(migratedPids(config, 'kilo-server')).toEqual([101, 102]);
  });

  it('defers migration until server baseline identities are available', async () => {
    const logs: string[] = [];
    const config = makeConfig({});
    const manager = new ToolCgroupManager(
      { ...config, serverBaselineIdentities: undefined },
      message => logs.push(message)
    );
    manager.setup();
    await manager.sweep();
    expect(manager.health().migratedTotal).toBe(0);
    expect(manager.health().server.migratedTotal).toBe(0);
    expect(logs.filter(line => line.includes('tool_cgroup_baseline_unavailable'))).toHaveLength(1);

    await manager.sweep();
    expect(logs.filter(line => line.includes('tool_cgroup_baseline_unavailable'))).toHaveLength(1);
  });

  it('migrates tool pids into kilo-tools and the server chain into kilo-server', async () => {
    const config = makeConfig({});
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    await manager.sweep();
    expect(migratedPids(config, 'kilo-tools')).toEqual([103, 104, 105]);
    expect(migratedPids(config, 'kilo-server')).toEqual([101, 102]);
    expect(manager.health().migratedTotal).toBe(3);
    expect(manager.health().server.migratedTotal).toBe(2);
  });

  it('migrates an unbaselined direct server-shaped child into kilo-tools', async () => {
    const procRoot = makeProcRoot([
      ...PROCESS_TREE,
      {
        pid: 106,
        ppid: 100,
        argv: ['node', '/usr/local/bin/kilo', 'serve', '--port=0'],
        exe: '/usr/local/bin/node',
      },
      { pid: 107, ppid: 106, argv: ['bash', '-c', 'build'], exe: '/usr/bin/bash' },
    ]);
    const config = makeConfig({ procRoot });
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    await manager.sweep();
    expect(migratedPids(config, 'kilo-server')).toEqual([101, 102]);
    expect(migratedPids(config, 'kilo-tools')).toEqual([103, 104, 105, 106, 107]);
  });

  it('skips pids already in their target cgroup', async () => {
    const config = makeConfig({});
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    // Pre-seed cgroup.procs the way a real cgroupfs would report existing members.
    writeFileSync(join(config.cgroupRoot, 'kilo-tools', 'cgroup.procs'), '103\n');
    writeFileSync(join(config.cgroupRoot, 'kilo-server', 'cgroup.procs'), '102\n');
    await manager.sweep();
    expect(migratedPids(config, 'kilo-tools')).toEqual([103, 104, 105]);
    expect(migratedPids(config, 'kilo-server')).toEqual([101, 102]);
    expect(manager.health().migratedTotal).toBe(2);
    expect(manager.health().server.migratedTotal).toBe(1);
  });

  it('logs a migration failure once per error code instead of swallowing it', async () => {
    const logs: string[] = [];
    const config = makeConfig({});
    const manager = new ToolCgroupManager(config, message => logs.push(message));
    manager.setup();
    // Break the tool slice's cgroup.procs deterministically (append hits EISDIR),
    // standing in for a persistent failure like EACCES or a read-only remount.
    mkdirSync(join(config.cgroupRoot, 'kilo-tools', 'cgroup.procs'));

    await manager.sweep();
    expect(logs.filter(line => line.includes('tool_cgroup_migrate_failed')).length).toBe(1);
    expect(manager.health().migratedTotal).toBe(0);
    // The healthy server slice keeps migrating.
    expect(manager.health().server.migratedTotal).toBe(2);

    // Repeated sweeps with the same persistent failure do not spam the log.
    await manager.sweep();
    expect(logs.filter(line => line.includes('tool_cgroup_migrate_failed')).length).toBe(1);
  });

  it('logs tool_cgroup_oom_kill when the tool slice records an OOM kill', async () => {
    const logs: string[] = [];
    const config = makeConfig({});
    const manager = new ToolCgroupManager(config, message => logs.push(message));
    const eventsPath = join(config.cgroupRoot, 'kilo-tools', 'memory.events');
    mkdirSync(join(config.cgroupRoot, 'kilo-tools'), { recursive: true });
    writeFileSync(eventsPath, 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n');
    manager.setup();

    await manager.sweep();
    expect(logs.some(line => line.includes('tool_cgroup_oom_kill'))).toBe(false);

    writeFileSync(eventsPath, 'low 0\nhigh 0\nmax 37\noom 1\noom_kill 2\noom_group_kill 1\n');
    await manager.sweep();
    expect(logs.some(line => line.includes('tool_cgroup_oom_kill'))).toBe(true);
    expect(manager.health().oomKills).toBe(2);
    expect(manager.health().oomGroupKills).toBe(1);
    expect(manager.health().lastOomAt).not.toBeNull();

    // No repeated logging while the counters stay flat.
    logs.splice(0);
    await manager.sweep();
    expect(logs.some(line => line.includes('tool_cgroup_oom_kill'))).toBe(false);
  });

  it('logs tool_cgroup_server_oom_kill when the server slice records an OOM kill', async () => {
    const logs: string[] = [];
    const config = makeConfig({ serverLimitBytes: 256 * 1024 * 1024 });
    const manager = new ToolCgroupManager(config, message => logs.push(message));
    const eventsPath = join(config.cgroupRoot, 'kilo-server', 'memory.events');
    mkdirSync(join(config.cgroupRoot, 'kilo-server'), { recursive: true });
    writeFileSync(eventsPath, 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n');
    manager.setup();

    writeFileSync(eventsPath, 'low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\noom_group_kill 0\n');
    await manager.sweep();
    expect(logs.some(line => line.includes('tool_cgroup_server_oom_kill'))).toBe(true);
    expect(
      logs.some(line => line.includes('tool_cgroup_oom_kill') && !line.includes('server'))
    ).toBe(false);
    expect(manager.health().server.oomKills).toBe(1);
  });

  it('accounts for OOM kills recorded by a previous wrapper generation', () => {
    const config = makeConfig({});
    mkdirSync(join(config.cgroupRoot, 'kilo-tools'), { recursive: true });
    writeFileSync(
      join(config.cgroupRoot, 'kilo-tools', 'memory.events'),
      'low 0\nhigh 0\nmax 5\noom 1\noom_kill 3\noom_group_kill 2\n'
    );
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    expect(manager.health().oomKills).toBe(0);
    expect(manager.health().oomGroupKills).toBe(0);
  });
});

describe('ToolCgroupManager.health', () => {
  it('reports the documented shape including the server section', () => {
    const config = makeConfig({ serverLimitBytes: 256 * 1024 * 1024, serverCpuWeight: 300 });
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    expect(manager.health()).toEqual({
      mode: 'enforce',
      memoryMaxBytes: MEM_TOTAL_KB * 1024 - config.reserveBytes,
      memoryCurrentBytes: null,
      memoryPeakBytes: null,
      cpuWeight: null,
      cpuUsageMicros: null,
      oomKills: 0,
      oomGroupKills: 0,
      migratedTotal: 0,
      lastOomAt: null,
      server: {
        memoryMaxBytes: 256 * 1024 * 1024,
        memoryCurrentBytes: null,
        memoryPeakBytes: null,
        cpuWeight: 300,
        cpuUsageMicros: null,
        oomKills: 0,
        migratedTotal: 0,
      },
    });
  });

  it('reports cpu usage from cpu.stat when present', () => {
    const config = makeConfig({});
    const manager = new ToolCgroupManager(config, () => {});
    manager.setup();
    writeFileSync(
      join(config.cgroupRoot, 'kilo-tools', 'cpu.stat'),
      'usage_usec 123456\nuser_usec 100000\nsystem_usec 23456\n'
    );
    expect(manager.health().cpuUsageMicros).toBe(123456);
    expect(manager.health().server.cpuUsageMicros).toBeNull();
  });
});

describe('rollback hygiene (mode=off)', () => {
  it('resets a stale numeric memory.max on both cgroups to max', () => {
    const cgroupRoot = makeCgroupRoot();
    for (const name of ['kilo-tools', 'kilo-server']) {
      mkdirSync(join(cgroupRoot, name));
      writeFileSync(join(cgroupRoot, name, 'memory.max'), '4294967296');
    }
    const logs: string[] = [];
    const result = startToolCgroup({}, message => logs.push(message), {
      cgroupRoot,
      mode: 'off',
    });
    expect(result).toBeNull();
    expect(readFileSync(join(cgroupRoot, 'kilo-tools', 'memory.max'), 'utf8')).toBe('max');
    expect(readFileSync(join(cgroupRoot, 'kilo-server', 'memory.max'), 'utf8')).toBe('max');
    expect(logs.filter(line => line.includes('tool_cgroup_stale_cap_reset')).length).toBe(2);
  });

  it('resets a stale cpu.weight to the kernel default', () => {
    const cgroupRoot = makeCgroupRoot();
    mkdirSync(join(cgroupRoot, 'kilo-tools'));
    writeFileSync(join(cgroupRoot, 'kilo-tools', 'cpu.weight'), '25');
    const logs: string[] = [];
    startToolCgroup({}, message => logs.push(message), { cgroupRoot, mode: 'off' });
    expect(readFileSync(join(cgroupRoot, 'kilo-tools', 'cpu.weight'), 'utf8')).toBe('100');
    expect(logs.filter(line => line.includes('tool_cgroup_stale_cap_reset')).length).toBe(1);
  });

  it('is a no-op when no cgroup dirs exist', () => {
    const cgroupRoot = makeTempDir();
    expect(() => startToolCgroup({}, () => {}, { cgroupRoot, mode: 'off' })).not.toThrow();
  });

  it('does not rewrite an already-uncapped cgroup', () => {
    const cgroupRoot = makeCgroupRoot();
    mkdirSync(join(cgroupRoot, 'kilo-tools'));
    writeFileSync(join(cgroupRoot, 'kilo-tools', 'memory.max'), 'max');
    const logs: string[] = [];
    startToolCgroup({}, message => logs.push(message), { cgroupRoot, mode: 'off' });
    expect(logs.some(line => line.includes('tool_cgroup_stale_cap_reset'))).toBe(false);
  });
});

describe('startToolCgroup', () => {
  it('returns null when mode is off', () => {
    expect(startToolCgroup({}, () => {}, { mode: 'off' })).toBeNull();
  });

  it('returns null when the cgroup fs is unavailable', () => {
    const result = startToolCgroup({}, () => {}, {
      mode: 'observe',
      cgroupRoot: join(makeTempDir(), 'missing'),
    });
    expect(result).toBeNull();
  });

  it('configures both slices and starts the sweeper against working roots', () => {
    const config = makeConfig({});
    const manager = startToolCgroup({}, () => {}, {
      mode: 'enforce',
      cgroupRoot: config.cgroupRoot,
      procRoot: config.procRoot,
      selfPid: 100,
    });
    expect(manager).not.toBeNull();
    manager!.stop();
    expect(manager!.health().mode).toBe('enforce');
    expect(readCgroupFile(config, 'kilo-tools', 'memory.max')).toBe(
      String(MEM_TOTAL_KB * 1024 - config.reserveBytes)
    );
  });

  it('defers sweeps without baseline identities and migrates when they are provided', async () => {
    const logs: string[] = [];
    const config = makeConfig({});
    const withoutBaseline = startToolCgroup({}, message => logs.push(message), {
      mode: 'enforce',
      cgroupRoot: config.cgroupRoot,
      procRoot: config.procRoot,
      selfPid: 100,
      trustedExecutable: trustAllFakeExecutables,
    });
    expect(withoutBaseline).not.toBeNull();
    withoutBaseline!.stop();
    await withoutBaseline!.sweep();
    expect(withoutBaseline!.health().migratedTotal).toBe(0);
    expect(withoutBaseline!.health().server.migratedTotal).toBe(0);
    expect(logs.some(line => line.includes('tool_cgroup_baseline_unavailable'))).toBe(true);

    const withBaseline = startToolCgroup({}, () => {}, {
      mode: 'enforce',
      cgroupRoot: config.cgroupRoot,
      procRoot: config.procRoot,
      selfPid: 100,
      serverBaselineIdentities: config.serverBaselineIdentities,
      trustedExecutable: trustAllFakeExecutables,
    });
    expect(withBaseline).not.toBeNull();
    withBaseline!.stop();
    await withBaseline!.sweep();
    expect(migratedPids(config, 'kilo-tools')).toEqual([103, 104, 105]);
    expect(migratedPids(config, 'kilo-server')).toEqual([101, 102]);
  });
});
