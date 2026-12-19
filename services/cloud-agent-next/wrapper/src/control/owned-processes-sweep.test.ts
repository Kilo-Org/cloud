import { afterEach, describe, expect, it, mock } from 'bun:test';
import * as realFs from 'node:fs';
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ControlDiagnosticFields } from '../../../src/shared/control-diagnostics.js';

const originalFsPromises = await import('node:fs/promises');
const originalReadFile = originalFsPromises.readFile;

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
    if (failStatsReads && STATS_FILES.has(path.basename(String(args[0])))) {
      statsReads += 1;
      onStatsRead?.();
      const error = new Error('sweep cancelled');
      error.name = 'AbortError';
      return Promise.reject(error);
    }
    return Reflect.apply(originalReadFile, originalFsPromises, args);
  }) as typeof originalReadFile,
});
await mock.module('fs/promises', fsPromisesModule);
await mock.module('node:fs/promises', fsPromisesModule);

const { createOwnedProcessScope } = await import('./owned-processes.js');

const suite = process.platform === 'linux' ? describe : describe.skip;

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
          timer = setTimeout(() => reject(new Error('Timed out waiting for sweep stats')), 5_000);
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
  }, 10_000);
});
