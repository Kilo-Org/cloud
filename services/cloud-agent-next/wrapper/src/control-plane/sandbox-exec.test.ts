import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SANDBOX_EXEC_AGGREGATE_RING_BYTES,
  SANDBOX_EXEC_RING_BYTES,
  SandboxExec,
  isReservedWorkloadEnvVar,
  workloadEnvironment,
  type SandboxProcessCgroup,
  type SandboxProcessExit,
} from './sandbox-exec.js';
import {
  SANDBOX_PROCESS_INVENTORY_MAX,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneSandboxProcessOutputFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { pinWorkspaceDirectory } from './sandbox-files.js';

let root: string;
let workspace: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-exec-'));
  workspace = path.join(root, 'ws');
  await fs.mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type Harness = {
  exec: SandboxExec;
  output: ControlPlaneSandboxProcessOutputFrame[];
  exits: Array<{ processId: string; exit: SandboxProcessExit }>;
  text(): string;
};

function harness(
  options: {
    initialCreditBytes?: number;
    perProcessRingBytes?: number;
    aggregateRingBytes?: number;
    send?: (frame: ControlPlaneSandboxProcessOutputFrame) => boolean;
    forceSpawnGateForTest?: boolean;
    allowUncontainedForTest?: boolean;
    createCgroupForTest?: () => SandboxProcessCgroup | undefined;
    resolveCwd?: (input: string | undefined) => { cwd: string; close: () => void } | null;
  } = {}
): Harness {
  const output: ControlPlaneSandboxProcessOutputFrame[] = [];
  const exits: Array<{ processId: string; exit: SandboxProcessExit }> = [];
  const exec = new SandboxExec({
    workspaceRoot: workspace,
    workload: {
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      user: 'test-workload',
      home: path.join(root, 'workload-home'),
    },
    allowUnseparatedIdentityForTest: true,
    forceSpawnGateForTest: options.forceSpawnGateForTest,
    allowUncontainedForTest: options.allowUncontainedForTest ?? true,
    createCgroupForTest: options.createCgroupForTest,
    resolveCwd: options.resolveCwd,
    initialCreditBytes: options.initialCreditBytes ?? 1024 * 1024,
    perProcessRingBytes: options.perProcessRingBytes,
    aggregateRingBytes: options.aggregateRingBytes,
    send: frame => {
      if (options.send !== undefined) return options.send(frame);
      output.push(frame);
      return true;
    },
    sendExit: (processId, exit) => {
      exits.push({ processId, exit });
    },
  });
  return {
    exec,
    output,
    exits,
    text: () =>
      Buffer.concat(output.map(frame => Buffer.from(frame.data, 'base64'))).toString('utf8'),
  };
}

function loggedHarness(home: string): Harness & { logs: string[] } {
  const output: ControlPlaneSandboxProcessOutputFrame[] = [];
  const exits: Array<{ processId: string; exit: SandboxProcessExit }> = [];
  const logs: string[] = [];
  const exec = new SandboxExec({
    workspaceRoot: workspace,
    workload: {
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      user: 'test-workload',
      home: path.join(root, 'workload-home'),
    },
    allowUnseparatedIdentityForTest: true,
    allowUncontainedForTest: true,
    home,
    initialCreditBytes: 1024 * 1024,
    log: message => {
      logs.push(message);
    },
    send: frame => {
      output.push(frame);
      return true;
    },
    sendExit: (processId, exit) => {
      exits.push({ processId, exit });
    },
  });
  return {
    exec,
    output,
    exits,
    logs,
    text: () =>
      Buffer.concat(output.map(frame => Buffer.from(frame.data, 'base64'))).toString('utf8'),
  };
}

function start(
  test: Harness,
  argv: string[],
  extra: Partial<Parameters<SandboxExec['start']>[0]> = {}
) {
  return test.exec.start({
    type: 'sandbox.process.start',
    requestId: 'req-1',
    processId: 'p1',
    argv,
    timeoutMs: 0,
    ...extra,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the process');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const linuxSetsid = process.platform === 'linux' && Bun.which('setsid') !== null;

function pidAlive(pid: number): boolean {
  try {
    const stat = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
    return state !== 'Z' && state !== 'X' && state !== 'x';
  } catch {
    return false;
  }
}

function newSessionCommand(
  pidFile: string,
  marker: string,
  rootTail: string,
  extraArgs: string[] = []
): string[] {
  return [
    'sh',
    '-c',
    `setsid sh -c 'printf %s "$$" > "$1"; sleep 30; touch "$2"' sh "$1" "$2" </dev/null >/dev/null 2>&1 &
while [ ! -s "$1" ]; do sleep 0.01; done
${rootTail}`,
    'sh',
    pidFile,
    marker,
    ...extraArgs,
  ];
}

describe('workload environment', () => {
  it('strips platform, git credential and git config names', () => {
    const env = workloadEnvironment(
      {
        SAFE: 'yes',
        KILO_INTERNAL: 'x',
        XDG_DATA_HOME: 'x',
        HOME: '/root',
        GH_TOKEN: 'secret',
        GIT_CONFIG_GLOBAL: '/tmp/x',
      },
      { PATH: '/usr/bin', LANG: 'C' },
      '/home/work'
    );
    expect(env.SAFE).toBe('yes');
    expect(env.HOME).toBe('/home/work');
    expect(env.PATH).toBe('/usr/bin');
    expect(env.KILO_INTERNAL).toBeUndefined();
    expect(env.XDG_DATA_HOME).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
  });

  it('passes the CA trust and only a credential-free proxy', () => {
    const env = workloadEnvironment(
      undefined,
      {
        PATH: '/usr/bin',
        SSL_CERT_FILE: '/run/trust/bundle.pem',
        GIT_SSL_CAINFO: '/run/trust/bundle.pem',
        NO_PROXY: 'localhost',
        HTTPS_PROXY: 'http://proxy.test:3128',
        http_proxy: 'proxy.test:3128',
        // Built at runtime so a secret scanner does not read it as a credential URL.
        HTTP_PROXY: `http://${['user-1', 'fixture'].join(':')}@proxy.test:3128`,
      },
      '/home/work'
    );
    expect(env).toMatchObject({
      SSL_CERT_FILE: '/run/trust/bundle.pem',
      GIT_SSL_CAINFO: '/run/trust/bundle.pem',
      NO_PROXY: 'localhost',
      HTTPS_PROXY: 'http://proxy.test:3128',
    });
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.http_proxy).toBeUndefined();
  });

  it('classifies reserved names', () => {
    expect(isReservedWorkloadEnvVar('HOME')).toBe(true);
    expect(isReservedWorkloadEnvVar('KILO_ANYTHING')).toBe(true);
    expect(isReservedWorkloadEnvVar('OPENCODE_X')).toBe(true);
    expect(isReservedWorkloadEnvVar('GITHUB_TOKEN')).toBe(true);
    expect(isReservedWorkloadEnvVar('USER_VALUE')).toBe(false);
  });
});

describe('processes', () => {
  it('streams output with credit and reports exit', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'printf hello']).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.text()).toBe('hello');
    expect(test.exits[0]?.exit.exitCode).toBe(0);
    expect(test.exits[0]?.exit.timedOut).toBe(false);
    // Completed processes leave the live inventory; their terminal result is
    // replayed separately.
    expect(test.exec.inventory()).toEqual([]);
    expect(test.exec.replayTerminal().map(entry => entry.processId)).toEqual(['p1']);
    await test.exec.abortAll();
  });

  it('runs a command with the inherited CA trust', async () => {
    const previous = process.env.SSL_CERT_FILE;
    process.env.SSL_CERT_FILE = '/run/trust/bundle.pem';
    try {
      const test = harness();
      expect(start(test, ['sh', '-c', 'printf %s "$SSL_CERT_FILE"']).ok).toBe(true);
      await waitFor(() => test.exits.length === 1);
      expect(test.text()).toBe('/run/trust/bundle.pem');
      await test.exec.abortAll();
    } finally {
      if (previous === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = previous;
    }
  });

  it('holds output until credit arrives', async () => {
    const test = harness({ initialCreditBytes: 0 });
    expect(start(test, ['sh', '-c', 'printf held']).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.output).toHaveLength(0);
    test.exec.credit({ type: 'sandbox.process.credit', processId: 'p1', bytes: 1024 });
    await waitFor(() => test.output.length > 0);
    expect(test.text()).toBe('held');
    await test.exec.abortAll();
  });

  it('separates stderr', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'printf out; printf err 1>&2']).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    const stdout = test.output
      .filter(frame => frame.stream === 'stdout')
      .map(frame => Buffer.from(frame.data, 'base64').toString('utf8'))
      .join('');
    const stderr = test.output
      .filter(frame => frame.stream === 'stderr')
      .map(frame => Buffer.from(frame.data, 'base64').toString('utf8'))
      .join('');
    expect(stdout).toBe('out');
    expect(stderr).toBe('err');
    await test.exec.abortAll();
  });

  it('signals a running process', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'sleep 30']).ok).toBe(true);
    await waitFor(() => test.exec.inventory().some(entry => entry.status === 'running'));
    expect(
      test.exec.signal({
        type: 'sandbox.process.signal',
        requestId: 's',
        processId: 'p1',
        signal: 'TERM',
      }).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.exits[0]?.exit.exitCode).not.toBe(0);
    expect(test.exits[0]?.exit.signal).toBe('SIGTERM');
    await test.exec.abortAll();
  });

  it('drains stdout and stderr before publishing exit', async () => {
    const test = harness();
    expect(
      start(test, [
        'sh',
        '-c',
        'dd if=/dev/zero bs=1024 count=256 2>/dev/null | tr "\\0" b; printf tail',
      ]).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1, 15_000);
    const text = test.text();
    expect(text.endsWith('tail')).toBe(true);
    expect(text).toHaveLength(256 * 1024 + 4);
    expect(test.output.length).toBeGreaterThan(0);
    await test.exec.abortAll();
  });

  it('times out a runaway process', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'sleep 30'], { timeoutMs: 200 }).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.exits[0]?.exit.timedOut).toBe(true);
    await test.exec.abortAll();
  });

  it('clears the command timeout when the child exits while output is draining', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'sleep 0.6 & exit 0'], { timeoutMs: 250 }).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.exits[0]?.exit).toMatchObject({ exitCode: 0, timedOut: false });
    await test.exec.abortAll();
  });

  it('stops background descendants that close their output pipes', async () => {
    const test = harness();
    expect(
      start(test, ['sh', '-c', '(sleep 0.6; touch background) </dev/null >/dev/null 2>&1 &']).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1);
    try {
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(fsSync.existsSync(path.join(workspace, 'background'))).toBe(false);
    } finally {
      await test.exec.abortAll();
    }
  });
  it.skipIf(!linuxSetsid)(
    'terminates a new-session descendant when the root process exits',
    async () => {
      const test = harness();
      const pidFile = path.join(workspace, 'exit-descendant.pid');
      const marker = path.join(workspace, 'exit-descendant-marker');
      const release = path.join(workspace, 'exit-release');
      try {
        expect(
          start(
            test,
            newSessionCommand(pidFile, marker, 'while [ ! -e "$3" ]; do sleep 0.01; done\nexit 0', [
              release,
            ])
          ).ok
        ).toBe(true);
        await waitFor(() => fsSync.existsSync(pidFile) && fsSync.statSync(pidFile).size > 0);
        const pid = Number(fsSync.readFileSync(pidFile, 'utf8'));
        expect(pidAlive(pid)).toBe(true);
        fsSync.writeFileSync(release, 'go');
        await waitFor(() => test.exits.length === 1);
        await waitFor(() => !pidAlive(pid), 2_000);
        expect(pidAlive(pid)).toBe(false);
        expect(fsSync.existsSync(marker)).toBe(false);
      } finally {
        await test.exec.abortAll();
      }
    }
  );

  it.skipIf(!linuxSetsid)('terminates a new-session descendant on signal', async () => {
    const test = harness();
    const pidFile = path.join(workspace, 'signal-descendant.pid');
    const marker = path.join(workspace, 'signal-descendant-marker');
    try {
      expect(start(test, newSessionCommand(pidFile, marker, 'sleep 30')).ok).toBe(true);
      await waitFor(() => fsSync.existsSync(pidFile) && fsSync.statSync(pidFile).size > 0);
      const pid = Number(fsSync.readFileSync(pidFile, 'utf8'));
      expect(pidAlive(pid)).toBe(true);
      expect(
        test.exec.signal({
          type: 'sandbox.process.signal',
          requestId: 'stop-descendant',
          processId: 'p1',
          signal: 'TERM',
        }).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1);
      await waitFor(() => !pidAlive(pid), 2_000);
      expect(pidAlive(pid)).toBe(false);
      expect(fsSync.existsSync(marker)).toBe(false);
    } finally {
      await test.exec.abortAll();
    }
  });

  it.skipIf(!linuxSetsid)('terminates a new-session descendant during abortAll', async () => {
    const test = harness();
    const pidFile = path.join(workspace, 'abort-descendant.pid');
    const marker = path.join(workspace, 'abort-descendant-marker');
    try {
      expect(start(test, newSessionCommand(pidFile, marker, 'sleep 30')).ok).toBe(true);
      await waitFor(() => fsSync.existsSync(pidFile) && fsSync.statSync(pidFile).size > 0);
      const pid = Number(fsSync.readFileSync(pidFile, 'utf8'));
      expect(pidAlive(pid)).toBe(true);
      await test.exec.abortAll();
      await waitFor(() => !pidAlive(pid), 2_000);
      expect(pidAlive(pid)).toBe(false);
      expect(fsSync.existsSync(marker)).toBe(false);
    } finally {
      await test.exec.abortAll();
    }
  });

  it.skipIf(!linuxSetsid)(
    'terminates a detached descendant that clears its environment',
    async () => {
      const test = harness();
      const pidFile = path.join(workspace, 'clearenv-descendant.pid');
      const marker = path.join(workspace, 'clearenv-descendant-marker');
      const setsid = Bun.which('setsid');
      const sh = Bun.which('sh') ?? 'sh';
      const sleep = Bun.which('sleep') ?? 'sleep';
      const touch = Bun.which('touch') ?? 'touch';
      try {
        expect(
          start(test, [
            'sh',
            '-c',
            `env -i ${setsid} ${sh} -c 'printf %s "$$" > "$1"; ${sleep} 30; ${touch} "$2"' sh "$1" "$2" </dev/null >/dev/null 2>&1 &
while [ ! -s "$1" ]; do sleep 0.01; done
exit 0`,
            'sh',
            pidFile,
            marker,
          ]).ok
        ).toBe(true);
        await waitFor(() => test.exits.length === 1);
        const pid = Number(fsSync.readFileSync(pidFile, 'utf8'));
        await waitFor(() => !pidAlive(pid), 2_000);
        expect(pidAlive(pid)).toBe(false);
        expect(fsSync.existsSync(marker)).toBe(false);
      } finally {
        await test.exec.abortAll();
      }
    }
  );

  it.skipIf(!linuxSetsid)(
    'leaves a sibling process running when terminating a process tree',
    async () => {
      const test = harness();
      const pidFile = path.join(workspace, 'sibling-descendant.pid');
      const descendantMarker = path.join(workspace, 'sibling-descendant-marker');
      const siblingMarker = path.join(workspace, 'sibling-marker');
      const siblingPidFile = path.join(workspace, 'sibling.pid');
      const barrier = path.join(workspace, 'sibling-barrier');
      try {
        expect(
          start(test, newSessionCommand(pidFile, descendantMarker, 'sleep 30'), {
            processId: 'p-tree',
          }).ok
        ).toBe(true);
        expect(
          start(
            test,
            [
              'sh',
              '-c',
              'printf %s "$$" > "$1"; while [ ! -e "$2" ]; do sleep 0.01; done; touch "$3"',
              'sh',
              siblingPidFile,
              barrier,
              siblingMarker,
            ],
            { processId: 'p-sibling' }
          ).ok
        ).toBe(true);
        await waitFor(
          () =>
            fsSync.existsSync(pidFile) &&
            fsSync.statSync(pidFile).size > 0 &&
            fsSync.existsSync(siblingPidFile) &&
            fsSync.statSync(siblingPidFile).size > 0
        );
        const descendantPid = Number(fsSync.readFileSync(pidFile, 'utf8'));
        const siblingPid = Number(fsSync.readFileSync(siblingPidFile, 'utf8'));
        expect(pidAlive(descendantPid)).toBe(true);
        expect(pidAlive(siblingPid)).toBe(true);
        expect(
          test.exec.signal({
            type: 'sandbox.process.signal',
            requestId: 'stop-tree',
            processId: 'p-tree',
            signal: 'KILL',
          }).ok
        ).toBe(true);
        await waitFor(() => test.exits.some(entry => entry.processId === 'p-tree'));
        expect(pidAlive(siblingPid)).toBe(true);
        expect(test.exits.some(entry => entry.processId === 'p-sibling')).toBe(false);
        fsSync.writeFileSync(barrier, 'go');
        await waitFor(() => test.exits.some(entry => entry.processId === 'p-sibling'));
        expect(fsSync.existsSync(siblingMarker)).toBe(true);
        await waitFor(() => !pidAlive(descendantPid), 2_000);
        expect(pidAlive(descendantPid)).toBe(false);
        expect(fsSync.existsSync(descendantMarker)).toBe(false);
      } finally {
        await test.exec.abortAll();
      }
    }
  );

  it('does not signal a reaped root process group after exit', async () => {
    const test = harness();
    const kill = spyOn(process, 'kill');
    try {
      expect(start(test, ['sh', '-c', 'printf done']).ok).toBe(true);
      await waitFor(() => test.exits.length === 1);
      const groupSignals = kill.mock.calls.filter(([pid]) => typeof pid === 'number' && pid < 0);
      expect(groupSignals).toHaveLength(0);
    } finally {
      kill.mockRestore();
      await test.exec.abortAll();
    }
  });
  it.skipIf(!linuxSetsid)(
    'delivers each graceful signal at most once per owned process',
    async () => {
      for (const signal of ['TERM', 'INT'] as const) {
        const test = harness();
        const pidFile = path.join(workspace, `single-${signal}.pid`);
        const marker = path.join(workspace, `single-${signal}-marker`);
        const rootPidFile = path.join(workspace, `single-${signal}-root.pid`);
        const kill = spyOn(process, 'kill');
        try {
          expect(
            start(
              test,
              newSessionCommand(pidFile, marker, 'printf %s "$$" > "$3"\nsleep 30', [rootPidFile])
            ).ok
          ).toBe(true);
          await waitFor(
            () =>
              fsSync.existsSync(pidFile) &&
              fsSync.statSync(pidFile).size > 0 &&
              fsSync.existsSync(rootPidFile) &&
              fsSync.statSync(rootPidFile).size > 0
          );
          const rootPid = Number(fsSync.readFileSync(rootPidFile, 'utf8'));
          const descendantPid = Number(fsSync.readFileSync(pidFile, 'utf8'));
          expect(pidAlive(descendantPid)).toBe(true);
          expect(
            test.exec.signal({
              type: 'sandbox.process.signal',
              requestId: `stop-${signal}`,
              processId: 'p1',
              signal,
            }).ok
          ).toBe(true);
          await waitFor(() => test.exits.length === 1);
          await waitFor(() => !pidAlive(descendantPid), 2_000);
          const nodeSignal = signal === 'TERM' ? 'SIGTERM' : 'SIGINT';
          const targets = kill.mock.calls
            .filter(([, sent]) => sent === nodeSignal)
            .map(([target]) => target)
            .filter((target): target is number => typeof target === 'number');
          expect(new Set(targets).size).toBe(targets.length);
          expect(targets.filter(target => target === -rootPid)).toHaveLength(1);
          expect(targets.filter(target => target === descendantPid)).toHaveLength(1);
          expect(targets).not.toContain(rootPid);
          expect(fsSync.existsSync(marker)).toBe(false);
        } finally {
          kill.mockRestore();
          await test.exec.abortAll();
        }
      }
    }
  );

  it('leaves a reused descriptor open when cleaning up a finished ring', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'true']).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    const descriptors = Array.from({ length: 32 }, () => fsSync.openSync('/dev/null', 'r'));
    try {
      await test.exec.abortAll();
      for (const fd of descriptors) expect(fsSync.fstatSync(fd).isCharacterDevice()).toBe(true);
    } finally {
      for (const fd of descriptors) fsSync.closeSync(fd);
    }
  });

  it('refuses a duplicate process id', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'sleep 30']).ok).toBe(true);
    expect(start(test, ['sh', '-c', 'true']).ok).toBe(false);
    await test.exec.abortAll();
  });

  it('keeps each ring within its bound', async () => {
    const test = harness();
    expect(
      start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=5120 2>/dev/null | tr "\\0" a']).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1, 15_000);
    expect(test.exec.ringBytes).toBeLessThanOrEqual(SANDBOX_EXEC_RING_BYTES);
    expect(test.exec.ringBytes).toBeLessThanOrEqual(SANDBOX_EXEC_AGGREGATE_RING_BYTES);
    await test.exec.abortAll();
  });

  it('runs the process inside the workspace root for the canonical alias', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'pwd'], { cwd: '/workspace' }).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.text().trim()).toBe(fsSync.realpathSync(workspace));
    await test.exec.abortAll();
  });

  it('refuses a cwd outside the workspace instead of substituting the root', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'pwd'], { cwd: '/tmp' }).ok).toBe(false);
    expect(test.exec.liveProcesses).toBe(0);
    await test.exec.abortAll();
  });

  it('replays output from a sequence for a reconnect', async () => {
    const test = harness({ initialCreditBytes: 0 });
    expect(start(test, ['sh', '-c', 'printf replay']).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    const replay = test.exec.readOutput('p1', 0, 1024);
    expect(
      Buffer.concat(replay.map(chunk => Buffer.from(chunk.data, 'base64'))).toString('utf8')
    ).toBe('replay');
    await test.exec.abortAll();
  });

  it('delivers full stdin input through the spawn gate', async () => {
    const test = harness({ forceSpawnGateForTest: true });
    const input = 'x'.repeat(64 * 1024);
    expect(start(test, ['cat'], { stdin: input }).ok).toBe(true);
    await waitFor(() => test.exits.length === 1, 10_000);
    expect(test.text()).toBe(input);
    expect(test.exits[0]?.exit.exitCode).toBe(0);
    await test.exec.abortAll();
  });

  it('keeps a closed gate pipe from failing a short-lived process', async () => {
    const test = harness({ forceSpawnGateForTest: true });
    expect(start(test, ['true'], { stdin: 'x'.repeat(64 * 1024) }).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.exits[0]?.exit.exitCode).toBe(0);
    await test.exec.abortAll();
  });

  it('refuses a start when a process cgroup is unavailable', async () => {
    const test = harness({
      allowUncontainedForTest: false,
      createCgroupForTest: () => undefined,
    });
    try {
      expect(start(test, ['sh', '-c', 'printf uncontained'])).toEqual({
        ok: false,
        code: 'unavailable',
        message: 'Process containment is unavailable in this sandbox image',
      });
      expect(test.exec.liveProcesses).toBe(0);
      expect(test.exits).toHaveLength(0);
    } finally {
      await test.exec.abortAll();
    }
  });

  it('refuses a start and closes streams when cgroup placement fails', async () => {
    const leafDir = path.join(root, 'failed-cgroup-leaf');
    await fs.mkdir(leafDir);
    const sentinel = path.join(workspace, 'placement-failure-ran');
    const cancel = spyOn(ReadableStream.prototype, 'cancel');
    const test = harness({
      allowUncontainedForTest: false,
      createCgroupForTest: () => ({
        directory: leafDir,
        relative: '/test-placement-failure',
        procs: '/dev/null',
        kill: path.join(leafDir, 'cgroup.kill'),
      }),
    });
    try {
      expect(start(test, ['sh', '-c', 'touch "$1"', 'sh', sentinel])).toEqual({
        ok: false,
        code: 'unavailable',
        message: 'Process containment is unavailable in this sandbox image',
      });
      expect(test.exec.liveProcesses).toBe(0);
      expect(test.exits).toHaveLength(0);
      expect(cancel.mock.calls.length).toBeGreaterThanOrEqual(2);
      await waitFor(() => !fsSync.existsSync(leafDir));
      await Bun.sleep(100);
      expect(fsSync.existsSync(sentinel)).toBe(false);
    } finally {
      cancel.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('keeps loader variables out of the gate shell and restores them for the workload', async () => {
    const test = harness({ forceSpawnGateForTest: true });
    expect(
      start(test, ['sh', '-c', 'printf "|%s|%s|%s" "$LD_LIBRARY_PATH" "$LD_PRELOAD" "$LD_AUDIT"'], {
        env: {
          LD_LIBRARY_PATH: '/sandbox/lib',
          LD_PRELOAD: '/nonexistent-preload.so',
          LD_AUDIT: '/nonexistent-audit.so',
        },
      }).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.exits[0]?.exit.exitCode).toBe(0);
    const stdout = test.output
      .filter(frame => frame.stream === 'stdout')
      .map(frame => Buffer.from(frame.data, 'base64').toString('utf8'))
      .join('');
    expect(stdout).toBe('|/sandbox/lib|/nonexistent-preload.so|/nonexistent-audit.so');
    const stderr = test.output
      .filter(frame => frame.stream === 'stderr')
      .map(frame => Buffer.from(frame.data, 'base64').toString('utf8'))
      .join('');
    expect(stderr.split('from LD_PRELOAD cannot be preloaded').length - 1).toBeLessThanOrEqual(1);
    expect(stderr.split('cannot be loaded as audit interface').length - 1).toBeLessThanOrEqual(1);
    await test.exec.abortAll();
  });

  it.skipIf(process.platform !== 'linux')(
    'resolves relative programs from a pinned cwd through the spawn gate',
    async () => {
      await fs.mkdir(path.join(workspace, 'sub'), { recursive: true });
      await fs.mkdir(path.join(workspace, 'bin'), { recursive: true });
      await fs.writeFile(path.join(workspace, 'bin', 'tool'), '#!/bin/sh\nprintf resolved\n', {
        mode: 0o755,
      });
      const test = harness({
        forceSpawnGateForTest: true,
        resolveCwd: () => pinWorkspaceDirectory(workspace, 'sub'),
      });
      expect(start(test, ['../bin/tool']).ok).toBe(true);
      await waitFor(() => test.exits.length === 1);
      expect(test.text()).toBe('resolved');
      expect(test.exits[0]?.exit.exitCode).toBe(0);
      expect(start(test, ['tool'], { processId: 'p-path', env: { PATH: '../bin' } }).ok).toBe(true);
      await waitFor(() => test.exits.length === 2);
      expect(test.text()).toBe('resolvedresolved');
      expect(test.exits[1]?.exit.exitCode).toBe(0);
      await test.exec.abortAll();
    }
  );
});

describe('process capacity and inventory', () => {
  function startMany(test: Harness, count: number, prefix = 'p'): void {
    for (let index = 0; index < count; index += 1) {
      expect(
        start(test, ['sh', '-c', 'sleep 30'], { processId: `${prefix}${index}`, timeoutMs: 0 }).ok
      ).toBe(true);
    }
  }

  it('carries every live ID up to the wire maximum and refuses the next before spawning', async () => {
    const test = harness();
    startMany(test, SANDBOX_PROCESS_INVENTORY_MAX);
    expect(test.exec.liveProcesses).toBe(SANDBOX_PROCESS_INVENTORY_MAX);
    const inventory = test.exec.inventory();
    expect(inventory).toHaveLength(SANDBOX_PROCESS_INVENTORY_MAX);
    expect(new Set(inventory.map(entry => entry.processId)).size).toBe(
      SANDBOX_PROCESS_INVENTORY_MAX
    );
    const heartbeat = controlPlaneWrapperFrameSchema.safeParse({
      type: 'heartbeat',
      active: false,
      degraded: false,
      processes: inventory,
    });
    expect(heartbeat.success).toBe(true);
    expect(
      controlPlaneWrapperFrameSchema.safeParse({
        type: 'heartbeat',
        active: false,
        degraded: false,
        processes: [...inventory, { processId: 'p-overflow', status: 'running' }],
      }).success
    ).toBe(false);

    const exitsBefore = test.exits.length;
    const refused = start(test, ['sh', '-c', 'printf spawned'], { processId: 'p-overflow' });
    expect(refused).toEqual({
      ok: false,
      code: 'capacity',
      message: `At most ${SANDBOX_PROCESS_INVENTORY_MAX} processes can run at once`,
    });
    // No child was spawned for the refused start: no process entry and no exit.
    expect(test.exec.liveProcesses).toBe(SANDBOX_PROCESS_INVENTORY_MAX);
    expect(test.exec.inventory().some(entry => entry.processId === 'p-overflow')).toBe(false);
    await Bun.sleep(50);
    expect(test.exits).toHaveLength(exitsBefore);
    await test.exec.abortAll();
  }, 30_000);

  it('refuses a program missing from PATH as the caller’s mistake, not a retryable outage', () => {
    const test = harness();
    expect(start(test, ['definitely-not-a-program-7f3a'])).toEqual({
      ok: false,
      code: 'command_not_found',
      message: 'Command not found: definitely-not-a-program-7f3a',
    });
    expect(test.exec.liveProcesses).toBe(0);
    expect(test.exec.inventory()).toEqual([]);
  });

  it('admits a replacement after an exit and retains the completed replay', async () => {
    const test = harness();
    expect(
      start(test, ['sh', '-c', 'printf done; sleep 30'], {
        processId: 'p-completed',
        timeoutMs: 0,
      }).ok
    ).toBe(true);
    startMany(test, SANDBOX_PROCESS_INVENTORY_MAX - 1, 'live');
    expect(test.exec.liveProcesses).toBe(SANDBOX_PROCESS_INVENTORY_MAX);

    expect(
      test.exec.signal({
        type: 'sandbox.process.signal',
        requestId: 'stop',
        processId: 'p-completed',
        signal: 'TERM',
      }).ok
    ).toBe(true);
    await waitFor(() => test.exits.some(exit => exit.processId === 'p-completed'), 10_000);
    await waitFor(() => test.exec.liveProcesses === SANDBOX_PROCESS_INVENTORY_MAX - 1);

    const inventory = test.exec.inventory();
    expect(inventory).toHaveLength(SANDBOX_PROCESS_INVENTORY_MAX - 1);
    expect(inventory.some(entry => entry.processId === 'p-completed')).toBe(false);
    const terminal = test.exec.replayTerminal();
    expect(terminal.map(entry => entry.processId)).toContain('p-completed');
    expect(terminal.find(entry => entry.processId === 'p-completed')?.exit.signal).toBe('SIGTERM');
    const output = test.exec.readOutput('p-completed', 0, 1024);
    expect(
      Buffer.concat(output.map(chunk => Buffer.from(chunk.data, 'base64'))).toString('utf8')
    ).toBe('done');
    // A reconnect replays the same retained terminal result.
    expect(test.exec.replayTerminal().map(entry => entry.processId)).toContain('p-completed');

    expect(
      start(test, ['sh', '-c', 'sleep 30'], { processId: 'p-replacement', timeoutMs: 0 }).ok
    ).toBe(true);
    expect(test.exec.liveProcesses).toBe(SANDBOX_PROCESS_INVENTORY_MAX);
    await test.exec.abortAll();
  }, 30_000);
});

it('surfaces a failed read of a terminal process ring', async () => {
  const test = harness();
  expect(start(test, ['printf', 'done'], { processId: 'p-read-failure' }).ok).toBe(true);
  await waitFor(() => test.exits.length === 1);
  expect(test.exec.readOutput('p-read-failure', 0, 1024)).toHaveLength(1);
  const open = spyOn(fsSync, 'openSync').mockImplementationOnce(() => {
    throw new Error('Ring unavailable');
  });
  try {
    expect(() => test.exec.readOutput('p-read-failure', 0, 1024)).toThrow('Ring unavailable');
  } finally {
    open.mockRestore();
  }
  expect(() => test.exec.readOutput('missing', 0, 1024)).toThrow();
});

describe('aggregate ring pressure', () => {
  it('bounds small live rings after pruning an exited peer with a closed ring', async () => {
    const aggregateRingBytes = 5_000;
    const test = harness({ initialCreditBytes: 0, perProcessRingBytes: 8_000, aggregateRingBytes });
    const write = 'dd if=/dev/zero bs=1024 count=1 2>/dev/null';
    try {
      expect(start(test, ['sh', '-c', write], { processId: 'p-done' }).ok).toBe(true);
      await waitFor(() => test.exits.some(exit => exit.processId === 'p-done'));
      for (let index = 0; index < 5; index += 1) {
        const marker = path.join(workspace, `ready-${index}`);
        expect(
          start(test, ['sh', '-c', `${write}; touch "$1"; sleep 30`, 'sh', marker], {
            processId: `p-${index}`,
          }).ok
        ).toBe(true);
        await waitFor(() => fsSync.existsSync(marker));
      }
      // The combined live output alone exceeds the aggregate budget.
      await waitFor(() => test.exec.ringBytes >= 4_000);
      expect(test.exec.liveProcesses).toBe(5);
      expect(test.exec.ringBytes).toBeLessThanOrEqual(aggregateRingBytes);
    } finally {
      await test.exec.abortAll();
    }
  });

  it('keeps a small completed ring when trimming a larger peer', async () => {
    const aggregateRingBytes = 500_000;
    const test = harness({ initialCreditBytes: 0, aggregateRingBytes });
    try {
      expect(start(test, ['sh', '-c', 'printf done'], { processId: 'small' }).ok).toBe(true);
      await waitFor(() => test.exits.some(exit => exit.processId === 'small'), 10_000);
      expect(
        start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=512 2>/dev/null | tr "\\0" a'], {
          processId: 'large',
        }).ok
      ).toBe(true);
      await waitFor(() => test.exits.some(exit => exit.processId === 'large'), 20_000);
      expect(test.exec.ringBytes).toBeLessThanOrEqual(aggregateRingBytes);
      const replay = test.exec.readOutput('small', 0, 1024);
      expect(
        Buffer.concat(replay.map(chunk => Buffer.from(chunk.data, 'base64'))).toString('utf8')
      ).toBe('done');
    } finally {
      await test.exec.abortAll();
    }
  });
});

