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
  type SandboxExecOptions,
  type SandboxProcessExit,
} from './sandbox-exec.js';
import {
  SANDBOX_PROCESS_INVENTORY_MAX,
  controlPlaneWrapperFrameSchema,
  type ControlPlaneSandboxProcessOutputFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { processIdentity, type ProcessIdentity } from '../control/owned-processes.js';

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

/** A leaf backed by plain files: the kernel's member list is what the wrapper wrote. */
function fakeLeaf(flags = fsSync.constants.O_WRONLY) {
  const procsPath = path.join(root, 'cgroup.procs');
  fsSync.writeFileSync(procsPath, '');
  return { procsPath, procs: fsSync.openSync(procsPath, flags) };
}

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
    maxRetainedExits?: number;
    workloadCgroup?: SandboxExecOptions['workloadCgroup'];
    send?: (frame: ControlPlaneSandboxProcessOutputFrame) => boolean;
    log?: (message: string) => void;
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
    initialCreditBytes: options.initialCreditBytes ?? 1024 * 1024,
    perProcessRingBytes: options.perProcessRingBytes,
    aggregateRingBytes: options.aggregateRingBytes,
    maxRetainedExits: options.maxRetainedExits,
    workloadCgroup: options.workloadCgroup,
    log: options.log,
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

async function expectRejects(promise: Promise<unknown>, message?: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (message !== undefined) expect(String(error)).toContain(message);
    return;
  }
  throw new Error('expected promise to reject');
}

