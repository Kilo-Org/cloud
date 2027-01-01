import { afterEach, describe, expect, it, mock } from 'bun:test';
import * as realFs from 'node:fs';
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ControlDiagnosticFields } from '../../../src/shared/control-diagnostics.js';

const originalFsPromises = await import('node:fs/promises');
const originalReadFile = originalFsPromises.readFile;
const originalReadlink = originalFsPromises.readlink;

const STATS_FILES = new Set([
  'memory.current',
  'memory.peak',
  'memory.pressure',
  'memory.events',
  'memory.stat',
  'cpu.stat',
  'io.stat',
]);

let seedCgroupDirectories = false;
let failStatsReads = false;
let statsReads = 0;
let onStatsRead: (() => void) | undefined;

const realStatfsSync = realFs.statfsSync;
const realMkdirSync = realFs.mkdirSync;
const realWriteFileSync = realFs.writeFileSync;
const procReadCounts = new Map<string, number>();

function countProcRead(file: unknown): void {
  const target = String(file);
  if (!target.startsWith('/proc/')) return;
  procReadCounts.set(target, (procReadCounts.get(target) ?? 0) + 1);
}

const fsModule = () => ({
  ...realFs,
  statfsSync: ((...args: Parameters<typeof realStatfsSync>) => {
    const stat = realStatfsSync(...args);
    return seedCgroupDirectories ? { ...stat, type: 0x63677270 } : stat;
  }) as typeof realStatfsSync,
  mkdirSync: ((...args: Parameters<typeof realMkdirSync>) => {
    const result = realMkdirSync(...args);
    if (seedCgroupDirectories && typeof args[0] === 'string') {
      realWriteFileSync(path.join(args[0], 'cgroup.events'), 'populated 0\n');
      realWriteFileSync(path.join(args[0], 'cgroup.procs'), '');
    }
    return result;
  }) as typeof realMkdirSync,
});
await mock.module('node:fs', fsModule);

const fsPromisesModule = () => ({
  ...originalFsPromises,
  readFile: ((...args: unknown[]) => {
    countProcRead(args[0]);
    if (failStatsReads && STATS_FILES.has(path.basename(String(args[0])))) {
      statsReads += 1;
      onStatsRead?.();
      const error = new Error('sweep cancelled');
      error.name = 'AbortError';
      return Promise.reject(error);
    }
    return Reflect.apply(originalReadFile, originalFsPromises, args);
  }) as typeof originalReadFile,
  readlink: ((...args: unknown[]) => {
    countProcRead(args[0]);
    return Reflect.apply(originalReadlink, originalFsPromises, args);
  }) as typeof originalFsPromises.readlink,
});
await mock.module('fs/promises', fsPromisesModule);
await mock.module('node:fs/promises', fsPromisesModule);

const { createOwnedProcessScope } = await import('./owned-processes.js');

const suite = process.platform === 'linux' ? describe : describe.skip;

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await Bun.sleep(20);
  }
}

