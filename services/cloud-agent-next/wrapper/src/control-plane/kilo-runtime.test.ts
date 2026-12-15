import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CONTROL_PLANE_TIMERS,
  type ControlPlaneTimers,
} from '../../../src/shared/control-plane-timers.js';
import type { KiloFeedEvent, KiloEventFeedSource } from './kilo-event-feed.js';
import type { ControlDiagnosticFields } from '../../../src/shared/control-diagnostics.js';
import { createTurnManager } from './turn.js';
import { SESSION_SNAPSHOT_INTERVAL_MS } from './runtime-activity.js';
import type { ControlPlaneWrapperFrame } from '../../../src/shared/control-plane-protocol.js';
import {
  GH_STACK_EXTENSION_NAME,
  GH_STACK_EXTENSIONS_ROOT,
} from '../../../src/shared/runtime-distribution.js';
import {
  cleanupFailedKiloStartup,
  cleanupStaleKiloPidfiles,
  createKiloRuntime,
  createKiloRuntimes,
  KiloWorktreeCredentialClassMismatchError,
  KiloWorktreeMcpMismatchError,
  KiloWorktreePolicyMismatchError,
  kiloServerPort,
  liveRuntimeClient,
  parseKiloPidfile,
  prepareKiloFilesystem,
  watchKiloProcessExit,
  type KiloFeedCallbacks,
  type KiloProcess,
  type KiloProcessSpawner,
  type KiloRuntime,
  type KiloRuntimeOptions,
  type KiloRuntimeScheduler,
  type KiloRuntimes,
} from './kilo-runtime.js';

/** A locally-decodable runtime-credential-proxy handle, matching the Worker JWT shape. */
function proxyHandle(expSeconds: number, extra: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: 'cloud-agent-next:runtime-credential-proxy',
      exp: expSeconds,
      iat: expSeconds - 3_600,
      ...extra,
    })
  ).toString('base64url');
  return `${header}.${payload}.test-signature`;
}

function timers(overrides: Partial<ControlPlaneTimers['wrapper']> = {}): ControlPlaneTimers {
  return {
    ...CONTROL_PLANE_TIMERS,
    wrapper: { ...CONTROL_PLANE_TIMERS.wrapper, ...overrides },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await Bun.sleep(1);
  }
  return;
}

type FakeScheduler = {
  scheduler: KiloRuntimeScheduler;
  advance(ms: number): void;
  intervalCount(): number;
  fire(): void;
};

function createScheduler(): FakeScheduler {
  let current = 1_000_000;
  const intervals = new Map<symbol, () => void>();
  return {
    scheduler: {
      now: () => current,
      setInterval: (handler: () => void) => {
        const id = Symbol('interval');
        intervals.set(id, handler);
        return id;
      },
      clearInterval: handle => {
        intervals.delete(handle as symbol);
      },
    },
    advance(ms) {
      current += ms;
    },
    intervalCount: () => intervals.size,
    fire() {
      for (const handler of [...intervals.values()]) handler();
    },
  };
}

type FakeProcessRecord = { pid: number; stopped: number; exit: () => void };

function createSpawner(): {
  spawn: KiloProcessSpawner;
  processes: FakeProcessRecord[];
  spawnCount(): number;
} {
  let nextPid = 1_000;
  const processes: FakeProcessRecord[] = [];
  const spawn: KiloProcessSpawner = async () => {
    const pid = nextPid++;
    const deferred = Promise.withResolvers<void>();
    const record: FakeProcessRecord = { pid, stopped: 0, exit: () => deferred.resolve() };
    processes.push(record);
    const process: KiloProcess = {
      pid,
      url: `http://127.0.0.1:${pid}`,
      authorization: 'Basic test',
      exited: deferred.promise,
      stop: async () => {
        record.stopped += 1;
        return true;
      },
    };
    return process;
  };
  return { spawn, processes, spawnCount: () => processes.length };
}

type FakeFeedRecord = { callbacks: KiloFeedCallbacks; closed: number; nativeRuntimeId: string };

function createFeedFactory(options: { failOpens?: number } = {}): {
  openFeed: (
    source: KiloEventFeedSource,
    callbacks: KiloFeedCallbacks
  ) => { open(): Promise<void>; close(): void };
  feeds: FakeFeedRecord[];
  /** Refuses the next `count` opens, as a dead Kilo listener does. */
  failOpens(count: number): void;
} {
  const feeds: FakeFeedRecord[] = [];
  let remainingFailures = options.failOpens ?? 0;
  return {
    feeds,
    failOpens(count) {
      remainingFailures = count;
    },
    openFeed: (source, callbacks) => {
      const record: FakeFeedRecord = {
        callbacks,
        closed: 0,
        nativeRuntimeId: source.nativeRuntimeId,
      };
      feeds.push(record);
      return {
        open: async () => {
          if (remainingFailures > 0) {
            remainingFailures -= 1;
            throw new Error('feed failed to open');
          }
          // Behave like the real reader: deliver the first event before
          // `open()` resolves so a successful attempt is visible immediately.
          callbacks.onEvent({ type: 'server.connected', properties: {}, nativeRuntimeId: 'r' });
        },
        close: () => {
          record.closed += 1;
        },
      };
    },
  };
}

function createProbe(answer: boolean | (() => Promise<boolean>)): {
  probe: () => Promise<boolean>;
  calls: { count: number };
  set(answer: boolean | (() => Promise<boolean>)): void;
} {
  let current = answer;
  const calls = { count: 0 };
  return {
    calls,
    probe: async () => {
      calls.count += 1;
      return typeof current === 'function' ? current() : current;
    },
    set(value) {
      current = value;
    },
  };
}

const TEST_TIMERS = timers({
  sseSilenceMs: 100,
  healthRequestMs: 1_000,
  kiloRestartLimit: 3,
  kiloRestartWindowMs: 60_000,
});

function createRuntime(options: {
  spawner: ReturnType<typeof createSpawner>;
  feed: ReturnType<typeof createFeedFactory>;
  probe: ReturnType<typeof createProbe>;
  scheduler: FakeScheduler;
  restarts?: Array<{ reason: string; outcomeReason?: string }>;
  unavailable?: number;
  directory?: string;
  env?: Record<string, string>;
  isIdle?: () => boolean | Promise<boolean>;
  prepareFilesystem?: KiloRuntimeOptions['prepareFilesystem'];
  sandboxProvider?: KiloRuntimeOptions['sandboxProvider'];
  artifacts?: KiloRuntimeOptions['artifacts'];
  workloadIdentity?: KiloRuntimeOptions['workloadIdentity'];
  secretEnvKeys?: KiloRuntimeOptions['secretEnvKeys'];
  spawnKilo?: KiloProcessSpawner;
  timers?: ControlPlaneTimers;
  onRestart?: KiloRuntimeOptions['onRestart'];
  onEvent?: KiloRuntimeOptions['onEvent'];
  onFeedInterrupted?: KiloRuntimeOptions['onFeedInterrupted'];
  sampleMemory?: KiloRuntimeOptions['sampleMemory'];
  memoryHolds?: boolean[];
  readSnapshot?: KiloRuntimeOptions['readSnapshot'];
}) {
  const restarts: Array<{ reason: string; outcomeReason?: string }> = options.restarts ?? [];
  const restartingAtOnRestart: boolean[] = [];
  const logs: string[] = [];
  const nativeDiagnostics: Array<{ event: string; fields: ControlDiagnosticFields }> = [];
  const runtimeRef: { current?: ReturnType<typeof createKiloRuntime> } = {};
  let unavailable = options.unavailable ?? 0;
  const runtime = createKiloRuntime({
    readSnapshot: options.readSnapshot ?? (async () => []),
    directory: options.directory ?? '/tmp/kilo-runtime-test',
    env: options.env ?? { HOME: '/old' },
    timers: options.timers ?? TEST_TIMERS,
    pidfileDirectory: '/tmp/kilo-runtime-test-pids',
    spawnKilo: options.spawnKilo ?? options.spawner.spawn,
    openFeed: options.feed.openFeed,
    probeHealth: options.probe.probe,
    scheduler: options.scheduler.scheduler,
    readProcessStartTime: () => undefined,
    log: message => logs.push(message),
    onNativeDiagnostic: (event, fields) => nativeDiagnostics.push({ event, fields }),
    onEvent: options.onEvent,
    onFeedInterrupted: options.onFeedInterrupted,
    ...(options.isIdle
      ? {
          isIdle: async () => options.isIdle!(),
        }
      : {}),
    // The real preparation writes under HOME; `prepareKiloFilesystem` has its own tests.
    prepareFilesystem: options.prepareFilesystem ?? (async () => {}),
    ...(options.sandboxProvider ? { sandboxProvider: options.sandboxProvider } : {}),
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.workloadIdentity ? { workloadIdentity: options.workloadIdentity } : {}),
    ...(options.secretEnvKeys ? { secretEnvKeys: options.secretEnvKeys } : {}),
    ...(options.sampleMemory ? { sampleMemory: options.sampleMemory } : {}),
    onMemoryHold: info => options.memoryHolds?.push(info.held),
    onRestart: info => {
      restarts.push({
        reason: info.reason,
        ...(info.outcomeReason === undefined ? {} : { outcomeReason: info.outcomeReason }),
      });
      restartingAtOnRestart.push(runtimeRef.current?.isRestarting() ?? true);
      options.onRestart?.(info);
    },
    onUnavailable: () => {
      unavailable += 1;
    },
  });
  runtimeRef.current = runtime;
  return {
    restarts,
    restartingAtOnRestart,
    logs,
    nativeDiagnostics,
    unavailable: () => unavailable,
    runtime,
  };
}

