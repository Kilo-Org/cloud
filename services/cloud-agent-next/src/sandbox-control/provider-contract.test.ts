import { supervisorStartup } from '../../test/fixtures/supervisor-startup.js';
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import type { AgentSandboxProvider } from '../types.js';
import { logger } from '../logger.js';
import {
  parseSandboxBillingInput,
  type SandboxBillingAdmissionResult,
} from '../container-usage-context.js';
import type {
  ContainersLaunchInput,
  ContainersLaunchResult,
  ContainersObservation,
  ContainersStartSource,
  SandboxContainers,
} from '../sandbox-containers/SandboxContainers.js';
import {
  VercelSandboxRestError,
  type ExecuteCommandInput,
  type VercelSandboxCommand,
  type VercelSandboxCreateEnvelope,
  type VercelSandboxSession,
} from '../agent-sandbox/vercel/vercel-sandbox-rest-client.js';
import type { VercelSandboxRuntimeConfig } from '../agent-sandbox/vercel/vercel-runtime-config.js';
import { encodeCloudflareProviderRef } from './provider-ref.js';
import {
  createCloudflareContainersProviderAdapter,
  NativeStartupProbeTimeoutError,
} from './cloudflare-containers-provider.js';
import {
  createVercelProviderAdapter,
  encodeVercelProviderRef,
  type VercelControlRestClient,
} from './vercel-provider.js';
import {
  ProviderCreationError,
  type ProviderAdapter,
  type ProviderCreateIntent,
} from './provider.js';
import type { SessionCredentialGrant } from './session-credentials.js';
import { buildControlNetworkPolicy } from './session-credentials.js';
import { CONTROL_SUPERVISOR_PATH, CONTROL_WRAPPER_LOG_PATH } from './container-paths.js';
import { LEGACY_CONTROL_WRAPPER_LOG_PATH } from './control-wrapper-log.js';
import { leaseAtLeastMs } from './deadlines.js';
import type { CloudAgentRunContainer } from '@kilocode/worker-utils/cloud-agent-queue-report';

/**
 * The shared provider-adapter contract, exercised against the two real
 * control-plane adapters (cloudflare-containers, vercel) over hand-written fake
 * backends. Nothing here adapts a provider for the test: the production
 * `createCloudflareContainersProviderAdapter` and friends are the code under
 * test, and the fakes stand in only for the `SandboxContainers` Durable Object
 * and the Vercel REST client. That means each assertion drives the adapter's
 * real ref encoding, ownership check, status mapping and backend call shape,
 * which no mock-call-only test does.
 *
 * The fake backends carry real observable state (running/idle/stopped, admission
 * results, stop outcomes, recorded lease and capture calls) rather than flags,
 * so the adapter is judged on what it would physically do.
 */

const SANDBOX = 'ses-abcdef';
const FOREIGN = 'ses-foreign';
const OWNED_LEASE_MS = 123_456;

const billing = parseSandboxBillingInput({
  sandboxId: SANDBOX,
  subject: { type: 'user', id: 'user-1' },
  actor: { type: 'user', id: 'user-1' },
  sessionId: 'workspace_test',
  metadata: { origin: 'cloud-agent' },
  enforcementRequested: true,
});
/** `createdAt: 0` keeps the create-settle window out of every observe. */
const intent: ProviderCreateIntent = { intentId: 'attempt-1', createdAt: 0, billing };

const vercelConfig: VercelSandboxRuntimeConfig = {
  accessToken: 'token',
  teamId: 'team',
  projectId: 'project',
  snapshotId: 'snapshot',
  runtimeBuildId: 'build',
  runtime: 'node24',
  initialTimeoutMs: 60_000,
  extendDurationMs: 60_000,
};

/**
 * The provider-neutral operations the shared cases use. Each concrete harness
 * implements them over one adapter and its backend's observed state.
 */
