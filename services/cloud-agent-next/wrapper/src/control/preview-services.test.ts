import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { readFile as fsReadFile, readdir as fsReaddir, readlink as fsReadlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  PreviewServiceScanTimeoutError,
  scanPreviewServices,
  type PreviewServiceScanOptions,
} from './preview-services';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

type FakeProcess = {
  pid: number;
  ppid?: number;
  argv: string[];
  exe?: string;
  cwd?: string;
  socketInodes?: number[];
};

function tcpLine(port: number, inode: number, state = '0A', ipv6 = false): string {
  const encodedPort = port.toString(16).padStart(4, '0').toUpperCase();
  const local = ipv6
    ? `00000000000000000000000000000000:${encodedPort}`
    : `0100007F:${encodedPort}`;
  return `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 1000 0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

function makeProcRoot(processes: FakeProcess[]): string {
  const root = mkdtempSync(join(tmpdir(), 'preview-services-test-'));
  temporaryDirectories.push(root);
  mkdirSync(join(root, 'net'));
  writeFileSync(join(root, 'net', 'tcp'), '');
  writeFileSync(join(root, 'net', 'tcp6'), '');

  for (const process of processes) {
    const directory = join(root, String(process.pid));
    mkdirSync(directory);
    writeFileSync(
      join(directory, 'stat'),
      `${process.pid} (${process.argv[0] ?? 'x'}) S ${process.ppid ?? 1} 1 1 0`
    );
    writeFileSync(join(directory, 'cmdline'), process.argv.join('\0') + '\0');
    if (process.exe !== undefined) symlinkSync(process.exe, join(directory, 'exe'));
    mkdirSync(join(directory, 'fd'));
    for (const [index, inode] of (process.socketInodes ?? []).entries()) {
      symlinkSync(`socket:[${inode}]`, join(directory, 'fd', String(index + 3)));
    }
    if (process.cwd !== undefined) {
      mkdirSync(join(root, 'cwd-targets', process.cwd), { recursive: true });
      symlinkSync(join(root, 'cwd-targets', process.cwd), join(directory, 'cwd'));
    }
  }
  return root;
}

function writeTcp(root: string, tcp: string[], tcp6: string[] = []): void {
  writeFileSync(join(root, 'net', 'tcp'), tcp.join('\n'));
  writeFileSync(join(root, 'net', 'tcp6'), tcp6.join('\n'));
}

function makeScanFixture(): string {
  const root = makeProcRoot([
    { pid: 200, argv: ['node', 'next'], cwd: 'web-app', socketInodes: [40] },
  ]);
  writeTcp(root, [tcpLine(5000, 40)]);
  return root;
}

function hang<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

function captureOutcome(promise: Promise<unknown>, fallbackMs = 400): Promise<unknown> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('hung'), fallbackMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        resolve(error);
      }
    );
  });
}

type StallScenario = {
  name: string;
  prepare?: (root: string) => void;
  options: (root: string) => Partial<PreviewServiceScanOptions>;
};

function stallScenarios(): StallScenario[] {
  return [
    {
      name: 'listener table read',
      prepare: root => rmSync(join(root, 'net'), { recursive: true, force: true }),
      options: () => ({ readFile: () => hang<string>() }),
    },
    {
      name: 'process table directory read',
      options: root => ({
        readdir: path => (path === root ? hang<string[]>() : fsReaddir(path)),
      }),
    },
    {
      name: 'process table file read',
      options: root => ({
        readFile: path =>
          path === join(root, '200', 'stat') ? hang<string>() : fsReadFile(path, 'utf8'),
      }),
    },
    {
      name: 'process table executable read',
      options: root => ({
        readlink: path => (path === join(root, '200', 'exe') ? hang<string>() : fsReadlink(path)),
      }),
    },
    {
      name: 'fd directory read',
      options: root => ({
        readdir: path => (path === join(root, '200', 'fd') ? hang<string[]>() : fsReaddir(path)),
      }),
    },
    {
      name: 'fd link read',
      options: root => ({
        readlink: path =>
          path === join(root, '200', 'fd', '3') ? hang<string>() : fsReadlink(path),
      }),
    },
    {
      name: 'cwd link read',
      options: root => ({
        readlink: path => (path === join(root, '200', 'cwd') ? hang<string>() : fsReadlink(path)),
      }),
    },
  ];
}

describe('preview service discovery scanner', () => {
  it('lists tcp and tcp6 listeners, dedupes by port and derives safe names', async () => {
    const root = makeProcRoot([
      {
        pid: 100,
        argv: ['/usr/local/bin/kilo', 'serve', '--port=0'],
        exe: '/usr/local/bin/kilo',
        socketInodes: [10],
      },
      {
        pid: 200,
        argv: ['node', '/workspace/web/node_modules/.bin/next', 'dev'],
        cwd: 'web-app',
        socketInodes: [11],
      },
      {
        pid: 201,
        argv: ['node', '/workspace/web/node_modules/.bin/vite', '--port=3002'],
        cwd: 'frontend',
        socketInodes: [12],
      },
      {
        pid: 202,
        argv: ['custom-server', '--port=3003'],
        socketInodes: [13],
      },
    ]);
    writeTcp(
      root,
      [
        tcpLine(3000, 10),
        tcpLine(3001, 11),
        tcpLine(3002, 12),
        tcpLine(3003, 13),
        tcpLine(3004, 14),
        tcpLine(3010, 15, '01'),
        tcpLine(80, 16),
      ],
      [tcpLine(3002, 12, '0A', true)]
    );

    const services = await scanPreviewServices({ procRoot: root });
    expect(services).toEqual([
      { port: 3001, name: 'Next.js', description: 'in web-app' },
      { port: 3002, name: 'Vite', description: 'in frontend' },
      { port: 3003, name: 'HTTP server' },
    ]);
  });

  it('does not hide a kilo argv listener with an unlisted executable path', async () => {
    const root = makeProcRoot([
      { pid: 200, argv: ['kilo', 'serve'], exe: '/tmp/kilo', socketInodes: [30] },
    ]);
    writeTcp(root, [tcpLine(5000, 30)]);

    expect(await scanPreviewServices({ procRoot: root })).toEqual([
      { port: 5000, name: 'Static server' },
    ]);
  });

  it('omits proxy and control listeners that no sandbox process owns', async () => {
    const root = makeProcRoot([]);
    writeTcp(root, [tcpLine(39001, 17), tcpLine(41209, 18)]);

    const services = await scanPreviewServices({ procRoot: root });
    expect(services).toEqual([]);
  });

  it('ignores inherited object properties in framework and executable labels', async () => {
    const root = makeProcRoot([
      { pid: 200, argv: ['node', '/workspace/constructor'], socketInodes: [20] },
      { pid: 201, argv: ['/usr/bin/constructor'], socketInodes: [21] },
      { pid: 202, argv: ['node', 'constructor', 'vite'], socketInodes: [22] },
    ]);
    writeTcp(root, [tcpLine(4000, 20), tcpLine(4001, 21), tcpLine(4002, 22)]);

    expect(await scanPreviewServices({ procRoot: root })).toEqual([
      { port: 4000, name: 'Node.js' },
      { port: 4001, name: 'HTTP server' },
      { port: 4002, name: 'Vite' },
    ]);
  });

  it('never returns raw argv, environment-like flags or full paths', async () => {
    const root = makeProcRoot([
      {
        pid: 200,
        argv: ['node', '/workspace/private/server.js', '--api-key', 'supersecret'],
        cwd: 'private-app',
        socketInodes: [20],
      },
    ]);
    writeTcp(root, [tcpLine(4000, 20)]);

    const result = await scanPreviewServices({ procRoot: root });
    const serialized = JSON.stringify(result);
    expect(result).toEqual([{ port: 4000, name: 'Node.js', description: 'in private-app' }]);
    expect(serialized).not.toContain('/workspace');
    expect(serialized).not.toContain('supersecret');
    expect(serialized).not.toContain('--api-key');
  });

  it('excludes caller-owned control ports', async () => {
    const root = makeProcRoot([
      { pid: 200, argv: ['node', 'vite'], socketInodes: [21] },
      { pid: 201, argv: ['node', 'next'], socketInodes: [22] },
    ]);
    writeTcp(root, [tcpLine(3000, 21), tcpLine(3001, 22)]);

    const services = await scanPreviewServices({ procRoot: root, excludedPorts: [3000] });
    expect(services).toEqual([{ port: 3001, name: 'Next.js' }]);
  });

  it('returns an empty list when nothing is listening', async () => {
    const root = makeProcRoot([]);
    const services = await scanPreviewServices({ procRoot: root });
    expect(services).toEqual([]);
  });

  it('bounds the returned service count', async () => {
    const processes = Array.from({ length: 4 }, (_, index) => ({
      pid: 200 + index,
      argv: ['node', 'next'],
      socketInodes: [30 + index],
    }));
    const root = makeProcRoot(processes);
    writeTcp(
      root,
      processes.map((process, index) => tcpLine(5000 + index, process.socketInodes[0]))
    );

    const services = await scanPreviewServices({ procRoot: root, maxServices: 2 });
    expect(services).toHaveLength(2);
  });

  it('checks the deadline while walking file descriptors', async () => {
    const root = makeProcRoot([{ pid: 200, argv: ['node', 'next'] }]);
    const fdDirectory = join(root, '200', 'fd');
    for (let index = 0; index < 60; index += 1) {
      symlinkSync('/dev/null', join(fdDirectory, `extra-${index}`));
    }
    writeTcp(root, [tcpLine(5000, 999)]);
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls < 30 ? 0 : 2_000;
    };

    const error = await scanPreviewServices({ procRoot: root, now, deadlineMs: 1_000 }).then(
      () => undefined,
      reason => reason
    );
    expect(error).toBeInstanceOf(PreviewServiceScanTimeoutError);
  });

  it('races stalled listener, ownership and directory reads against the deadline', async () => {
    for (const scenario of stallScenarios()) {
      const root = makeScanFixture();
      scenario.prepare?.(root);
      const outcome = await captureOutcome(
        scanPreviewServices({
          procRoot: root,
          deadlineMs: 15,
          ...scenario.options(root),
        })
      );
      if (!(outcome instanceof PreviewServiceScanTimeoutError)) {
        throw new Error(
          `${scenario.name}: expected PreviewServiceScanTimeoutError, got ${
            outcome instanceof Error ? outcome.message : JSON.stringify(outcome)
          }`
        );
      }
    }
  });

  it('races stalled listener, ownership and directory reads against AbortSignal', async () => {
    for (const scenario of stallScenarios()) {
      const root = makeScanFixture();
      scenario.prepare?.(root);
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 10);
      const outcome = await captureOutcome(
        scanPreviewServices({
          procRoot: root,
          signal: controller.signal,
          ...scenario.options(root),
        })
      );
      clearTimeout(abortTimer);
      if (!(outcome instanceof PreviewServiceScanTimeoutError)) {
        throw new Error(
          `${scenario.name}: expected PreviewServiceScanTimeoutError, got ${
            outcome instanceof Error ? outcome.message : JSON.stringify(outcome)
          }`
        );
      }
    }
  });

  it('stops dispatching procfs reads after cancellation when in-flight reads settle', async () => {
    const root = makeScanFixture();
    const reads: string[] = [];
    let resolveFirst!: (text: string) => void;
    const outcome = await captureOutcome(
      scanPreviewServices({
        procRoot: root,
        deadlineMs: 15,
        readFile: path => {
          reads.push(path);
          if (reads.length === 1) {
            return new Promise<string>(resolve => {
              resolveFirst = resolve;
            });
          }
          return hang<string>();
        },
      })
    );
    if (!(outcome instanceof PreviewServiceScanTimeoutError)) {
      throw new Error(
        `expected PreviewServiceScanTimeoutError, got ${
          outcome instanceof Error ? outcome.message : JSON.stringify(outcome)
        }`
      );
    }
    expect(reads).toHaveLength(1);
    resolveFirst(tcpLine(5000, 40));
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reads).toHaveLength(1);
  });

  it('stops process table reads after cancellation once the root read settles', async () => {
    const root = makeScanFixture();
    const controller = new AbortController();
    const directoryReads: string[] = [];
    const fileReads: string[] = [];
    let releaseRoot!: (names: string[]) => void;
    let rootStarted!: () => void;
    const started = new Promise<void>(resolve => {
      rootStarted = resolve;
    });
    const scan = scanPreviewServices({
      procRoot: root,
      signal: controller.signal,
      readdir: path => {
        directoryReads.push(path);
        if (path !== root) return fsReaddir(path);
        return new Promise<string[]>(resolve => {
          releaseRoot = resolve;
          rootStarted();
        });
      },
      readFile: path => {
        fileReads.push(path);
        return fsReadFile(path, 'utf8');
      },
    });
    await started;
    controller.abort();
    const rootError = await scan.then(
      () => undefined,
      reason => reason
    );
    expect(rootError).toBeInstanceOf(PreviewServiceScanTimeoutError);
    const readsBeforeRelease = fileReads.length;
    releaseRoot(['200']);
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(directoryReads).toEqual([root]);
    expect(fileReads).toHaveLength(readsBeforeRelease);
    expect(fileReads.some(path => path.startsWith(join(root, '200')))).toBe(false);
  });

  it('stops process table reads after cancellation once the stat read settles', async () => {
    const root = makeScanFixture();
    const controller = new AbortController();
    const fileReads: string[] = [];
    let releaseStat!: (text: string) => void;
    let statStarted!: () => void;
    const started = new Promise<void>(resolve => {
      statStarted = resolve;
    });
    const statPath = join(root, '200', 'stat');
    const scan = scanPreviewServices({
      procRoot: root,
      signal: controller.signal,
      readFile: path => {
        fileReads.push(path);
        if (path !== statPath) return fsReadFile(path, 'utf8');
        return new Promise<string>(resolve => {
          releaseStat = resolve;
          statStarted();
        });
      },
    });
    await started;
    controller.abort();
    const statError = await scan.then(
      () => undefined,
      reason => reason
    );
    expect(statError).toBeInstanceOf(PreviewServiceScanTimeoutError);
    const readsBeforeRelease = fileReads.length;
    releaseStat('200 (node) S 1 1 1 0');
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fileReads.filter(path => path === statPath)).toHaveLength(1);
    expect(fileReads).toHaveLength(readsBeforeRelease);
    expect(fileReads.some(path => path.endsWith('/cmdline'))).toBe(false);
  });

  it('removes the deadline abort listener when the scan finishes', async () => {
    const root = makeProcRoot([{ pid: 200, argv: ['node', 'next'], socketInodes: [40] }]);
    writeTcp(root, [tcpLine(5000, 40)]);
    let added = 0;
    let removed = 0;
    const signal = {
      aborted: false,
      addEventListener: () => {
        added += 1;
      },
      removeEventListener: () => {
        removed += 1;
      },
    } as unknown as AbortSignal;

    await scanPreviewServices({ procRoot: root, signal });

    expect(added).toBe(1);
    expect(removed).toBe(1);
  });

  it('throws when neither TCP listener table is readable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'preview-services-test-'));
    temporaryDirectories.push(root);
    const error = await scanPreviewServices({ procRoot: root }).then(
      () => undefined,
      reason => reason
    );
    expect(error).toBeInstanceOf(Error);
  });

  it('throws a timeout instead of pretending nothing is listening', async () => {
    const root = makeProcRoot([]);
    const error = await scanPreviewServices({ procRoot: root, deadlineMs: 0 }).then(
      () => undefined,
      reason => reason
    );
    expect(error).toBeInstanceOf(PreviewServiceScanTimeoutError);
  });

  it('overlaps process and fd scans while keeping lowest-PID ownership deterministic', async () => {
    const root = makeProcRoot([
      { pid: 200, argv: ['node', 'next'] },
      { pid: 100, argv: ['node', 'vite'] },
    ]);
    writeTcp(root, [tcpLine(5000, 70)]);

    let activeReaddir = 0;
    let peakReaddir = 0;
    let activeReadlink = 0;
    let peakReadlink = 0;
    const pendingReaddir = new Map<string, (names: string[]) => void>();
    const pendingReadlink = new Map<string, (target: string) => void>();
    let releaseBothReaddir!: () => void;
    const bothReaddirStarted = new Promise<void>(resolve => {
      releaseBothReaddir = resolve;
    });
    let releaseLinks!: () => void;
    const linksStarted = new Promise<void>(resolve => {
      releaseLinks = resolve;
    });

    const scan = scanPreviewServices({
      procRoot: root,
      readdir: path => {
        if (path === root) return fsReaddir(path);
        activeReaddir += 1;
        peakReaddir = Math.max(peakReaddir, activeReaddir);
        return new Promise<string[]>(resolve => {
          pendingReaddir.set(path, names => {
            activeReaddir -= 1;
            resolve(names);
          });
          if (pendingReaddir.size === 2) releaseBothReaddir();
        });
      },
      readlink: path => {
        if (!path.includes('/fd/')) return Promise.resolve('/');
        activeReadlink += 1;
        peakReadlink = Math.max(peakReadlink, activeReadlink);
        return new Promise<string>(resolve => {
          pendingReadlink.set(path, target => {
            activeReadlink -= 1;
            resolve(target);
          });
          if (pendingReadlink.size === 4) releaseLinks();
        });
      },
    });

    await bothReaddirStarted;
    expect(peakReaddir).toBeGreaterThan(1);
    expect(peakReaddir).toBeLessThanOrEqual(16);
    for (const resolve of pendingReaddir.values()) resolve(['3', '4']);
    pendingReaddir.clear();

    await linksStarted;
    expect(peakReadlink).toBeGreaterThan(1);
    expect(peakReadlink).toBeLessThanOrEqual(32);

    const pathOf = (pid: number, fd: string): string => join(root, String(pid), 'fd', fd);
    // The higher-PID process resolves its socket first...
    pendingReadlink.get(pathOf(200, '3'))!('socket:[70]');
    await Promise.resolve();
    await Promise.resolve();
    // ...but the lower-PID process must still win when it resolves later.
    pendingReadlink.get(pathOf(100, '3'))!('socket:[70]');
    await Promise.resolve();
    await Promise.resolve();
    pendingReadlink.get(pathOf(200, '4'))!('/dev/null');
    pendingReadlink.get(pathOf(100, '4'))!('/dev/null');
    pendingReadlink.clear();

    expect(await scan).toEqual([{ port: 5000, name: 'Vite' }]);
  });

  it('reads process metadata only for listening socket owners', async () => {
    const root = makeProcRoot([
      { pid: 100, argv: ['node', 'next'], cwd: 'web-app', socketInodes: [40] },
      { pid: 101, argv: ['node', 'vite'], cwd: 'ignored-app' },
      { pid: 102, argv: ['node', 'astro'], cwd: 'ignored-server' },
      { pid: 103, argv: ['node', 'nuxt'] },
    ]);
    writeTcp(root, [tcpLine(5000, 40)]);

    const metadataReads: string[] = [];
    const isMetadata = (path: string): boolean => /\/(stat|cmdline|exe)$/.test(path);
    const record = (path: string): void => {
      if (isMetadata(path)) metadataReads.push(path);
    };

    const services = await scanPreviewServices({
      procRoot: root,
      readFile: path => {
        record(path);
        return fsReadFile(path, 'utf8');
      },
      readlink: path => {
        record(path);
        return fsReadlink(path);
      },
    });

    expect(services).toEqual([{ port: 5000, name: 'Next.js', description: 'in web-app' }]);
    expect(metadataReads.sort()).toEqual(
      [join(root, '100', 'stat'), join(root, '100', 'cmdline'), join(root, '100', 'exe')].sort()
    );
  });

  it('falls back to the next valid owner when owner metadata is unreadable', async () => {
    const root = makeProcRoot([
      { pid: 100, argv: ['node', 'next'], socketInodes: [40] },
      { pid: 200, argv: ['node', 'vite'], socketInodes: [40] },
    ]);
    writeTcp(root, [tcpLine(5000, 40)]);
    const unreadableStat = join(root, '100', 'stat');

    const services = await scanPreviewServices({
      procRoot: root,
      readFile: path =>
        path === unreadableStat
          ? Promise.reject(new Error('process exited'))
          : fsReadFile(path, 'utf8'),
    });

    expect(services).toEqual([{ port: 5000, name: 'Vite' }]);
  });

  it('reuses owner fd and metadata reads when retrying after an unreadable owner', async () => {
    const root = makeProcRoot([
      { pid: 100, argv: ['node', 'next'], socketInodes: [40] },
      { pid: 200, argv: ['node', 'vite'], socketInodes: [40, 41] },
    ]);
    writeTcp(root, [tcpLine(5000, 40), tcpLine(5001, 41)]);
    const unreadableStat = join(root, '100', 'stat');
    const fdScans: string[] = [];
    const metadataReads: string[] = [];
    const ownerLinkReads: string[] = [];
    const isMetadata = (path: string): boolean => /\/(stat|cmdline|exe)$/.test(path);

    const services = await scanPreviewServices({
      procRoot: root,
      readdir: path => {
        if (path.endsWith('/fd')) fdScans.push(path);
        return fsReaddir(path);
      },
      readFile: path => {
        if (isMetadata(path)) metadataReads.push(path);
        return path === unreadableStat
          ? Promise.reject(new Error('process exited'))
          : fsReadFile(path, 'utf8');
      },
      readlink: path => {
        if (isMetadata(path)) metadataReads.push(path);
        if (path.startsWith(join(root, '200', 'fd'))) ownerLinkReads.push(path);
        return fsReadlink(path);
      },
    });

    expect(services).toEqual([
      { port: 5000, name: 'Vite' },
      { port: 5001, name: 'Vite' },
    ]);
    expect(fdScans.filter(path => path === join(root, '200', 'fd'))).toHaveLength(1);
    expect(ownerLinkReads.sort()).toEqual(
      [join(root, '200', 'fd', '3'), join(root, '200', 'fd', '4')].sort()
    );
    expect(metadataReads.filter(path => path.startsWith(`${join(root, '200')}/`)).sort()).toEqual(
      [join(root, '200', 'stat'), join(root, '200', 'cmdline'), join(root, '200', 'exe')].sort()
    );
  });

  it('caps in-flight process and fd scans', async () => {
    const processes = Array.from({ length: 20 }, (_, index) => ({
      pid: 100 + index,
      argv: ['node', 'serve'],
    }));
    const root = makeProcRoot(processes);
    // Unowned listener prevents early exit so every candidate process is scanned.
    writeTcp(root, [tcpLine(5000, 999)]);
    const fdNames = Array.from({ length: 70 }, (_, index) => String(index + 3));

    let activeReaddir = 0;
    let peakReaddir = 0;
    let activeReadlink = 0;
    let peakReadlink = 0;
    const pending: Array<() => void> = [];
    let finished = false;

    const scan = scanPreviewServices({
      procRoot: root,
      readdir: path => {
        if (path === root) return fsReaddir(path);
        activeReaddir += 1;
        peakReaddir = Math.max(peakReaddir, activeReaddir);
        return new Promise<string[]>(resolve => {
          pending.push(() => {
            activeReaddir -= 1;
            resolve(fdNames);
          });
        });
      },
      readlink: () => {
        activeReadlink += 1;
        peakReadlink = Math.max(peakReadlink, activeReadlink);
        return new Promise<string>(resolve => {
          pending.push(() => {
            activeReadlink -= 1;
            resolve('/dev/null');
          });
        });
      },
    }).then(services => {
      finished = true;
      return services;
    });

    for (let iteration = 0; iteration < 10_000 && !finished; iteration += 1) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (pending.length > 0) {
        for (const resolve of pending.splice(0)) resolve();
      }
    }

    expect(finished).toBe(true);
    expect(await scan).toEqual([]);
    expect(peakReaddir).toBeGreaterThan(1);
    expect(peakReaddir).toBeLessThanOrEqual(16);
    expect(peakReadlink).toBeGreaterThan(1);
    expect(peakReadlink).toBeLessThanOrEqual(32);
  });
});