describe('ring I/O work bounds', () => {
  it('streams unbacklogged output without synchronous ring reads', async () => {
    const test = harness({ initialCreditBytes: 1024 * 1024 });
    const readSync = spyOn(fsSync, 'readSync');
    try {
      expect(
        start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=64 2>/dev/null | tr "\\0" a']).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1, 10_000);
      expect(test.output.length).toBeGreaterThan(0);
      expect(readSync).not.toHaveBeenCalled();
    } finally {
      readSync.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('keeps streaming read failures from blocking the exit frame', async () => {
    const test = harness({ initialCreditBytes: 1024 * 1024, send: () => false });
    expect(start(test, ['sh', '-c', 'printf done; sleep 0.5']).ok).toBe(true);
    await waitFor(() => test.exec.ringBytes > 0);
    const readSync = spyOn(fsSync, 'readSync').mockImplementation(() => {
      throw new Error('Ring unavailable');
    });
    try {
      await waitFor(() => test.exits.length === 1, 10_000);
      expect(test.exits[0]?.processId).toBe('p1');
    } finally {
      readSync.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('bounds synchronous per-process ring rewrites with trim hysteresis', async () => {
    const test = harness({ initialCreditBytes: 0, perProcessRingBytes: 1_000_000 });
    const renameSync = spyOn(fsSync, 'renameSync');
    try {
      expect(
        start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=4096 2>/dev/null | tr "\\0" a']).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1, 20_000);
      expect(test.exec.ringBytes).toBeLessThanOrEqual(1_000_000);
      // Without hysteresis every post-cap chunk rewrites the whole ring.
      expect(renameSync.mock.calls.length).toBeLessThan(50);
    } finally {
      renameSync.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('trims aggregate ring pressure to a hysteresis target', async () => {
    const aggregateRingBytes = 1_000_000;
    const test = harness({ initialCreditBytes: 0, aggregateRingBytes });
    const renameSync = spyOn(fsSync, 'renameSync');
    try {
      for (let index = 0; index < 4; index += 1) {
        expect(
          start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=500 2>/dev/null | tr "\\0" a'], {
            processId: `agg-${index}`,
          }).ok
        ).toBe(true);
      }
      await waitFor(() => test.exits.length === 4, 20_000);
      expect(test.exec.ringBytes).toBeLessThanOrEqual(aggregateRingBytes);
      expect(renameSync.mock.calls.length).toBeLessThan(35);
    } finally {
      renameSync.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('reads only credit-scoped ranges when flushing backlogged output', async () => {
    const test = harness({ initialCreditBytes: 0 });
    expect(
      start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=512 2>/dev/null | tr "\\0" a']).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1, 20_000);
    expect(test.output).toHaveLength(0);
    const readSync = spyOn(fsSync, 'readSync');
    try {
      for (let index = 0; index < 8; index += 1) {
        test.exec.credit({ type: 'sandbox.process.credit', processId: 'p1', bytes: 64 * 1024 });
      }
      expect(test.text()).toHaveLength(512 * 1024);
      let bytesRead = 0;
      const calls = readSync.mock.calls as unknown as Array<[number, Buffer, number?, number?]>;
      for (const call of calls) {
        const length = call[3];
        if (typeof length === 'number') bytesRead += length;
      }
      expect(bytesRead).toBeLessThan(1_200_000);
    } finally {
      readSync.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('reads only the requested range when replaying retained output', async () => {
    const test = harness({ initialCreditBytes: 0 });
    expect(
      start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=1024 2>/dev/null | tr "\\0" a']).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1, 20_000);
    const readSync = spyOn(fsSync, 'readSync');
    try {
      const replay = test.exec.readOutput('p1', 0, 64 * 1024);
      const raw = Buffer.concat(replay.map(chunk => Buffer.from(chunk.data, 'base64'))).length;
      expect(raw).toBeGreaterThan(0);
      expect(raw).toBeLessThanOrEqual(64 * 1024);
      let bytesRead = 0;
      const calls = readSync.mock.calls as unknown as Array<[number, Buffer, number?, number?]>;
      for (const call of calls) {
        const length = call[3];
        if (typeof length === 'number') bytesRead += length;
      }
      expect(bytesRead).toBeLessThan(256 * 1024);
    } finally {
      readSync.mockRestore();
      await test.exec.abortAll();
    }
  });
});

describe('sandbox exec error redaction', () => {
  it('logs a fixed reason and never the private home path', async () => {
    const blocker = path.join(root, 'not-a-directory');
    await fs.writeFile(blocker, 'x');
    const test = loggedHarness(path.join(blocker, 'workload-home'));
    const outcome = start(test, ['sh', '-c', 'true']);
    expect(outcome).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'The workload home is unavailable',
    });
    expect(test.logs).toEqual(['sandbox_exec_home_unavailable']);
    expect(JSON.stringify(test.logs)).not.toContain(blocker);
  });
});