describe('replay sandbox boundary launch check', () => {
  it('refuses to start a replay runtime without the verified shell launcher', async () => {
    const spawner = createSpawner();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const scheduler = createScheduler();
    const shell = '/nonexistent/kilo-replay-shell';
    const { runtime } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      env: {
        KILO_REPLAY_WORKSPACE: '/workspace/repo',
        KILO_REPLAY_SHELL: shell,
        SHELL: shell,
        KILO_CONFIG_CONTENT: JSON.stringify({ shell }),
      },
    });
    let thrown: unknown;
    try {
      await runtime.ensure();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('Replay sandbox boundary unavailable');
    expect(spawner.spawnCount()).toBe(0);
  });

  it('starts a replay runtime when the verified shell launcher is wired into the config', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'replay-runtime-shell-'));
    try {
      const shell = path.join(root, 'kilo-replay-shell');
      writeFileSync(shell, '#!/bin/sh\nexit 126\n');
      chmodSync(shell, 0o755);
      const spawner = createSpawner();
      const feed = createFeedFactory();
      const probe = createProbe(true);
      const scheduler = createScheduler();
      const { runtime } = createRuntime({
        spawner,
        feed,
        probe,
        scheduler,
        env: {
          KILO_REPLAY_WORKSPACE: '/workspace/repo',
          KILO_REPLAY_SHELL: shell,
          SHELL: shell,
          KILO_CONFIG_CONTENT: JSON.stringify({ shell }),
        },
      });
      await runtime.ensure();
      expect(spawner.spawnCount()).toBe(1);
      await runtime.shutdown();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('prepareKiloFilesystem', () => {
  it('writes auth.json and the Cloud Agent rules with the reserved port of the provider', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-prepare-'));
    try {
      const home = path.join(root, 'home');
      const directory = path.join(root, 'worktree');
      await prepareKiloFilesystem(
        {
          HOME: home,
          XDG_DATA_HOME: path.join(home, '.local', 'share'),
          KILO_AUTH_CONTENT: '{"kilo":{}}',
        },
        directory,
        'cloudflare'
      );
      const rules = await fsp.readFile(
        path.join(home, '.kilocode', 'rules', 'cloud-agent.md'),
        'utf8'
      );
      expect(rules).toContain('# Cloud Agent Environment');
      expect(rules).toContain('Port 3000 is used by the sandbox itself.');
      expect(rules).toContain('no more than 3 minutes 30 seconds');
      expect(rules).toContain('## Stacked Workspaces and Pull Requests');
      expect(rules).toContain('an internet search is not needed');
      expect(rules).toContain('**New stacked workspace**');
      expect(rules).toContain('gh pr create --base <parent-branch>');
      expect(rules).toContain('Do not rewrite or push parent or sibling branches.');
      expect(
        await fsp.readFile(path.join(home, '.local', 'share', 'kilo', 'auth.json'), 'utf8')
      ).toBe('{"kilo":{}}');
      expect((await fsp.stat(directory)).isDirectory()).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('links the image-baked gh-stack extension into the runtime HOME', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-prepare-'));
    try {
      const home = path.join(root, 'home');
      const dataHome = path.join(home, '.local', 'share');
      await prepareKiloFilesystem(
        { HOME: home, XDG_DATA_HOME: dataHome },
        path.join(root, 'worktree')
      );
      const link = path.join(dataHome, 'gh', 'extensions', GH_STACK_EXTENSION_NAME);
      expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
      expect(await fsp.readlink(link)).toBe(
        path.join(GH_STACK_EXTENSIONS_ROOT, GH_STACK_EXTENSION_NAME)
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('leaves an existing gh-stack extension link untouched', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-prepare-'));
    try {
      const home = path.join(root, 'home');
      const dataHome = path.join(home, '.local', 'share');
      const extensions = path.join(dataHome, 'gh', 'extensions');
      await fsp.mkdir(extensions, { recursive: true });
      const link = path.join(extensions, GH_STACK_EXTENSION_NAME);
      await fsp.symlink(path.join(root, 'custom-extension'), link, 'dir');
      await prepareKiloFilesystem(
        { HOME: home, XDG_DATA_HOME: dataHome },
        path.join(root, 'worktree')
      );
      expect(await fsp.readlink(link)).toBe(path.join(root, 'custom-extension'));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('leaves the reserved-port rule out when the provider is unknown', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-prepare-'));
    try {
      await prepareKiloFilesystem({ HOME: root }, path.join(root, 'worktree'));
      const rules = await fsp.readFile(
        path.join(root, '.kilocode', 'rules', 'cloud-agent.md'),
        'utf8'
      );
      expect(rules).not.toContain('used by the sandbox itself');
      expect(rules).toContain('read its output to find the port that it uses');
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('adds the Artifacts guidance only when the synchronizer is enabled', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-prepare-'));
    try {
      const withArtifactsHome = path.join(root, 'with-artifacts');
      await prepareKiloFilesystem(
        { HOME: withArtifactsHome },
        path.join(root, 'worktree-a'),
        'cloudflare',
        true
      );
      const withArtifacts = await fsp.readFile(
        path.join(withArtifactsHome, '.kilocode', 'rules', 'cloud-agent.md'),
        'utf8'
      );
      expect(withArtifacts).toContain('## Artifacts');
      expect(withArtifacts).toContain('except for files saved in `/artifacts`');

      const withoutArtifactsHome = path.join(root, 'without-artifacts');
      await prepareKiloFilesystem(
        { HOME: withoutArtifactsHome },
        path.join(root, 'worktree-b'),
        'cloudflare',
        false
      );
      const withoutArtifacts = await fsp.readFile(
        path.join(withoutArtifactsHome, '.kilocode', 'rules', 'cloud-agent.md'),
        'utf8'
      );
      expect(withoutArtifacts).not.toContain('## Artifacts');
      expect(withoutArtifacts).toContain(
        'The filesystem is ephemeral and will not persist after the session ends.'
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('receives the runtime provider and artifact flag before Kilo starts', async () => {
    const providers: Array<string | undefined> = [];
    const artifacts: Array<boolean | undefined> = [];
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      sandboxProvider: 'aws-ec2',
      artifacts: true,
      prepareFilesystem: async (_env, _directory, sandboxProvider, enabled) => {
        providers.push(sandboxProvider);
        artifacts.push(enabled);
      },
    });
    await runtime.ensure();
    expect(providers).toEqual(['aws-ec2']);
    expect(artifacts).toEqual([true]);
    await runtime.shutdown();
  });

  it('passes secretEnvKeys to spawnKilo for startup stderr redaction', async () => {
    const spawnedSecretKeys: Array<readonly string[] | undefined> = [];
    const spawner = createSpawner();
    const { runtime } = createRuntime({
      spawner: {
        ...spawner,
        spawn: async input => {
          spawnedSecretKeys.push(input.secretEnvKeys);
          return spawner.spawn(input);
        },
      },
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      secretEnvKeys: ['DATABASE_URL'],
    });
    await runtime.ensure();
    expect(spawnedSecretKeys).toEqual([['DATABASE_URL']]);
    await runtime.shutdown();
  });

  it('passes workloadIdentity to both prepareFilesystem and spawnKilo', async () => {
    const workloadIdentity = {
      uid: 10001,
      gid: 10001,
      user: 'kilo-workload',
      home: '/home/kilo-workload',
    };
    const preparedIdentities: unknown[] = [];
    const spawnedIdentities: unknown[] = [];
    const spawner = createSpawner();
    const { runtime } = createRuntime({
      spawner: {
        ...spawner,
        spawn: async input => {
          spawnedIdentities.push(input.workloadIdentity);
          return spawner.spawn(input);
        },
      },
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      workloadIdentity,
      prepareFilesystem: async (_env, _directory, _sandboxProvider, _artifacts, identity) => {
        preparedIdentities.push(identity);
      },
    });
    await runtime.ensure();
    expect(preparedIdentities).toEqual([workloadIdentity]);
    expect(spawnedIdentities).toEqual([workloadIdentity]);
    await runtime.shutdown();
  });

  it('refuses symlinked rules, auth.json, and gh extensions paths instead of overwriting targets', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-prepare-symlink-'));
    try {
      const victim = path.join(root, 'victim.txt');
      await fsp.writeFile(victim, 'preserve-me');

      // 1. Symlinked cloud-agent.md
      const rulesHome = path.join(root, 'rules-home');
      await fsp.mkdir(path.join(rulesHome, '.kilocode', 'rules'), { recursive: true });
      await fsp.symlink(victim, path.join(rulesHome, '.kilocode', 'rules', 'cloud-agent.md'));
      let rulesThrew = false;
      try {
        await prepareKiloFilesystem({ HOME: rulesHome }, path.join(root, 'wt-rules'));
      } catch {
        rulesThrew = true;
      }
      expect(rulesThrew).toBe(true);
      expect(await fsp.readFile(victim, 'utf8')).toBe('preserve-me');

      // 2. Symlinked auth.json
      const authHome = path.join(root, 'auth-home');
      const authData = path.join(authHome, '.local', 'share');
      await fsp.mkdir(path.join(authData, 'kilo'), { recursive: true });
      await fsp.symlink(victim, path.join(authData, 'kilo', 'auth.json'));
      let authThrew = false;
      try {
        await prepareKiloFilesystem(
          { HOME: authHome, XDG_DATA_HOME: authData, KILO_AUTH_CONTENT: '{"pwn":true}' },
          path.join(root, 'wt-auth')
        );
      } catch {
        authThrew = true;
      }
      expect(authThrew).toBe(true);
      expect(await fsp.readFile(victim, 'utf8')).toBe('preserve-me');

      // 3. Symlinked gh/extensions directory
      const ghHome = path.join(root, 'gh-home');
      const ghData = path.join(ghHome, '.local', 'share');
      const outside = path.join(root, 'outside');
      await fsp.mkdir(path.join(ghData, 'gh'), { recursive: true });
      await fsp.mkdir(outside, { recursive: true });
      await fsp.symlink(outside, path.join(ghData, 'gh', 'extensions'), 'dir');
      let ghThrew = false;
      try {
        await prepareKiloFilesystem(
          { HOME: ghHome, XDG_DATA_HOME: ghData },
          path.join(root, 'wt-gh')
        );
      } catch {
        ghThrew = true;
      }
      expect(ghThrew).toBe(true);
      expect(await fsp.readdir(outside)).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe('Kilo startup lifecycle', () => {
  it('holds sibling prompts until the running CLI applies the workspace MCP refresh', async () => {
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      probe: createProbe(true),
      scheduler: createScheduler(),
      isIdle: () => false,
    });
    const client = await runtime.ensure();
    const refresh = Promise.withResolvers<void>();
    const materialized = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    const events: string[] = [];
    client.updateCloudAgentMcp = async () => {
      await refresh.promise;
      events.push('refreshed');
    };
    client.submit = async () => {
      events.push('submitted');
      submitted.resolve();
    };
    const turns = createTurnManager({
      timers: TEST_TIMERS,
      runtimes: { get: () => runtime },
      emit: () => undefined,
      materializeAttachments: async message => {
        materialized.resolve();
        return message;
      },
    });
    turns.registerRoute({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_sibling',
      directory: runtime.directory,
      attemptId: 'sibling',
    });
    const installation = runtime.installCredentials(runtime.env, {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'renewed-mcp-grant',
      expiresAt: 1_900_000_000,
    });
    try {
      turns.submit('workspace_sibling', {
        messageId: 'm1',
        turn: { type: 'prompt', prompt: 'hello' },
        agent: { mode: 'code', model: 'test/model' },
      });
      await materialized.promise;
      await Bun.sleep(0);
      expect(events).toEqual([]);
      refresh.resolve();
      await submitted.promise;
      expect(events).toEqual(['refreshed', 'submitted']);
    } finally {
      refresh.resolve();
      await installation;
      turns.release('workspace_sibling');
      await runtime.shutdown();
    }
  });

  it.each([0, 3600, -3600])('refreshes MCP with a proxy handle expiry delta of %s', async delta => {
    const exp = 1_800_000_000;
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      probe: createProbe(true),
      scheduler: createScheduler(),
      isIdle: () => false,
      env: { KILOCODE_TOKEN: proxyHandle(exp) },
    });
    const client = await runtime.ensure();
    const refreshed: unknown[] = [];
    client.updateCloudAgentMcp = async grant => {
      refreshed.push(grant);
    };
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp' as const,
      token: 'renewed-mcp-grant',
      expiresAt: exp + 86_400,
    };
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp + delta) }, grant);
    expect(refreshed).toEqual(delta < 0 ? [] : [grant]);
    expect(runtime.env.KILOCODE_TOKEN).toBe(proxyHandle(exp + Math.max(delta, 0)));
    expect(await runtime.applyPendingCredentials(() => false)).toBe(false);
    await runtime.shutdown();
  });
  it('refreshes scoped MCP in the running CLI even while a turn prevents credential restart', async () => {
    const spawner = createSpawner();
    const { runtime } = createRuntime({
      spawner,
      feed: createFeedFactory(),
      probe: createProbe(true),
      scheduler: createScheduler(),
      isIdle: () => false,
    });
    const client = await runtime.ensure();
    const refreshed: unknown[] = [];
    client.updateCloudAgentMcp = async grant => {
      refreshed.push(grant);
    };
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp' as const,
      token: 'new-authorization-mcp',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    await runtime.installCredentials(
      {
        HOME: '/new',
        KILO_CONFIG_CONTENT: JSON.stringify({
          mcp: {
            'kilo-cloud-agent': {
              type: 'remote',
              url: grant.url,
              headers: { Authorization: `Bearer ${grant.token}` },
            },
          },
        }),
      },
      grant
    );
    expect(refreshed).toEqual([grant]);
    expect(await runtime.applyPendingCredentials(() => false)).toBe(false);
    expect(spawner.spawnCount()).toBe(1);
    expect(runtime.env.KILO_CONFIG_CONTENT).toContain(grant.token);
    await runtime.shutdown();
  });
  it.each(['rejection', 'timeout'])(
    'recovers an MCP refresh %s when a sibling reuses the installed proxy handle',
    async failure => {
      const spawner = createSpawner();
      const { runtime, logs, restarts } = createRuntime({
        spawner,
        feed: createFeedFactory(),
        probe: createProbe(true),
        scheduler: createScheduler(),
        isIdle: () => true,
        env: { KILOCODE_TOKEN: proxyHandle(1_800_000_000) },
      });
      const client = await runtime.ensure();
      const grant = {
        url: 'https://mcp.kiloapps.io/mcp' as const,
        token: 'private-refreshed-mcp-token',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };
      client.updateCloudAgentMcp = async (_grant, signal) => {
        if (failure === 'rejection') throw new Error(grant.token);
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      };
      await runtime.installCredentials(
        { HOME: '/new', KILOCODE_TOKEN: proxyHandle(1_800_000_000) },
        grant
      );
      expect(runtime.env.HOME).toBe('/new');
      expect(logs).toContain(
        'control-plane MCP credential refresh failed; retaining pending credential restart'
      );
      expect(logs.join('\n')).not.toContain(grant.token);
      expect(await runtime.applyPendingCredentials(() => false)).toBe(false);
      expect(spawner.spawnCount()).toBe(1);
      expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
      expect(restarts).toEqual([{ reason: 'credentials' }]);
      expect(spawner.spawnCount()).toBe(2);
      expect(await runtime.applyPendingCredentials(() => true)).toBe(false);
      await runtime.shutdown();
    },
    15_000
  );
  it('keeps credentials installed while the first feed is opening pending behind the idle gate', async () => {
    const spawner = createSpawner();
    const feed = createFeedFactory();
    const connected = Promise.withResolvers<void>();
    const environments: Record<string, string>[] = [];
    const filesystemEnvironments: Record<string, string>[] = [];
    const scheduler = createScheduler();
    let idle = false;
    const original = feed.openFeed;
    feed.openFeed = (source, callbacks) => {
      const next = original(source, callbacks);
      return {
        ...next,
        open: async () => {
          await connected.promise;
          await next.open();
        },
      };
    };
    const { runtime } = createRuntime({
      spawner,
      feed,
      scheduler,
      probe: createProbe(true),
      isIdle: () => idle,
      prepareFilesystem: async env => {
        filesystemEnvironments.push(env);
      },
      spawnKilo: async input => {
        environments.push(input.env);
        return spawner.spawn(input);
      },
    });
    const starting = runtime.ensure();
    await waitFor(() => feed.feeds.length === 1);
    await runtime.installCredentials({ HOME: '/new' });
    connected.resolve();
    await starting;
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);
    expect(environments).toEqual([{ HOME: '/old' }]);
    idle = true;
    await runtime.refreshActivity();
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
    expect(environments).toEqual([{ HOME: '/old' }, { HOME: '/new' }]);
    expect(filesystemEnvironments).toEqual(environments);
    await runtime.shutdown();
  });

  it('does not spawn after shutdown during filesystem preparation', async () => {
    const filesystem = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const { runtime } = createRuntime({
      spawner,
      scheduler,
      feed: createFeedFactory(),
      probe: createProbe(true),
      prepareFilesystem: async () => {
        entered.resolve();
        await filesystem.promise;
      },
    });
    const starting = runtime.ensure();
    const rejected = starting.catch(error => error);
    await entered.promise;
    await runtime.shutdown();
    filesystem.resolve();
    expect(await rejected).toBeInstanceOf(Error);
    expect(spawner.spawnCount()).toBe(0);
    expect(scheduler.intervalCount()).toBe(0);
  });

  it('stops the owned process and rejects startup on shutdown during feed opening', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    let callbacks: KiloFeedCallbacks | undefined;
    let closed = 0;
    const feed = createFeedFactory();
    feed.openFeed = (_source, next) => {
      callbacks = next;
      return {
        open: async () => new Promise<void>(() => undefined),
        close: () => {
          closed += 1;
        },
      };
    };
    const { runtime } = createRuntime({ spawner, scheduler, feed, probe: createProbe(true) });
    const starting = runtime.ensure();
    const rejected = starting.catch(error => error);
    await waitFor(() => callbacks !== undefined);
    await runtime.shutdown();
    expect(await rejected).toBeInstanceOf(Error);
    callbacks?.onEvent({ type: 'server.connected', properties: {}, nativeRuntimeId: 'r' });
    expect(spawner.processes[0].stopped).toBe(1);
    expect(closed).toBe(1);
    expect(scheduler.intervalCount()).toBe(0);
    expect(() => runtime.client).toThrow('not started');
  });
});

describe('Kilo catalog recovery restart', () => {
  function setup(options: { idle?: () => boolean | Promise<boolean> } = {}) {
    const spawner = createSpawner();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const scheduler = createScheduler();
    const created = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      isIdle: options.idle ?? (() => true),
    });
    return { ...created, spawner, feed };
  }

  it('restarts a healthy idle runtime with the catalog reason and diagnostic', async () => {
    const h = setup();
    const first = await h.runtime.ensure();
    expect(await h.runtime.restartIdleCatalog(() => true)).toBe(true);
    expect(h.spawner.spawnCount()).toBe(2);
    expect(h.restarts).toEqual([{ reason: 'catalog' }]);
    expect(h.nativeDiagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: { phase: 'kilo_restarting', kiloRestartReason: 'catalog' },
    });
    expect(h.nativeDiagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: { phase: 'kilo_restarted', kiloRestartReason: 'catalog' },
    });
    expect(h.logs.some(line => line.includes('reason=catalog'))).toBe(true);
    const second = await h.runtime.ensure();
    expect(second).not.toBe(first);
    expect(h.runtime.isRetiredClient(first)).toBe(true);
    await h.runtime.shutdown();
  });

  it('refuses when the caller does not authorize the restart', async () => {
    const h = setup();
    await h.runtime.ensure();
    expect(await h.runtime.restartIdleCatalog(() => false)).toBe(false);
    expect(h.spawner.spawnCount()).toBe(1);
    expect(h.restarts).toEqual([]);
    await h.runtime.shutdown();
  });

  it('refuses while a terminal keeps the runtime busy', async () => {
    const h = setup({ idle: () => false });
    await h.runtime.ensure();
    expect(await h.runtime.restartIdleCatalog(() => true)).toBe(false);
    expect(h.spawner.spawnCount()).toBe(1);
    expect(h.restarts).toEqual([]);
    await h.runtime.shutdown();
  });

  it('refuses while an observed session execution keeps the runtime busy', async () => {
    const h = setup();
    await h.runtime.ensure();
    const feed = h.feed.feeds.at(-1);
    if (!feed) throw new Error('feed was not opened');
    feed.callbacks.onEvent({
      type: 'session.status',
      properties: { sessionID: 'ses_busy', status: { type: 'busy' } },
      nativeRuntimeId: feed.nativeRuntimeId,
    });
    await waitFor(() => h.runtime.sessionState('ses_busy') !== undefined);
    expect(await h.runtime.restartIdleCatalog(() => true)).toBe(false);
    expect(h.spawner.spawnCount()).toBe(1);
    expect(h.restarts).toEqual([]);
    await h.runtime.shutdown();
  });

  it('refuses after the caller cancels', async () => {
    const h = setup();
    await h.runtime.ensure();
    const controller = new AbortController();
    controller.abort(new Error('Stopped'));
    expect(await h.runtime.restartIdleCatalog(() => true, controller.signal)).toBe(false);
    expect(h.spawner.spawnCount()).toBe(1);
    expect(h.restarts).toEqual([]);
    await h.runtime.shutdown();
  });
});

describe('parseKiloPidfile', () => {
  it('accepts a well-formed record and rejects anything else', () => {
    expect(parseKiloPidfile('{"pid":12,"startTime":"345"}')).toEqual({ pid: 12, startTime: '345' });
    expect(parseKiloPidfile('not json')).toBeUndefined();
    expect(parseKiloPidfile('{"pid":0,"startTime":"1"}')).toBeUndefined();
    expect(parseKiloPidfile('{"pid":12,"startTime":"abc"}')).toBeUndefined();
    expect(parseKiloPidfile('{"pid":12}')).toBeUndefined();
  });
});

describe('Kilo process environment cleanup', () => {
  it('resolves the process exit when environment cleanup throws', async () => {
    const watcher = new EventEmitter() as EventEmitter & { pid?: number };
    let cleaned = 0;
    const exited = watchKiloProcessExit(watcher, () => {
      cleaned += 1;
      throw new Error('cleanup failed');
    });
    watcher.emit('exit', 1, null);
    await exited;
    expect(cleaned).toBe(1);
  });

  it('resolves the process exit when spawn fails before a pid exists', async () => {
    const watcher = new EventEmitter() as EventEmitter & { pid?: number };
    let cleaned = 0;
    const exited = watchKiloProcessExit(watcher, () => {
      cleaned += 1;
    });
    watcher.emit('error', new Error('spawn failed'));
    await exited;
    expect(cleaned).toBe(1);
  });

  it('cleans the environment after a failed startup only when stop confirms exit', async () => {
    let cleaned = 0;
    const cleanup = (): void => {
      cleaned += 1;
    };
    await cleanupFailedKiloStartup(Promise.resolve(false), cleanup);
    expect(cleaned).toBe(0);
    await cleanupFailedKiloStartup(Promise.reject(new Error('stop failed')), cleanup);
    expect(cleaned).toBe(0);
    await cleanupFailedKiloStartup(Promise.resolve(true), () => {
      throw new Error('cleanup failed');
    });
    await cleanupFailedKiloStartup(Promise.resolve(true), cleanup);
    expect(cleaned).toBe(1);
  });
});

describe('cleanupStaleKiloPidfiles', () => {
  it('kills only the process group whose PID and start time still match, then clears every pidfile', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-pidfile-test-'));
    try {
      await fsp.writeFile(
        path.join(directory, '101.pid.json'),
        JSON.stringify({ pid: 101, startTime: '500' })
      );
      await fsp.writeFile(
        path.join(directory, '202.pid.json'),
        JSON.stringify({ pid: 202, startTime: '999' })
      );
      await fsp.writeFile(path.join(directory, '303.pid.json'), 'not json');
      const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
      const count = await cleanupStaleKiloPidfiles({
        directory,
        readProcessStartTime: pid => (pid === 101 ? '500' : '777'),
        killProcessGroup: (pid, signal) => killed.push({ pid, signal }),
        log: () => undefined,
      });
      expect(count).toBe(1);
      expect(killed).toEqual([{ pid: 101, signal: 'SIGKILL' }]);
      expect(await fsp.readdir(directory)).toEqual([]);
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });

  it('is a no-op for a missing directory', async () => {
    const count = await cleanupStaleKiloPidfiles({
      directory: '/tmp/kilo-pidfile-does-not-exist',
      log: () => undefined,
    });
    expect(count).toBe(0);
  });
});

describe('createKiloRuntime', () => {
  it('reserves credential retirement before ensure can hand out a client, and retains old-client identity after recovery', async () => {
    const spawner = createSpawner();
    const stopping = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    const { runtime } = createRuntime({
      spawner,
      scheduler: createScheduler(),
      feed: createFeedFactory(),
      probe: createProbe(true),
      isIdle: () => true,
      spawnKilo: async input => {
        const process = await spawner.spawn(input);
        return {
          ...process,
          stop: async deadline => {
            stopping.resolve();
            await releaseStop.promise;
            return process.stop(deadline);
          },
        };
      },
    });
    const oldClient = await runtime.ensure();
    await runtime.installCredentials({ HOME: '/new' });
    const applying = runtime.applyPendingCredentials(() => true);
    await stopping.promise;
    expect(runtime.isRestarting()).toBe(true);
    expect(runtime.isRetiredClient(oldClient)).toBe(true);
    let ensured = false;
    const ensuring = runtime.ensure().then(client => {
      ensured = true;
      return client;
    });
    await Bun.sleep(1);
    expect(ensured).toBe(false);
    releaseStop.resolve();
    expect(await applying).toBe(true);
    expect(await ensuring).not.toBe(oldClient);
    expect(runtime.isRestarting()).toBe(false);
    expect(runtime.isRetiredClient(oldClient)).toBe(true);
    expect(runtime.isRetiredClient(runtime.client)).toBe(false);
    await runtime.shutdown();
  });

  it.each(['busy', 'finalizing', 'pending-attachment'])(
    'blocks shared-sibling credential retirement during %s',
    async activity => {
      const spawner = createSpawner();
      const inspected = Promise.withResolvers<boolean>();
      const attachment = Promise.withResolvers<{ prompt: string }>();
      const finalization = Promise.withResolvers<{ success: boolean }>();
      const { runtime } = createRuntime({
        spawner,
        scheduler: createScheduler(),
        feed: createFeedFactory(),
        probe: createProbe(true),
        isIdle: () => inspected.promise,
      });
      const client = await runtime.ensure();
      client.submit = async () => undefined;
      client.drainSession = async input => {
        turns.observeKiloEvent({
          type: 'session.drained',
          properties: { sessionID: input.sessionId, token: input.token },
          nativeRuntimeId: runtime.nativeRuntimeId!,
        });
        return true;
      };
      const turns = createTurnManager({
        timers: TEST_TIMERS,
        runtimes: { get: () => runtime },
        emit: () => undefined,
        materializeAttachments: async message => ({
          ...message,
          ...(activity === 'pending-attachment' ? await attachment.promise : { prompt: 'hello' }),
        }),
        runAutoCommit: () => finalization.promise,
      });
      turns.registerRoute({
        sessionId: 'workspace_a',
        kiloSessionId: 'ses_a',
        directory: runtime.directory,
        attemptId: 'a',
      });
      turns.registerRoute({
        sessionId: 'workspace_b',
        kiloSessionId: 'ses_b',
        directory: runtime.directory,
        attemptId: 'b',
      });
      await runtime.installCredentials({ HOME: '/new' });
      const applying = runtime.applyPendingCredentials(() =>
        turns.canRestartRuntime(runtime.directory)
      );
      turns.submit('workspace_b', {
        messageId: 'm1',
        turn: { type: 'prompt', prompt: 'hello' },
        agent: { mode: 'code', model: 'test/model' },
        finalization: { autoCommit: activity === 'finalizing' },
      });
      await Bun.sleep(1);
      if (activity === 'finalizing') {
        turns.observeKiloEvent({
          type: 'session.turn.close',
          properties: { sessionID: 'ses_b', reason: 'completed' },
          nativeRuntimeId: 'r',
        });
      }
      inspected.resolve(true);
      expect(await applying).toBe(false);
      expect(spawner.processes[0].stopped).toBe(0);
      attachment.resolve({ prompt: 'hello' });
      finalization.resolve({ success: true });
      turns.release('workspace_b');
      turns.shutdown();
      await runtime.shutdown();
    }
  );

  it.each(['idle-first', 'attachment-first'])(
    'does not retire a submission client after held idle inspection: %s',
    async order => {
      const spawner = createSpawner();
      const scheduler = createScheduler();
      const inspected = Promise.withResolvers<boolean>();
      const attachment = Promise.withResolvers<{ prompt: string }>();
      const frames: ControlPlaneWrapperFrame[] = [];
      const { runtime } = createRuntime({
        spawner,
        scheduler,
        feed: createFeedFactory(),
        probe: createProbe(true),
        isIdle: () => inspected.promise,
      });
      const client = await runtime.ensure();
      const submitted: string[] = [];
      client.submit = async input => {
        submitted.push(input.messageId ?? '');
      };
      client.drainSession = async input => {
        turns.observeKiloEvent({
          type: 'session.drained',
          properties: { sessionID: input.sessionId, token: input.token },
          nativeRuntimeId: runtime.nativeRuntimeId!,
        });
        return true;
      };
      const turns = createTurnManager({
        timers: TEST_TIMERS,
        runtimes: { get: () => runtime },
        emit: frame => frames.push(frame),
        materializeAttachments: async message => ({ ...message, ...(await attachment.promise) }),
      });
      turns.registerRoute({
        sessionId: 'workspace_a',
        kiloSessionId: 'ses_a',
        directory: runtime.directory,
        attemptId: 'a',
      });
      const installation = runtime.installCredentials({ HOME: '/new' });
      const applying = runtime.applyPendingCredentials(() =>
        turns.canRestartRuntime(runtime.directory)
      );
      turns.submit('workspace_a', {
        messageId: 'm1',
        turn: { type: 'prompt', prompt: 'hello' },
        agent: { mode: 'code', model: 'test/model' },
      });
      if (order === 'idle-first') {
        inspected.resolve(true);
        await applying;
        attachment.resolve({ prompt: 'hello' });
      } else {
        attachment.resolve({ prompt: 'hello' });
        await waitFor(() => submitted.length > 0);
        inspected.resolve(true);
        await applying;
      }
      await installation;
      await waitFor(() => submitted.length > 0);
      expect(spawner.processes[0].stopped).toBe(0);
      expect(spawner.spawnCount()).toBe(1);
      expect(frames.filter(frame => frame.type === 'session.outcome')).toEqual([]);
      turns.shutdown();
      await runtime.shutdown();
    }
  );

  it('restarts on an unexpected Kilo exit but not after a deliberate stop', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, logs } = createRuntime({ spawner, feed, probe, scheduler });
    await runtime.ensure();
    expect(spawner.spawnCount()).toBe(1);

    spawner.processes[0]!.exit();
    await waitFor(() => spawner.spawnCount() === 2);
    expect(
      logs.some(message => message.includes('kilo restarting') && message.includes('reason=exit'))
    ).toBe(true);

    await runtime.shutdown();
    spawner.processes[1]!.exit();
    await Bun.sleep(5);
    expect(spawner.spawnCount()).toBe(2);
    expect(scheduler.intervalCount()).toBe(0);
  });

  it('emits kilo_restarting before the replacement spawn and kilo_restarted only after it', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    let releaseSpawn!: () => void;
    let spawnCalls = 0;
    const gate = new Promise<void>(resolve => {
      releaseSpawn = resolve;
    });
    const { runtime, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      spawnKilo: async input => {
        spawnCalls += 1;
        if (spawnCalls >= 2) await gate;
        return spawner.spawn(input);
      },
    });
    await runtime.ensure();

    spawner.processes[0]!.exit();
    await waitFor(() => nativeDiagnostics.some(entry => entry.fields.phase === 'kilo_restarting'));
    // The replacement has not spawned yet; no completed restart may be reported.
    expect(nativeDiagnostics.some(entry => entry.fields.phase === 'kilo_restarted')).toBe(false);

    releaseSpawn();
    await waitFor(() => nativeDiagnostics.some(entry => entry.fields.phase === 'kilo_restarted'));
    expect(nativeDiagnostics).toEqual([
      {
        event: 'wrapper.lifecycle',
        fields: { phase: 'kilo_restarting', kiloRestartReason: 'exit' },
      },
      {
        event: 'wrapper.lifecycle',
        fields: { phase: 'kilo_restarted', kiloRestartReason: 'exit' },
      },
    ]);
    await runtime.shutdown();
  });

  it('emits kilo_restart_failed and not kilo_restarted when the replacement spawn rejects', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    let spawnCalls = 0;
    const { runtime, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      spawnKilo: async input => {
        spawnCalls += 1;
        if (spawnCalls >= 2) throw new Error('spawn boom');
        return spawner.spawn(input);
      },
    });
    await runtime.ensure();

    spawner.processes[0]!.exit();
    await waitFor(() =>
      nativeDiagnostics.some(entry => entry.fields.phase === 'kilo_restart_failed')
    );
    expect(nativeDiagnostics.some(entry => entry.fields.phase === 'kilo_restarted')).toBe(false);
    await runtime.shutdown();
  });

  it('does not emit a restart outcome when shutdown interrupts replacement preparation', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const gate = Promise.withResolvers<void>();
    let preparations = 0;
    const { runtime, nativeDiagnostics, logs } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      prepareFilesystem: async () => {
        preparations += 1;
        if (preparations === 2) await gate.promise;
      },
    });
    await runtime.ensure();

    spawner.processes[0]!.exit();
    await waitFor(() => preparations === 2);
    await runtime.shutdown();
    gate.resolve();
    await waitFor(() => logs.some(message => message.includes('kilo restart failed')));

    expect(runtime.phase()).toBe('stopped');
    expect(spawner.spawnCount()).toBe(1);
    expect(nativeDiagnostics).toEqual([
      {
        event: 'wrapper.lifecycle',
        fields: { phase: 'kilo_restarting', kiloRestartReason: 'exit' },
      },
    ]);
  });

  it('runs onRestart only after the runtime reports it is no longer restarting', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, restarts, restartingAtOnRestart } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
    });
    await runtime.ensure();

    spawner.processes[0]!.exit();
    await waitFor(() => restarts.length === 1);
    expect(restartingAtOnRestart).toEqual([false]);
    expect(runtime.isRestarting()).toBe(false);
    await runtime.shutdown();
  });

  it('swallows a throwing onRestart handler without stranding the runtime', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      onRestart: () => {
        throw new Error('handler boom');
      },
    });
    await runtime.ensure();

    spawner.processes[0]!.exit();
    await waitFor(() => restarts.length === 1);
    expect(runtime.isRestarting()).toBe(false);
    expect(runtime.isUnavailable()).toBe(false);
    await runtime.ensure();
    await runtime.shutdown();
  });

  it('cleans up a failed start so the next ensure spawns a fresh Kilo', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory({ failOpens: 1 });
    const probe = createProbe(false);
    const { runtime } = createRuntime({ spawner, feed, probe, scheduler });

    let failure: unknown;
    try {
      await runtime.ensure();
    } catch (error) {
      failure = error;
    }
    expect(failure instanceof Error ? failure.message : String(failure)).toContain(
      'feed failed to open'
    );
    expect(spawner.processes[0]!.stopped).toBe(1);

    const client = await runtime.ensure();
    expect(spawner.spawnCount()).toBe(2);
    expect(client).toBeDefined();
  });

  it('restarts at once when 30 s of silence gets no health answer', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, restarts, logs } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => spawner.spawnCount() === 2);

    expect(probe.calls.count).toBe(1);
    expect(restarts).toEqual([{ reason: 'hang' }]);
    expect(
      logs.some(message => message.includes('kilo restarting') && message.includes('reason=hang'))
    ).toBe(true);
    expect(
      logs.some(message => message.includes('kilo restarted') && message.includes('reason=hang'))
    ).toBe(true);
  });

  it('keeps the suspect state during silence until the next event', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const { runtime, restarts } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    // Hold the next health probe so the recovery loop does not replace the
    // stream before the assertion; suspicion clears on a delivered event.
    probe.set(() => new Promise(() => {}));
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => runtime.isSuspected());

    expect(spawner.spawnCount()).toBe(1);
    expect(restarts).toEqual([]);

    const event: KiloFeedEvent = { type: 'message.updated', properties: {}, nativeRuntimeId: 'r' };
    feed.feeds[0]!.callbacks.onEvent(event);
    expect(runtime.isSuspected()).toBe(false);
    await runtime.shutdown();
  });

  it('reports v2 established feed loss synchronously before reconnecting, but not retirement', async () => {
    const feed = createFeedFactory();
    const gaps: string[] = [];
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      scheduler: createScheduler(),
      feed,
      probe: createProbe(true),
      onFeedInterrupted: id => gaps.push(id),
    });
    const client = await runtime.ensure();
    client.drainSession = async () => true;
    const first = feed.feeds[0]!;
    first.callbacks.onFailure();
    expect(gaps).toEqual([first.nativeRuntimeId]);
    await waitFor(() => feed.feeds.length === 2);
    await runtime.shutdown();
    expect(gaps).toEqual([first.nativeRuntimeId]);
  });

  it('does not report an opening failure as established feed history loss', async () => {
    const gaps: string[] = [];
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      scheduler: createScheduler(),
      feed: createFeedFactory({ failOpens: 1 }),
      probe: createProbe(true),
      onFeedInterrupted: id => gaps.push(id),
    });
    expect(await runtime.ensure().catch(error => error)).toBeInstanceOf(Error);
    expect(gaps).toEqual([]);
    await runtime.shutdown();
  });

  it.each([0, 1])(
    'restarts a crashed Kilo for its exit after %i earlier successful reconnects',
    async earlierReconnects => {
      const spawner = createSpawner();
      const feed = createFeedFactory();
      const scheduler = createScheduler();
      const { runtime, logs } = createRuntime({
        spawner,
        feed,
        probe: createProbe(true),
        scheduler,
        timers: timers({ sseSilenceMs: 60_000, healthRequestMs: 1_000 }),
      });
      const limit = CONTROL_PLANE_TIMERS.wrapper.sseReconnectLimit;
      const client = await runtime.ensure();
      client.drainSession = async () => true;
      if (earlierReconnects > 0) {
        feed.feeds[0]!.callbacks.onFailure();
        await waitFor(() => feed.feeds.length === 2);
        feed.feeds[1]!.callbacks.onEvent({
          type: 'server.heartbeat',
          properties: {},
          nativeRuntimeId: 'r',
        });
        await Bun.sleep(1);
        scheduler.advance(10_000);
      }
      feed.failOpens(limit - earlierReconnects);
      feed.feeds.at(-1)!.callbacks.onFailure();
      // The listener died first; the spawned process reports its exit a little later.
      await waitFor(() => feed.feeds.length >= 1 + limit);
      await Bun.sleep(20);
      spawner.processes[0]!.exit();
      await waitFor(() => logs.some(line => line.includes('kilo restarting')));
      expect(logs.find(line => line.includes('kilo restarting'))).toContain('reason=exit');
      await runtime.shutdown();
    }
  );

  it('restarts a live Kilo as hung when its refused reopens spend the budget', async () => {
    const spawner = createSpawner();
    const feed = createFeedFactory();
    const { runtime, logs } = createRuntime({
      spawner,
      feed,
      probe: createProbe(true),
      scheduler: createScheduler(),
      timers: timers({ sseSilenceMs: 60_000, healthRequestMs: 50 }),
    });
    await runtime.ensure();
    feed.failOpens(CONTROL_PLANE_TIMERS.wrapper.sseReconnectLimit);
    feed.feeds[0]!.callbacks.onFailure();
    await waitFor(() => logs.some(line => line.includes('kilo restarting')));
    expect(logs.find(line => line.includes('kilo restarting'))).toContain(
      '"trigger":"sse_reconnect_budget"'
    );
    await runtime.shutdown();
  });

  it('reconnects the stream and counts it when the health probe answers', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const gaps: string[] = [];
    const { runtime, restarts } = createRuntime({
      onFeedInterrupted: id => gaps.push(id),
      spawner,
      feed,
      probe,
      scheduler,
      timers: timers({
        sseSilenceMs: 100,
        healthRequestMs: 1_000,
        sseReconnectLimit: 6,
        sseReconnectWindowMs: 120_000,
        kiloRestartLimit: 3,
        kiloRestartWindowMs: 60_000,
      }),
    });

    await runtime.ensure();
    expect(feed.feeds.length).toBe(1);

    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => feed.feeds.length === 2);

    // The stalled feed was closed without restarting Kilo, and a fresh stream
    // was attached for the same live process.
    expect(feed.feeds[0]!.closed).toBe(1);
    expect(spawner.spawnCount()).toBe(1);
    expect(restarts).toEqual([]);
    // V1 retains main's reconnect behavior without drain-completion notifications.
    expect(gaps).toEqual([]);
    await runtime.shutdown();
  });

  it('restarts Kilo after sseReconnectLimit reconnects inside the window', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    // Production-shaped ratio: the window is four silence thresholds, so a
    // connect frame that ended the episode would cap reconnects at four per
    // window and the limit would never be reached.
    const activeTimers = timers({
      sseSilenceMs: 6_000,
      healthRequestMs: 1_000,
      sseReconnectLimit: 6,
      sseReconnectWindowMs: 24_000,
      kiloRestartLimit: 3,
      kiloRestartWindowMs: 600_000,
    });
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      timers: activeTimers,
    });

    await runtime.ensure();
    // Drive the watchdog one tick at a time. The connect frame does not clear
    // the episode, so every stream that stays silent past its proof window is
    // replaced until the reconnect budget is spent.
    let ticks = 0;
    while (restarts.length === 0 && ticks < 60) {
      scheduleTick(scheduler, activeTimers);
      ticks += 1;
      await Bun.sleep(1);
    }

    expect(restarts).toEqual([{ reason: 'hang' }]);
    expect(spawner.spawnCount()).toBe(2);
    // Six reconnects happened before the restart, not one "recovered" connect.
    expect(feed.feeds.length).toBeGreaterThanOrEqual(7);
    await runtime.shutdown();
  });

  describe('with production timings', () => {
    const PRODUCTION_SILENCE = timers({
      sseSilenceMs: 30_000,
      healthRequestMs: 5_000,
      sseReconnectLimit: 6,
      sseReconnectWindowMs: 120_000,
      kiloRestartLimit: 3,
      kiloRestartWindowMs: 600_000,
    });
    const TICK_MS = 5_000;

    async function tick(scheduler: FakeScheduler, count: number): Promise<void> {
      for (let index = 0; index < count; index += 1) {
        scheduleTick(scheduler, PRODUCTION_SILENCE);
        await Bun.sleep(2);
      }
    }

    async function silentStreamReconnectedOnce() {
      const spawner = createSpawner();
      const scheduler = createScheduler();
      const feed = createFeedFactory();
      const probe = createProbe(true);
      const created = createRuntime({
        spawner,
        feed,
        probe,
        scheduler,
        timers: PRODUCTION_SILENCE,
      });
      await created.runtime.ensure();
      scheduleSilence(scheduler, PRODUCTION_SILENCE);
      await waitFor(() => feed.feeds.length === 2);
      return { ...created, spawner, scheduler, feed, probe };
    }

    it('lets a reconnected stream deliver its heartbeat before replacing it', async () => {
      const { runtime, restarts, spawner, scheduler, feed, probe } =
        await silentStreamReconnectedOnce();

      // Kilo's first heartbeat arrives 10 s after connect, so the stream must
      // survive two 5 s checks with nothing delivered.
      await tick(scheduler, 2);
      expect(feed.feeds.length).toBe(2);
      expect(feed.feeds[1]!.closed).toBe(0);

      const heartbeat: KiloFeedEvent = {
        type: 'server.heartbeat',
        properties: {},
        nativeRuntimeId: 'r',
      };
      feed.feeds[1]!.callbacks.onEvent(heartbeat);
      expect(runtime.isSuspected()).toBe(false);

      await tick(scheduler, 4);
      expect(feed.feeds.length).toBe(2);
      expect(spawner.spawnCount()).toBe(1);
      expect(restarts).toEqual([]);
      expect(probe.calls.count).toBe(1);
      await runtime.shutdown();
    });

    it('replaces a reconnected stream that stays silent after its proof window', async () => {
      const { runtime, restarts, spawner, scheduler, feed } = await silentStreamReconnectedOnce();

      await tick(scheduler, 2);
      expect(feed.feeds.length).toBe(2);

      await tick(scheduler, 1);
      await waitFor(() => feed.feeds.length === 3);
      expect(feed.feeds[1]!.closed).toBe(1);
      expect(spawner.spawnCount()).toBe(1);
      expect(restarts).toEqual([]);
      await runtime.shutdown();
    });

    it('spends the six reconnects inside the two-minute window before restarting', async () => {
      const { runtime, restarts, spawner, scheduler, feed } = await silentStreamReconnectedOnce();

      let elapsed = 0;
      while (restarts.length === 0 && elapsed < 120_000) {
        await tick(scheduler, 1);
        elapsed += TICK_MS;
      }

      expect(restarts).toEqual([{ reason: 'hang' }]);
      expect(elapsed).toBeLessThan(120_000);
      expect(feed.feeds.length).toBeGreaterThanOrEqual(7);
      await waitFor(() => spawner.spawnCount() === 2);
      await runtime.shutdown();
    });
  });

  it('clears the reconnect budget for a new Kilo after a budget restart', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const activeTimers = timers({
      sseSilenceMs: 6_000,
      healthRequestMs: 1_000,
      sseReconnectLimit: 6,
      sseReconnectWindowMs: 24_000,
      kiloRestartLimit: 3,
      kiloRestartWindowMs: 600_000,
    });
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      timers: activeTimers,
    });

    await runtime.ensure();
    let ticks = 0;
    while (restarts.length === 0 && ticks < 60) {
      scheduleTick(scheduler, activeTimers);
      ticks += 1;
      await Bun.sleep(1);
    }
    expect(restarts).toEqual([{ reason: 'hang' }]);
    await waitFor(() => spawner.spawnCount() === 2);
    await Bun.sleep(10);

    // An ordinary drop on the fresh Kilo must reconnect, not restart again.
    const feedsAfterRestart = feed.feeds.length;
    feed.feeds[feedsAfterRestart - 1]!.callbacks.onFailure();
    await waitFor(() => feed.feeds.length === feedsAfterRestart + 1);
    expect(spawner.spawnCount()).toBe(2);
    expect(restarts).toEqual([{ reason: 'hang' }]);
    await runtime.shutdown();
  });

  it('completes an attempt and reconnects when the stream ends', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const { runtime, restarts } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    feed.feeds[0]!.callbacks.onFailure();
    await waitFor(() => feed.feeds.length === 2);

    // The stream end completed a recovery attempt and reconnected the same
    // live process; it did not restart Kilo.
    expect(feed.feeds[0]!.closed).toBe(1);
    expect(spawner.spawnCount()).toBe(1);
    expect(restarts).toEqual([]);
    await runtime.shutdown();
  });

  it('does not restart Kilo immediately for a stream drop while it is healthy', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const { runtime, restarts } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    feed.feeds[0]!.callbacks.onFailure();
    await Bun.sleep(5);
    expect(spawner.spawnCount()).toBe(1);
    expect(restarts).toEqual([]);
    await runtime.shutdown();
  });

  it('prunes reconnect attempts outside sseReconnectWindowMs', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      timers: timers({
        sseSilenceMs: 100,
        healthRequestMs: 1_000,
        sseReconnectLimit: 2,
        sseReconnectWindowMs: 100,
        kiloRestartLimit: 3,
        kiloRestartWindowMs: 60_000,
      }),
    });

    await runtime.ensure();
    feed.feeds[0]!.callbacks.onFailure();
    await waitFor(() => feed.feeds.length === 2);
    await Bun.sleep(5);

    scheduler.advance(200);
    feed.feeds[1]!.callbacks.onFailure();
    await waitFor(() => feed.feeds.length === 3);
    await Bun.sleep(5);

    scheduler.advance(200);
    feed.feeds[2]!.callbacks.onFailure();
    await waitFor(() => feed.feeds.length === 4);

    // Each attempt aged out of the window before the next, so the limit never
    // accumulated and Kilo was never restarted.
    expect(restarts).toEqual([]);
    expect(spawner.spawnCount()).toBe(1);
    await runtime.shutdown();
  });

  it('allows three restarts in the window and then reports the runtime unavailable', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, unavailable, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
    });

    await runtime.ensure();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      scheduleSilence(scheduler, TEST_TIMERS);
      await waitFor(() => spawner.spawnCount() === attempt + 2);
    }
    expect(runtime.isUnavailable()).toBe(false);

    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => runtime.isUnavailable());
    expect(unavailable()).toBe(1);
    expect(spawner.spawnCount()).toBe(4);
    expect(runtime.isSuspected()).toBe(true);
    expect(nativeDiagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: { phase: 'kilo_unavailable' },
    });
  });

  it('installs refreshed credentials by restarting without spending the crash budget', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, restarts, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      isIdle: () => true,
    });

    await runtime.ensure();
    await runtime.installCredentials({ HOME: '/new' });
    expect(spawner.spawnCount()).toBe(1);
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
    await waitFor(() => spawner.spawnCount() === 2);
    expect(runtime.env.HOME).toBe('/new');
    expect(restarts).toEqual([{ reason: 'credentials' }]);
    // A credential refresh is not a fault and is not projected.
    expect(
      nativeDiagnostics.filter(
        entry => typeof entry.fields.phase === 'string' && entry.fields.phase.startsWith('kilo_')
      )
    ).toHaveLength(0);

    // The credential restart must not consume the 3-in-10 crash budget.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      scheduleSilence(scheduler, TEST_TIMERS);
      await waitFor(() => spawner.spawnCount() === attempt + 3);
    }
    expect(runtime.isUnavailable()).toBe(false);
  });

  it('defers the credential restart while a turn is busy but records the new env', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    let idle = false;
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      isIdle: () => idle,
    });

    await runtime.ensure();
    await runtime.installCredentials({ HOME: '/new' });
    expect(spawner.spawnCount()).toBe(1);
    expect(runtime.env.HOME).toBe('/new');
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);
    expect(restarts).toEqual([]);

    idle = true;
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
    await waitFor(() => spawner.spawnCount() === 2);
    expect(restarts).toEqual([{ reason: 'credentials' }]);
  });

  it('does not restart when the idle probe fails or hangs', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      isIdle: () => Promise.reject(new Error('probe failed')),
    });

    await runtime.ensure();
    await runtime.installCredentials({ HOME: '/new' });
    expect(spawner.spawnCount()).toBe(1);
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);
    expect(restarts).toEqual([]);
  });

  it('probes once per silence episode and reconnects without re-probing', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const { runtime } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => feed.feeds.length === 2);
    expect(probe.calls.count).toBe(1);

    // The connect frame did not end the episode, so the next silence reconnects
    // without another health probe.
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => feed.feeds.length === 3);
    await Bun.sleep(5);
    expect(probe.calls.count).toBe(1);

    // A real event ends the episode, so the next silence probes again.
    const event: KiloFeedEvent = { type: 'message.updated', properties: {}, nativeRuntimeId: 'r' };
    feed.feeds[2]!.callbacks.onEvent(event);
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => probe.calls.count === 2);
    await runtime.shutdown();
  });

  it('aborts a hung Kilo startup at the start deadline', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const hang: KiloProcessSpawner = input =>
      new Promise((_resolve, reject) => {
        if (input.signal?.aborted) {
          reject(new Error('Kilo server startup aborted'));
          return;
        }
        input.signal?.addEventListener(
          'abort',
          () => reject(new Error('Kilo server startup aborted')),
          { once: true }
        );
      });
    const { runtime } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      spawnKilo: hang,
      timers: timers({
        sseSilenceMs: 100,
        healthRequestMs: 1_000,
        kiloRestartLimit: 3,
        kiloRestartWindowMs: 60_000,
        kiloRuntimeStartMs: 30,
      }),
    });

    let failure: unknown;
    try {
      await runtime.ensure();
    } catch (error) {
      failure = error;
    }
    expect(failure instanceof Error ? failure.message : String(failure)).toContain(
      'startup aborted'
    );
  });

  it('clears the dead client on stop so ensure re-spawns after a failed restart', async () => {
    let calls = 0;
    const processes: Array<{ pid: number; stopped: number; exit: () => void }> = [];
    let nextPid = 5_000;
    const spawner: KiloProcessSpawner = async () => {
      calls += 1;
      if (calls === 2) throw new Error('spawn failed');
      const pid = nextPid++;
      const deferred = Promise.withResolvers<void>();
      const record = { pid, stopped: 0, exit: () => deferred.resolve() };
      processes.push(record);
      return {
        pid,
        url: `http://127.0.0.1:${pid}`,
        authorization: 'Basic test',
        exited: deferred.promise,
        stop: async () => {
          record.stopped += 1;
          return true;
        },
      };
    };
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const scheduler = createScheduler();
    const { runtime } = createRuntime({
      spawner: { spawn: spawner, processes, spawnCount: () => calls },
      feed,
      probe,
      scheduler,
    });

    await runtime.ensure();
    processes[0]!.exit();
    await waitFor(() => calls === 2);
    await Bun.sleep(5);
    await runtime.ensure();
    expect(calls).toBe(3);
  });

  it('keeps restarting toward the budget after a failed restart leaves no client', async () => {
    let calls = 0;
    const processes: FakeProcessRecord[] = [];
    let nextPid = 7_000;
    const spawner: KiloProcessSpawner = async () => {
      calls += 1;
      if (calls >= 2) throw new Error('spawn failed');
      const pid = nextPid++;
      const deferred = Promise.withResolvers<void>();
      const record: FakeProcessRecord = { pid, stopped: 0, exit: () => deferred.resolve() };
      processes.push(record);
      return {
        pid,
        url: `http://127.0.0.1:${pid}`,
        authorization: 'Basic test',
        exited: deferred.promise,
        stop: async () => {
          record.stopped += 1;
          return true;
        },
      };
    };
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const scheduler = createScheduler();
    const { runtime, unavailable } = createRuntime({
      spawner: { spawn: spawner, processes, spawnCount: () => calls },
      feed,
      probe,
      scheduler,
    });

    await runtime.ensure();
    expect(calls).toBe(1);
    // The restart fails, so `stopProcess` has cleared the client and the failed
    // start leaves no exit hook; only the watchdog can restart it.
    processes[0]!.exit();
    await waitFor(() => calls === 2);
    await waitFor(() => !runtime.isRestarting());

    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => calls === 3);
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => calls === 4);
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => runtime.isUnavailable());
    expect(unavailable()).toBe(1);
  });

  it('creates the Kilo home, auth file, runtime dir and worktree before spawn', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilo-fs-'));
    try {
      const dataHome = path.join(root, 'data');
      const runtimeDir = path.join(root, 'run');
      const worktree = path.join(root, 'worktree');
      const spawner = createSpawner();
      const scheduler = createScheduler();
      const feed = createFeedFactory();
      const probe = createProbe(true);
      const { runtime } = createRuntime({
        spawner,
        feed,
        probe,
        scheduler,
        directory: worktree,
        env: {
          XDG_DATA_HOME: dataHome,
          XDG_RUNTIME_DIR: runtimeDir,
          KILO_AUTH_CONTENT: '{"token":"x"}',
        },
        prepareFilesystem: prepareKiloFilesystem,
      });

      await runtime.ensure();

      const authDirectory = path.join(dataHome, 'kilo');
      expect(await fsp.readFile(path.join(authDirectory, 'auth.json'), 'utf8')).toBe(
        '{"token":"x"}'
      );
      expect((await fsp.stat(authDirectory)).mode & 0o777).toBe(0o700);
      expect((await fsp.stat(path.join(authDirectory, 'auth.json'))).mode & 0o777).toBe(0o600);
      expect((await fsp.stat(runtimeDir)).mode & 0o777).toBe(0o700);
      await fsp.access(worktree);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe('Kilo observation recovery', () => {
  async function fixture(healthRequestMs = CONTROL_PLANE_TIMERS.wrapper.healthRequestMs) {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const frames: ControlPlaneWrapperFrame[] = [];
    const submissions: string[] = [];
    const aborts: string[] = [];
    const snapshots = { fail: false, reads: 0 };
    const created = createRuntime({
      spawner,
      scheduler,
      feed,
      probe,
      timers: timers({ healthRequestMs }),
      onEvent: event => turns.observeKiloEvent(event),
      onRestart: info => turns.onRuntimeRestart({ ...info, key: info.directory }),
      readSnapshot: async () => {
        snapshots.reads++;
        if (snapshots.fail) throw new Error('Synthetic snapshot failure');
        return [];
      },
    });
    const turns = createTurnManager({
      timers: CONTROL_PLANE_TIMERS,
      now: () => scheduler.scheduler.now(),
      runtimes: { get: () => created.runtime },
      emit: frame => frames.push(frame),
      materializeAttachments: async message => ({ ...message, prompt: 'Synthetic prompt' }),
    });
    const client = await created.runtime.ensure();
    client.submit = async input => {
      submissions.push(input.messageId ?? '');
    };
    client.drainSession = async input => {
      event('session.drained', { sessionID: input.sessionId, token: input.token });
      return true;
    };
    client.interrupt = async input => {
      aborts.push(input.sessionId);
      return true;
    };
    turns.registerRoute({
      sessionId: 'workspace_observation',
      kiloSessionId: 'ses_observation',
      directory: created.runtime.directory,
      attemptId: 'attempt',
    });
    turns.submit('workspace_observation', {
      messageId: 'message',
      turn: { type: 'prompt', prompt: 'Synthetic prompt' },
      agent: { mode: 'code', model: 'test/model' },
    });
    await waitFor(() => submissions.length === 1);
    function event(type: string, properties: Record<string, unknown>) {
      const current = feed.feeds.at(-1)!;
      current.callbacks.onEvent({
        type,
        properties,
        nativeRuntimeId: current.nativeRuntimeId,
        directory: created.runtime.directory,
      });
    }
    event('session.turn.open', { sessionID: 'ses_observation' });
    event('message.updated', {
      info: { id: 'assistant', sessionID: 'ses_observation', role: 'assistant' },
    });
    let text = '';
    function progress() {
      text += 'output';
      event('message.part.updated', {
        part: {
          id: 'part',
          sessionID: 'ses_observation',
          messageID: 'assistant',
          type: 'text',
          text,
        },
      });
    }
    progress();
    snapshots.fail = true;
    await created.runtime.refreshActivity();
    return {
      ...created,
      spawner,
      scheduler,
      feed,
      probe,
      snapshots,
      submissions,
      aborts,
      event,
      progress,
      outcomes: () => frames.filter(frame => frame.type === 'session.outcome'),
      async tick(ms = 5_000, progressing = true) {
        scheduler.advance(ms);
        if (progressing) progress();
        else event('server.heartbeat', {});
        scheduler.fire();
        await Bun.sleep(1);
      },
      async dispose() {
        turns.shutdown();
        await created.runtime.shutdown();
      },
    };
  }

  it('preserves accepted work through transient observation failure and completes after recovery', async () => {
    const h = await fixture();
    try {
      await h.tick(120_000);
      expect(h.spawner.processes[0].stopped).toBe(0);
      expect(h.spawner.spawnCount()).toBe(1);
      expect(h.restarts).toEqual([]);
      expect(h.outcomes()).toEqual([]);
      expect(h.probe.calls.count).toBe(1);
      const reads = h.snapshots.reads;
      for (let index = 0; index < 6; index++) await h.tick();
      expect(h.snapshots.reads).toBeGreaterThan(reads);
      h.snapshots.fail = false;
      await h.runtime.refreshActivity();
      expect(h.runtime.isSuspected()).toBe(false);
      await h.tick(120_000);
      h.event('session.status', { sessionID: 'ses_observation', status: { type: 'idle' } });
      h.event('session.turn.close', { sessionID: 'ses_observation', reason: 'completed' });
      await Bun.sleep(1);
      expect(h.spawner.processes[0].stopped).toBe(0);
      expect(h.aborts).toEqual([]);
      expect(h.submissions).toEqual(['message']);
      expect(h.outcomes()).toEqual([
        {
          type: 'session.outcome',
          sessionId: 'workspace_observation',
          status: 'completed',
          lastMessageId: 'message',
        },
      ]);
    } finally {
      await h.dispose();
    }
  });

  it('bounds permanent observation failure at four minutes despite healthy progress', async () => {
    const h = await fixture();
    try {
      await h.tick(120_000);
      for (let index = 0; index < 23; index++) await h.tick();
      expect(h.spawner.processes[0].stopped).toBe(0);
      expect(h.outcomes()).toEqual([]);
      await h.tick();
      await waitFor(() => h.outcomes().length === 1);
      expect(h.spawner.processes[0].stopped).toBe(1);
      expect(h.spawner.spawnCount()).toBe(2);
      expect(h.restarts).toEqual([{ reason: 'hang' }]);
      expect(h.outcomes()[0]).toMatchObject({ status: 'failed', reason: 'agent_restarted' });
      expect(h.submissions).toEqual(['message']);
      expect(h.aborts).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it.each(['reasoning', 'tool_output', 'tool_state'] as const)(
    'permits bounded recovery on meaningful %s progress',
    async kind => {
      const h = await fixture();
      try {
        if (kind === 'tool_state') {
          h.event('message.part.updated', {
            part: {
              id: 'tool',
              sessionID: 'ses_observation',
              messageID: 'assistant',
              type: 'tool',
              callID: 'call',
              tool: 'bash',
              state: { status: 'pending' },
            },
          });
        }
        h.scheduler.advance(120_000);
        h.event('message.part.updated', {
          part: {
            id: kind === 'reasoning' ? 'reasoning' : 'tool',
            sessionID: 'ses_observation',
            messageID: 'assistant',
            type: kind === 'reasoning' ? 'reasoning' : 'tool',
            ...(kind === 'reasoning'
              ? { text: 'Synthetic reasoning' }
              : {
                  callID: 'call',
                  tool: 'bash',
                  state: { status: 'running', output: kind === 'tool_output' ? 'output' : '' },
                }),
          },
        });
        h.scheduler.fire();
        await Bun.sleep(1);
        expect(h.probe.calls.count).toBe(1);
        expect(h.spawner.processes[0].stopped).toBe(0);
        expect(h.outcomes()).toEqual([]);
      } finally {
        await h.dispose();
      }
    }
  );

  it.each(['heartbeat', 'repeated_part', 'metadata', 'busy', 'retry', 'user_input'] as const)(
    'does not extend observation recovery for %s without meaningful progress',
    async kind => {
      const h = await fixture();
      try {
        h.scheduler.advance(120_000);
        if (kind === 'repeated_part') {
          h.event('message.part.updated', {
            part: {
              id: 'part',
              sessionID: 'ses_observation',
              messageID: 'assistant',
              type: 'text',
              text: 'output',
            },
          });
        } else if (kind === 'metadata' || kind === 'user_input') {
          h.event('message.updated', {
            info: {
              id: kind === 'user_input' ? 'user' : 'assistant',
              sessionID: 'ses_observation',
              role: kind === 'user_input' ? 'user' : 'assistant',
            },
          });
        } else if (kind === 'busy' || kind === 'retry') {
          h.event('session.status', { sessionID: 'ses_observation', status: { type: kind } });
        } else {
          h.event('server.heartbeat', {});
        }
        h.scheduler.fire();
        await waitFor(() => h.outcomes().length === 1);
        expect(h.probe.calls.count).toBe(1);
        expect(h.spawner.processes[0].stopped).toBe(1);
        expect(h.spawner.spawnCount()).toBe(2);
        expect(h.outcomes()[0]).toMatchObject({ status: 'failed', reason: 'agent_restarted' });
      } finally {
        await h.dispose();
      }
    }
  );

  it('rechecks progress during the extension instead of letting heartbeats retain it', async () => {
    const h = await fixture();
    try {
      await h.tick(120_000);
      expect(h.outcomes()).toEqual([]);
      await h.tick(29_999, false);
      expect(h.outcomes()).toEqual([]);
      await h.tick(1, false);
      await waitFor(() => h.outcomes().length === 1);
      expect(h.spawner.processes[0].stopped).toBe(1);
      expect(h.outcomes()[0]).toMatchObject({ reason: 'agent_restarted' });
    } finally {
      await h.dispose();
    }
  });

  it.each([false, 'reject'] as const)(
    'retains genuine-hang handling when the observation health probe returns %s',
    async answer => {
      const h = await fixture();
      try {
        h.probe.set(
          answer === 'reject' ? () => Promise.reject(new Error('Synthetic probe failure')) : answer
        );
        await h.tick(120_000, answer !== false);
        await waitFor(() => h.outcomes().length === 1);
        expect(h.probe.calls.count).toBe(1);
        expect(h.spawner.processes[0].stopped).toBe(1);
        expect(h.spawner.spawnCount()).toBe(2);
        expect(h.outcomes()[0]).toMatchObject({ status: 'failed', reason: 'agent_unresponsive' });
        expect(h.logs.some(message => message.includes('"trigger":"health_probe_false"'))).toBe(
          true
        );
      } finally {
        await h.dispose();
      }
    }
  );

  it('rechecks runtime health during the extension even while progress events arrive', async () => {
    const h = await fixture();
    try {
      await h.tick(120_000);
      expect(h.outcomes()).toEqual([]);
      h.probe.set(false);
      await h.tick();
      await waitFor(() => h.outcomes().length === 1);
      expect(h.probe.calls.count).toBe(2);
      expect(h.spawner.processes[0].stopped).toBe(1);
      expect(h.outcomes()[0]).toMatchObject({ reason: 'agent_unresponsive' });
    } finally {
      await h.dispose();
    }
  });

  it('bounds a hung observation health probe and emits one genuine-hang outcome', async () => {
    const h = await fixture(20);
    try {
      h.probe.set(() => new Promise(() => undefined));
      await h.tick(120_000);
      await waitFor(() => h.outcomes().length === 1);
      expect(h.probe.calls.count).toBe(1);
      expect(h.spawner.processes[0].stopped).toBe(1);
      expect(h.spawner.spawnCount()).toBe(2);
      expect(h.outcomes()[0]).toMatchObject({ reason: 'agent_unresponsive' });
    } finally {
      await h.dispose();
    }
  });

  it('keeps observation probes single-flight and drops a late decision after snapshot recovery', async () => {
    const h = await fixture();
    const pending = Promise.withResolvers<boolean>();
    try {
      h.probe.set(() => pending.promise);
      await h.tick(120_000);
      for (let index = 0; index < 3; index++) await h.tick();
      expect(h.probe.calls.count).toBe(1);
      expect(h.spawner.processes[0].stopped).toBe(0);
      h.snapshots.fail = false;
      await h.runtime.refreshActivity();
      pending.resolve(false);
      await Bun.sleep(1);
      expect(h.spawner.spawnCount()).toBe(1);
      expect(h.outcomes()).toEqual([]);
    } finally {
      pending.resolve(false);
      await h.dispose();
    }
  });

  it('does not let an in-flight probe delay the four-minute observation bound', async () => {
    const h = await fixture();
    const pending = Promise.withResolvers<boolean>();
    try {
      await h.tick(120_000);
      h.probe.set(() => pending.promise);
      for (let index = 0; index < 23; index++) await h.tick();
      expect(h.spawner.processes[0].stopped).toBe(0);
      await h.tick();
      await waitFor(() => h.outcomes().length === 1);
      pending.resolve(false);
      await Bun.sleep(1);
      expect(h.spawner.processes[0].stopped).toBe(1);
      expect(h.spawner.spawnCount()).toBe(2);
      expect(h.outcomes()).toHaveLength(1);
      expect(h.outcomes()[0]).toMatchObject({ reason: 'agent_restarted' });
    } finally {
      pending.resolve(false);
      await h.dispose();
    }
  });

  it('fences queued observation decisions and old feed callbacks after process replacement', async () => {
    const h = await fixture();
    const pending = Promise.withResolvers<boolean>();
    try {
      h.probe.set(() => pending.promise);
      await h.tick(120_000);
      const oldFeed = h.feed.feeds[0];
      h.spawner.processes[0].exit();
      await waitFor(() => h.outcomes().length === 1);
      pending.resolve(false);
      oldFeed.callbacks.onFailure();
      oldFeed.callbacks.onEvent({
        type: 'server.heartbeat',
        properties: {},
        nativeRuntimeId: oldFeed.nativeRuntimeId,
      });
      await Bun.sleep(1);
      expect(h.spawner.spawnCount()).toBe(2);
      expect(h.spawner.processes[0].stopped).toBe(1);
      expect(h.spawner.processes[1].stopped).toBe(0);
      expect(h.outcomes()).toHaveLength(1);
      expect(h.restarts).toEqual([{ reason: 'exit' }]);
    } finally {
      pending.resolve(false);
      await h.dispose();
    }
  });
});

describe('Kilo hang restart under memory pressure', () => {
  const LIMIT = 11 * 1024 * 1024 * 1024;

  /** The workload parent sits at its cap and keeps hitting it, as during reclaim. */
  function reclaimingAtCap() {
    let maxEvents = 0;
    return () => ({ currentBytes: LIMIT - 4096, limitBytes: LIMIT, maxEvents: (maxEvents += 1) });
  }

  function holdPhases(
    nativeDiagnostics: Array<{ event: string; fields: ControlDiagnosticFields }>
  ) {
    return nativeDiagnostics
      .map(record => record.fields)
      .filter(fields => String(fields.phase).startsWith('kilo_memory_hold'))
      .map(fields => [fields.phase, fields.memoryHoldOutcome]);
  }

  it('recovers after 90 seconds of memory pressure without restarting with production timers', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const memoryHolds: boolean[] = [];
    const { runtime, restarts, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      timers: CONTROL_PLANE_TIMERS,
      sampleMemory: reclaimingAtCap(),
      memoryHolds,
    });

    await runtime.ensure();
    scheduleSilence(scheduler, CONTROL_PLANE_TIMERS);
    await waitFor(() => memoryHolds.length === 1);
    scheduler.advance(90_000);
    scheduler.fire();
    await waitFor(() => probe.calls.count === 2);
    // Let the second decision settle; a check during an in-flight probe is skipped.
    await Bun.sleep(5);
    expect(restarts).toEqual([]);
    expect(runtime.isSuspected()).toBe(true);

    probe.set(true);
    scheduleTick(scheduler, CONTROL_PLANE_TIMERS);
    await waitFor(() => feed.feeds.length === 2);
    feed.feeds[1]!.callbacks.onEvent({
      type: 'server.heartbeat',
      properties: {},
      nativeRuntimeId: 'r',
    });
    // The next check sees Kilo delivering events and observable, and ends the hold.
    scheduleTick(scheduler, CONTROL_PLANE_TIMERS);
    await waitFor(() => memoryHolds.length === 2);

    expect(spawner.spawnCount()).toBe(1);
    expect(restarts).toEqual([]);
    expect(memoryHolds).toEqual([true, false]);
    expect(holdPhases(nativeDiagnostics)).toEqual([
      ['kilo_memory_hold_started', undefined],
      ['kilo_memory_hold_ended', 'recovered'],
    ]);
    await runtime.shutdown();
  });

  it('restarts Kilo once the hold reaches kiloMemoryHoldMs', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const memoryHolds: boolean[] = [];
    const activeTimers = timers({ sseSilenceMs: 100, kiloMemoryHoldMs: 1_000 });
    const { runtime, restarts, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      timers: activeTimers,
      sampleMemory: reclaimingAtCap(),
      memoryHolds,
    });

    await runtime.ensure();
    scheduleSilence(scheduler, activeTimers);
    await waitFor(() => memoryHolds.length === 1);
    scheduler.advance(1_000);
    scheduler.fire();
    await waitFor(() => spawner.spawnCount() === 2);

    expect(restarts).toEqual([{ reason: 'hang', outcomeReason: 'sandbox_out_of_memory' }]);
    expect(memoryHolds).toEqual([true, false]);
    expect(holdPhases(nativeDiagnostics)).toEqual([
      ['kilo_memory_hold_started', undefined],
      ['kilo_memory_hold_ended', 'expired'],
    ]);
    await runtime.shutdown();
  });

  it('bounds sustained memory pressure to a two-minute hold with production timers', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const memoryHolds: boolean[] = [];
    const { runtime, restarts } = createRuntime({
      spawner,
      feed: createFeedFactory(),
      probe: createProbe(false),
      scheduler,
      timers: CONTROL_PLANE_TIMERS,
      sampleMemory: reclaimingAtCap(),
      memoryHolds,
    });
    try {
      await runtime.ensure();
      scheduleSilence(scheduler, CONTROL_PLANE_TIMERS);
      await waitFor(() => memoryHolds.length === 1);
      scheduler.advance(119_999);
      scheduler.fire();
      await Bun.sleep(1);
      expect(spawner.spawnCount()).toBe(1);
      scheduler.advance(1);
      scheduler.fire();
      await waitFor(() => spawner.spawnCount() === 2);
      expect(restarts).toEqual([{ reason: 'hang', outcomeReason: 'sandbox_out_of_memory' }]);
      expect(memoryHolds).toEqual([true, false]);
    } finally {
      await runtime.shutdown();
    }
  });

  it('holds failed activity observation once, then restarts at kiloMemoryHoldMs', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const memoryHolds: boolean[] = [];
    const activeTimers = timers({
      sseSilenceMs: 100,
      sseReconnectWindowMs: 1_000,
      kiloMemoryHoldMs: 3_000,
    });
    const snapshots = { fail: false };
    const { runtime, restarts, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe: createProbe(true),
      scheduler,
      timers: activeTimers,
      sampleMemory: reclaimingAtCap(),
      memoryHolds,
      readSnapshot: async () => {
        if (snapshots.fail) throw new Error('Kilo activity request timed out');
        return [];
      },
    });
    /** The feed stays alive: Kilo heartbeats while its snapshot reads time out. */
    async function heartbeatAndAdvance(ms: number) {
      scheduler.advance(ms);
      feed.feeds.at(-1)!.callbacks.onEvent({
        type: 'server.heartbeat',
        properties: {},
        nativeRuntimeId: 'r',
      });
      scheduler.fire();
      await Bun.sleep(1);
    }

    await runtime.ensure();
    snapshots.fail = true;
    await heartbeatAndAdvance(SESSION_SNAPSHOT_INTERVAL_MS);
    await heartbeatAndAdvance(1_000);
    expect(memoryHolds).toEqual([true]);
    for (let elapsed = 0; elapsed < 2_500; elapsed += 500) await heartbeatAndAdvance(500);
    expect(restarts).toEqual([]);
    expect(memoryHolds).toEqual([true]);

    await heartbeatAndAdvance(500);
    await waitFor(() => spawner.spawnCount() === 2);
    expect(restarts).toEqual([{ reason: 'hang', outcomeReason: 'sandbox_out_of_memory' }]);
    expect(holdPhases(nativeDiagnostics)).toEqual([
      ['kilo_memory_hold_started', undefined],
      ['kilo_memory_hold_ended', 'expired'],
    ]);
    await runtime.shutdown();
  });

  it('ends an observation hold as recovered when a snapshot succeeds again', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const memoryHolds: boolean[] = [];
    const activeTimers = timers({
      sseSilenceMs: 100,
      sseReconnectWindowMs: 1_000,
      kiloMemoryHoldMs: 60_000,
    });
    const snapshots = { fail: false };
    const { runtime, restarts, nativeDiagnostics } = createRuntime({
      spawner,
      feed,
      probe: createProbe(true),
      scheduler,
      timers: activeTimers,
      sampleMemory: reclaimingAtCap(),
      memoryHolds,
      readSnapshot: async () => {
        if (snapshots.fail) throw new Error('Kilo activity request timed out');
        return [];
      },
    });
    async function heartbeatAndAdvance(ms: number) {
      scheduler.advance(ms);
      feed.feeds.at(-1)!.callbacks.onEvent({
        type: 'server.heartbeat',
        properties: {},
        nativeRuntimeId: 'r',
      });
      scheduler.fire();
      await Bun.sleep(1);
    }

    await runtime.ensure();
    snapshots.fail = true;
    await heartbeatAndAdvance(SESSION_SNAPSHOT_INTERVAL_MS);
    await heartbeatAndAdvance(1_000);
    expect(memoryHolds).toEqual([true]);

    snapshots.fail = false;
    await heartbeatAndAdvance(SESSION_SNAPSHOT_INTERVAL_MS);
    await heartbeatAndAdvance(500);

    expect(spawner.spawnCount()).toBe(1);
    expect(restarts).toEqual([]);
    expect(memoryHolds).toEqual([true, false]);
    expect(holdPhases(nativeDiagnostics)).toEqual([
      ['kilo_memory_hold_started', undefined],
      ['kilo_memory_hold_ended', 'recovered'],
    ]);
    await runtime.shutdown();
  });

  it('restarts at once when the cap is full of idle page cache', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const memoryHolds: boolean[] = [];
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      sampleMemory: () => ({ currentBytes: LIMIT, limitBytes: LIMIT, maxEvents: 7 }),
      memoryHolds,
    });

    await runtime.ensure();
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => spawner.spawnCount() === 2);

    expect(restarts).toEqual([{ reason: 'hang' }]);
    expect(memoryHolds).toEqual([]);
    await runtime.shutdown();
  });
});