suite('managed workload sweep diagnostics', () => {
  const roots: string[] = [];
  const descriptors: number[] = [];
  const scopes: ReturnType<typeof createOwnedProcessScope>[] = [];
  const children: ReturnType<ReturnType<typeof createOwnedProcessScope>['spawn']>[] = [];

  afterEach(async () => {
    seedCgroupDirectories = false;
    failStatsReads = false;
    statsReads = 0;
    onStatsRead = undefined;
    procReadCounts.clear();
    for (const scope of scopes.splice(0)) scope.releaseAbandoned();
    for (const child of children.splice(0)) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;
    }
    for (const descriptor of descriptors.splice(0)) closeSync(descriptor);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('creates managed placement subgroups and reports server memory protection', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'owned-processes-managed-'));
    roots.push(root);
    const events: { event: string; fields: ControlDiagnosticFields }[] = [];
    const parentFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    descriptors.push(parentFd);
    const parent = fstatSync(parentFd);
    const placement = {
      parentFd,
      parentDev: parent.dev,
      parentIno: parent.ino,
      parentReference: root,
      parentDirectory: root,
      aggregateMaxBytes: 4 * 1024 ** 3,
      toolsMaxBytes: 2 * 1024 ** 3,
      appliedReadbackBytes: 4 * 1024 ** 3,
      containerLimitBytes: 4 * 1024 ** 3,
      limitSource: 'explicit' as const,
      cpuWeight: 100,
      cpuController: true,
      sweepIntervalMs: 1_000,
      report: (event: string, fields: ControlDiagnosticFields) => events.push({ event, fields }),
    };
    seedCgroupDirectories = true;
    const scope = createOwnedProcessScope(placement);
    scopes.push(scope);
    const child = scope.spawn('sleep', ['30'], {});
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();

    expect(
      events.some(
        ({ fields }) =>
          fields.phase === 'completed' &&
          fields.workloadPhase === 'protection' &&
          typeof fields.serverMinBytes === 'number' &&
          fields.serverMinBytes > 0
      )
    ).toBe(true);
    const group = readdirSync(root).find(name => name.startsWith('kilo-control-'));
    expect(group).toBeDefined();
    const entries = readdirSync(path.join(root, group ?? ''));
    expect(entries).toContain('server');
    expect(entries).toContain('tools');
  });

  it('does not report a post-migration stats abort as a migration failure', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'owned-processes-sweep-'));
    roots.push(root);
    const events: { event: string; fields: ControlDiagnosticFields }[] = [];
    const parentFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    descriptors.push(parentFd);
    const parent = fstatSync(parentFd);
    const placement = {
      parentFd,
      parentDev: parent.dev,
      parentIno: parent.ino,
      parentReference: root,
      parentDirectory: root,
      aggregateMaxBytes: 4 * 1024 ** 3,
      toolsMaxBytes: 2 * 1024 ** 3,
      appliedReadbackBytes: 4 * 1024 ** 3,
      containerLimitBytes: 4 * 1024 ** 3,
      limitSource: 'explicit' as const,
      cpuWeight: 100,
      cpuController: true,
      sweepIntervalMs: 1_000,
      report: (event: string, fields: ControlDiagnosticFields) => events.push({ event, fields }),
    };
    let markStatsRead: () => void = () => undefined;
    const statsRead = new Promise<void>(resolve => {
      markStatsRead = resolve;
    });
    onStatsRead = markStatsRead;
    failStatsReads = true;
    seedCgroupDirectories = true;
    const scope = createOwnedProcessScope(placement);
    scopes.push(scope);
    const child = scope.spawn('sleep', ['30'], {});
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        statsRead,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for sweep stats')), 10_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    await Bun.sleep(10);

    expect(statsReads).toBeGreaterThan(0);
    expect(
      events.filter(
        ({ fields }) => fields.phase === 'failed' && fields.workloadPhase === 'migration'
      )
    ).toEqual([]);
  }, 20_000);

  it('reconciles a recorded listener descendant into the server group after recording', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'owned-processes-listener-'));
    roots.push(root);
    const events: { event: string; fields: ControlDiagnosticFields }[] = [];
    const parentFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    descriptors.push(parentFd);
    const parent = fstatSync(parentFd);
    const placement = {
      parentFd,
      parentDev: parent.dev,
      parentIno: parent.ino,
      parentReference: root,
      parentDirectory: root,
      aggregateMaxBytes: 4 * 1024 ** 3,
      toolsMaxBytes: 2 * 1024 ** 3,
      appliedReadbackBytes: 4 * 1024 ** 3,
      containerLimitBytes: 4 * 1024 ** 3,
      limitSource: 'explicit' as const,
      cpuWeight: 100,
      cpuController: true,
      sweepIntervalMs: 1_000,
      report: (event: string, fields: ControlDiagnosticFields) => events.push({ event, fields }),
    };
    const listenerFile = path.join(root, 'listener.json');
    const listenerScript = path.join(root, 'listener.ts');
    const rootScript = path.join(root, 'root.ts');
    writeFileSync(
      listenerScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });",
        `writeFileSync(${JSON.stringify(listenerFile)}, JSON.stringify({ pid: process.pid, port: server.port }));`,
        'setInterval(() => {}, 1000);',
      ].join('\n')
    );
    writeFileSync(
      rootScript,
      [
        `Bun.spawn([process.execPath, ${JSON.stringify(listenerScript)}], {`,
        '  env: process.env,',
        "  stdin: 'ignore',",
        "  stdout: 'ignore',",
        "  stderr: 'inherit',",
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n')
    );
    seedCgroupDirectories = true;
    const scope = createOwnedProcessScope(placement);
    scopes.push(scope);
    const child = scope.spawn(process.execPath, [rootScript], {
      cwd: root,
      env: { ...process.env },
    });
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();
    let listener: { pid: number; port: number } | undefined;
    try {
      await waitFor(() => {
        try {
          listener = JSON.parse(readFileSync(listenerFile, 'utf8')) as {
            pid: number;
            port: number;
          };
          return true;
        } catch {
          return false;
        }
      });
      const groupName = readdirSync(root).find(name => name.startsWith('kilo-control-'));
      expect(groupName).toBeDefined();
      const groupDirectory = path.join(root, groupName ?? '');
      writeFileSync(path.join(groupDirectory, 'tools', 'cgroup.procs'), `${listener?.pid ?? 0}\n`);

      expect(scope.recordServerListener).toBeDefined();
      await scope.recordServerListener?.(listener?.port ?? 0);

      expect(procReadCounts.get(`/proc/${child.pid}/cmdline`) ?? 0).toBe(0);
      expect(procReadCounts.get(`/proc/${child.pid}/exe`) ?? 0).toBe(0);
      expect(procReadCounts.get(`/proc/${listener?.pid ?? 0}/cmdline`) ?? 0).toBeGreaterThan(0);

      const serverMembers = readFileSync(
        path.join(groupDirectory, 'server', 'cgroup.procs'),
        'utf8'
      ).split(/\s+/);
      expect(serverMembers).toContain(String(listener?.pid));
      expect(
        events.some(
          ({ fields }) =>
            fields.phase === 'completed' &&
            fields.workloadPhase === 'migration' &&
            typeof fields.migratedCount === 'number' &&
            fields.migratedCount > 0
        )
      ).toBe(true);
    } finally {
      if (listener !== undefined) {
        try {
          process.kill(listener.pid, 'SIGKILL');
        } catch {
          // The listener may already have exited.
        }
      }
    }
  }, 30_000);

  it('reports a protection failure when listener recording finds no owner', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'owned-processes-unrecorded-'));
    roots.push(root);
    const events: { event: string; fields: ControlDiagnosticFields }[] = [];
    const parentFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    descriptors.push(parentFd);
    const parent = fstatSync(parentFd);
    const placement = {
      parentFd,
      parentDev: parent.dev,
      parentIno: parent.ino,
      parentReference: root,
      parentDirectory: root,
      aggregateMaxBytes: 4 * 1024 ** 3,
      toolsMaxBytes: 2 * 1024 ** 3,
      appliedReadbackBytes: 4 * 1024 ** 3,
      containerLimitBytes: 4 * 1024 ** 3,
      limitSource: 'explicit' as const,
      cpuWeight: 100,
      cpuController: true,
      sweepIntervalMs: 1_000,
      report: (event: string, fields: ControlDiagnosticFields) => events.push({ event, fields }),
    };
    seedCgroupDirectories = true;
    const scope = createOwnedProcessScope(placement);
    scopes.push(scope);
    const child = scope.spawn('sleep', ['30'], {});
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();

    await scope.recordServerListener?.(0);

    expect(
      events.some(
        ({ fields }) =>
          fields.phase === 'failed' &&
          fields.workloadPhase === 'protection' &&
          fields.workloadFailure === 'unavailable'
      )
    ).toBe(true);
  });
});