type ContractHarness = {
  expectedRuntime?: CloudAgentRunContainer;
  leaseModel?: 'fixed';
  name: AgentSandboxProvider;
  adapter: ProviderAdapter;
  /** Resolve a fresh owned ref through the adapter's own `create`. */
  create(): Promise<string>;
  /** A decodable ref owned by a different sandbox. */
  foreignRef(): string;
  /** Make `observe` report the sandbox up (`true`) or gone (`false`). */
  setRunning(running: boolean): void;
  /** Make the backend fail the next observe, exercising the unknown path. */
  failObserve(): void;
  /** Make the backend refuse to confirm the stop. */
  failStop(): void;
  /** Make `create` fail with a typed creation cause. */
  failCreate(): void;
  /** The env the adapter passed to the physical launch, if any yet. */
  launchedEnv(): Record<string, string> | undefined;
  /** The supervisor invocation the adapter issued, where it names one explicitly. */
  launchSupervisor(): string | undefined;
  launchInvocation(): string | readonly string[] | undefined;
  /** Lease attempts the backend received for an owned ref. */
  leaseCalls(): number;
  /** Lease durations the backend received where it has one (Cloudflare has none). */
  leaseMs(): number[];
  /** Containers-only: the launch inputs the container DO received. */
  launchInputs?(): ContainersLaunchInput[];
  /** Containers-only: set the outcome the backend reports from `stop`. */
  setStopOutcome?(outcome: 'terminal' | 'retryable'): void;
  /** Containers-only: set the outcome the container DO reports from `ensureLeaseAtLeast`. */
  setLeaseResult?(result: 'renewed' | 'not_owner' | 'not_running'): void;
  /** Vercel-only: authoritative contained-grant reads observed by the adapter. */
  grantReads?(): number;
  /** Vercel-only: policy bodies the adapter sent to the backend. */
  appliedPolicies?(): unknown[];
  /** Container providers: set the backend's stored billing block. */
  billingBlock?(blocked: boolean): void;
  /** Container providers: how many backend billing reads the adapter made. */
  billingReads?(): number;
  launchSudo?(): boolean | undefined;
  /** Container and Vercel providers: paths the adapter asked the backend to read. */
  logReadPaths?(): string[];
  /** Container and Vercel providers: override one path's body, or make it throw. */
  setLogResult?(path: string, result: string | Error): void;
};

async function requireRef(adapter: ProviderAdapter): Promise<string> {
  const created = await adapter.create(intent);
  if (!('providerRef' in created)) throw new Error('create did not resolve a provider ref');
  return created.providerRef;
}