describe('kilo-runtime hang-rule ownership', () => {
  it('does not import the legacy sandbox-control-runtime module', async () => {
    const source = await fsp.readFile(path.join(import.meta.dir, 'kilo-runtime.ts'), 'utf8');
    expect(source).not.toContain('sandbox-control-runtime');
  });
});

describe('kilo runtime phase mapping', () => {
  it('maps silence to suspected, not restarting or unavailable', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    // Hold the probe so the runtime stays in the silence episode while asserting.
    probe.set(() => new Promise(() => {}));
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => runtime.isSuspected());

    expect(runtime.isSuspected()).toBe(true);
    expect(runtime.isRestarting()).toBe(false);
    expect(runtime.isUnavailable()).toBe(false);
    await runtime.shutdown();
  });

  it('maps a restart to restarting while Kilo is replaced', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const duringRestart: Array<{ restarting: boolean; unavailable: boolean; suspected: boolean }> =
      [];
    let spawnCalls = 0;
    const baseSpawn = spawner.spawn;
    const runtimeRef: { current?: ReturnType<typeof createKiloRuntime> } = {};
    const { runtime, restarts } = createRuntime({
      spawner,
      feed,
      probe,
      scheduler,
      spawnKilo: input => {
        spawnCalls += 1;
        if (spawnCalls > 1) {
          duringRestart.push({
            restarting: runtimeRef.current!.isRestarting(),
            unavailable: runtimeRef.current!.isUnavailable(),
            suspected: runtimeRef.current!.isSuspected(),
          });
        }
        return baseSpawn(input);
      },
    });
    runtimeRef.current = runtime;

    await runtime.ensure();
    spawner.processes[0]!.exit();
    await waitFor(() => restarts.length === 1);

    expect(duringRestart).toEqual([{ restarting: true, unavailable: false, suspected: true }]);
    expect(runtime.isRestarting()).toBe(false);
    await runtime.shutdown();
  });

  it('maps spending the crash budget to unavailable', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime, unavailable } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      scheduleSilence(scheduler, TEST_TIMERS);
      await waitFor(() => spawner.spawnCount() === attempt + 2);
    }
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => runtime.isUnavailable());

    expect(runtime.isUnavailable()).toBe(true);
    expect(runtime.isSuspected()).toBe(true);
    expect(runtime.isRestarting()).toBe(false);
    expect(unavailable()).toBe(1);
    await runtime.shutdown();
  });

  it('maps a deliberate stop to stopped', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const { runtime } = createRuntime({ spawner, feed, probe, scheduler });

    await runtime.ensure();
    await runtime.shutdown();

    let failure: unknown;
    try {
      await runtime.ensure();
    } catch (error) {
      failure = error;
    }
    expect(failure instanceof Error ? failure.message : String(failure)).toContain('shutting down');
    expect(runtime.isSuspected()).toBe(false);
    expect(runtime.isRestarting()).toBe(false);
    expect(runtime.isUnavailable()).toBe(false);
    expect(spawner.spawnCount()).toBe(1);
  });
});