/** A descendant that records its PID, waits for a gate file, then touches a marker. */
function writeGatedMarkerScript(): string {
  const script = path.join(workspace, 'gated-marker.sh');
  fsSync.writeFileSync(
    script,
    ['echo $$ > "$1"', 'while [ ! -f "$2" ]; do sleep 0.02; done', 'touch "$3"', ''].join('\n'),
    { mode: 0o755 }
  );
  return script;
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
    // The product escalates SIGTERM to SIGKILL after its five-second grace, so
    // wait past that bound before treating the exit wait as timed out.
    await waitFor(() => test.exits.length === 1, 15_000);
    expect(test.exits[0]?.exit.exitCode).not.toBe(0);
    expect(test.exits[0]?.exit.signal).toBe('SIGTERM');
    await test.exec.abortAll();
  }, 20_000);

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
    await waitFor(() => test.exits.length === 1, 15_000);
    expect(test.exits[0]?.exit.timedOut).toBe(true);
    await test.exec.abortAll();
  }, 20_000);

  it('clears the command timeout when the child exits while output is draining', async () => {
    const test = harness();
    expect(start(test, ['sh', '-c', 'sleep 0.6 & exit 0'], { timeoutMs: 250 }).ok).toBe(true);
    await waitFor(() => test.exits.length === 1);
    expect(test.exits[0]?.exit).toMatchObject({ exitCode: 0, timedOut: false });
    await test.exec.abortAll();
  });

  it('stops background descendants that close their output pipes', async () => {
    const test = harness();
    const script = writeGatedMarkerScript();
    const pidFile = path.join(workspace, 'background-pid');
    const gate = path.join(workspace, 'background-gate');
    const marker = path.join(workspace, 'background');
    let descendant: number | undefined;
    try {
      expect(
        start(test, [
          'sh',
          '-c',
          'sh "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & while [ ! -s "$2" ]; do sleep 0.01; done; exit 0',
          'sh',
          script,
          pidFile,
          gate,
          marker,
        ]).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1);
      const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
      descendant = pid;
      expect(pid).toBeGreaterThan(1);
      await waitFor(() => !processLive(pid), 10_000);
      fsSync.writeFileSync(gate, '');
      await Bun.sleep(100);
      expect(fsSync.existsSync(marker)).toBe(false);
    } finally {
      if (descendant !== undefined && processLive(descendant)) {
        try {
          process.kill(descendant, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await test.exec.abortAll();
    }
  }, 15_000);

  it.skipIf(process.platform !== 'linux')(
    'terminates a new-session descendant on root exit without signaling the root group',
    async () => {
      const test = harness();
      const script = writeGatedMarkerScript();
      const pidFile = path.join(workspace, 'escaped-pid');
      const gate = path.join(workspace, 'escaped-gate');
      const marker = path.join(workspace, 'escaped');
      const negativeKills: number[] = [];
      const realKill = process.kill.bind(process);
      const killSpy = spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (typeof pid === 'number' && pid < 0) negativeKills.push(pid);
        return realKill(pid as number, signal);
      });
      let descendant: number | undefined;
      try {
        expect(
          start(test, [
            'sh',
            '-c',
            'setsid sh "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & while [ ! -s "$2" ]; do sleep 0.01; done; exit 0',
            'sh',
            script,
            pidFile,
            gate,
            marker,
          ]).ok
        ).toBe(true);
        await waitFor(() => test.exits.length === 1);
        const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
        descendant = pid;
        expect(pid).toBeGreaterThan(1);
        await waitFor(() => !processLive(pid), 10_000);
        fsSync.writeFileSync(gate, '');
        await Bun.sleep(100);
        expect(fsSync.existsSync(marker)).toBe(false);
        expect(negativeKills).toEqual([]);
      } finally {
        if (descendant !== undefined && processLive(descendant)) {
          try {
            process.kill(descendant, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        killSpy.mockRestore();
        await test.exec.abortAll();
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'terminates a new-session descendant on a graceful signal',
    async () => {
      const test = harness();
      let descendant: number | undefined;
      try {
        expect(start(test, ['sh', '-c', 'setsid sh -c "sleep 30" & echo "$!"; wait']).ok).toBe(
          true
        );
        await waitFor(() => /^\d+\n/.test(test.text()));
        descendant = Number(test.text().trim().split('\n')[0]);
        expect(descendant).toBeGreaterThan(1);
        test.exec.signal({
          type: 'sandbox.process.signal',
          requestId: 's',
          processId: 'p1',
          signal: 'TERM',
        });
        await waitFor(() => test.exits.length === 1, 15_000);
        expect(test.exits[0]?.exit.signal).toBe('SIGTERM');
        await waitFor(() => !processLive(descendant as number), 2_000);
        expect(processLive(descendant)).toBe(false);
      } finally {
        if (descendant !== undefined && processLive(descendant)) {
          try {
            process.kill(descendant, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await test.exec.abortAll();
      }
    },
    20_000
  );

  it.skipIf(process.platform !== 'linux')(
    'terminates a new-session descendant on abortAll',
    async () => {
      const test = harness();
      let descendant: number | undefined;
      try {
        expect(start(test, ['sh', '-c', 'setsid sh -c "sleep 30" & echo "$!"; wait']).ok).toBe(
          true
        );
        await waitFor(() => /^\d+\n/.test(test.text()));
        descendant = Number(test.text().trim().split('\n')[0]);
        expect(processLive(descendant)).toBe(true);
        await test.exec.abortAll();
        expect(processLive(descendant)).toBe(false);
      } finally {
        if (descendant !== undefined && processLive(descendant)) {
          try {
            process.kill(descendant, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await test.exec.abortAll();
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'terminates a descendant that cleared its token in the root group on root exit',
    async () => {
      const test = harness();
      const script = writeGatedMarkerScript();
      const pidFile = path.join(workspace, 'cleared-pid');
      const gate = path.join(workspace, 'cleared-gate');
      const marker = path.join(workspace, 'cleared');
      let descendant: number | undefined;
      try {
        expect(
          start(test, [
            'sh',
            '-c',
            'env -i PATH=/usr/bin:/bin sh "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & while [ ! -s "$2" ]; do sleep 0.01; done; exit 0',
            'sh',
            script,
            pidFile,
            gate,
            marker,
          ]).ok
        ).toBe(true);
        await waitFor(() => test.exits.length === 1);
        const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
        descendant = pid;
        expect(pid).toBeGreaterThan(1);
        await waitFor(() => !processLive(pid), 10_000);
        fsSync.writeFileSync(gate, '');
        await Bun.sleep(100);
        expect(fsSync.existsSync(marker)).toBe(false);
      } finally {
        if (descendant !== undefined && processLive(descendant)) {
          try {
            process.kill(descendant, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await test.exec.abortAll();
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'does not seed an inherited root group or session during fallback signaling',
    async () => {
      const test = harness();
      const outsider = Bun.spawn(['sleep', '30'], {
        detached: true,
        stdout: 'ignore',
        stderr: 'ignore',
      });
      try {
        const readIdentity = () =>
          processIdentity(outsider.pid, fsSync.readFileSync(`/proc/${outsider.pid}/stat`, 'utf8'));
        let identity = readIdentity();
        for (
          let attempt = 0;
          attempt < 500 && (identity.group !== outsider.pid || identity.session !== outsider.pid);
          attempt += 1
        ) {
          await Bun.sleep(10);
          identity = readIdentity();
        }
        expect(identity.group).toBe(outsider.pid);
        expect(identity.session).toBe(outsider.pid);
        const scan = {
          entries: new Map([[outsider.pid, identity]]),
          matchedTokens: new Map<number, string[]>(),
          tokens: new Set<string>(),
          ownGroup: 1,
          ownSession: 1,
          scannedAt: Date.now(),
        };
        const rootPid = 2_147_483_000;
        const state = {
          child: { pid: rootPid },
          execToken: null,
          rootIdentity: {
            pid: rootPid + 1,
            parent: 1,
            group: outsider.pid,
            session: outsider.pid,
            identity: 'fabricated-root',
            state: 'S',
            flags: 0,
          },
        };
        const signaled = (
          test.exec as unknown as {
            signalFallbackDescendantsFromScan(
              state: unknown,
              signal: NodeJS.Signals,
              scan: unknown
            ): boolean;
          }
        ).signalFallbackDescendantsFromScan(state, 'SIGTERM', scan);
        expect(signaled).toBe(false);
        expect(processLive(outsider.pid)).toBe(true);
      } finally {
        if (processLive(outsider.pid)) {
          try {
            process.kill(outsider.pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await outsider.exited.catch(() => undefined);
        await test.exec.abortAll();
      }
    },
    10_000
  );

  it.skipIf(process.platform !== 'linux')(
    'retains only active token matches in fallback scans and clears the snapshot when idle',
    async () => {
      const test = harness();
      const access = test.exec as unknown as {
        processes: Map<string, { execToken: string | null; rootIdentity: { pid: number } | null }>;
        fallbackScan(
          tokens: ReadonlySet<string>,
          options?: boolean | { minStartedAt?: number; fresh?: boolean }
        ): Promise<{
          matchedTokens: Map<number, string[]>;
          tokens: ReadonlySet<string>;
        }>;
        fallbackSnapshot: unknown;
      };
      try {
        expect(start(test, ['sh', '-c', 'sleep 30']).ok).toBe(true);
        expect(start(test, ['sh', '-c', 'sleep 30'], { processId: 'p2' }).ok).toBe(true);
        await waitFor(() => test.exec.inventory().length === 2);
        const first = access.processes.get('p1');
        const second = access.processes.get('p2');
        expect(typeof first?.execToken).toBe('string');
        expect(typeof second?.execToken).toBe('string');
        expect(first?.rootIdentity).not.toBeNull();
        expect(second?.rootIdentity).not.toBeNull();
        const token = first?.execToken as string;
        const scan = await access.fallbackScan(new Set([token]), { fresh: true });
        expect(scan.tokens.has(token)).toBe(true);
        expect(scan.matchedTokens.get(first?.rootIdentity?.pid as number)).toContain(token);
        expect(scan.matchedTokens.has(second?.rootIdentity?.pid as number)).toBe(false);
        for (const matches of scan.matchedTokens.values()) expect(matches).toEqual([token]);
        expect(access.fallbackSnapshot).toBeNull();
        expect(
          test.exec.signal({
            type: 'sandbox.process.signal',
            requestId: 'k1',
            processId: 'p1',
            signal: 'KILL',
          }).ok
        ).toBe(true);
        expect(
          test.exec.signal({
            type: 'sandbox.process.signal',
            requestId: 'k2',
            processId: 'p2',
            signal: 'KILL',
          }).ok
        ).toBe(true);
        await waitFor(() => test.exits.length === 2);
        expect(access.fallbackSnapshot).toBeNull();
      } finally {
        await test.exec.abortAll();
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'uses a fresh fallback scan before concluding descendants are gone',
    async () => {
      const test = harness();
      const script = writeGatedMarkerScript();
      const pidFile = path.join(workspace, 'stale-pid');
      const gate = path.join(workspace, 'stale-gate');
      const marker = path.join(workspace, 'stale-marker');
      const go = path.join(workspace, 'go');
      let descendant: number | undefined;
      const access = test.exec as unknown as {
        processes: Map<string, { execToken: string | null }>;
        fallbackSnapshot: unknown;
      };
      try {
        expect(
          start(test, [
            'sh',
            '-c',
            'env -i PATH=/usr/bin:/bin sh "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & while [ ! -s "$2" ]; do sleep 0.01; done; while [ ! -f "$5" ]; do sleep 0.02; done; exit 0',
            'sh',
            script,
            pidFile,
            gate,
            marker,
            go,
          ]).ok
        ).toBe(true);
        await waitFor(() => {
          try {
            return fsSync.readFileSync(pidFile, 'utf8').trim() !== '';
          } catch {
            return false;
          }
        });
        const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
        descendant = pid;
        expect(pid).toBeGreaterThan(1);
        expect(processLive(pid)).toBe(true);
        const token = access.processes.get('p1')?.execToken;
        expect(typeof token).toBe('string');
        access.fallbackSnapshot = {
          entries: new Map(),
          matchedTokens: new Map(),
          tokens: new Set([token]),
          ownGroup: -1,
          ownSession: -1,
          scannedAt: Date.now() + 60_000,
        };
        fsSync.writeFileSync(go, '');
        await waitFor(() => test.exits.length === 1);
        await waitFor(() => !processLive(pid), 10_000);
        fsSync.writeFileSync(gate, '');
        await Bun.sleep(100);
        expect(fsSync.existsSync(marker)).toBe(false);
        expect(access.fallbackSnapshot).toBeNull();
      } finally {
        if (descendant !== undefined && processLive(descendant)) {
          try {
            process.kill(descendant, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await test.exec.abortAll();
      }
    },
    15_000
  );

  it.skipIf(process.platform !== 'linux')(
    'bounds host scans across fallback teardown retries while terminating descendants',
    async () => {
      const test = harness();
      const script = writeGatedMarkerScript();
      const pidFile = path.join(workspace, 'retry-pid');
      const gate = path.join(workspace, 'retry-gate');
      const marker = path.join(workspace, 'retry-marker');
      const go = path.join(workspace, 'retry-go');
      const access = test.exec as unknown as {
        processes: Map<string, { fallbackTargets: unknown }>;
      };
      const fspMutable = fs as unknown as {
        readdir: (...args: unknown[]) => Promise<unknown>;
      };
      const originalReaddir = fspMutable.readdir as (...args: unknown[]) => Promise<unknown>;
      let procScans = 0;
      fspMutable.readdir = async (...args: unknown[]) => {
        if (args[0] === '/proc') procScans += 1;
        return originalReaddir(...args);
      };
      const realKill = process.kill.bind(process);
      let killAttempts = 0;
      let descendant: number | undefined;
      const killSpy = spyOn(process, 'kill').mockImplementation(((
        pid: number | string,
        signal?: NodeJS.Signals | number
      ) => {
        if (pid === descendant && signal === 'SIGKILL') {
          killAttempts += 1;
          if (killAttempts < 12) return true;
        }
        return realKill(pid as number, signal);
      }) as typeof process.kill);
      try {
        expect(
          start(test, [
            'sh',
            '-c',
            'env -i PATH=/usr/bin:/bin sh "$1" "$2" "$3" "$4" </dev/null >/dev/null 2>&1 & while [ ! -s "$2" ]; do sleep 0.01; done; while [ ! -f "$5" ]; do sleep 0.02; done; exit 0',
            'sh',
            script,
            pidFile,
            gate,
            marker,
            go,
          ]).ok
        ).toBe(true);
        await waitFor(() => {
          try {
            return fsSync.readFileSync(pidFile, 'utf8').trim() !== '';
          } catch {
            return false;
          }
        });
        const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
        descendant = pid;
        expect(processLive(pid)).toBe(true);
        fsSync.writeFileSync(go, '');
        await waitFor(() => test.exits.length === 1, 15_000);
        await waitFor(() => !processLive(pid), 10_000);
        expect(killAttempts).toBeGreaterThanOrEqual(12);
        expect(procScans).toBeGreaterThanOrEqual(2);
        expect(procScans).toBeLessThanOrEqual(6);
        expect(access.processes.get('p1')?.fallbackTargets ?? null).toBeNull();
        expect(fsSync.existsSync(marker)).toBe(false);
      } finally {
        killSpy.mockRestore();
        fspMutable.readdir = originalReaddir;
        if (descendant !== undefined && processLive(descendant)) {
          try {
            process.kill(descendant, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await test.exec.abortAll();
      }
    },
    20_000
  );

  it.skipIf(process.platform !== 'linux')(
    'shares in-flight fallback scans only when coverage and start time suffice',
    async () => {
      const test = harness();
      const access = test.exec as unknown as {
        fallbackScan(
          tokens: ReadonlySet<string>,
          options?: { minStartedAt?: number; fresh?: boolean }
        ): Promise<unknown>;
      };
      const fspMutable = fs as unknown as {
        readdir: (...args: unknown[]) => Promise<unknown>;
      };
      const originalReaddir = fspMutable.readdir as (...args: unknown[]) => Promise<unknown>;
      let procScans = 0;
      const releases: Array<() => void> = [];
      fspMutable.readdir = async (...args: unknown[]) => {
        if (args[0] === '/proc') {
          procScans += 1;
          await new Promise<void>(resolve => releases.push(resolve));
        }
        return originalReaddir(...args);
      };
      try {
        const started = Date.now();
        const first = access.fallbackScan(new Set(['a']), { minStartedAt: started });
        await waitFor(() => releases.length >= 1);
        const shared = access.fallbackScan(new Set(['a']), { minStartedAt: started });
        expect(procScans).toBe(1);
        const wider = access.fallbackScan(new Set(['a', 'b']), { minStartedAt: started });
        await waitFor(() => releases.length >= 2);
        expect(procScans).toBe(2);
        const tooNew = access.fallbackScan(new Set(['a']), {
          minStartedAt: Date.now() + 1_000,
        });
        await waitFor(() => releases.length >= 3);
        expect(procScans).toBe(3);
        for (const release of releases) release();
        const scans = await Promise.all([first, shared, wider, tooNew]);
        expect(scans[1]).toBe(scans[0]);
        expect(procScans).toBe(3);
      } finally {
        for (const release of releases) release();
        fspMutable.readdir = originalReaddir;
        await test.exec.abortAll();
      }
    },
    10_000
  );

  it.skipIf(process.platform !== 'linux')(
    'revalidates PID identity and excludes the own group before fallback signaling',
    async () => {
      const test = harness();
      const outsider = Bun.spawn(['sleep', '30'], {
        detached: true,
        stdout: 'ignore',
        stderr: 'ignore',
      });
      try {
        let identity = processIdentity(
          outsider.pid,
          fsSync.readFileSync(`/proc/${outsider.pid}/stat`, 'utf8')
        );
        for (
          let attempt = 0;
          attempt < 500 && (identity.group !== outsider.pid || identity.session !== outsider.pid);
          attempt += 1
        ) {
          await Bun.sleep(10);
          identity = processIdentity(
            outsider.pid,
            fsSync.readFileSync(`/proc/${outsider.pid}/stat`, 'utf8')
          );
        }
        expect(identity.group).toBe(outsider.pid);
        const access = test.exec as unknown as {
          signalFallbackIdentities(
            state: unknown,
            identities: readonly ProcessIdentity[],
            ownGroup: number,
            ownSession: number,
            signal: NodeJS.Signals
          ): { signaled: boolean; remaining: ProcessIdentity[] };
        };
        const state = { child: { pid: 2_147_483_000 }, execToken: null };
        const stale = access.signalFallbackIdentities(
          state,
          [{ ...identity, identity: 'stale-identity' }],
          -1,
          -1,
          'SIGKILL'
        );
        expect(stale.signaled).toBe(false);
        expect(processLive(identity.pid)).toBe(true);
        const ownGroup = access.signalFallbackIdentities(
          state,
          [identity],
          identity.group,
          -1,
          'SIGKILL'
        );
        expect(ownGroup.signaled).toBe(false);
        expect(processLive(identity.pid)).toBe(true);
        const signaled = access.signalFallbackIdentities(state, [identity], -1, -1, 'SIGKILL');
        expect(signaled.signaled).toBe(true);
        expect(signaled.remaining).toHaveLength(1);
        await waitFor(() => !processLive(identity.pid), 2_000);
      } finally {
        if (processLive(outsider.pid)) {
          try {
            process.kill(outsider.pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        await outsider.exited.catch(() => undefined);
        await test.exec.abortAll();
      }
    },
    10_000
  );

  it('drops retained fallback target information past its size or lifetime bound', async () => {
    const test = harness();
    const access = test.exec as unknown as {
      processes: Map<string, { fallbackTargets: unknown }>;
      validRetainedTargets(
        state: { fallbackTargets: unknown },
        now: number
      ): { targets: Map<number, ProcessIdentity> } | null;
    };
    try {
      expect(start(test, ['sh', '-c', 'sleep 30']).ok).toBe(true);
      await waitFor(() => test.exec.inventory().length === 1);
      const state = access.processes.get('p1');
      expect(state).toBeDefined();
      const target = (pid: number): [number, ProcessIdentity] => [
        pid,
        {
          pid,
          parent: 1,
          group: pid,
          session: pid,
          identity: `id-${pid}`,
          state: 'S',
          flags: 0,
        },
      ];
      const now = Date.now();
      const oversized = {
        targets: new Map(Array.from({ length: 129 }, (_, index) => target(10_000 + index))),
        ownGroup: -1,
        ownSession: -1,
        scannedAt: now,
      };
      state!.fallbackTargets = oversized;
      expect(access.validRetainedTargets(state!, now)).toBeNull();
      expect(state!.fallbackTargets).toBeNull();
      state!.fallbackTargets = {
        targets: new Map([target(10_000)]),
        ownGroup: -1,
        ownSession: -1,
        scannedAt: now - 10_000,
      };
      expect(access.validRetainedTargets(state!, now)).toBeNull();
      expect(state!.fallbackTargets).toBeNull();
    } finally {
      await test.exec.abortAll();
    }
  });

  it('sets a per-process token that caller environment cannot override', async () => {
    const test = harness();
    try {
      expect(
        start(test, ['sh', '-c', 'printf %s "${KILO_SANDBOX_EXEC_TOKEN-}"'], {
          env: { KILO_SANDBOX_EXEC_TOKEN: 'caller-token' },
        }).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1);
      expect(test.text()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(test.text()).not.toBe('caller-token');
    } finally {
      await test.exec.abortAll();
    }
  });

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
    const replay = await test.exec.readOutput('p1', 0, 1024);
    expect(
      Buffer.concat(replay.map(chunk => Buffer.from(chunk.data, 'base64'))).toString('utf8')
    ).toBe('replay');
    await test.exec.abortAll();
  });
});

function processLive(pid: number): boolean {
  try {
    const stat = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/);
    return fields[0] !== 'Z' && fields[0] !== 'X' && fields[0] !== 'x';
  } catch {
    return false;
  }
}

describe('workload cgroup placement', () => {
  it('places the command in the leaf before it runs and keeps its stdin and exit code', async () => {
    const leaf = fakeLeaf();
    const test = harness({ workloadCgroup: () => leaf });
    try {
      expect(
        start(test, ['sh', '-c', 'echo "$$"; cat "$1"; echo; cat; exit 3', 'sh', leaf.procsPath], {
          stdin: 'typed input',
        }).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1);
      const [pid, placed, input] = test.text().split('\n');
      expect(Number(pid)).toBeGreaterThan(0);
      expect(placed).toBe(pid);
      expect(input).toBe('typed input');
      expect(test.exits[0]?.exit.exitCode).toBe(3);
    } finally {
      await test.exec.abortAll();
      fsSync.closeSync(leaf.procs);
    }
  });

  it('gives a placed command /dev/null as stdin unless the caller supplies input', async () => {
    const leaf = fakeLeaf();
    const script = 'if [ /dev/stdin -ef /dev/null ]; then echo null; else cat; fi';
    try {
      for (const [stdin, expected] of [
        [undefined, 'null\n'],
        ['typed input', 'typed input'],
        ['', ''],
      ] as const) {
        const test = harness({ workloadCgroup: () => leaf });
        expect(start(test, ['sh', '-c', script], { stdin }).ok).toBe(true);
        await waitFor(() => test.exits.length === 1);
        expect(test.exits[0]?.exit.exitCode).toBe(0);
        expect(test.text()).toBe(expected);
        await test.exec.abortAll();
      }
    } finally {
      fsSync.closeSync(leaf.procs);
    }
  });

  it.each([undefined, 'typed input'])(
    'keeps caller environment names that are not shell identifiers with stdin %p',
    async stdin => {
      const leaf = fakeLeaf();
      const test = harness({ workloadCgroup: () => leaf });
      const env = { PLAIN: 'one', 'dotted.name': 'two words', '-dash-name': 'a=b' };
      try {
        expect(start(test, ['env'], { env, stdin }).ok).toBe(true);
        await waitFor(() => test.exits.length === 1);
        expect(test.exits[0]?.exit.exitCode).toBe(0);
        expect(test.text().split('\n')).toEqual(
          expect.arrayContaining(['PLAIN=one', 'dotted.name=two words', '-dash-name=a=b'])
        );
      } finally {
        await test.exec.abortAll();
        fsSync.closeSync(leaf.procs);
      }
    }
  );

  it.each([undefined, 'typed input'])(
    'never lets an environment name with = replace a protected variable with stdin %p',
    async stdin => {
      const leaf = fakeLeaf();
      const env = { 'HOME=/tmp/other': 'x', 'PATH=/tmp/other': 'x', 'dotted.name': 'kept' };
      try {
        for (const workloadCgroup of [() => leaf, undefined]) {
          const test = harness({ workloadCgroup });
          expect(start(test, ['env'], { env, stdin }).ok).toBe(true);
          await waitFor(() => test.exits.length === 1);
          expect(test.exits[0]?.exit.exitCode).toBe(0);
          expect(test.text()).toContain('dotted.name=kept');
          expect(test.text()).toContain(`HOME=${path.join(root, 'workload-home')}\n`);
          expect(test.text()).not.toContain('/tmp/other');
          await test.exec.abortAll();
        }
      } finally {
        fsSync.closeSync(leaf.procs);
      }
    }
  );

  it('reports the signal that ended a placed command', async () => {
    const leaf = fakeLeaf();
    const test = harness({ workloadCgroup: () => leaf });
    try {
      expect(start(test, ['sh', '-c', 'echo ready; sleep 30']).ok).toBe(true);
      await waitFor(() => test.text().includes('ready'));
      test.exec.signal({
        type: 'sandbox.process.signal',
        requestId: 's',
        processId: 'p1',
        signal: 'TERM',
      });
      await waitFor(() => test.exits.length === 1);
      expect(test.exits[0]?.exit.signal).toBe('SIGTERM');
    } finally {
      await test.exec.abortAll();
      fsSync.closeSync(leaf.procs);
    }
  });

  it('refuses the command when the placement fails or the cgroup is unavailable', async () => {
    // A read-only descriptor rejects the member write.
    const leaf = fakeLeaf(fsSync.constants.O_RDONLY);
    const marker = path.join(workspace, 'ran');
    try {
      for (const admission of [leaf, 'unavailable'] as const) {
        const test = harness({ workloadCgroup: () => admission });
        expect(start(test, ['sh', '-c', 'touch "$1"', 'sh', marker])).toEqual({
          ok: false,
          code: 'unavailable',
          message: 'The process could not start',
        });
        expect(test.exec.liveProcesses).toBe(0);
        // A wrongly released command is another process, so only real time can show it.
        await Bun.sleep(100);
        expect(fsSync.existsSync(marker)).toBe(false);
        await test.exec.abortAll();
      }
    } finally {
      fsSync.closeSync(leaf.procs);
    }
  });

  it('still names a missing program as the caller’s mistake', async () => {
    const leaf = fakeLeaf();
    const test = harness({ workloadCgroup: () => leaf });
    try {
      for (const program of ['definitely-not-a-program-7f3a', './missing-script']) {
        expect(start(test, [program])).toMatchObject({ ok: false, code: 'command_not_found' });
      }
    } finally {
      await test.exec.abortAll();
      fsSync.closeSync(leaf.procs);
    }
  });

  it('runs each command in a private exec leaf and cleans it up after exit', async () => {
    const setup = fakeLeaf();
    const execDirectory = path.join(root, 'exec-leaf');
    const execProcsPath = path.join(root, 'exec-procs');
    const execKillPath = path.join(root, 'exec-kill');
    let created = 0;
    const setupAdmission = {
      ...setup,
      createExecLeaf: () => {
        created += 1;
        fsSync.mkdirSync(execDirectory);
        fsSync.writeFileSync(execProcsPath, '');
        fsSync.writeFileSync(execKillPath, '');
        const directoryFd = fsSync.openSync(
          execDirectory,
          fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY | fsSync.constants.O_NOFOLLOW
        );
        const procs = fsSync.openSync(execProcsPath, fsSync.constants.O_WRONLY);
        const kill = fsSync.openSync(execKillPath, fsSync.constants.O_WRONLY);
        const stat = fsSync.fstatSync(directoryFd);
        return {
          procs,
          procsPath: execProcsPath,
          directory: execDirectory,
          reference: execDirectory,
          dev: stat.dev,
          ino: stat.ino,
          descriptors: [directoryFd, procs, kill],
          kill,
        };
      },
    };
    const test = harness({ workloadCgroup: () => setupAdmission });
    try {
      expect(start(test, ['sh', '-c', 'echo "$$"']).ok).toBe(true);
      await waitFor(() => test.exits.length === 1);
      const pid = Number(test.text().trim());
      expect(created).toBe(1);
      expect(fsSync.readFileSync(setup.procsPath, 'utf8')).not.toContain(String(pid));
      expect(fsSync.readFileSync(execProcsPath, 'utf8')).toContain(String(pid));
      expect(fsSync.existsSync(execDirectory)).toBe(false);
    } finally {
      await test.exec.abortAll();
      fsSync.closeSync(setup.procs);
    }
  });

  it('refuses to start when the managed exec leaf factory fails', async () => {
    const setup = { ...fakeLeaf(), createExecLeaf: () => undefined };
    const test = harness({ workloadCgroup: () => setup });
    try {
      const marker = path.join(workspace, 'ran');
      expect(start(test, ['sh', '-c', 'touch "$1"', 'sh', marker])).toMatchObject({
        ok: false,
        code: 'unavailable',
      });
      await Bun.sleep(100);
      expect(fsSync.existsSync(marker)).toBe(false);
    } finally {
      await test.exec.abortAll();
      fsSync.closeSync(setup.procs);
    }
  });
});

describe('completed process retention', () => {
  it('drops the oldest exit over the bound and keeps live processes', async () => {
    const test = harness({ maxRetainedExits: 2 });
    try {
      expect(start(test, ['sh', '-c', 'sleep 30'], { processId: 'live' }).ok).toBe(true);
      for (const processId of ['first', 'second', 'third']) {
        expect(start(test, ['printf', processId], { processId }).ok).toBe(true);
        await waitFor(() => test.exits.some(exit => exit.processId === processId));
      }
      await waitFor(() => test.exec.replayTerminal().length === 2);
      expect(test.exec.replayTerminal().map(entry => entry.processId)).toEqual(['second', 'third']);
      await expectRejects(test.exec.readOutput('first', 0, 1024));
      expect(test.exec.inventory()).toEqual([{ processId: 'live', status: 'running' }]);
    } finally {
      await test.exec.abortAll();
    }
  });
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
    const output = await test.exec.readOutput('p-completed', 0, 1024);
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
  expect(await test.exec.readOutput('p-read-failure', 0, 1024)).toHaveLength(1);
  const open = spyOn(fsSync, 'open').mockImplementationOnce((() => {
    throw new Error('Ring unavailable');
  }) as unknown as typeof fsSync.open);
  try {
    await expectRejects(test.exec.readOutput('p-read-failure', 0, 1024), 'Ring unavailable');
  } finally {
    open.mockRestore();
  }
  await expectRejects(test.exec.readOutput('missing', 0, 1024));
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
      const replay = await test.exec.readOutput('small', 0, 1024);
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
    const read = spyOn(fsSync, 'read').mockImplementation(((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error) => void;
      callback(new Error('Ring unavailable'));
    }) as unknown as typeof fsSync.read);
    try {
      await waitFor(() => test.exits.length === 1, 10_000);
      expect(test.exits[0]?.processId).toBe('p1');
    } finally {
      read.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('keeps recording output when a ring trim read fails', async () => {
    const perProcessRingBytes = 1_024;
    const logs: string[] = [];
    const test = harness({
      initialCreditBytes: 0,
      perProcessRingBytes,
      log: message => logs.push(message),
    });
    const read = spyOn(fsSync, 'read').mockImplementationOnce(((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error) => void;
      callback(new Error('Ring unavailable'));
    }) as unknown as typeof fsSync.read);
    try {
      const chunk = 'a'.repeat(160);
      expect(
        start(test, [
          'sh',
          '-c',
          `for i in 1 2 3 4 5; do printf '%s' '${chunk}'; sleep 0.08; done; printf AFTER-TRIM-FAILURE`,
        ]).ok
      ).toBe(true);
      const ringRoot = (test.exec as unknown as { ringRoot: string | null }).ringRoot;
      expect(ringRoot).not.toBeNull();
      await waitFor(() => test.exits.length === 1, 10_000);
      read.mockRestore();
      expect(test.exec.ringBytes).toBeLessThanOrEqual(perProcessRingBytes);
      const replay = await test.exec.readOutput('p1', 0, 1_000_000);
      const text = Buffer.concat(replay.map(item => Buffer.from(item.data, 'base64'))).toString(
        'utf8'
      );
      expect(text).toContain('AFTER-TRIM-FAILURE');
      expect(fsSync.readdirSync(ringRoot as string).some(name => name.endsWith('.tmp'))).toBe(
        false
      );
      expect(logs).toContain('sandbox_exec_ring_trim_failed');
      expect(logs.every(message => !message.includes(ringRoot as string))).toBe(true);
    } finally {
      read.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('bounds asynchronous per-process ring rewrites with trim hysteresis', async () => {
    const test = harness({ initialCreditBytes: 0, perProcessRingBytes: 1_000_000 });
    const rename = spyOn(fsSync, 'rename');
    try {
      expect(
        start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=4096 2>/dev/null | tr "\\0" a']).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1, 20_000);
      expect(test.exec.ringBytes).toBeLessThanOrEqual(1_000_000);
      // Without hysteresis every post-cap chunk rewrites the whole ring.
      expect(rename.mock.calls.length).toBeLessThan(50);
    } finally {
      rename.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('trims aggregate ring pressure to a hysteresis target', async () => {
    const aggregateRingBytes = 1_000_000;
    const test = harness({ initialCreditBytes: 0, aggregateRingBytes });
    const rename = spyOn(fsSync, 'rename');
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
      expect(rename.mock.calls.length).toBeLessThan(35);
    } finally {
      rename.mockRestore();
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
    const read = spyOn(fsSync, 'read');
    try {
      for (let index = 0; index < 8; index += 1) {
        test.exec.credit({ type: 'sandbox.process.credit', processId: 'p1', bytes: 64 * 1024 });
      }
      await waitFor(() => test.text().length === 512 * 1024);
      let bytesRead = 0;
      const calls = read.mock.calls as unknown as Array<[number, Buffer, number?, number?]>;
      for (const call of calls) {
        const length = call[3];
        if (typeof length === 'number') bytesRead += length;
      }
      expect(bytesRead).toBeLessThan(1_200_000);
    } finally {
      read.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('reads only the requested range when replaying retained output', async () => {
    const test = harness({ initialCreditBytes: 0 });
    expect(
      start(test, ['sh', '-c', 'dd if=/dev/zero bs=1024 count=1024 2>/dev/null | tr "\\0" a']).ok
    ).toBe(true);
    await waitFor(() => test.exits.length === 1, 20_000);
    const read = spyOn(fsSync, 'read');
    try {
      const replay = await test.exec.readOutput('p1', 0, 64 * 1024);
      const raw = Buffer.concat(replay.map(chunk => Buffer.from(chunk.data, 'base64'))).length;
      expect(raw).toBeGreaterThan(0);
      expect(raw).toBeLessThanOrEqual(64 * 1024);
      let bytesRead = 0;
      const calls = read.mock.calls as unknown as Array<[number, Buffer, number?, number?]>;
      for (const call of calls) {
        const length = call[3];
        if (typeof length === 'number') bytesRead += length;
      }
      expect(bytesRead).toBeLessThan(256 * 1024);
    } finally {
      read.mockRestore();
      await test.exec.abortAll();
    }
  });
});

describe('asynchronous ring coordination', () => {
  it('preserves both stream ordering and credit while appending asynchronously', async () => {
    const test = harness({ initialCreditBytes: 0 });
    try {
      expect(start(test, ['sh', '-c', 'printf out; printf err >&2; printf tail']).ok).toBe(true);
      await waitFor(() => test.exits.length === 1);
      const replay = await test.exec.readOutput('p1', 0, 1024);
      expect(replay.length).toBeGreaterThan(0);
      for (let index = 1; index < replay.length; index += 1) {
        expect(replay[index]!.seq).toBe(replay[index - 1]!.seq + 1);
      }
      const joined = (stream: 'stdout' | 'stderr') =>
        Buffer.concat(
          replay
            .filter(chunk => chunk.stream === stream)
            .map(chunk => Buffer.from(chunk.data, 'base64'))
        ).toString('utf8');
      expect(joined('stdout')).toBe('outtail');
      expect(joined('stderr')).toBe('err');
      const withheld = test.exits[0]?.exit.withheldBytes ?? 0;
      expect(withheld).toBeGreaterThan(0);
      test.exec.credit({ type: 'sandbox.process.credit', processId: 'p1', bytes: 1024 });
      await waitFor(() => test.output.length === replay.length);
      expect(test.output.map(frame => frame.seq)).toEqual(replay.map(chunk => chunk.seq));
      const replayText = Buffer.concat(
        replay.map(chunk => Buffer.from(chunk.data, 'base64'))
      ).toString('utf8');
      expect(test.text()).toBe(replayText);
    } finally {
      await test.exec.abortAll();
    }
  });

  it('retries a failed send from the ring on later credit', async () => {
    const frames: ControlPlaneSandboxProcessOutputFrame[] = [];
    const exits: Array<{ processId: string; exit: SandboxProcessExit }> = [];
    let attempts = 0;
    const exec = new SandboxExec({
      workspaceRoot: workspace,
      workload: {
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        user: 'test-workload',
        home: path.join(root, 'workload-home'),
      },
      allowUnseparatedIdentityForTest: true,
      initialCreditBytes: 0,
      send: frame => {
        attempts += 1;
        if (attempts === 1) return false;
        frames.push(frame);
        return true;
      },
      sendExit: (processId, exit) => {
        exits.push({ processId, exit });
      },
    });
    try {
      expect(
        exec.start({
          type: 'sandbox.process.start',
          requestId: 'req-retry',
          processId: 'p-retry',
          argv: ['printf', 'retry'],
          timeoutMs: 0,
        }).ok
      ).toBe(true);
      await waitFor(() => exits.length === 1);
      exec.credit({ type: 'sandbox.process.credit', processId: 'p-retry', bytes: 1024 });
      await waitFor(() => attempts >= 1);
      expect(frames).toHaveLength(0);
      exec.credit({ type: 'sandbox.process.credit', processId: 'p-retry', bytes: 0 });
      await waitFor(() => frames.length === 1);
      expect(attempts).toBe(2);
      expect(Buffer.from(frames[0]!.data, 'base64').toString('utf8')).toBe('retry');
    } finally {
      await exec.abortAll();
    }
  });

  it('performs ring writes, trims and replays without synchronous file I/O', async () => {
    const test = harness({ initialCreditBytes: 0, perProcessRingBytes: 4_096 });
    const gate = path.join(workspace, 'sync-gate');
    expect(
      start(test, [
        'sh',
        '-c',
        'while [ ! -f "$1" ]; do sleep 0.01; done; for i in 1 2 3 4 5 6 7 8 9 10 11 12; do printf "%0500d" "$i"; sleep 0.02; done',
        'sh',
        gate,
      ]).ok
    ).toBe(true);
    const syncCalls = [
      spyOn(fsSync, 'writeSync'),
      spyOn(fsSync, 'readSync'),
      spyOn(fsSync, 'renameSync'),
      spyOn(fsSync, 'unlinkSync'),
    ];
    try {
      await fs.writeFile(gate, '');
      await waitFor(() => test.exits.length === 1, 10_000);
      expect(test.exec.ringBytes).toBeLessThanOrEqual(4_096);
      expect(syncCalls.every(spy => spy.mock.calls.length === 0)).toBe(true);
      const replay = await test.exec.readOutput('p1', 0, 1024);
      expect(replay.length).toBeGreaterThan(0);
      expect(syncCalls.every(spy => spy.mock.calls.length === 0)).toBe(true);
    } finally {
      for (const spy of syncCalls) spy.mockRestore();
      await test.exec.abortAll();
    }
  });

  it('keeps replay consistent with a concurrent asynchronous trim and forget', async () => {
    const test = harness({ initialCreditBytes: 0, perProcessRingBytes: 8_000 });
    try {
      expect(
        start(test, [
          'sh',
          '-c',
          'for i in 1 2 3 4 5 6; do printf "record-%s-payload-payload" "$i"; sleep 0.03; done',
        ]).ok
      ).toBe(true);
      await waitFor(() => test.exits.length === 1, 10_000);
      const access = test.exec as unknown as {
        processes: Map<string, { ringBytes: number }>;
        ringOperation<T>(operation: () => Promise<T>): Promise<T>;
        trimRingLocked(state: unknown, targetBytes?: number, dropUnsent?: boolean): Promise<void>;
      };
      const state = access.processes.get('p1');
      expect(state).toBeDefined();
      const full = await test.exec.readOutput('p1', 0, 1_000_000);
      const fullText = Buffer.concat(full.map(chunk => Buffer.from(chunk.data, 'base64'))).toString(
        'utf8'
      );
      const trim = access.ringOperation(() => access.trimRingLocked(state, 500, true));
      const replay = test.exec.readOutput('p1', 0, 1_000_000);
      const [, chunks] = await Promise.all([trim, replay]);
      const replayText = Buffer.concat(
        chunks.map(chunk => Buffer.from(chunk.data, 'base64'))
      ).toString('utf8');
      expect(fullText.endsWith(replayText)).toBe(true);
      for (let index = 1; index < chunks.length; index += 1) {
        expect(chunks[index]!.seq).toBe(chunks[index - 1]!.seq + 1);
      }
      expect(state!.ringBytes).toBeLessThanOrEqual(500);
      const after = await test.exec.readOutput('p1', 0, 1_000_000);
      for (let index = 1; index < after.length; index += 1) {
        expect(after[index]!.seq).toBe(after[index - 1]!.seq + 1);
      }
      const afterText = Buffer.concat(
        after.map(chunk => Buffer.from(chunk.data, 'base64'))
      ).toString('utf8');
      expect(replayText.endsWith(afterText)).toBe(true);
      const pendingRead = test.exec.readOutput('p1', 0, 1_000_000);
      test.exec.forget('p1');
      await expectRejects(pendingRead);
    } finally {
      await test.exec.abortAll();
    }
  });

  it('coordinates an in-flight replay with abort cleanup', async () => {
    const test = harness({ initialCreditBytes: 1_024 * 1_024 });
    try {
      expect(
        start(test, [
          'sh',
          '-c',
          'for i in 1 2 3 4 5 6 7 8; do printf "abort-%s-payload" "$i"; sleep 0.03; done; sleep 30',
        ]).ok
      ).toBe(true);
      await waitFor(() => test.exec.ringBytes > 0);
      const pendingRead = test.exec.readOutput('p1', 0, 1_000_000);
      const pendingCredit = Promise.resolve(
        test.exec.credit({ type: 'sandbox.process.credit', processId: 'p1', bytes: 1_024 })
      );
      await Promise.allSettled([pendingRead, pendingCredit, test.exec.abortAll()]);
      expect(test.exec.ringBytes).toBe(0);
      expect(test.exec.liveProcesses).toBe(0);
      await expectRejects(test.exec.readOutput('p1', 0, 1024));
    } finally {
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
