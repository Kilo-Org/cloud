import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSetupCgroup } from './setup-cgroup.js';
import {
  applyManagedWorkloadLimits,
  classifyWorkloadMembers,
  computeWorkloadBudget,
  CONTROL_WORKLOAD_CGROUP_ENV,
  CONTROL_WORKLOAD_LIMIT_MB_ENV,
  DEFAULT_CONTROL_RESERVE_BYTES,
  initializeControlWorkload,
  KILO_SERVER_MIN_BYTES,
  type WorkloadProcessEntry,
} from './workload-cgroup.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function budget(input: { limits?: (number | undefined)[]; explicitLimitBytes?: number }) {
  return computeWorkloadBudget({
    limits: input.limits ?? [],
    ...(input.explicitLimitBytes !== undefined
      ? { explicitLimitBytes: input.explicitLimitBytes }
      : {}),
    reserveBytes: DEFAULT_CONTROL_RESERVE_BYTES,
  });
}

describe('computeWorkloadBudget', () => {
  it('keeps 1 GiB for the wrapper and 1.5 GiB that tools cannot take on 8 GiB', () => {
    expect(budget({ explicitLimitBytes: 8192 * MiB })).toEqual({
      ok: true,
      containerLimitBytes: 8192 * MiB,
      aggregateMaxBytes: 7168 * MiB,
      toolsMaxBytes: 5632 * MiB,
      source: 'explicit',
    });
  });

  it('gives tools the remainder on 12 GiB', () => {
    expect(budget({ explicitLimitBytes: 12_288 * MiB })).toMatchObject({
      ok: true,
      aggregateMaxBytes: 11 * GiB,
      toolsMaxBytes: 9728 * MiB,
    });
  });

  it('derives the tools cap from a smaller ancestor limit', () => {
    expect(budget({ limits: [undefined, 4 * GiB], explicitLimitBytes: 8 * GiB })).toMatchObject({
      ok: true,
      containerLimitBytes: 4 * GiB,
      aggregateMaxBytes: 3 * GiB,
      toolsMaxBytes: 1536 * MiB,
      source: 'cgroup',
    });
  });

  it('refuses a container too small to leave tools 1 GiB', () => {
    expect(budget({ explicitLimitBytes: 3 * GiB })).toEqual({
      ok: false,
      failure: 'below_minimum',
    });
  });
});

describe('classifyWorkloadMembers', () => {
  function table(entries: WorkloadProcessEntry[]): Map<number, WorkloadProcessEntry> {
    return new Map(entries.map(entry => [entry.pid, entry]));
  }

  function members(): WorkloadProcessEntry[] {
    return [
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
      },
      {
        pid: 102,
        ppid: 101,
        argv: ['/usr/local/bin/kilo2', 'serve'],
        exe: '/usr/local/bin/kilo2',
        startTime: '501',
      },
      {
        pid: 103,
        ppid: 100,
        argv: ['/usr/local/bin/kilo', 'serve'],
        exe: '/usr/local/bin/kilo',
        startTime: '502',
      },
      { pid: 104, ppid: 100, argv: ['bash', '-c', 'true'], exe: '/usr/bin/bash', startTime: '503' },
      {
        pid: 105,
        ppid: 104,
        argv: ['/usr/local/bin/kilo', 'serve'],
        exe: '/usr/local/bin/kilo',
        startTime: '504',
      },
    ];
  }

  it('keeps every descendant as a tool when no child process identity is recorded', () => {
    const entries = table(members());

    const classified = classifyWorkloadMembers([100, 101, 102, 103, 104, 105], entries, 100);
    expect(classified.serverPids).toEqual([]);
    expect(classified.toolPids).toEqual([101, 102, 103, 104, 105]);
  });

  it('keeps matching-executable children with tools when the root executable is unlinked', () => {
    const entries = table([
      {
        pid: 100,
        ppid: 1,
        argv: ['/usr/local/bin/kilo', 'serve'],
        exe: '/usr/local/bin/kilo (deleted)',
        startTime: '400',
      },
      {
        pid: 101,
        ppid: 100,
        argv: ['/usr/local/bin/kilo', 'serve'],
        exe: '/usr/local/bin/kilo',
        startTime: '500',
      },
    ]);

    expect(classifyWorkloadMembers([100, 101], entries, 100)).toEqual({
      serverPids: [],
      toolPids: [101],
    });
  });

  it('joins only the child whose process identity was recorded as the server listener', () => {
    const entries = table(members());

    const classified = classifyWorkloadMembers(
      [100, 101, 102, 103, 104, 105],
      entries,
      100,
      new Set(['101:500'])
    );
    expect(classified.serverPids).toEqual([101]);
    expect(classified.toolPids).toEqual([102, 103, 104, 105]);
  });

  it('does not match a recorded listener identity after the pid is reused', () => {
    const entries = table([
      { pid: 100, ppid: 1, argv: ['kilo', 'serve'], startTime: '400' },
      { pid: 101, ppid: 100, argv: ['kilo', 'serve'], startTime: '900' },
    ]);

    expect(classifyWorkloadMembers([100, 101], entries, 100, new Set(['101:500']))).toEqual({
      serverPids: [],
      toolPids: [101],
    });
  });
});