describe('createKiloRuntimes', () => {
  it('replaces an unavailable runtime on the next ensure so the budget is fresh', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-test-pids',
      scheduler: scheduler.scheduler,
      spawnKilo: spawner.spawn,
      openFeed: feed.openFeed,
      probeHealth: probe.probe,
      readProcessStartTime: () => undefined,
      log: () => undefined,
    });
    await runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    const first = runtimes.get('dir');
    expect(first).toBeDefined();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      spawner.processes[attempt]!.exit();
      await waitFor(() => spawner.spawnCount() === attempt + 2);
    }
    spawner.processes[3]!.exit();
    await waitFor(() => first!.isUnavailable());
    expect(runtimes.unavailable()).toBe(true);

    await runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    expect(runtimes.get('dir')).not.toBe(first);
    expect(runtimes.unavailable()).toBe(false);
  });

  it('passes ensure secretEnvKeys into the created runtime spawn input', async () => {
    const spawner = createSpawner();
    let spawnedSecretKeys: readonly string[] | undefined;
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(true);
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-test-pids',
      scheduler: scheduler.scheduler,
      spawnKilo: async input => {
        spawnedSecretKeys = input.secretEnvKeys;
        return spawner.spawn(input);
      },
      openFeed: feed.openFeed,
      probeHealth: probe.probe,
      readProcessStartTime: () => undefined,
      log: () => undefined,
    });
    await runtimes.ensure({
      key: 'dir',
      directory: '/tmp/dir',
      env: { DATABASE_URL: 'secret' },
      secretEnvKeys: ['DATABASE_URL'],
    });
    expect(spawnedSecretKeys).toEqual(['DATABASE_URL']);
    await runtimes.shutdown();
  });

  it('carries the runtime key into onRestart, onUnavailable and onMemoryHold', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const restarts: Array<{ directory: string; reason: string; key: string }> = [];
    const unavailable: Array<{ directory: string; key: string }> = [];
    const memoryHolds: Array<{ directory: string; held: boolean; key: string }> = [];
    let captured: KiloRuntimeOptions | undefined;
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-key-test-pids',
      scheduler: scheduler.scheduler,
      spawnKilo: spawner.spawn,
      openFeed: feed.openFeed,
      probeHealth: probe.probe,
      readProcessStartTime: () => undefined,
      log: () => undefined,
      onRestart: info => restarts.push(info),
      onUnavailable: (directory, key) => unavailable.push({ directory, key }),
      onMemoryHold: info => memoryHolds.push(info),
      createRuntime: options => {
        captured = options;
        return createKiloRuntime(options);
      },
    });
    await runtimes.ensure({ key: 'session-a', directory: '/tmp/dir', env: {} });
    expect(captured).toBeDefined();

    captured!.onRestart?.({ directory: '/tmp/dir', reason: 'hang' });
    captured!.onUnavailable?.('/tmp/dir');
    captured!.onMemoryHold?.({ directory: '/tmp/dir', held: true });
    expect(restarts).toEqual([{ directory: '/tmp/dir', reason: 'hang', key: 'session-a' }]);
    expect(unavailable).toEqual([{ directory: '/tmp/dir', key: 'session-a' }]);
    expect(memoryHolds).toEqual([{ directory: '/tmp/dir', held: true, key: 'session-a' }]);
    await runtimes.shutdown();
  });

  it('removes an unavailable runtime from the map before its shutdown completes', async () => {
    const shutdownStarted = Promise.withResolvers<void>();
    const releaseShutdown = Promise.withResolvers<void>();
    let unavailable = false;
    let firstEnsureCalls = 0;
    let created = 0;
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-retire-test-pids',
      createRuntime: () => {
        created += 1;
        const isFirst = created === 1;
        return {
          directory: '/tmp/dir',
          env: {},
          client: {},
          ensure: async () => {
            if (!isFirst) return {};
            firstEnsureCalls += 1;
            // The real runtime reports `stopped`, so `ensure` on the retired
            // instance throws; a concurrent ensure must never reach it.
            if (firstEnsureCalls > 1) throw new Error('Kilo runtime is shutting down');
            return {};
          },
          installCredentials: async () => undefined,
          applyPendingCredentials: async () => false,
          isSuspected: () => false,
          isRestarting: () => false,
          isUnavailable: () => (isFirst ? unavailable : false),
          shutdown: async () => {
            if (!isFirst) return;
            shutdownStarted.resolve();
            await releaseShutdown.promise;
          },
        } as unknown as KiloRuntime;
      },
    });

    await runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    const first = runtimes.get('dir');
    expect(first).toBeDefined();

    // Retire the unavailable runtime, holding its shutdown open.
    unavailable = true;
    const retire = runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    await shutdownStarted.promise;

    expect(runtimes.get('dir')).toBeUndefined();
    const concurrent = await runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    expect(concurrent).toBeDefined();
    expect(firstEnsureCalls).toBe(1);
    const replacement = runtimes.get('dir');
    expect(replacement).toBeDefined();

    releaseShutdown.resolve();
    await retire;
    // The retiring caller joins the replacement; a third runtime would orphan it.
    expect(runtimes.get('dir')).toBe(replacement);
    expect(created).toBe(2);
  });

  it('reports the port of each live Kilo server', async () => {
    const spawner = createSpawner();
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-server-ports-pids',
      scheduler: createScheduler().scheduler,
      spawnKilo: spawner.spawn,
      openFeed: createFeedFactory().openFeed,
      probeHealth: createProbe(false).probe,
      readProcessStartTime: () => undefined,
      log: () => undefined,
    });
    expect(runtimes.serverPorts()).toEqual([]);
    await runtimes.ensure({ key: 'a', directory: '/tmp/a', env: {} });
    await runtimes.ensure({ key: 'b', directory: '/tmp/b', env: {} });
    // The fake spawner serves each process on a port equal to its pid.
    const ports = spawner.processes.map(record => record.pid);
    expect(runtimes.serverPorts()).toEqual(ports);

    await runtimes.get('a')?.shutdown();
    expect(runtimes.serverPorts()).toEqual([ports[1]]);
    await runtimes.shutdown();
    expect(runtimes.serverPorts()).toEqual([]);
  });

  it('reads no port from a Kilo URL without one', () => {
    expect(kiloServerPort({ url: 'http://127.0.0.1:4096', authorization: 'x' })).toBe(4096);
    expect(kiloServerPort({ url: 'not a url', authorization: 'x' })).toBeUndefined();
    expect(kiloServerPort(undefined)).toBeUndefined();
  });

  it('summary counts a suspected runtime as suspected only', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-summary-pids',
      scheduler: scheduler.scheduler,
      spawnKilo: spawner.spawn,
      openFeed: feed.openFeed,
      probeHealth: probe.probe,
      readProcessStartTime: () => undefined,
      log: () => undefined,
    });
    await runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    expect(runtimes.summary()).toEqual({
      runtimeCount: 1,
      suspectedCount: 0,
      restartingCount: 0,
      unavailableCount: 0,
    });

    probe.set(() => new Promise(() => {}));
    scheduleSilence(scheduler, TEST_TIMERS);
    await waitFor(() => runtimes.get('dir')?.phase() === 'suspected');
    expect(runtimes.summary()).toEqual({
      runtimeCount: 1,
      suspectedCount: 1,
      restartingCount: 0,
      unavailableCount: 0,
    });
    await runtimes.shutdown();
  });

  it('summary counts a restarting runtime as restarting, not suspected', async () => {
    const spawner = createSpawner();
    const scheduler = createScheduler();
    const feed = createFeedFactory();
    const probe = createProbe(false);
    const duringRestart: Array<ReturnType<KiloRuntimes['summary']>> = [];
    const holder: { runtimes?: KiloRuntimes } = {};
    let spawnCalls = 0;
    const baseSpawn = spawner.spawn;
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-summary-restart-pids',
      scheduler: scheduler.scheduler,
      spawnKilo: input => {
        spawnCalls += 1;
        if (spawnCalls > 1 && holder.runtimes) duringRestart.push(holder.runtimes.summary());
        return baseSpawn(input);
      },
      openFeed: feed.openFeed,
      probeHealth: probe.probe,
      readProcessStartTime: () => undefined,
      log: () => undefined,
    });
    holder.runtimes = runtimes;
    await runtimes.ensure({ key: 'dir', directory: '/tmp/dir', env: {} });
    spawner.processes[0]!.exit();
    await waitFor(() => spawnCalls >= 2);
    expect(duringRestart).toEqual([
      { runtimeCount: 1, suspectedCount: 0, restartingCount: 1, unavailableCount: 0 },
    ]);
    await runtimes.shutdown();
  });

  it('reuses a warm runtime for the same MCP config and rejects drift', async () => {
    let created = 0;
    const runtimes = createKiloRuntimes({
      readSnapshot: async () => [],
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-mcp-test-pids',
      createRuntime: options => {
        created += 1;
        return {
          directory: options.directory,
          env: options.env,
          client: {},
          ensure: async () => ({}),
          installCredentials: async () => undefined,
          applyPendingCredentials: async () => false,
          isSuspected: () => false,
          isRestarting: () => false,
          isUnavailable: () => false,
          shutdown: async () => undefined,
        } as unknown as KiloRuntime;
      },
    });
    const config = (mcp: unknown, token = 'alias-a') => ({
      KILO_CONFIG_CONTENT: JSON.stringify({ auth: { token }, mcp }),
    });
    const input = (mcp: unknown, token?: string) => ({
      key: '/tmp/dir',
      directory: '/tmp/dir',
      env: config(mcp, token),
    });

    await runtimes.ensure(input({ a: 1 }));
    await runtimes.ensure(input({ a: 1 }));
    expect(created).toBe(1);

    // A credential rotation changes the Kilo alias, not the MCP set: reuse.
    await runtimes.ensure(input({ a: 1 }, 'alias-b'));
    expect(created).toBe(1);

    await runtimes.ensure(
      input({
        a: 1,
        'kilo-cloud-agent': { headers: { Authorization: 'Bearer workspace-grant-a' } },
      })
    );
    await runtimes.ensure(
      input({
        a: 1,
        'kilo-cloud-agent': { headers: { Authorization: 'Bearer workspace-grant-b' } },
      })
    );
    expect(created).toBe(1);
    let drift: unknown;
    try {
      await runtimes.ensure(
        input({
          a: 2,
          'kilo-cloud-agent': { headers: { Authorization: 'Bearer workspace-grant-b' } },
        })
      );
    } catch (error) {
      drift = error;
    }
    expect(drift).toBeInstanceOf(KiloWorktreeMcpMismatchError);
    // Drift must not silently recreate the runtime with the changed servers.
    expect(created).toBe(1);
  });

  it('reuses a warm runtime for the same authorization policy and rejects policy drift', async () => {
    let created = 0;
    const runtimes = createKiloRuntimes({
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-policy-test-pids',
      createRuntime: options => {
        created += 1;
        return {
          directory: options.directory,
          env: options.env,
          client: {},
          ensure: async () => ({}),
          installCredentials: async () => undefined,
          applyPendingCredentials: async () => false,
          isSuspected: () => false,
          isRestarting: () => false,
          isUnavailable: () => false,
          shutdown: async () => undefined,
        } as unknown as KiloRuntime;
      },
    });
    const config = (permission: unknown, reviewTarget?: string) => ({
      KILO_CONFIG_CONTENT: JSON.stringify({ permission }),
      ...(reviewTarget ? { KILO_GITHUB_REVIEW_TARGET: reviewTarget } : {}),
    });
    const input = (env: Record<string, string>) => ({
      key: '/tmp/policy-dir',
      directory: '/tmp/policy-dir',
      env,
    });

    await runtimes.ensure(input(config('allow')));
    // A rotated Kilo credential and provider key keep the policy: reuse.
    await runtimes.ensure(
      input({
        KILOCODE_TOKEN: 'kcp1.rotated',
        KILO_CONFIG_CONTENT: JSON.stringify({
          permission: 'allow',
          provider: { apiKey: 'rotated' },
        }),
      })
    );
    expect(created).toBe(1);

    // The workspace MCP grant rotates between routes on one key: reuse.
    await runtimes.ensure(
      input({
        KILO_CONFIG_CONTENT: JSON.stringify({
          permission: 'allow',
          mcp: { 'kilo-cloud-agent': { headers: { Authorization: 'Bearer grant-b' } } },
        }),
      })
    );
    expect(created).toBe(1);

    // A different command policy never shares the runtime's policy.
    let permissionDrift: unknown;
    try {
      await runtimes.ensure(input(config({ bash: { '*': 'deny', 'git status': 'allow' } })));
    } catch (error) {
      permissionDrift = error;
    }
    expect(permissionDrift).toBeInstanceOf(KiloWorktreePolicyMismatchError);
    expect(created).toBe(1);

    // A different trusted review target is a policy drift too.
    let targetDrift: unknown;
    try {
      await runtimes.ensure(input(config('allow', 'acme/widgets#42')));
    } catch (error) {
      targetDrift = error;
    }
    expect(targetDrift).toBeInstanceOf(KiloWorktreePolicyMismatchError);
    expect(created).toBe(1);

    // A live credential install cannot change the policy siblings run under,
    // and the runtime keeps its own configuration.
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      env: config({ edit: 'deny' }),
    });
    let installDrift: unknown;
    try {
      await runtime.installCredentials(config({ edit: 'allow' }));
    } catch (error) {
      installDrift = error;
    }
    expect(installDrift).toBeInstanceOf(KiloWorktreePolicyMismatchError);
    expect(JSON.parse(runtime.env.KILO_CONFIG_CONTENT ?? '{}')).toEqual({
      permission: { edit: 'deny' },
    });
    await runtime.shutdown();
  });

  it('signs an unreadable runtime configuration by its own text', async () => {
    // A configuration that cannot be read compares by its own text, so a
    // credential install admits it only when the text is identical.
    const { runtime } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      env: { KILO_CONFIG_CONTENT: 'not json' },
    });
    let drift: unknown;
    try {
      await runtime.installCredentials({ KILO_CONFIG_CONTENT: '{"permission":' });
    } catch (error) {
      drift = error;
    }
    expect(drift).toBeInstanceOf(KiloWorktreePolicyMismatchError);
    expect(runtime.env.KILO_CONFIG_CONTENT).toBe('not json');
    await runtime.shutdown();

    // The identical configuration is accepted.
    const { runtime: unreadable } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      env: { KILO_CONFIG_CONTENT: '{"permission":' },
    });
    await unreadable.installCredentials({ KILO_CONFIG_CONTENT: '{"permission":' });
    expect(unreadable.env.KILO_CONFIG_CONTENT).toBe('{"permission":');
    await unreadable.shutdown();
  });

  it('rejects a proxy/non-proxy credential-class mismatch and never recreates the runtime', async () => {
    let created = 0;
    const runtimes = createKiloRuntimes({
      timers: TEST_TIMERS,
      pidfileDirectory: '/tmp/kilo-runtimes-class-test-pids',
      createRuntime: options => {
        created += 1;
        let currentEnv = options.env;
        return {
          directory: options.directory,
          get env() {
            return currentEnv;
          },
          client: {},
          ensure: async () => ({}),
          installCredentials: async (env: Record<string, string>) => {
            currentEnv = env;
          },
          applyPendingCredentials: async () => false,
          isSuspected: () => false,
          isRestarting: () => false,
          isUnavailable: () => false,
          shutdown: async () => undefined,
        } as unknown as KiloRuntime;
      },
    });
    const input = (key: string, token: string) => ({
      key,
      directory: key,
      env: { KILOCODE_TOKEN: token },
    });

    // Two non-proxy envs on one directory share one runtime.
    await runtimes.ensure(input('dir-legacy', 'kcp1.legacy-a'));
    await runtimes.ensure(input('dir-legacy', 'kcp1.legacy-b'));
    expect(created).toBe(1);

    // A proxy handle whose grant/handle string differs but whose presence
    // matches still reuses, including after a newer handle was installed.
    await runtimes.ensure(input('dir-proxy', proxyHandle(1_800_000_000)));
    const proxyRuntime = runtimes.get('dir-proxy');
    expect(proxyRuntime).toBeDefined();
    await proxyRuntime!.installCredentials({
      KILOCODE_TOKEN: proxyHandle(1_800_000_900),
    });
    await runtimes.ensure(input('dir-proxy', proxyHandle(1_800_000_100, { grantId: 'other' })));
    expect(created).toBe(2);

    // Either direction on one key is a permanent class mismatch.
    let legacyThenProxy: unknown;
    try {
      await runtimes.ensure(input('dir-legacy', proxyHandle(1_800_000_000)));
    } catch (error) {
      legacyThenProxy = error;
    }
    expect(legacyThenProxy).toBeInstanceOf(KiloWorktreeCredentialClassMismatchError);
    let proxyThenLegacy: unknown;
    try {
      await runtimes.ensure(input('dir-proxy', 'kcp1.legacy-c'));
    } catch (error) {
      proxyThenLegacy = error;
    }
    expect(proxyThenLegacy).toBeInstanceOf(KiloWorktreeCredentialClassMismatchError);
    expect(created).toBe(2);
  });

  it('does not roll for a repeated or stale proxy handle but latches a pending one', async () => {
    const exp = 1_800_000_000;
    const { runtime, restarts } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      isIdle: () => true,
      env: { KILOCODE_TOKEN: proxyHandle(exp) },
    });
    await runtime.ensure();

    // An identical handle marks no restart.
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp) });
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);

    // A handle that expires earlier is stale: it neither replaces the stored
    // env nor marks a restart.
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp - 3_600) });
    expect(runtime.env.KILOCODE_TOKEN).toBe(proxyHandle(exp));
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);

    // A different handle with an equal expiry is not newer either: strictly
    // later expiry is required to roll the credential.
    await runtime.installCredentials({
      KILOCODE_TOKEN: proxyHandle(exp, { grantId: 'same-exp-different-grant' }),
    });
    expect(runtime.env.KILOCODE_TOKEN).toBe(proxyHandle(exp));
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);

    // A genuinely newer handle marks one rollover; a repeated identical frame
    // must not clear the latched marker.
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp + 3_600) });
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp + 3_600) });
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);
    expect(restarts.filter(restart => restart.reason === 'credentials')).toHaveLength(1);
    await runtime.shutdown();
  });

  it('marks exactly one restart for a non-proxy credential change', async () => {
    const { runtime, restarts } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      isIdle: () => true,
      env: { HOME: '/old' },
    });
    await runtime.ensure();
    await runtime.installCredentials({ HOME: '/new' });
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
    expect(await runtime.applyPendingCredentials(() => true)).toBe(false);
    expect(restarts.filter(restart => restart.reason === 'credentials')).toHaveLength(1);
    await runtime.shutdown();
  });

  it('defers a proxy rollover while busy and applies it once at idle', async () => {
    const exp = 1_800_000_000;
    let idle = false;
    const { runtime, restarts } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      isIdle: () => idle,
      env: { KILOCODE_TOKEN: proxyHandle(exp) },
    });
    await runtime.ensure();
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp + 3_600) });

    // The runtime is busy: the rollover is latched but not applied.
    expect(await runtime.applyPendingCredentials(() => idle)).toBe(false);
    idle = true;
    expect(await runtime.applyPendingCredentials(() => idle)).toBe(true);
    expect(await runtime.applyPendingCredentials(() => idle)).toBe(false);
    // An identical frame after the restart must not mark a new rollover.
    await runtime.installCredentials({ KILOCODE_TOKEN: proxyHandle(exp + 3_600) });
    expect(await runtime.applyPendingCredentials(() => idle)).toBe(false);
    expect(restarts.filter(restart => restart.reason === 'credentials')).toHaveLength(1);
    await runtime.shutdown();
  });

  it('restarts for identical non-proxy envs and for a mixed-class frame', async () => {
    const exp = 1_800_000_000;
    const { runtime, restarts } = createRuntime({
      spawner: createSpawner(),
      feed: createFeedFactory(),
      scheduler: createScheduler(),
      probe: createProbe(true),
      isIdle: () => true,
      env: { HOME: '/home', KILOCODE_TOKEN: 'kcp1.legacy-a' },
    });
    await runtime.ensure();

    // A repeated non-proxy frame is not deduped: it changes the alias.
    await runtime.installCredentials({ HOME: '/home', KILOCODE_TOKEN: 'kcp1.legacy-a' });
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);

    // A frame that changes only the credential value (not HOME) also rolls.
    await runtime.installCredentials({ HOME: '/home', KILOCODE_TOKEN: 'kcp1.legacy-b' });
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);

    // A frame that flips credential class also rolls (the class guard only
    // rejects reuse at `ensure`, not a live credential install).
    await runtime.installCredentials({ HOME: '/home', KILOCODE_TOKEN: proxyHandle(exp) });
    expect(await runtime.applyPendingCredentials(() => true)).toBe(true);
    expect(restarts.filter(restart => restart.reason === 'credentials')).toHaveLength(3);
    await runtime.shutdown();
  });
});