function containersHarness(
  options: {
    startSource?: ContainersStartSource;
    failLaunchLease?: boolean;
    launchResult?: ContainersLaunchResult;
  } = {}
): ContractHarness {
  const state = {
    observation: {
      running: true,
      state: 'running',
      currentAllocationRef: null,
    } as ContainersObservation,
    observeThrows: false,
    stopThrows: false,
    stopResult: 'terminal' as 'terminal' | 'retryable',
    admission: async (): Promise<SandboxBillingAdmissionResult> => ({ success: true }),
    launchInputs: [] as ContainersLaunchInput[],
    leaseMs: [] as number[],
    leaseResult: 'renewed' as 'renewed' | 'not_owner' | 'not_running',
    billingBlocked: false,
    billingReads: 0,
    logReads: [] as string[],
    logsByPath: new Map<string, string | Error>(),
  };
  const container = {
    isBillingBlocked: async () => {
      state.billingReads += 1;
      return state.billingBlocked;
    },
    getBillingRuntimeStatus: async () => {
      state.billingReads += 1;
      return {
        sandboxClassName: 'SandboxContainersStandard3',
        running: state.observation.running,
        blocked: state.billingBlocked,
        context: {
          service: 'cloud-agent',
          instanceId: SANDBOX,
          sku: 'cloud-agent-containers-standard-3-2026-09',
          subject: { type: 'user', id: 'user-1' },
          actor: { type: 'user', id: 'user-1' },
          startEpochMs: 1,
        },
      };
    },
    ensureBillingAdmission: () => state.admission(),
    configureBilling: async () => {},
    launchWrapper: async (input: ContainersLaunchInput) => {
      state.launchInputs.push(input);
      state.observation = { ...state.observation, currentAllocationRef: input.allocationRef };
      return options.launchResult ?? { started: true, startSource: options.startSource ?? 'image' };
    },
    ensureLeaseAtLeast: async (_ref: string, ms: number) => {
      state.leaseMs.push(ms);
      if (options.failLaunchLease) throw new Error('containers lease failed');
    },
    renewConnectedLease: async (_ref: string, _ms: number) => state.leaseResult,
    observe: async () => {
      if (state.observeThrows) throw new Error('containers observe failed');
      return state.observation;
    },
    stop: async () => {
      if (state.stopThrows) throw new Error('containers stop failed');
      return state.stopResult;
    },
    readLog: async (_ref: string, path: string) => {
      state.logReads.push(path);
      const entry = state.logsByPath.get(path);
      if (entry instanceof Error) throw entry;
      return entry ?? 'container-log-body';
    },
  } as unknown as DurableObjectStub<SandboxContainers>;
  const adapter = createCloudflareContainersProviderAdapter({
    logicalSandboxId: SANDBOX,
    allocationName: SANDBOX,
    getContainer: () => container,
  });
  return {
    name: 'cloudflare-containers',
    adapter,
    create: async () => {
      const ref = await requireRef(adapter);
      state.observation = { ...state.observation, currentAllocationRef: ref };
      return ref;
    },
    foreignRef: () =>
      encodeCloudflareProviderRef({ sandboxId: FOREIGN, containment: false, instanceId: 'x' }),
    setRunning: running => {
      state.observation = {
        running,
        state: running ? 'running' : 'idle',
        currentAllocationRef: state.observation.currentAllocationRef,
      };
    },
    failObserve: () => {
      state.observeThrows = true;
    },
    failStop: () => {
      state.stopThrows = true;
    },
    failCreate: () => {
      state.admission = async () => ({
        success: false,
        code: 'stopping',
        message: 'Sandbox is stopping',
      });
    },
    launchedEnv: () => state.launchInputs.at(-1)?.env,
    // Containers start the supervisor as the image entrypoint; no path is passed.
    launchSupervisor: () => undefined,
    launchInvocation: () => state.launchInputs.at(-1)?.command.argv,
    leaseCalls: () => state.leaseMs.length,
    leaseMs: () => [...state.leaseMs],
    launchInputs: () => [...state.launchInputs],
    setStopOutcome: outcome => {
      state.stopResult = outcome;
    },
    setLeaseResult: result => {
      state.leaseResult = result;
    },
    billingBlock: blocked => {
      state.billingBlocked = blocked;
    },
    billingReads: () => state.billingReads,
    logReadPaths: () => [...state.logReads],
    setLogResult: (path, result) => {
      state.logsByPath.set(path, result);
    },
  };
}
function vercelHarness(): ContractHarness {
  const startedAt = Date.now();
  const state = {
    status: 'running' as VercelSandboxSession['status'],
    stopStatus: 'stopped' as VercelSandboxSession['status'],
    observeThrows: false,
    stopThrows: false,
    createError: undefined as Error | undefined,
    commands: [] as ExecuteCommandInput[],
    extendedMs: [] as number[],
    policies: [] as unknown[],
    grantReads: 0,
    logReads: [] as string[],
    logsByPath: new Map<string, string | Error>(),
  };
  const session = (status: VercelSandboxSession['status']): VercelSandboxSession => ({
    id: 'session-1',
    sourceSandboxName: SANDBOX,
    projectId: 'project',
    runtime: 'node24',
    status,
    memory: 4096,
    vcpus: 2,
    region: 'fra1',
    timeout: 1_000,
    requestedAt: startedAt,
    startedAt,
    cwd: '/',
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  const restClient: VercelControlRestClient = {
    createSandbox: async input => {
      if (state.createError) throw state.createError;
      return {
        sandbox: {} as never,
        session: session('running'),
        routes: [],
        runtime: { sandboxName: input.name, sessionId: 'session-1' },
      } satisfies VercelSandboxCreateEnvelope;
    },
    inspectByName: async () => null,
    getSession: async () => {
      if (state.observeThrows) throw new Error('vercel observe failed');
      return { session: session(state.status), routes: [] };
    },
    executeCommand: async (_sessionId, input) => {
      state.commands.push(input);
      return {
        id: 'command-1',
        name: input.command,
        args: input.args,
        cwd: input.cwd ?? '/',
        sessionId: 'session-1',
        exitCode: null,
        startedAt,
      } satisfies VercelSandboxCommand;
    },
    extendSessionTimeout: async (_sessionId, _sandboxName, durationMs) => {
      state.extendedMs.push(durationMs);
      return session('running');
    },
    stopSession: async () => {
      if (state.stopThrows) throw new Error('vercel stop failed');
      return session(state.stopStatus);
    },
    readFile: async (_sessionId, path) => {
      state.logReads.push(path);
      const entry = state.logsByPath.get(path);
      if (entry instanceof Error) throw entry;
      return new TextEncoder().encode(entry ?? 'vercel-log-body');
    },
    updateNetworkPolicy: async (_sessionId, _sandboxName, policy) => {
      state.policies.push(policy);
      return session('running');
    },
  };
  const adapter = createVercelProviderAdapter({
    sandboxName: SANDBOX,
    config: vercelConfig,
    restClient,
    readContainedGrants: async () => {
      state.grantReads += 1;
      return [];
    },
  });
  return {
    name: 'vercel',
    adapter,
    create: () => requireRef(adapter),
    foreignRef: () => encodeVercelProviderRef({ sandboxName: FOREIGN, sessionId: 'session-x' }),
    setRunning: running => {
      state.status = running ? 'running' : 'stopped';
    },
    failObserve: () => {
      state.observeThrows = true;
    },
    failStop: () => {
      state.stopThrows = true;
    },
    failCreate: () => {
      state.createError = new VercelSandboxRestError('invalid_request', 'create', 400);
    },
    launchedEnv: () => state.commands.at(-1)?.env,
    launchSupervisor: () => state.commands.at(-1)?.args.at(-1),
    launchInvocation: () => {
      const input = state.commands.at(-1);
      return input ? [input.command, ...input.args] : undefined;
    },
    leaseCalls: () => state.extendedMs.length,
    leaseMs: () => [...state.extendedMs],
    grantReads: () => state.grantReads,
    appliedPolicies: () => [...state.policies],
    launchSudo: () => state.commands.at(-1)?.sudo,
    logReadPaths: () => [...state.logReads],
    setLogResult: (path, result) => {
      state.logsByPath.set(path, result);
    },
  };
}

/**
 * One harness per provider that runs compute. To add a provider, write a
 * harness over its real adapter and a fake backend (like `vercelHarness`) and
 * add it here: this Record does not compile without it. Every shared case
 * below then runs against the new adapter. The retired `cloudflare` provider
 * starts no compute and has no harness.
 */
const harnessFactories: Record<
  Exclude<AgentSandboxProvider, 'cloudflare' | 'aws-ec2'>,
  () => ContractHarness
> = {
  'cloudflare-containers': () => containersHarness(),
  vercel: vercelHarness,
};

describe.each(Object.values(harnessFactories).map(factory => [factory().name, factory] as const))(
  'provider adapter contract: %s',
  (_name, factory) => {
    it('projects owned runtime identity without querying the backend', async () => {
      const harness = factory();
      const ref = await harness.create();
      harness.failObserve();
      harness.failCreate();
      const container = harness.adapter.describeRuntime?.(ref);
      expect(container).toEqual(
        harness.expectedRuntime ?? {
          provider: harness.name,
          sandboxId: SANDBOX,
          instanceId: harness.name === 'vercel' ? 'session-1' : intent.intentId,
          ...(harness.name === 'vercel'
            ? {
                region: 'fra1',
                instanceType: 'small',
                snapshotId: 'snapshot',
                runtimeBuildId: 'build',
                startSource: 'snapshot',
              }
            : { instanceType: 'standard-3' }),
        }
      );
      expect(harness.adapter.describeRuntime?.(harness.foreignRef())).toBeUndefined();
      expect(harness.adapter.describeRuntime?.('invalid')).toBeUndefined();
    });

    it('creates a ref, then launch maps the ref, caller env and supervisor', async () => {
      const harness = factory();
      const ref = await harness.create();

      const launched = await harness.adapter.launch(ref, {
        command: supervisorStartup(),
        env: { CALLER: 'value' },
      });

      expect(launched).toEqual({ startSource: 'image' });
      expect(harness.launchedEnv()).toMatchObject({
        CALLER: 'value',
        PROVIDER_INSTANCE_ID: ref,
        WRAPPER_LOG_PATH: CONTROL_WRAPPER_LOG_PATH,
      });
      expect(harness.launchedEnv()?.WRAPPER_LOG_PATH).toBe(CONTROL_WRAPPER_LOG_PATH);
    });

    it('runs exactly the supplied argv, preserving shell metacharacters and empty arguments', async () => {
      const harness = factory();
      const ref = await harness.create();
      const args = ['', 'two words', "one'quote", '"double"', '$HOME', '$(exit 79)', 'line\nbreak'];
      const command = { argv: ['/bin/sh', '-c', 'printf "%s\\n" "$@"', 'startup', ...args] };
      await harness.adapter.launch(ref, { command, env: {} });
      const invocation = harness.launchInvocation();
      if (invocation === undefined) throw new Error('No physical startup command');
      const [executable, ...argv] =
        typeof invocation === 'string' ? ['/bin/sh', '-c', invocation] : invocation;
      if (!executable) throw new Error('No executable');
      const output = execFileSync(executable, argv, { encoding: 'utf8' });
      expect(output).toBe(`${args.join('\n')}\n`);
      if (typeof invocation !== 'string') expect(invocation).toEqual(command.argv);
    });

    it('observes an owned ref active, then terminal once the backend reports it gone', async () => {
      const harness = factory();
      const ref = await harness.create();
      await harness.adapter.launch(ref, { command: supervisorStartup(), env: {} });

      harness.setRunning(true);
      await expect(harness.adapter.observe(ref, intent)).resolves.toMatchObject({
        status: 'active',
      });

      harness.setRunning(false);
      await expect(harness.adapter.observe(ref, intent)).resolves.toMatchObject({
        status: 'terminal',
      });
    });

    it('observes a backend failure as unknown, not as a lost sandbox', async () => {
      const harness = factory();
      const ref = await harness.create();
      await harness.adapter.launch(ref, { command: supervisorStartup(), env: {} });

      harness.failObserve();
      await expect(harness.adapter.observe(ref, intent)).resolves.toMatchObject({
        status: 'unknown',
      });
    });

    it('stops an owned ref as terminal when the backend confirms', async () => {
      const harness = factory();
      const ref = await harness.create();
      await harness.adapter.launch(ref, { command: supervisorStartup(), env: {} });

      await expect(harness.adapter.stop(ref)).resolves.toBe('terminal');
    });

    it('reports a retryable stop when the backend has not confirmed', async () => {
      const harness = factory();
      const ref = await harness.create();
      await harness.adapter.launch(ref, { command: supervisorStartup(), env: {} });

      harness.failStop();
      await expect(harness.adapter.stop(ref)).resolves.toBe('retryable');
    });

    it('refuses a foreign ref for launch, observe and stop', async () => {
      const harness = factory();

      await expect(
        harness.adapter.launch(harness.foreignRef(), { command: supervisorStartup(), env: {} })
      ).rejects.toBeInstanceOf(ProviderCreationError);
      await expect(harness.adapter.observe(harness.foreignRef(), intent)).resolves.toMatchObject({
        status: 'unknown',
      });
      await expect(harness.adapter.stop(harness.foreignRef())).resolves.toBe('retryable');
    });

    it('renews the lease for an owned ref', async () => {
      const harness = factory();
      const ref = await harness.create();

      await harness.adapter.ensureLeaseAtLeast(ref, OWNED_LEASE_MS);
      if (harness.leaseModel !== undefined) expect(harness.leaseCalls()).toBe(0);
      else expect(harness.leaseCalls()).toBeGreaterThan(0);
    });

    it('returns non-empty logs for an owned ref', async () => {
      const harness = factory();
      const ref = await harness.create();

      await expect(harness.adapter.logs(ref)).resolves.toEqual(expect.any(String));
      expect((await harness.adapter.logs(ref)).length).toBeGreaterThan(0);
    });

    it('surfaces a typed creation error', async () => {
      const harness = factory();
      harness.failCreate();

      await expect(harness.create()).rejects.toBeInstanceOf(ProviderCreationError);
    });
  }
);

describe('wrapper log fallback', () => {
  const factories = [
    ['cloudflare-containers', containersHarness],
    ['vercel', vercelHarness],
  ] as const;

  describe.each(factories)('%s', (_name, factory) => {
    it('prefers the current path and never reads the legacy path', async () => {
      const harness = factory();
      const ref = await harness.create();
      harness.setLogResult!(CONTROL_WRAPPER_LOG_PATH, 'current-body');
      harness.setLogResult!(LEGACY_CONTROL_WRAPPER_LOG_PATH, 'legacy-body');

      await expect(harness.adapter.logs(ref)).resolves.toBe('current-body');
      expect(harness.logReadPaths!()).toEqual([CONTROL_WRAPPER_LOG_PATH]);
    });

    it('reads the exact legacy path when an old container DO rejects the current path with an empty read', async () => {
      const harness = factory();
      const ref = await harness.create();
      harness.setLogResult!(CONTROL_WRAPPER_LOG_PATH, '');
      harness.setLogResult!(LEGACY_CONTROL_WRAPPER_LOG_PATH, 'legacy-body');

      await expect(harness.adapter.logs(ref)).resolves.toBe('legacy-body');
      expect(harness.logReadPaths!()).toEqual([
        CONTROL_WRAPPER_LOG_PATH,
        LEGACY_CONTROL_WRAPPER_LOG_PATH,
      ]);
    });

    it('reads the exact legacy path when the current read is rejected', async () => {
      const harness = factory();
      const ref = await harness.create();
      harness.setLogResult!(
        CONTROL_WRAPPER_LOG_PATH,
        new VercelSandboxRestError('request_failed', 'read-file', 404)
      );
      harness.setLogResult!(LEGACY_CONTROL_WRAPPER_LOG_PATH, 'legacy-body');

      await expect(harness.adapter.logs(ref)).resolves.toBe('legacy-body');
      expect(harness.logReadPaths!()).toEqual([
        CONTROL_WRAPPER_LOG_PATH,
        LEGACY_CONTROL_WRAPPER_LOG_PATH,
      ]);
    });

    it('returns the empty log for two empty reads and either order of empty and throw', async () => {
      for (const [current, legacy] of [
        ['', ''],
        ['', new Error('legacy read failed')],
        [new Error('current read failed'), ''],
      ] as const) {
        const harness = factory();
        const ref = await harness.create();
        harness.setLogResult!(CONTROL_WRAPPER_LOG_PATH, current);
        harness.setLogResult!(LEGACY_CONTROL_WRAPPER_LOG_PATH, legacy);

        await expect(harness.adapter.logs(ref)).resolves.toBe('');
      }
    });

    it('reports the existing unavailable text when both reads throw', async () => {
      const harness = factory();
      const ref = await harness.create();
      harness.setLogResult!(CONTROL_WRAPPER_LOG_PATH, new Error('current read failed'));
      harness.setLogResult!(LEGACY_CONTROL_WRAPPER_LOG_PATH, new Error('legacy read failed'));

      await expect(harness.adapter.logs(ref)).resolves.toMatch(/logs unavailable$/);
    });
  });
});

describe('provider-specific contract differences', () => {
  it('sends a native startup timeout to allocation recovery without renewing the lease', async () => {
    const harness = containersHarness({
      launchResult: {
        started: false,
        startSource: 'image',
        startupFailure: 'native_startup_probe_timeout',
      },
    });
    const ref = await harness.create();
    await expect(
      harness.adapter.launch(ref, { command: supervisorStartup(), env: {} })
    ).rejects.toBeInstanceOf(NativeStartupProbeTimeoutError);
    expect(harness.leaseCalls()).toBe(0);
  });

  it('reports the actual snapshot launch source even if its initial lease renewal fails', async () => {
    const harness = containersHarness({ startSource: 'repository', failLaunchLease: true });
    const ref = await harness.create();
    await expect(
      harness.adapter.launch(ref, { command: supervisorStartup(), env: {} })
    ).resolves.toEqual({ startSource: 'repository' });
    expect(harness.leaseCalls()).toBe(1);
  });

  it('sets the workspace lease on managed launch before any wrapper heartbeat', async () => {
    const harness = containersHarness();
    const ref = await harness.create();
    const leaseAtLeastMs = 31 * 60_000;
    await harness.adapter.launch(
      ref,
      { command: supervisorStartup(), env: {} },
      { leaseAtLeastMs }
    );
    expect(harness.leaseMs()).toEqual([leaseAtLeastMs]);
  });

  it('forwards an environment snapshot start and reports a backend stop outcome verbatim', async () => {
    const harness = containersHarness();
    const ref = await harness.create();

    expect(harness.adapter.environmentSnapshots).toEqual({
      provider: 'cloudflare-containers',
      phase: 'launch',
    });
    const snapshot = {
      kind: 'environment' as const,
      provider: 'cloudflare-containers' as const,
      buildId: 'build-test',
      snapshotId: 'snap-env',
      baseImage: 'registry.example/app:1',
      currentBaseImage: 'registry.example/app:2',
    };
    const snapshotDiagnostic = {
      allocationId: 'allocation-test',
      source: 'environment' as const,
      attempt: 2,
      startedAt: 10_000,
    };
    await harness.adapter.launch(
      ref,
      { command: supervisorStartup(), env: {} },
      { snapshot, snapshotDiagnostic }
    );
    expect(harness.launchInputs!().at(-1)?.snapshot).toEqual({
      snapshotId: snapshot.snapshotId,
      baseImage: snapshot.currentBaseImage,
    });
    expect(harness.launchInputs!().at(-1)?.snapshotDiagnostic).toEqual(snapshotDiagnostic);
    await harness.adapter.launch(ref, { command: supervisorStartup(), env: {} });
    expect(harness.launchInputs!().at(-1)).not.toHaveProperty('snapshot');

    const launchLeases = harness.leaseMs().length;
    await harness.adapter.ensureLeaseAtLeast(ref, OWNED_LEASE_MS);
    expect(harness.leaseMs().slice(launchLeases)).toEqual([OWNED_LEASE_MS]);
    expect(await harness.adapter.logs(ref)).toBe('container-log-body');
    // The DO reports an unconfirmed stop outcome, and the adapter returns it verbatim.
    harness.setStopOutcome!('retryable');
    expect(await harness.adapter.stop(ref)).toBe('retryable');
    // The adapter delegates foreign-ref ownership to the DO, which fences the
    // lease on its own running allocation; the call still reaches the backend.
    const owned = harness.leaseMs().length;
    await harness.adapter.ensureLeaseAtLeast(harness.foreignRef(), OWNED_LEASE_MS);
    expect(harness.leaseMs()).toHaveLength(owned + 1);
    expect('applyContainedCredentials' in harness.adapter).toBe(false);
  });

  it('maps Containers launch with the leased instance and supervisor env', async () => {
    const harness = containersHarness();
    const ref = await harness.create();

    await harness.adapter.launch(ref, { command: supervisorStartup(), env: { CALLER: 'value' } });

    expect(harness.launchedEnv()).toMatchObject({
      CALLER: 'value',
      CONTROL_WORKLOAD_LIMIT_MB: '8192',
      PROVIDER_INSTANCE_ID: ref,
      WRAPPER_LOG_PATH: CONTROL_WRAPPER_LOG_PATH,
    });
    // The launch establishes the initial lease at the shared minimum.
    expect(harness.leaseMs()).toEqual([leaseAtLeastMs()]);
    expect(harness.launchSupervisor()).toBeUndefined();
  });

  it('reports a heartbeat renewal the container cannot apply once per episode and resumes renewing', async () => {
    const harness = containersHarness();
    const ref = await harness.create();
    harness.setLeaseResult!('not_running');
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(
        harness.adapter.renewConnectedLease!(ref, OWNED_LEASE_MS)
      ).resolves.toBeUndefined();
      await expect(
        harness.adapter.renewConnectedLease!(ref, OWNED_LEASE_MS)
      ).resolves.toBeUndefined();
      const leaseLines = () =>
        fields.mock.calls
          .map(([entry]) => entry)
          .filter(entry => entry.diagnosticEvent === 'native_lease');
      expect(leaseLines()).toEqual([
        {
          provider: 'cloudflare-containers',
          allocationName: SANDBOX,
          allocationId: 'attempt-1',
          requestedLeaseMs: OWNED_LEASE_MS,
          action: 'container_not_running',
          logTag: 'sandbox_control',
          diagnosticEvent: 'native_lease',
        },
      ]);

      // A replacement allocation on the same sandbox is a new episode.
      const replacement = JSON.stringify({
        sandboxId: SANDBOX,
        containment: false,
        instanceId: 'attempt-2',
      });
      await harness.adapter.renewConnectedLease!(replacement, OWNED_LEASE_MS);
      expect(leaseLines().map(entry => entry.allocationId)).toEqual(['attempt-1', 'attempt-2']);

      harness.setLeaseResult!('renewed');
      await harness.adapter.renewConnectedLease!(ref, OWNED_LEASE_MS);
      harness.setLeaseResult!('not_running');
      await harness.adapter.renewConnectedLease!(ref, OWNED_LEASE_MS);
      expect(leaseLines().map(entry => entry.action)).toEqual([
        'container_not_running',
        'container_not_running',
        'activity_timeout_renewal',
        'container_not_running',
      ]);
    } finally {
      warn.mockRestore();
      fields.mockRestore();
    }
  });

  it('keeps the launch lease strict and reports its failure as the launch warning', async () => {
    const harness = containersHarness({ failLaunchLease: true });
    const ref = await harness.create();
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(
        harness.adapter.launch(ref, { command: supervisorStartup(), env: {} })
      ).resolves.toEqual({ startSource: 'image' });
      expect(harness.leaseCalls()).toBe(1);
      expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual({
        allocationName: SANDBOX,
        provider: 'cloudflare-containers',
        stage: 'launch',
        logTag: 'sandbox_control',
        diagnosticEvent: 'lease_renewal_failed',
      });
    } finally {
      warn.mockRestore();
      fields.mockRestore();
    }
  });

  it('reads the stored billing block for an owned ref only', async () => {
    const harness = containersHarness();
    const ref = await harness.create();
    const initialReads = harness.billingReads?.();

    await expect(harness.adapter.isBillingBlocked?.(ref)).resolves.toBe(false);
    harness.billingBlock?.(true);
    await expect(harness.adapter.isBillingBlocked?.(ref)).resolves.toBe(true);
    expect(harness.billingReads?.()).toBe((initialReads ?? 0) + 2);

    const reads = harness.billingReads?.();
    await expect(harness.adapter.isBillingBlocked?.(harness.foreignRef())).resolves.toBe(false);
    await expect(harness.adapter.isBillingBlocked?.(null)).resolves.toBe(false);
    expect(harness.billingReads?.()).toBe(reads);
  });

  it('projects stored billing state without admitting or starting compute', async () => {
    const harness = containersHarness();
    const sku = 'cloud-agent-containers-standard-3-2026-09';
    await harness.create();
    const reads = harness.billingReads?.() ?? 0;
    const leases = harness.leaseCalls();
    const launches = harness.launchInputs?.().length ?? 0;

    await expect(harness.adapter.getBillingProjection?.()).resolves.toMatchObject({
      blocked: false,
      sandboxClassName: expect.any(String),
      context: {
        sku,
        subject: { type: 'user', id: 'user-1' },
        actor: { type: 'user', id: 'user-1' },
        startEpochMs: 1,
      },
    });
    harness.billingBlock?.(true);
    await expect(harness.adapter.getBillingProjection?.()).resolves.toMatchObject({
      blocked: true,
    });
    expect(harness.billingReads?.()).toBe(reads + 2);
    expect(harness.leaseCalls()).toBe(leases);
    expect(harness.launchInputs?.().length ?? 0).toBe(launches);
  });

  it('reads the stored billing projection after compute stops', async () => {
    const harness = containersHarness();
    const ref = await harness.create();
    await harness.adapter.stop(ref);
    harness.setRunning(false);
    harness.billingBlock?.(true);

    await expect(harness.adapter.getBillingProjection?.()).resolves.toMatchObject({
      blocked: true,
    });
  });

  it('runs the trusted downloaded installer as root on Vercel', async () => {
    const harness = vercelHarness();
    const ref = await harness.create();
    await harness.adapter.launch(ref, {
      command: { argv: ['/bin/sh', '-c', 'installer'], user: 'root' },
      env: {},
    });
    expect(harness.launchSudo?.()).toBe(true);
  });

  it('reads Vercel grants on every create and applies a contained-credential policy', async () => {
    const harness = vercelHarness();
    const ref = await harness.create();
    // Creation reads the authoritative grants exactly once, even when empty.
    expect(harness.grantReads!()).toBe(1);

    await harness.adapter.launch(ref, { command: supervisorStartup(), env: {} });
    expect(harness.launchSupervisor()).toBe(CONTROL_SUPERVISOR_PATH);
    expect(harness.launchSudo?.()).toBe(false);
    expect('applyContainedCredentials' in harness.adapter).toBe(true);
    // A foreign ref is refused before any Vercel request.
    const leases = harness.leaseMs().length;
    await harness.adapter.ensureLeaseAtLeast(harness.foreignRef(), OWNED_LEASE_MS);
    expect(harness.leaseMs()).toHaveLength(leases);
    expect(harness.adapter.environmentSnapshots).toEqual({ provider: 'vercel', phase: 'create' });

    await expect(
      harness.adapter.applyContainedCredentials!(ref, [] as readonly SessionCredentialGrant[])
    ).resolves.toBeUndefined();
    // The policy the adapter sent is the one built from the grants.
    expect(harness.appliedPolicies!()).toEqual([buildControlNetworkPolicy([])]);
    await expect(
      harness.adapter.applyContainedCredentials!(
        harness.foreignRef(),
        [] as readonly SessionCredentialGrant[]
      )
    ).rejects.toThrow(/Invalid Vercel sandbox provider reference/);
  });
});