describe('applyManagedWorkloadLimits', () => {
  function scope() {
    const parent = mkdtempSync(path.join(tmpdir(), 'workload-limits-'));
    directories.push(parent);
    const server = path.join(parent, 'server');
    const tools = path.join(parent, 'tools');
    mkdirSync(server);
    mkdirSync(tools);
    return { parent, server, tools };
  }

  it('caps tools below the shared parent and kills only the largest tool on OOM', () => {
    const { parent, server, tools } = scope();

    applyManagedWorkloadLimits({
      parentReference: parent,
      serverReference: server,
      toolsReference: tools,
      toolsMaxBytes: 5632 * MiB,
    });

    expect(readFileSync(path.join(tools, 'memory.max'), 'utf8')).toBe(String(5632 * MiB));
    expect(readFileSync(path.join(tools, 'memory.oom.group'), 'utf8')).toBe('0');
    expect(readFileSync(path.join(tools, 'memory.swap.max'), 'utf8')).toBe('0');
    expect(readFileSync(path.join(server, 'memory.oom.group'), 'utf8')).toBe('0');
  });

  it('protects Kilo from reclaim at the shared cap through the scope group and the server', () => {
    const { parent, server, tools } = scope();

    const applied = applyManagedWorkloadLimits({
      parentReference: parent,
      serverReference: server,
      toolsReference: tools,
      toolsMaxBytes: 5632 * MiB,
    });

    expect(applied.serverProtection).toEqual({ ok: true, bytes: KILO_SERVER_MIN_BYTES });
    expect(readFileSync(path.join(parent, 'memory.min'), 'utf8')).toBe(
      String(KILO_SERVER_MIN_BYTES)
    );
    expect(readFileSync(path.join(server, 'memory.min'), 'utf8')).toBe(
      String(KILO_SERVER_MIN_BYTES)
    );
  });

  it('keeps the hard caps and reports the failure when memory.min cannot be written', () => {
    const { parent, server, tools } = scope();
    mkdirSync(path.join(server, 'memory.min'));

    const applied = applyManagedWorkloadLimits({
      parentReference: parent,
      serverReference: server,
      toolsReference: tools,
      toolsMaxBytes: 5632 * MiB,
    });

    expect(applied.serverProtection).toEqual({ ok: false, failure: 'write_failed' });
    expect(readFileSync(path.join(tools, 'memory.max'), 'utf8')).toBe(String(5632 * MiB));
  });
});

