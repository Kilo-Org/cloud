import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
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
  type SandboxProcessExit,
} from './sandbox-exec.js';
import type { ControlPlaneSandboxProcessOutputFrame } from '../../../src/shared/control-plane-protocol.js';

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

function harness(options: { initialCreditBytes?: number } = {}): Harness {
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
    initialCreditBytes: options.initialCreditBytes ?? 1024 * 1024,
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
    expect(test.exec.inventory()).toEqual([{ processId: 'p1', status: 'exited' }]);
    await test.exec.abortAll();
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
});