/** Advances the fake clock by one silence window, then runs the watchdog tick. */
function scheduleSilence(scheduler: FakeScheduler, activeTimers: ControlPlaneTimers): void {
  scheduler.advance(activeTimers.wrapper.sseSilenceMs);
  scheduler.fire();
}

/** Advances one watchdog tick, matching the runtime's `sseSilenceMs / 6` cadence. */
function scheduleTick(scheduler: FakeScheduler, activeTimers: ControlPlaneTimers): void {
  scheduler.advance(Math.max(1, Math.floor(activeTimers.wrapper.sseSilenceMs / 6)));
  scheduler.fire();
}

describe('liveRuntimeClient', () => {
  const base = {
    directory: '/d',
    env: {},
    ensure: async () => ({}) as never,
    installCredentials: async () => undefined,
    applyPendingCredentials: async () => false,
    isRetiredClient: () => false,
    phase: () => 'healthy' as const,
    isSuspected: () => false,
    isRestarting: () => false,
    isUnavailable: () => false,
    shutdown: async () => undefined,
  };

  it('never reads a client that is restarting, unavailable, or throwing', () => {
    const throwingRuntime = (overrides: Record<string, unknown> = {}): KiloRuntime =>
      ({
        ...base,
        ...overrides,
        get client(): never {
          throw new Error('Kilo runtime has not started');
        },
      }) as unknown as KiloRuntime;
    expect(liveRuntimeClient(undefined)).toBeUndefined();
    expect(liveRuntimeClient(throwingRuntime({ isRestarting: () => true }))).toBeUndefined();
    expect(liveRuntimeClient(throwingRuntime({ isUnavailable: () => true }))).toBeUndefined();
    // Healthy but not started: the getter throw is swallowed.
    expect(liveRuntimeClient(throwingRuntime())).toBeUndefined();
  });

  it('returns the live client while healthy', () => {
    const client = {} as never;
    const runtime = {
      ...base,
      get client() {
        return client;
      },
    } as unknown as KiloRuntime;
    expect(liveRuntimeClient(runtime)).toBe(client);
  });
});