describe('initializeControlWorkload', () => {
  function fixture(membership: string, env: Record<string, string> = {}) {
    const root = mkdtempSync(path.join(tmpdir(), 'workload-cgroup-'));
    directories.push(root);
    const cgroupRoot = path.join(root, 'cgroup');
    const procRoot = path.join(root, 'proc');
    mkdirSync(path.join(procRoot, 'self'), { recursive: true });
    mkdirSync(cgroupRoot, { recursive: true });
    const selfCgroupFile = path.join(procRoot, 'self', 'cgroup');
    writeFileSync(selfCgroupFile, `0::${membership}\n`);
    const dir = (relative: string) => {
      const directory = path.join(cgroupRoot, relative);
      mkdirSync(directory, { recursive: true });
      return directory;
    };
    const write = (relative: string, file: string, value: string) => {
      writeFileSync(path.join(dir(relative), file), value);
    };
    const options = {
      env,
      cgroupRoot,
      selfCgroupFile,
      procRoot,
      isCgroupMount: () => true,
      handlePath: (_descriptor: number, directory: string) => directory,
      platform: 'linux' as const,
    };
    return { cgroupRoot, dir, write, options };
  }

  it('never places workloads in an ancestor above an undelegated systemd unit', () => {
    const { cgroupRoot, write, options } = fixture('/system.slice/kilo-sandbox.service');
    write('/system.slice', 'cgroup.subtree_control', 'memory cpu\n');
    write('/system.slice/kilo-sandbox.service', 'cgroup.subtree_control', '');
    write('/system.slice/kilo-sandbox.service', 'memory.max', String(8 * GiB));

    const result = initializeControlWorkload(options);

    expect(result).toEqual({ enabled: true, failure: 'not_delegated' });
    expect(existsSync(path.join(cgroupRoot, 'system.slice/kilo-workloads'))).toBe(false);
    expect(
      existsSync(path.join(cgroupRoot, 'system.slice/kilo-sandbox.service/kilo-workloads'))
    ).toBe(false);
  });

  it('places workloads inside the owning unit for a delegated kilo-runtime subgroup', () => {
    const { cgroupRoot, write, options } = fixture(
      '/system.slice/kilo-sandbox.service/kilo-runtime'
    );
    write('/system.slice', 'cgroup.subtree_control', 'memory cpu\n');
    write('/system.slice/kilo-sandbox.service', 'cgroup.subtree_control', '');
    write('/system.slice/kilo-sandbox.service', 'memory.max', String(8 * GiB));
    write('/system.slice/kilo-sandbox.service/kilo-runtime', 'cgroup.subtree_control', '');

    const result = initializeControlWorkload(options);
    const unit = path.join(cgroupRoot, 'system.slice/kilo-sandbox.service');

    expect(result.enabled).toBe(true);
    expect(result.failure).toBeUndefined();
    expect(result.placement?.parentDirectory).toBe(path.join(unit, 'kilo-workloads'));
    expect(result.placement?.limitSource).toBe('cgroup');
    expect(result.placement?.containerLimitBytes).toBe(8 * GiB);
    expect(readFileSync(path.join(unit, 'cgroup.subtree_control'), 'utf8')).toContain('memory');
    expect(existsSync(path.join(cgroupRoot, 'system.slice/kilo-workloads'))).toBe(false);
  });

  it('keeps container root and kilo-runtime restart behavior inside the mount root', () => {
    const rootFixture = fixture('/', { [CONTROL_WORKLOAD_LIMIT_MB_ENV]: '8192' });
    rootFixture.write('/', 'cgroup.subtree_control', '');

    const rootResult = initializeControlWorkload(rootFixture.options);

    expect(rootResult.placement?.parentDirectory).toBe(
      path.join(rootFixture.cgroupRoot, 'kilo-workloads')
    );
    expect(
      readFileSync(path.join(rootFixture.cgroupRoot, 'cgroup.subtree_control'), 'utf8')
    ).toContain('memory');

    const restartFixture = fixture('/kilo-runtime');
    restartFixture.write('/', 'cgroup.subtree_control', 'memory cpu\n');
    restartFixture.write('/', 'memory.max', String(16 * GiB));
    restartFixture.write('/kilo-runtime', 'cgroup.subtree_control', '');

    const restartResult = initializeControlWorkload(restartFixture.options);

    expect(restartResult.placement?.parentDirectory).toBe(
      path.join(restartFixture.cgroupRoot, 'kilo-workloads')
    );
  });

  it('admits unmanaged commands only on a host without a workload cgroup', () => {
    const admission = (options: Parameters<typeof initializeControlWorkload>[0]) =>
      createSetupCgroup(initializeControlWorkload(options))();
    const delegated = (memoryMax: string) => {
      const { write, options } = fixture('/');
      write('/', 'cgroup.subtree_control', 'memory cpu\n');
      write('/', 'memory.max', memoryMax);
      return options;
    };

    expect(admission(delegated(String(MiB)))).toBe('unavailable');
    expect(admission(delegated('not a limit'))).toBe('unavailable');

    const undelegated = fixture('/system.slice/kilo-sandbox.service');
    undelegated.write('/system.slice/kilo-sandbox.service', 'cgroup.subtree_control', '');
    expect(admission(undelegated.options)).toBe('unmanaged');
    const { options } = fixture('/');
    expect(admission({ ...options, isCgroupMount: () => false })).toBe('unmanaged');
    expect(admission({ ...options, platform: 'darwin' })).toBe('unmanaged');
    expect(admission({ ...options, env: { [CONTROL_WORKLOAD_CGROUP_ENV]: '0' } })).toBe(
      'unmanaged'
    );
  });

  it('neutralizes only the allowed parent when the workload cgroup is disabled', () => {
    const { cgroupRoot, write, options } = fixture('/system.slice/kilo-sandbox.service', {
      [CONTROL_WORKLOAD_CGROUP_ENV]: '0',
    });
    write('/system.slice/kilo-workloads/tools', 'memory.max', '123');
    write('/system.slice/kilo-sandbox.service/kilo-workloads/tools', 'memory.max', '456');

    expect(initializeControlWorkload(options)).toEqual({ enabled: false });
    expect(
      readFileSync(
        path.join(cgroupRoot, 'system.slice/kilo-sandbox.service/kilo-workloads/tools/memory.max'),
        'utf8'
      )
    ).toBe('max');
    expect(
      readFileSync(path.join(cgroupRoot, 'system.slice/kilo-workloads/tools/memory.max'), 'utf8')
    ).toBe('123');
  });
});
