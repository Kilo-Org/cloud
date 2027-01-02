import { resolveBuilderSnapshotBase } from '../../src/environment-build/builder-snapshot-base.js';
import { createBuilderPreparation } from '../../src/environment-build/builder-preparation.js';
import { createBuilderLifecycleState } from '../../src/environment-build/builder-state.js';
import {
  ContainerAccountBlockedError,
  ContainerCapacityUnavailableError,
} from '../../src/container-concurrency.js';
import { containerLimitError } from '../../src/container-limit-test-helpers.js';
import { env, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type {
  EnvironmentReference,
  EnvironmentReferenceRepository,
  EnvironmentRepositoryIdentity,
} from '@kilocode/cloud-agent-profile';
import {
  EnvironmentBuildCoordinator,
  type CoordinatorDeps,
  type RunnerAuth,
} from '../../src/environment-build/coordinator.js';
import type * as EnvironmentAccess from '../../src/environment-build/access.js';
import type * as AwsBuild from '../../src/environment-build/aws-build.js';
import type { EnvironmentBuild } from '../../src/environment-build/environment-build-do.js';
import type {
  BuilderAllocation,
  BuilderProvider,
} from '../../src/environment-build/builder-provider.js';
import { parseBuildBillingAdmission, type BuildStore } from '../../src/environment-build/store.js';
import type { NativeBuildScm } from '../../src/environment-build/native-build-scm.js';
import type { SnapshotCaptureResult } from '../../src/sandbox-control/snapshots.js';
import { BuilderRetryableError } from '../../src/environment-build/builder-errors.js';
import { MAX_BUILD_LOG_BYTES, PREPARING_TICK_MS } from '../../src/environment-build/policy.js';
import type { BuildTargetResolution } from '../../src/environment-build/target.js';
import { networkSecretsSchema, type NetworkSecrets } from '@kilocode/worker-utils/network-secrets';
import { networkSecretFixture } from '../helpers/network-secrets.js';
import { builderSandboxId } from '../../src/environment-build/builder-provider.js';
import { resolveOutboundCredential } from '../../src/sandbox-control/resolve-outbound-credential.js';
import { environmentSnapshotDecision } from '../../src/control-plane/sandbox/environment-snapshot-launch.js';
import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import { builderCredentialScope } from '../../src/network-secrets/builder-scope.js';
import {
  createFakeCredentialBroker,
  type FakeCredentialBroker,
} from './helpers/fake-credentials.js';

const liveAuthority = vi.hoisted(() => ({
  reference: null as null | (() => unknown),
  actorAccess: null as null | (() => unknown),
}));
const accountAdmission = vi.hoisted(() => ({
  assert: null as null | (() => Promise<void>),
  assertCalls: [] as Array<{ subject: unknown; actor: unknown }>,
  awsActorAccess: null as null | ((owner: unknown, userId: string) => Promise<unknown>),
}));
vi.mock('../../src/db/pg.js', () => ({ getPgDb: () => ({}) }));
vi.mock('../../src/container-account-admission.js', () => ({
  assertContainerAccountAvailable: async (
    _env: unknown,
    input: { subject: unknown; actor: unknown }
  ) => {
    accountAdmission.assertCalls.push(input);
    await accountAdmission.assert?.();
  },
}));
vi.mock('../../src/environment-build/aws-build.js', async importOriginal => {
  const actual = await importOriginal<typeof AwsBuild>();
  return {
    ...actual,
    createAwsEnvironmentBuildServices: (
      deps: Parameters<typeof actual.createAwsEnvironmentBuildServices>[0],
      ctx?: Parameters<typeof actual.createAwsEnvironmentBuildServices>[1]
    ) => {
      accountAdmission.awsActorAccess = deps.actorAccess;
      return actual.createAwsEnvironmentBuildServices(deps, ctx);
    },
  };
});
vi.mock('../../src/environment-build/access.js', async importOriginal => {
  const actual = await importOriginal<typeof EnvironmentAccess>();
  return {
    ...actual,
    environmentActorAccess: async () => liveAuthority.actorAccess?.() ?? 'none',
  };
});
vi.mock('@kilocode/cloud-agent-profile', async importOriginal => {
  const actual = await importOriginal<typeof CloudAgentProfile>();
  return {
    ...actual,
    readEnvironmentReference: async () => liveAuthority.reference?.() ?? null,
  };
});

const OWNER = { type: 'organization' as const, id: '22222222-2222-4222-8222-222222222222' };
const REPOSITORY = { platform: 'github' as const, repoFullName: 'acme/widgets' };

type Namespace = DurableObjectNamespace<EnvironmentBuild>;
const namespace = (env as unknown as { ENVIRONMENT_BUILD: Namespace }).ENVIRONMENT_BUILD;

type Harness = {
  networkSecrets?: NetworkSecrets;
  /** Each test gets its own coordinator: `reset()` wipes storage under a reused instance. */
  environmentId: string;
  stub: DurableObjectStub<EnvironmentBuild>;
  environment: {
    revision: number;
    deleted: boolean;
    /** An unpublished draft: PostgreSQL has the row, but no reader resolves it. */
    draft?: boolean;
    access: 'manage' | 'read' | 'none';
  };
  /** The repositories of a multi-repository environment; null for a one-repository one. */
  repositories: EnvironmentReferenceRepository[] | null;
  /** The single repository identity of a V1 environment; defaults to the GitHub fixture. */
  v1Repository?: EnvironmentRepositoryIdentity;
  /** The saved egress policy of the environment; null adds none. */
  egressMode: 'allowlist' | 'unrestricted' | null;
  egressAllowlist?: string[];
  launches: Array<{
    allocation: BuilderAllocation;
    runner: { url: string; credential: string };
    networkSecretHosts?: string[];
    egressAllowlist?: string[];
    repositoryUrls?: string[];
  }>;
  captures: Array<{ captureId: string }>;
  snapshotsTaken: Map<string, number>;
  stops: BuilderAllocation[];
  renewals: BuilderAllocation[];
  captureResult: (captureId: string) => SnapshotCaptureResult;
  stopResult: 'terminal' | 'retryable';
  launchError: Error | null;
  accountError?: Error;
  containerAccountError?: Error;
  target: BuildTargetResolution;
  targetError?: Error;
  /** The image a container would start from now; null when it cannot be read. */
  currentImage: string | null;
  alarms: number[];
  gitUnavailable?: boolean;
  logs: Array<{ message: string; fields: Record<string, unknown> }>;
  /** The live `/v1` entitlement recheck; unset means it always allows. */
  sandboxV1Admission?: NonNullable<CoordinatorDeps['sandboxV1Admission']>;
  billingAdmission?: (
    allocation: BuilderAllocation
  ) => Promise<{ billingGeneration?: string } | void>;
  billingGeneration?: (allocation: BuilderAllocation) => Promise<string | undefined>;
  unsupportedReason: string | null;
  /** The repository credential broker the builder DO issues aliases from. */
  broker: FakeCredentialBroker;
  /** Transient environment reference lookup failures consumed by the next calls. */
  referenceErrors: Error[];
  snapshotCleanup?: BuilderProvider['snapshotCleanup'];
};

/** The profile package's reference, the shape `readEnvironmentReference` returns. */
function reference(harness: Harness): EnvironmentReference {
  const base = {
    environmentId: harness.environmentId,
    owner: OWNER,
    configurationRevision: harness.environment.revision,
  };
  return harness.repositories === null
    ? { ...base, repository: harness.v1Repository ?? REPOSITORY }
    : { ...base, repositories: harness.repositories };
}

function referenceRepository(repoFullName: string): EnvironmentReferenceRepository {
  return {
    identity: { platform: 'github', repoFullName },
    repoFullName,
    leaf: repoFullName.split('/')[1] ?? repoFullName,
  };
}

/** Install a coordinator whose environment, provider and credentials are in-memory fakes. */
async function setup(): Promise<Harness> {
  const environmentId = crypto.randomUUID();
  const stub = namespace.getByName(environmentId);
  const harness: Harness = {
    environmentId,
    stub,
    environment: { revision: 1, deleted: false, access: 'manage' },
    repositories: null,
    egressMode: null,
    launches: [],
    captures: [],
    snapshotsTaken: new Map(),
    stops: [],
    renewals: [],
    captureResult: captureId => ({
      status: 'stored',
      snapshotId: `snap-${captureId}`,
      size: 42,
      capturedAt: Date.now(),
      baseImage: 'registry.example/runtime-free:1',
      durationMs: 10,
    }),
    stopResult: 'terminal',
    launchError: null,
    target: {
      ok: true,
      target: { provider: 'cloudflare-containers', instance: 'standard-4' },
    },
    currentImage: 'registry.example/runtime-free:1',
    alarms: [],
    logs: [],
    unsupportedReason: null,
    broker: createFakeCredentialBroker(),
    referenceErrors: [],
  };
  accountAdmission.assertCalls.length = 0;
  accountAdmission.assert = async () => {
    if (harness.containerAccountError) throw harness.containerAccountError;
  };
  const provider: BuilderProvider = {
    bind: allocation => ({
      admitBilling: async () => await harness.billingAdmission?.(allocation),
      launch: async launch => {
        if (harness.launchError) throw harness.launchError;
        harness.launches.push({
          allocation,
          runner: launch.runner,
          networkSecretHosts: launch.networkSecretHosts,
          egressAllowlist: launch.egressAllowlist,
          repositoryUrls: launch.repositoryUrls,
        });
      },
      capture: async captureId => {
        harness.captures.push({ captureId });
        // A capture id is taken once; a repeated call returns the stored outcome.
        harness.snapshotsTaken.set(captureId, 1);
        return harness.captureResult(captureId);
      },
      stop: async () => {
        harness.stops.push(allocation);
        return harness.stopResult;
      },
      renewLease: async () => {
        harness.renewals.push(allocation);
      },
    }),
    billingGeneration: async allocation => {
      try {
        const generation = await harness.billingGeneration?.(allocation);
        return generation === undefined ? undefined : { kind: 'generation' as const, generation };
      } catch {
        return { kind: 'unavailable' as const };
      }
    },
    runtimeReleaseId: async () => 'release-1',
    snapshotBase: input => resolveBuilderSnapshotBase(input, async () => harness.currentImage),
    get snapshotCleanup() {
      return harness.snapshotCleanup;
    },
  };
  await runInDurableObject(stub, async (instance: EnvironmentBuild, state) => {
    const host = instance as unknown as {
      initialized: Promise<void>;
      store: BuildStore;
      coordinator?: EnvironmentBuildCoordinator;
      env: { GIT_TOKEN_SERVICE?: unknown };
      nativeScmFor(environmentId: string): Promise<NativeBuildScm>;
    };
    await host.initialized;
    host.env.GIT_TOKEN_SERVICE = harness.broker;
    liveAuthority.reference = () => (harness.environment.deleted ? null : reference(harness));
    liveAuthority.actorAccess = () => harness.environment.access;
    const nativeScm = await host.nativeScmFor(environmentId);
    const deps: CoordinatorDeps = {
      networkSecretExcludedUrls: () => [],
      now: () => Date.now(),
      uuid: () => crypto.randomUUID(),
      store: host.store,
      transaction: write => state.storage.transactionSync(write),
      // Alarms are driven by `tick`, so the runtime's own alarm never races a test.
      armAlarm: async at => {
        harness.alarms.push(at);
      },
      environment: {
        reference: async () => {
          const failure = harness.referenceErrors.shift();
          if (failure) throw failure;
          return harness.environment.deleted || harness.environment.draft
            ? null
            : reference(harness);
        },
        exists: async () => !harness.environment.deleted,
        buildInput: async () =>
          harness.environment.deleted
            ? null
            : {
                reference: reference(harness),
                ...(harness.repositories === null
                  ? { repoFullName: 'acme/widgets' }
                  : { repositories: harness.repositories }),
                commands: ['pnpm install'],
                plainVars: { PLAIN: 'value' },
                networkSecrets: harness.networkSecrets,
                sandboxAllocation: null,
                egressMode: harness.egressMode,
                ...(harness.egressAllowlist === undefined
                  ? {}
                  : { egressAllowlist: harness.egressAllowlist }),
                encryptedSecrets: {
                  TOKEN: {
                    encryptedData: 'x',
                    encryptedDEK: 'y',
                    algorithm: 'rsa-aes-256-gcm',
                    version: 1,
                  },
                },
              },
        buildTarget: async () => {
          if (harness.targetError) throw harness.targetError;
          return harness.target;
        },
        actorAccess: async () => {
          if (harness.accountError) throw harness.accountError;
          return harness.environment.access;
        },
        gitSource: async () =>
          harness.gitUnavailable
            ? { ok: false, reason: 'unavailable' }
            : {
                ok: true,
                git: {
                  url: 'https://github.com/acme/widgets.git',
                  token: 'gh-token',
                  platform: 'github',
                },
              },
      },
      provider,
      runnerUrl: (environment, build) =>
        `https://worker.test/environment-build/${environment}/${build}`,
      runnerCredential: async claims => `cred:${claims.buildId}:${claims.allocationId}`,
      runnerCredentialMatches: async (claims, credential) =>
        credential === `cred:${claims.buildId}:${claims.allocationId}`,
      sandboxV1Admission: input =>
        harness.sandboxV1Admission?.(input) ?? Promise.resolve({ ok: true }),
      preparation: createBuilderPreparation({
        scm: { 'cloudflare-containers': nativeScm },
        decryptSecrets: () => ({ TOKEN: 'secret-value' }),
      }),
      billingInput: ({ sandboxId, buildId }) => ({
        sandboxId: sandboxId,
        subject: { type: 'org', id: OWNER.id },
        actor: { type: 'user', id: 'user-1' },
        sessionId: `environment-build:${buildId}`,
        metadata: { origin: 'environment-build' },
      }),
      builderSandboxId: `sbx-${'0'.repeat(48)}`,
      unsupportedReason: () => harness.unsupportedReason,
      log: (message, fields) => harness.logs.push({ message, fields }),
    };
    host.coordinator = new EnvironmentBuildCoordinator(environmentId, deps);
    await state.storage.deleteAlarm();
  });
  return harness;
}

async function manualBuild(harness: Harness, requestId = crypto.randomUUID()) {
  return harness.stub.requestBuild({
    environmentId: harness.environmentId,
    owner: OWNER,
    expectedRevision: harness.environment.revision,
    requestId,
    trigger: 'manual',
    actorUserId: 'user-1',
  });
}

async function status(harness: Harness) {
  return harness.stub.status({
    environmentId: harness.environmentId,
    owner: OWNER,
    configurationRevision: harness.environment.revision,
  });
}

function runnerAuth(harness: Harness, buildId: string): RunnerAuth {
  const launch = harness.launches.at(-1);
  if (!launch) throw new Error('builder was not launched');
  return {
    environmentId: harness.environmentId,
    buildId,
    allocationId: launch.allocation.allocationId,
    credential: `cred:${buildId}:${launch.allocation.allocationId}`,
  };
}

/** One alarm pass of the coordinator, as the runtime would run it. */
async function tick(harness: Harness): Promise<void> {
  await runInDurableObject(harness.stub, async (instance: EnvironmentBuild) => {
    await (instance as unknown as { coordinator: EnvironmentBuildCoordinator }).coordinator.alarm();
  });
}

/** Run alarm passes until the build stops moving or `limit` passes elapse. */
async function drive(harness: Harness, limit = 6): Promise<void> {
  for (let pass = 0; pass < limit; pass += 1) {
    const before = JSON.stringify(await status(harness));
    await tick(harness);
    if (JSON.stringify(await status(harness)) === before) return;
  }
}

/** Admit a manual build and run it through the builder's ready report. */
async function readyBuild(harness: Harness) {
  const accepted = await manualBuild(harness);
  if (accepted.status !== 'accepted') throw new Error(`build not accepted: ${accepted.status}`);
  await tick(harness);
  const auth = runnerAuth(harness, accepted.buildId);
  return { buildId: accepted.buildId, auth };
}

/** A build whose runner took its input and removed repository credentials, as before a ready report. */
async function servedBuild(harness: Harness) {
  const build = await readyBuild(harness);
  const input = await harness.stub.runnerInput(build.auth);
  if ('refused' in input) throw new Error(`Builder input refused: ${input.refused}`);
  await expect(harness.stub.runnerRetireScm(build.auth)).resolves.toBe('ok');
  return build;
}

afterEach(async () => {
  await reset();
});

describe('network secrets for environment builds', () => {
  it('returns a fixed configuration failure for both manual and automatic admission', async () => {
    const fixture = await networkSecretFixture();
    const h = await setup();
    h.repositories = [
      {
        identity: {
          platform: 'gitlab',
          cloneUrl: 'https://gitlab.example.com/team/repository.git',
        },
        repoFullName: 'team/repository',
        leaf: 'repository',
      },
    ];
    h.networkSecrets = networkSecretsSchema.parse(fixture.snapshot);
    h.networkSecrets.SERVICE_TOKEN.allowedHosts = ['gitlab.example.com'];
    expect(await manualBuild(h)).toEqual({
      status: 'rejected',
      reason: 'network_secret_configuration_invalid',
    });
    const session = reference(h);
    const resolution = await h.stub.resolveSnapshot({
      reference: session,
      actorUserId: 'user-1',
      provider: 'cloudflare-containers',
    });
    expect(resolution.admission).toEqual({
      status: 'skipped',
      reason: 'network_secret_configuration_invalid',
    });
    const decision = environmentSnapshotDecision(
      { reference: session, actorUserId: 'user-1', buildCommands: 1 },
      { kind: 'resolved', resolution }
    );
    expect(decision).toMatchObject({
      kind: 'blocked',
      block: {
        reason: 'environment_build_failed',
        detail:
          'Network secret configuration is invalid. Check the allowed domains before rebuilding.',
      },
    });
    expect(h.launches).toHaveLength(0);
  });
  it('projects aliases, resolves through the real builder DO, and revokes before capture', async () => {
    const fixture = await networkSecretFixture();
    const h = await setup();
    h.networkSecrets = networkSecretsSchema.parse(fixture.snapshot);
    const { buildId, auth } = await readyBuild(h);
    const input = await h.stub.runnerInput(auth);
    if ('refused' in input) throw new Error('Builder input refused');
    const alias = input.env.SERVICE_TOKEN;
    expect(alias).toMatch(/^kcp1\.[A-Za-z0-9_-]+\.secret\.[a-f0-9]{64}$/);
    expect(JSON.stringify(input)).not.toContain(fixture.value);
    expect(input.secretKeys).toContain('SERVICE_TOKEN');
    expect(h.launches[0].networkSecretHosts).toEqual(['api.example.com']);
    await runInDurableObject(h.stub, async instance => {
      const host = instance as unknown as {
        env: {
          AGENT_ENV_VARS_PRIVATE_KEY?: string;
          WORKER_URL?: string;
          KILOCODE_BACKEND_BASE_URL?: string;
          KILO_OPENROUTER_BASE?: string;
          KILO_SESSION_INGEST_URL?: string;
        };
      };
      Object.assign(host.env, {
        AGENT_ENV_VARS_PRIVATE_KEY: fixture.privateKeyPem,
        WORKER_URL: 'https://worker.example.com',
        KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
        KILO_OPENROUTER_BASE: 'https://provider.example.com',
        KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
      });
    });
    const request = {
      credential: alias,
      outboundContainerId: env.SANDBOX_CONTAINERS.idFromName(
        await builderSandboxId(h.environmentId)
      ).toString(),
      url: 'https://api.example.com/',
      method: 'GET',
    };
    expect(await resolveOutboundCredential(env, request)).toMatchObject({
      type: 'network',
      key: 'SERVICE_TOKEN',
      value: fixture.value,
    });
    expect(
      await resolveOutboundCredential(env, { ...request, outboundContainerId: 'another-container' })
    ).toBeNull();
    expect(
      await resolveOutboundCredential(env, { ...request, url: 'https://other.example.com/' })
    ).toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'host_mismatch' });
    await expect(h.stub.runnerRetireScm(auth)).resolves.toBe('ok');
    await h.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    expect(await resolveOutboundCredential(env, request)).toBeNull();
    await drive(h);
    const retained = await runInDurableObject(
      h.stub,
      async instance =>
        (instance as unknown as { store: BuildStore }).store.build(buildId)?.network_secret_grants
    );
    expect(retained).toBeNull();
  });

  it('denies cached network secrets and stops the build when live authority is revoked', async () => {
    const fixture = await networkSecretFixture();
    const h = await setup();
    h.networkSecrets = networkSecretsSchema.parse(fixture.snapshot);
    const { buildId, auth } = await readyBuild(h);
    const input = await h.stub.runnerInput(auth);
    if ('refused' in input) throw new Error('Builder input refused');
    const alias = input.env.SERVICE_TOKEN;
    await runInDurableObject(h.stub, async instance => {
      const host = instance as unknown as {
        env: {
          AGENT_ENV_VARS_PRIVATE_KEY?: string;
          WORKER_URL?: string;
          KILOCODE_BACKEND_BASE_URL?: string;
          KILO_OPENROUTER_BASE?: string;
          KILO_SESSION_INGEST_URL?: string;
        };
      };
      Object.assign(host.env, {
        AGENT_ENV_VARS_PRIVATE_KEY: fixture.privateKeyPem,
        WORKER_URL: 'https://worker.example.com',
        KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
        KILO_OPENROUTER_BASE: 'https://provider.example.com',
        KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
      });
    });
    const request = {
      credential: alias,
      outboundContainerId: env.SANDBOX_CONTAINERS.idFromName(
        await builderSandboxId(h.environmentId)
      ).toString(),
      url: 'https://api.example.com/',
      method: 'GET',
    };
    expect(await resolveOutboundCredential(env, request)).toMatchObject({
      type: 'network',
      key: 'SERVICE_TOKEN',
      value: fixture.value,
    });
    h.environment.access = 'none';
    expect(await resolveOutboundCredential(env, request)).toBeNull();
    const stored = await runInDurableObject(h.stub, instance =>
      (instance as unknown as { store: BuildStore }).store.build(buildId)
    );
    expect(stored).toMatchObject({ state: 'stopping', failure_reason: 'actor_unauthorized' });
  });
});

describe('environment build account admission in Durable Object hooks', () => {
  it('refuses a blocked account in build authority without issuing runner input', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    h.containerAccountError = new ContainerAccountBlockedError();

    await expect(h.stub.runnerInput(auth)).resolves.toEqual({ refused: 'gone' });
    expect(accountAdmission.assertCalls.length).toBeGreaterThan(0);
    const stored = await runInDurableObject(h.stub, instance =>
      (instance as unknown as { store: BuildStore }).store.build(buildId)
    );
    expect(stored).toMatchObject({ state: 'stopping', failure_reason: 'account_blocked' });
  });

  it('does not invoke account admission when the actor has no access', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    accountAdmission.assertCalls.length = 0;
    h.environment.access = 'none';

    await expect(h.stub.runnerInput(auth)).resolves.toEqual({ refused: 'gone' });
    expect(accountAdmission.assertCalls).toHaveLength(0);
    const stored = await runInDurableObject(h.stub, instance =>
      (instance as unknown as { store: BuildStore }).store.build(buildId)
    );
    expect(stored).toMatchObject({ state: 'stopping', failure_reason: 'actor_unauthorized' });
  });

  it('enforces account blocks in coordinator and AWS build service actorAccess hooks', async () => {
    const h = await setup();
    h.containerAccountError = new ContainerAccountBlockedError();

    await runInDurableObject(h.stub, async instance => {
      const host = instance as unknown as {
        initialized: Promise<void>;
        nativeScmFor(environmentId: string): Promise<NativeBuildScm>;
        createDeps(sandboxId: string, nativeScm: NativeBuildScm): CoordinatorDeps;
      };
      await host.initialized;
      const nativeScm = await host.nativeScmFor(h.environmentId);
      const deps = host.createDeps(await builderSandboxId(h.environmentId), nativeScm);
      expect(accountAdmission.awsActorAccess).not.toBeNull();
      await expect(accountAdmission.awsActorAccess?.(OWNER, 'user-1')).rejects.toBeInstanceOf(
        ContainerAccountBlockedError
      );
      await expect(deps.environment.actorAccess(OWNER, 'user-1')).rejects.toBeInstanceOf(
        ContainerAccountBlockedError
      );
    });
  });
});

describe('repository aliases for Cloudflare builders', () => {
  it('serves every caller of a new build object from one alias service', async () => {
    const environmentId = crypto.randomUUID();
    const instances = await runInDurableObject(
      namespace.getByName(environmentId),
      async instance => {
        const host = instance as unknown as {
          nativeScmFor(environmentId: string): Promise<NativeBuildScm>;
          coordinatorFor(environmentId: string): Promise<unknown>;
        };
        return {
          scm: await Promise.all([
            host.nativeScmFor(environmentId),
            host.nativeScmFor(environmentId),
          ]),
          coordinators: await Promise.all([
            host.coordinatorFor(environmentId),
            host.coordinatorFor(environmentId),
          ]),
        };
      }
    );
    expect(instances.scm[1]).toBe(instances.scm[0]);
    // The coordinator owns the AWS builds' admission queue.
    expect(instances.coordinators[1]).toBe(instances.coordinators[0]);
  });

  const ALIAS = /^kcp1\.[A-Za-z0-9_-]+\.github\.[a-f0-9]{64}$/;

  async function builderContainerId(harness: Harness): Promise<string> {
    return env.SANDBOX_CONTAINERS.idFromName(
      await builderSandboxId(harness.environmentId)
    ).toString();
  }

  async function aliasRequest(harness: Harness, credential: string) {
    return {
      credential,
      outboundContainerId: await builderContainerId(harness),
      url: 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack',
      method: 'GET',
    };
  }

  async function deliveredAlias(harness: Harness, auth: RunnerAuth): Promise<string> {
    const input = await harness.stub.runnerInput(auth);
    if ('refused' in input || !input.git) throw new Error('Builder input refused');
    return input.git.token;
  }

  it('delivers an alias, never the repository token, and resolves it for the builder only', async () => {
    const h = await setup();
    const { auth } = await readyBuild(h);
    const input = await h.stub.runnerInput(auth);
    if ('refused' in input) throw new Error('Builder input refused');
    expect(input).toMatchObject({
      retireScm: true,
      git: { url: 'https://github.com/acme/widgets.git', platform: 'github' },
    });
    expect(input.git?.token).toMatch(ALIAS);
    // The member authorization still reads a token; it must never reach the builder.
    expect(JSON.stringify(input)).not.toContain('gh-token');
    expect(await deliveredAlias(h, auth)).toBe(input.git?.token);
    expect(h.broker.githubIssued()).toBe(1);

    const request = await aliasRequest(h, input.git?.token ?? '');
    expect(await resolveOutboundCredential(env, request)).toEqual({
      credential: expect.stringMatching(/^kgh2\./),
    });
    expect(
      await resolveOutboundCredential(env, { ...request, outboundContainerId: 'another-container' })
    ).toBeNull();
    const kilo = createControlPlaneCredential(builderCredentialScope(h.environmentId), 'kilo');
    expect(await resolveOutboundCredential(env, { ...request, credential: kilo })).toBeNull();

    await expect(h.stub.runnerRetireScm(auth)).resolves.toBe('ok');
    await expect(h.stub.runnerRetireScm(auth)).resolves.toBe('ok');
    expect(await resolveOutboundCredential(env, request)).toBeNull();
    await expect(h.stub.runnerInput(auth)).resolves.toEqual({ refused: 'gone' });
    await h.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(h);
    expect((await status(h)).latestBuild).toMatchObject({ state: 'succeeded' });
  });

  it('refuses another build alias and an alias of a build that left preparing', async () => {
    const h = await setup();
    const first = await readyBuild(h);
    const firstAlias = await deliveredAlias(h, first.auth);
    await h.stub.runnerResult(first.auth, {
      outcome: 'failed',
      step: 'setup',
      reason: 'setup_failed',
    });
    expect(await resolveOutboundCredential(env, await aliasRequest(h, firstAlias))).toBeNull();
    await drive(h);

    const second = await readyBuild(h);
    const secondAlias = await deliveredAlias(h, second.auth);
    expect(secondAlias).not.toBe(firstAlias);
    expect(await resolveOutboundCredential(env, await aliasRequest(h, firstAlias))).toBeNull();
    expect(await resolveOutboundCredential(env, await aliasRequest(h, secondAlias))).toEqual({
      credential: expect.stringMatching(/^kgh2\./),
    });
  });

  it('fails a ready report while the alias is still live', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    await deliveredAlias(h, auth);
    await expect(
      h.stub.runnerResult(auth, {
        outcome: 'ready',
        commit: 'a'.repeat(40),
        branch: 'main',
        setupDurationMs: 1,
      })
    ).resolves.toEqual({ refused: 'gone' });
    expect((await h.stub.build({ environmentId: h.environmentId, buildId }))?.failureReason).toBe(
      'cleanup_failed'
    );
  });

  it('refuses retirement and a ready report from a runner that never asked for input', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    await expect(h.stub.runnerRetireScm(auth)).resolves.toEqual({ refused: 'gone' });
    await expect(
      h.stub.runnerResult(auth, {
        outcome: 'ready',
        commit: 'a'.repeat(40),
        branch: 'main',
        setupDurationMs: 1,
      })
    ).resolves.toEqual({ refused: 'gone' });
    expect((await h.stub.build({ environmentId: h.environmentId, buildId }))?.failureReason).toBe(
      'cleanup_failed'
    );
  });

  it('confirms a build admitted before repository aliases', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    // A build admitted by the previous Worker has no repository authority state.
    await runInDurableObject(h.stub, async instance => {
      (instance as unknown as { store: BuildStore }).store.setProviderState(buildId, undefined);
    });
    await expect(
      h.stub.runnerResult(auth, {
        outcome: 'ready',
        commit: 'a'.repeat(40),
        branch: 'main',
        setupDurationMs: 1,
      })
    ).resolves.toBe('ok');
    await drive(h);
    expect((await status(h)).latestBuild).toMatchObject({ buildId, state: 'succeeded' });
  });

  it('stores a renewed capability for the next request', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    const alias = await deliveredAlias(h, auth);
    const expired = Date.now() - 1_000;
    await runInDurableObject(h.stub, async instance => {
      const { store } = instance as unknown as { store: BuildStore };
      // Expire the cached capability so the next request renews it at the broker.
      const state = store.providerState(buildId) as {
        scm: { scm: { capability: { issuedAt: number; expiresAt: number } } };
      };
      state.scm.scm.capability.issuedAt = expired - 1_000;
      state.scm.scm.capability.expiresAt = expired;
      store.setProviderState(buildId, state);
    });
    const request = await aliasRequest(h, alias);
    expect(await resolveOutboundCredential(env, request)).toMatchObject({
      credential: expect.any(String),
    });
    const stored = (await runInDurableObject(h.stub, instance =>
      (instance as unknown as { store: BuildStore }).store.providerState(buildId)
    )) as { scm: { scm: { capability: { expiresAt: number } } } };
    expect(stored.scm.scm.capability.expiresAt).toBeGreaterThan(Date.now());
  });

  it.each(['retirement', 'cancellation'] as const)(
    'does not restore authority when %s races a renewal',
    async fence => {
      const h = await setup();
      const { buildId, auth } = await readyBuild(h);
      const alias = await deliveredAlias(h, auth);
      let renewals = 0;
      let release = () => {};
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      await runInDurableObject(h.stub, async instance => {
        const host = instance as unknown as {
          store: BuildStore;
          env: { GIT_TOKEN_SERVICE?: unknown };
        };
        // Expire the cached capability so the next request renews it at the broker.
        const state = host.store.providerState(buildId) as {
          scm: { scm: { capability: { issuedAt: number; expiresAt: number } } };
        };
        state.scm.scm.capability.issuedAt = Date.now() - 2_000;
        state.scm.scm.capability.expiresAt = Date.now() - 1_000;
        host.store.setProviderState(buildId, state);
        host.env.GIT_TOKEN_SERVICE = {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) => {
            renewals += 1;
            await held;
            return h.broker.issueGitHubSessionCapability(params);
          },
        };
      });
      const request = await aliasRequest(h, alias);
      const renewal = resolveOutboundCredential(env, request);
      await vi.waitFor(() => expect(renewals).toBe(1));
      if (fence === 'retirement') {
        await expect(h.stub.runnerRetireScm(auth)).resolves.toBe('ok');
      } else {
        await h.stub.cancel({ environmentId: h.environmentId, buildId });
      }
      const fenced = await runInDurableObject(h.stub, instance =>
        (instance as unknown as { store: BuildStore }).store.providerState(buildId)
      );
      release();
      expect(await renewal).toBeNull();
      // The renewal stored nothing: the state is the one the fence left.
      expect(
        await runInDurableObject(h.stub, instance =>
          (instance as unknown as { store: BuildStore }).store.providerState(buildId)
        )
      ).toEqual(fenced);
      if (fence === 'retirement') expect(fenced).toEqual({ format: 1, scm: 'retired' });
      else expect(await resolveOutboundCredential(env, request)).toBeNull();
    }
  );

  async function deniedScmAfter(change: (harness: Harness) => void, reason: string) {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    const alias = await deliveredAlias(h, auth);
    change(h);
    expect(await resolveOutboundCredential(env, await aliasRequest(h, alias))).toBeNull();
    const stored = await runInDurableObject(h.stub, instance =>
      (instance as unknown as { store: BuildStore }).store.build(buildId)
    );
    expect(stored).toMatchObject({ state: 'stopping', failure_reason: reason });
  }

  it('denies a repository alias and stops the build when actor access is revoked', async () => {
    await deniedScmAfter(h => {
      h.environment.access = 'none';
    }, 'actor_unauthorized');
  });

  it('denies a repository alias and stops the build when the configuration revision changes', async () => {
    await deniedScmAfter(h => {
      h.environment.revision += 1;
    }, 'configuration_changed');
  });

  it('denies a repository alias and stops the build when the environment is deleted', async () => {
    await deniedScmAfter(h => {
      h.environment.deleted = true;
    }, 'environment_deleted');
  });
});

describe('sandbox v1 build admission', () => {
  it('stops a v1 build whose live entitlement is gone before launch', async () => {
    const harness = await setup();
    harness.sandboxV1Admission = async () => ({
      ok: false,
      reason: 'byoc_or_paid_compute_required',
    });
    await expect(
      harness.stub.requestBuild({
        environmentId: harness.environmentId,
        owner: OWNER,
        expectedRevision: harness.environment.revision,
        requestId: crypto.randomUUID(),
        trigger: 'manual',
        actorUserId: 'user-1',
        admission: 'sandbox_v1',
      })
    ).resolves.toMatchObject({ status: 'accepted' });
    await drive(harness);
    expect(await status(harness)).toMatchObject({
      activeBuild: null,
      latestBuild: { state: 'failed', failureReason: 'byoc_or_paid_compute_required' },
    });
    expect(harness.launches).toHaveLength(0);
  });

  it('stops a v1 builder at a lease renewal when its entitlement is gone', async () => {
    const harness = await setup();
    const accepted = await harness.stub.requestBuild({
      environmentId: harness.environmentId,
      owner: OWNER,
      expectedRevision: harness.environment.revision,
      requestId: crypto.randomUUID(),
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    await tick(harness);
    const auth = runnerAuth(harness, accepted.buildId);
    // The launch records a renewal; make the next heartbeat due.
    await runInDurableObject(harness.stub, instance => {
      (
        instance as unknown as { coordinator: { lastLeaseRenewalAt: number } }
      ).coordinator.lastLeaseRenewalAt = 0;
    });
    harness.sandboxV1Admission = async () => ({
      ok: false,
      reason: 'byoc_or_paid_compute_required',
    });
    await expect(harness.stub.runnerEvents(auth, { sequence: 1, logs: ['x'] })).resolves.toEqual({
      action: 'cancel',
    });
    await drive(harness);
    expect(await status(harness)).toMatchObject({
      activeBuild: null,
      latestBuild: { state: 'failed', failureReason: 'byoc_or_paid_compute_required' },
    });
  });

  it('retries an unavailable entitlement lookup instead of launching or stopping', async () => {
    const harness = await setup();
    harness.sandboxV1Admission = async () => ({
      ok: false,
      reason: 'billing_policy_unavailable',
      retryable: true,
    });
    await harness.stub.requestBuild({
      environmentId: harness.environmentId,
      owner: OWNER,
      expectedRevision: harness.environment.revision,
      requestId: crypto.randomUUID(),
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    await tick(harness);
    expect(harness.launches).toHaveLength(0);
    expect((await status(harness)).activeBuild?.state).toBe('preparing');
    expect(harness.logs).toContainEqual({
      message: 'Environment build entitlement check is unavailable; retrying',
      fields: expect.objectContaining({ reason: 'billing_policy_unavailable' }),
    });
    harness.sandboxV1Admission = async () => ({ ok: true });
    await tick(harness);
    expect(harness.launches).toHaveLength(1);
  });

  it.each([
    { refusal: { reason: 'byoc_or_paid_compute_required', retryable: false }, skip: 'unsupported' },
    { refusal: { reason: 'billing_policy_unavailable', retryable: true }, skip: 'unavailable' },
  ])(
    'refuses a session-triggered v1 build with no live entitlement: $skip',
    async ({ refusal, skip }) => {
      const harness = await setup();
      harness.sandboxV1Admission = async () => ({ ok: false, ...refusal });
      await expect(
        harness.stub.resolveSnapshot({
          reference: reference(harness),
          actorUserId: 'user-1',
          provider: 'cloudflare-containers',
          admission: 'sandbox_v1',
        })
      ).resolves.toMatchObject({ admission: { status: 'skipped', reason: skip } });
      expect(await status(harness)).toMatchObject({ activeBuild: null, latestBuild: null });
    }
  );

  it('rechecks a session-triggered v1 build before launch', async () => {
    const harness = await setup();
    await expect(
      harness.stub.resolveSnapshot({
        reference: reference(harness),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
        admission: 'sandbox_v1',
      })
    ).resolves.toMatchObject({ admission: { status: 'admitted' } });
    harness.sandboxV1Admission = async () => ({
      ok: false,
      reason: 'byoc_or_paid_compute_required',
      retryable: false,
    });
    await drive(harness);
    expect(harness.launches).toHaveLength(0);
    expect(await status(harness)).toMatchObject({
      latestBuild: { state: 'failed', failureReason: 'byoc_or_paid_compute_required' },
    });
  });

  it('leaves a legacy build on its existing launch path', async () => {
    const harness = await setup();
    harness.sandboxV1Admission = async () => ({
      ok: false,
      reason: 'byoc_or_paid_compute_required',
    });
    await manualBuild(harness);
    await tick(harness);
    expect(harness.launches).toHaveLength(1);
  });

  it('records fresh admission on launch and reuses it for running rechecks', async () => {
    const harness = await setup();
    const calls: Array<{ recordedAdmission: boolean }> = [];
    harness.sandboxV1Admission = async input => {
      calls.push({ recordedAdmission: input.recordedAdmission });
      return { ok: true, admission: { policy: 'exempt', admitted: true } };
    };
    harness.billingAdmission = async () => ({ billingGeneration: 'gen-1' });
    harness.billingGeneration = async () => 'gen-1';
    const accepted = await harness.stub.requestBuild({
      environmentId: harness.environmentId,
      owner: OWNER,
      expectedRevision: harness.environment.revision,
      requestId: crypto.randomUUID(),
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    const readBillingAdmission = () =>
      runInDurableObject(
        harness.stub,
        async instance =>
          (instance as unknown as { store: BuildStore }).store.build(accepted.buildId)
            ?.billing_admission ?? null
      );
    expect(await readBillingAdmission()).toBeNull();
    expect(calls).toHaveLength(0);

    await tick(harness);
    expect(calls).toEqual([{ recordedAdmission: false }]);
    expect(parseBuildBillingAdmission(await readBillingAdmission())).toEqual({
      admitted: true,
      policy: 'exempt',
      billingGeneration: 'gen-1',
    });

    const auth = runnerAuth(harness, accepted.buildId);
    await runInDurableObject(harness.stub, instance => {
      (
        instance as unknown as { coordinator: { lastLeaseRenewalAt: number } }
      ).coordinator.lastLeaseRenewalAt = 0;
    });
    await expect(harness.stub.runnerEvents(auth, { sequence: 1, logs: ['x'] })).resolves.toEqual({
      action: 'continue',
    });
    expect(calls).toEqual([{ recordedAdmission: false }, { recordedAdmission: true }]);
  });

  it('requires fresh admission and a new record after a replacement generation', async () => {
    const harness = await setup();
    const calls: Array<{ recordedAdmission: boolean }> = [];
    harness.sandboxV1Admission = async input => {
      calls.push({ recordedAdmission: input.recordedAdmission });
      return { ok: true, admission: { policy: 'charged', admitted: true } };
    };
    harness.billingAdmission = async () => ({ billingGeneration: 'gen-1' });
    harness.billingGeneration = async () => 'gen-1';
    const accepted = await harness.stub.requestBuild({
      environmentId: harness.environmentId,
      owner: OWNER,
      expectedRevision: harness.environment.revision,
      requestId: crypto.randomUUID(),
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    await tick(harness);
    const auth = runnerAuth(harness, accepted.buildId);
    harness.billingGeneration = async () => 'gen-2';
    await runInDurableObject(harness.stub, instance => {
      (
        instance as unknown as { coordinator: { lastLeaseRenewalAt: number } }
      ).coordinator.lastLeaseRenewalAt = 0;
    });
    await expect(harness.stub.runnerEvents(auth, { sequence: 1, logs: ['x'] })).resolves.toEqual({
      action: 'continue',
    });
    expect(calls).toEqual([{ recordedAdmission: false }, { recordedAdmission: false }]);
    const row = await runInDurableObject(
      harness.stub,
      async instance =>
        (instance as unknown as { store: BuildStore }).store.build(accepted.buildId)
          ?.billing_admission ?? null
    );
    expect(parseBuildBillingAdmission(row)?.billingGeneration).toBe('gen-2');
  });

  it('defers a running builder renewal when its billing generation cannot be read', async () => {
    const harness = await setup();
    harness.sandboxV1Admission = async () => ({
      ok: true,
      admission: { policy: 'charged', admitted: true },
    });
    harness.billingAdmission = async () => ({ billingGeneration: 'gen-1' });
    harness.billingGeneration = async () => 'gen-1';
    const accepted = await harness.stub.requestBuild({
      environmentId: harness.environmentId,
      owner: OWNER,
      expectedRevision: harness.environment.revision,
      requestId: crypto.randomUUID(),
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    await tick(harness);
    const auth = runnerAuth(harness, accepted.buildId);
    harness.billingGeneration = async () => {
      throw new Error('projection failed');
    };
    await runInDurableObject(harness.stub, instance => {
      (
        instance as unknown as { coordinator: { lastLeaseRenewalAt: number } }
      ).coordinator.lastLeaseRenewalAt = 0;
    });
    await expect(harness.stub.runnerEvents(auth, { sequence: 1, logs: ['x'] })).resolves.toEqual({
      action: 'continue',
    });
    expect(harness.logs).toContainEqual({
      message: 'Environment build entitlement check is unavailable; retrying',
      fields: expect.objectContaining({ reason: 'billing_generation_unavailable' }),
    });
    expect((await status(harness)).activeBuild?.state).toBe('preparing');
  });

  it('remembers a coalesced request id after its build ends', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);
    const coalescedId = crypto.randomUUID();
    await expect(
      harness.stub.requestBuild({
        environmentId: harness.environmentId,
        owner: OWNER,
        expectedRevision: harness.environment.revision,
        requestId: coalescedId,
        trigger: 'manual',
        actorUserId: 'user-1',
        admission: 'sandbox_v1',
      })
    ).resolves.toEqual({ status: 'accepted', buildId, created: false });
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);
    await expect(
      harness.stub.requestBuild({
        environmentId: harness.environmentId,
        owner: OWNER,
        expectedRevision: harness.environment.revision,
        requestId: coalescedId,
        trigger: 'manual',
        actorUserId: 'user-1',
        admission: 'sandbox_v1',
      })
    ).resolves.toEqual({ status: 'accepted', buildId, created: false });
    expect(harness.launches).toHaveLength(1);
  });

  it('records a receipt only for a request that asks for reconciliation', async () => {
    const legacy = await setup();
    const legacyId = crypto.randomUUID();
    const accepted = await manualBuild(legacy, legacyId);
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    await expect(
      legacy.stub.acceptedBuild({ environmentId: legacy.environmentId, requestId: legacyId })
    ).resolves.toEqual({ kind: 'none' });

    const reconciled = await setup();
    const reconciledId = crypto.randomUUID();
    const v1 = await reconciled.stub.requestBuild({
      environmentId: reconciled.environmentId,
      owner: OWNER,
      expectedRevision: reconciled.environment.revision,
      requestId: reconciledId,
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    if (v1.status !== 'accepted') throw new Error('build not accepted');
    await expect(
      reconciled.stub.acceptedBuild({
        environmentId: reconciled.environmentId,
        requestId: reconciledId,
      })
    ).resolves.toEqual({ kind: 'accepted', buildId: v1.buildId });
  });

  it('expires a request receipt on lookup, without another build', async () => {
    const harness = await setup();
    const requestId = crypto.randomUUID();
    await runInDurableObject(harness.stub, async instance => {
      const store = (instance as unknown as { store: BuildStore }).store;
      store.insertRequestReceipt(requestId, crypto.randomUUID(), Date.now() - 25 * 60 * 60 * 1000);
    });
    // No later build request: the lookup itself must enforce the window.
    await expect(
      harness.stub.acceptedBuild({ environmentId: harness.environmentId, requestId })
    ).resolves.toEqual({ kind: 'none' });
  });
});

describe('build egress allowlist', () => {
  it('passes a self-hosted GitLab repository URL for a V1 allowlist build', async () => {
    const h = await setup();
    h.v1Repository = {
      platform: 'gitlab',
      cloneUrl: 'https://gitlab.example.com/team/repository.git',
    };
    h.egressMode = 'allowlist';
    h.egressAllowlist = ['registry.example.com'];
    await readyBuild(h);
    expect(h.launches).toHaveLength(1);
    expect(h.launches[0]?.egressAllowlist).toEqual(['registry.example.com']);
    expect(h.launches[0]?.repositoryUrls).toEqual([
      'https://gitlab.example.com/team/repository.git',
    ]);
  });

  it('passes every repository URL for a V2 allowlist build', async () => {
    const h = await setup();
    h.repositories = [
      {
        identity: { platform: 'gitlab', cloneUrl: 'https://gitlab.one.example/team/one.git' },
        repoFullName: 'team/one',
        leaf: 'one',
      },
      {
        identity: { platform: 'gitlab', cloneUrl: 'https://gitlab.two.example/team/two.git' },
        repoFullName: 'team/two',
        leaf: 'two',
      },
    ];
    h.egressMode = 'allowlist';
    h.egressAllowlist = ['registry.example.com'];
    await readyBuild(h);
    expect(h.launches).toHaveLength(1);
    expect(h.launches[0]?.egressAllowlist).toEqual(['registry.example.com']);
    expect(h.launches[0]?.repositoryUrls).toEqual([
      'https://gitlab.one.example/team/one.git',
      'https://gitlab.two.example/team/two.git',
    ]);
  });
});

describe('environment build lifecycle', () => {
  it.each([
    ['account_blocked', () => new ContainerAccountBlockedError()],
    ['billing_unavailable', () => new ContainerCapacityUnavailableError()],
  ] as const)(
    'settles %s during queue admission and permits a later build',
    async (reason, error) => {
      const h = await setup();
      await manualBuild(h);
      h.accountError = error();
      await tick(h);
      expect(await status(h)).toMatchObject({
        activeBuild: null,
        latestBuild: { state: 'failed', failureReason: reason },
      });
      expect(h.launches).toHaveLength(0);
      h.accountError = undefined;
      await readyBuild(h);
      expect(h.launches).toHaveLength(1);
    }
  );

  it.each([
    ['account_blocked', () => new ContainerAccountBlockedError()],
    ['billing_unavailable', () => new ContainerCapacityUnavailableError()],
  ] as const)(
    'cleans up %s during publication and permits a later build',
    async (reason, error) => {
      const h = await setup();
      const { auth } = await servedBuild(h);
      await h.stub.runnerResult(auth, {
        outcome: 'ready',
        commit: 'a'.repeat(40),
        branch: 'main',
        setupDurationMs: 1,
      });
      h.accountError = error();
      await drive(h);
      expect(await status(h)).toMatchObject({
        activeBuild: null,
        published: null,
        latestBuild: { state: 'failed', failureReason: reason, cleanup: 'confirmed' },
      });
      expect(h.stops.map(stop => stop.allocationId)).toEqual([auth.allocationId]);
      h.accountError = undefined;
      await readyBuild(h);
      expect(h.launches).toHaveLength(2);
    }
  );

  it('settles a billing admission when cancellation wins before launch', async () => {
    const h = await setup();
    const accepted = await manualBuild(h);
    if (accepted.status !== 'accepted') throw new Error('not accepted');
    const admitted: BuilderAllocation[] = [];
    await runInDurableObject(h.stub, (instance: EnvironmentBuild) => {
      const coordinator = (instance as unknown as { coordinator: EnvironmentBuildCoordinator })
        .coordinator;
      h.billingAdmission = async allocation => {
        admitted.push(allocation);
        await coordinator.cancel(accepted.buildId);
      };
    });
    await tick(h);
    await drive(h);
    expect(admitted).toHaveLength(1);
    expect(h.launches).toHaveLength(0);
    expect(h.stops).toEqual(admitted);
    expect((await status(h)).latestBuild?.state).toBe('canceled');
  });

  it('delays queued retries while the repository token source is unavailable', async () => {
    const h = await setup();
    await manualBuild(h);
    h.gitUnavailable = true;
    const before = Date.now();
    await tick(h);
    expect((await status(h)).activeBuild?.state).toBe('queued');
    expect(h.alarms.at(-1)).toBeGreaterThanOrEqual(before + 30_000);
    h.gitUnavailable = false;
    await tick(h);
    expect(h.launches).toHaveLength(1);
  });

  it('paces publishing retries when repository authorization is unavailable', async () => {
    const h = await setup();
    const { buildId, auth } = await servedBuild(h);
    await h.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    h.gitUnavailable = true;
    const before = Date.now();
    await tick(h);
    expect((await status(h)).activeBuild?.state).toBe('publishing');
    const firstAlarm = h.alarms.at(-1);
    expect(firstAlarm).toBeGreaterThanOrEqual(before + 30_000);
    expect(firstAlarm).toBeLessThanOrEqual(Date.now() + 30_000);
    const deadline = Date.now() + 10_000;
    await runInDurableObject(h.stub, async instance => {
      (instance as unknown as { store: BuildStore }).store.update(buildId, {
        deadline_at: deadline,
      });
    });
    await tick(h);
    expect((await status(h)).activeBuild?.state).toBe('publishing');
    expect(h.alarms.at(-1)).toBe(deadline);
    h.gitUnavailable = false;
    await tick(h);
    const published = await status(h);
    expect(published.activeBuild?.state).toBe('stopping');
    expect(published.published).toMatchObject({ buildId });
    await drive(h);
    expect(await status(h)).toMatchObject({
      activeBuild: null,
      latestBuild: { buildId, state: 'succeeded' },
    });
    expect(h.stops.map(stop => stop.allocationId)).toEqual([auth.allocationId]);
  });

  it('returns recent log output when no page cursor is supplied', async () => {
    const h = await setup();
    const { buildId, auth } = await readyBuild(h);
    await h.stub.runnerEvents(auth, {
      sequence: 0,
      logs: Array.from({ length: 512 }, (_, i) => `line ${i}`),
    });
    await h.stub.runnerEvents(auth, { sequence: 1, logs: ['failure detail at the end'] });
    const tail = await h.stub.logs({ environmentId: h.environmentId, buildId, limit: 500 });
    expect(tail?.lines).toHaveLength(500);
    expect(tail?.lines.at(-1)?.text).toBe('failure detail at the end');
    const first = await h.stub.logs({
      environmentId: h.environmentId,
      buildId,
      cursor: 0,
      limit: 10,
    });
    expect(first?.lines[0]?.text).toBe('line 0');
  });

  it('builds without a chat, publishes the snapshot and stops the exact builder', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);

    expect(harness.launches).toHaveLength(1);
    expect(harness.launches[0]?.runner).toEqual({
      url: `https://worker.test/environment-build/${harness.environmentId}/${buildId}`,
      credential: auth.credential,
    });
    expect(harness.launches[0]?.allocation.instance).toBe('standard-4');

    const input = await harness.stub.runnerInput(auth);
    expect(input).toMatchObject({
      buildId,
      directory: '/workspace/app',
      commands: ['pnpm install'],
      env: { PLAIN: 'value', TOKEN: 'secret-value' },
      secretKeys: ['TOKEN'],
      git: { url: 'https://github.com/acme/widgets.git', platform: 'github' },
      retireScm: true,
    });
    await expect(
      harness.stub.runnerEvents(auth, { sequence: 0, step: 'setup', logs: ['installing'] })
    ).resolves.toEqual({ action: 'continue' });
    await expect(harness.stub.runnerRetireScm(auth)).resolves.toBe('ok');
    await expect(
      harness.stub.runnerResult(auth, {
        outcome: 'ready',
        commit: 'a'.repeat(40),
        branch: 'main',
        setupDurationMs: 1234,
      })
    ).resolves.toBe('ok');
    await drive(harness);

    const done = await status(harness);
    expect(done.activeBuild).toBeNull();
    expect(done.latestBuild).toMatchObject({
      buildId,
      state: 'succeeded',
      sourceCommit: 'a'.repeat(40),
      setupDurationMs: 1234,
      cleanup: 'confirmed',
    });
    expect(done.published).toMatchObject({ buildId, revision: 1, stale: null, size: 42 });
    expect(harness.stops.map(stop => stop.allocationId)).toEqual([auth.allocationId]);
    expect(harness.captures).toHaveLength(1);
    const logs = await harness.stub.logs({
      environmentId: harness.environmentId,
      buildId,
      cursor: 0,
      limit: 10,
    });
    expect(logs).toMatchObject({ lines: [{ seq: 1, text: 'installing' }], complete: true });
    // Secrets are not readable once the allocation is gone.
    await expect(harness.stub.runnerInput(auth)).resolves.toEqual({ refused: 'gone' });
  });

  it('deduplicates requests and refuses a second revision while a build runs', async () => {
    const harness = await setup();
    const requestId = crypto.randomUUID();
    const first = await manualBuild(harness, requestId);
    expect(first).toMatchObject({ status: 'accepted', created: true });
    await expect(manualBuild(harness, requestId)).resolves.toEqual({
      ...first,
      created: false,
    });
    await expect(manualBuild(harness)).resolves.toMatchObject({
      status: 'accepted',
      created: false,
    });

    harness.environment.revision = 2;
    await expect(manualBuild(harness)).resolves.toMatchObject({
      status: 'conflict',
      reason: 'build_in_progress',
    });
    // A stale expected revision is refused before any build is created.
    await runInDurableObject(harness.stub, async () => undefined);
  });

  it('refuses a build whose resolved target differs from the admitted target', async () => {
    const harness = await setup();
    await expect(
      harness.stub.requestBuild({
        environmentId: harness.environmentId,
        owner: OWNER,
        expectedRevision: harness.environment.revision,
        requestId: crypto.randomUUID(),
        trigger: 'manual',
        actorUserId: 'user-1',
        expectedTarget: { provider: 'cloudflare-containers', instance: 'standard-3' },
      })
    ).resolves.toEqual({ status: 'rejected', reason: 'unsupported_provider' });
    expect(harness.launches).toHaveLength(0);
  });

  it('applies a replayed event batch once and ignores a replayed result', async () => {
    const harness = await setup();
    const { buildId, auth } = await servedBuild(harness);
    await harness.stub.runnerEvents(auth, { sequence: 3, logs: ['one'] });
    await harness.stub.runnerEvents(auth, { sequence: 3, logs: ['one'] });
    await harness.stub.runnerEvents(auth, { sequence: 4, logs: ['two'] });
    const ready = {
      outcome: 'ready' as const,
      commit: 'b'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    };
    await harness.stub.runnerResult(auth, ready);
    await harness.stub.runnerResult(auth, ready);
    await drive(harness);

    const logs = await harness.stub.logs({
      environmentId: harness.environmentId,
      buildId,
      cursor: 0,
      limit: 10,
    });
    expect(logs?.lines.map(line => line.text)).toEqual(['one', 'two']);
    expect(harness.captures).toHaveLength(1);
  });

  it('refuses a builder with another credential or allocation', async () => {
    const harness = await setup();
    const { auth } = await readyBuild(harness);

    await expect(harness.stub.runnerInput({ ...auth, credential: 'forged' })).resolves.toEqual({
      refused: 'unauthorized',
    });
    await expect(
      harness.stub.runnerEvents({ ...auth, allocationId: crypto.randomUUID() }, { sequence: 0 })
    ).resolves.toEqual({ refused: 'unauthorized' });
  });

  it('reads a lost capture reply back by its capture id and never snapshots twice', async () => {
    const harness = await setup();
    const { auth } = await servedBuild(harness);
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'c'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    // The first capture reply is lost after the platform stored the result.
    let lost = true;
    const stored = harness.captureResult;
    harness.captureResult = captureId => {
      if (lost) {
        lost = false;
        throw new Error('reply lost');
      }
      return stored(captureId);
    };
    await tick(harness);
    expect((await status(harness)).activeBuild?.state).toBe('capturing');
    await drive(harness);

    expect((await status(harness)).published).not.toBeNull();
    const ids = new Set(harness.captures.map(capture => capture.captureId));
    expect(ids.size).toBe(1);
  });

  it('fails an uncertain capture without replacing the published snapshot', async () => {
    const harness = await setup();
    const first = await servedBuild(harness);
    await harness.stub.runnerResult(first.auth, {
      outcome: 'ready',
      commit: 'd'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);
    const published = (await status(harness)).published;

    harness.captureResult = () => ({ status: 'failed', reason: 'uncertain' });
    const second = await servedBuild(harness);
    await harness.stub.runnerResult(second.auth, {
      outcome: 'ready',
      commit: 'e'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);

    const after = await status(harness);
    expect(after.latestBuild).toMatchObject({
      buildId: second.buildId,
      state: 'failed',
      failureReason: 'capture_uncertain',
    });
    expect(after.published).toEqual(published);
  });

  it('makes a build obsolete when the configuration changes during it', async () => {
    const harness = await setup();
    const { buildId, auth } = await servedBuild(harness);
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'f'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    harness.environment.revision = 2;
    await drive(harness);

    const after = await status(harness);
    expect(after.latestBuild).toMatchObject({
      buildId,
      state: 'obsolete',
      failureReason: 'configuration_changed',
    });
    expect(after.published).toBeNull();
    expect(harness.stops).toHaveLength(1);
  });

  describe('multi-repository environment', () => {
    const members = [referenceRepository('acme/api'), referenceRepository('acme/web')];

    it('admits a queued build whose environment reference carries repositories', async () => {
      const harness = await setup();
      harness.repositories = members;
      const accepted = await manualBuild(harness);
      if (accepted.status !== 'accepted') throw new Error('not accepted');
      await tick(harness);

      expect(harness.launches).toHaveLength(1);
      const { activeBuild } = await status(harness);
      expect(activeBuild).toMatchObject({ buildId: accepted.buildId, state: 'preparing' });
    });

    it.each([
      ['one repository', ['acme/api'], '/workspace/api', ['/workspace/api']],
      [
        'several repositories',
        ['acme/api', 'acme/web'],
        '/workspace',
        ['/workspace/api', '/workspace/web'],
      ],
    ])(
      'builds %s at the layout a session has, publishes one commit each and restores it',
      async (_label, names, cwd, directories) => {
        const harness = await setup();
        harness.repositories = names.map(referenceRepository);
        const { buildId, auth } = await readyBuild(harness);

        const input = await harness.stub.runnerInput(auth);
        expect(input).toMatchObject({
          directory: cwd,
          members: directories.map((directory, index) => ({
            directory,
            repoFullName: names[index],
          })),
        });
        expect(input).not.toHaveProperty('git');
        await expect(harness.stub.runnerRetireScm(auth)).resolves.toBe('ok');

        const commits = names.map((_name, index) => String(index + 1).repeat(40));
        await harness.stub.runnerResult(auth, {
          outcome: 'ready',
          members: {
            members: names.map((repoFullName, index) => ({
              repoFullName,
              commit: commits[index] ?? '',
              branch: 'main',
            })),
          },
          setupDurationMs: 1,
        });
        await drive(harness);

        const done = await status(harness);
        expect(done.latestBuild).toMatchObject({
          buildId,
          state: 'succeeded',
          sourceCommit: null,
          sourceBranch: null,
        });
        expect(done.published).toMatchObject({
          buildId,
          sourceCommit: null,
          sourceBranch: null,
          repositories: names.map((repoFullName, index) => ({
            repoFullName,
            commit: commits[index],
          })),
        });
        const session = {
          environmentId: harness.environmentId,
          owner: OWNER,
          configurationRevision: harness.environment.revision,
          repositories: harness.repositories.map(repository => ({
            ...repository,
            branch: 'kilo/session',
          })),
        };
        expect(
          (
            await harness.stub.resolveSnapshot({
              reference: session,
              actorUserId: 'user-1',
              provider: 'cloudflare-containers',
            })
          ).snapshot
        ).toMatchObject({ buildId });
        const persisted = await runInDurableObject(harness.stub, instance => {
          const host = instance as unknown as { store: BuildStore };
          return host.store.published();
        });
        expect(persisted).toMatchObject({
          repositories: names.map(repoFullName => ({
            repoFullName,
            identity: referenceRepository(repoFullName).identity,
          })),
        });
        expect(
          (
            await harness.stub.resolveSnapshot({
              reference: {
                ...session,
                configurationRevision: session.configurationRevision + 1,
                repositories: session.repositories.map((repository, index) =>
                  index === 0
                    ? {
                        ...repository,
                        identity: {
                          platform: 'gitlab' as const,
                          cloneUrl: `https://gitlab.com/${repository.repoFullName}.git`,
                        },
                      }
                    : repository
                ),
              },
              actorUserId: 'user-1',
              provider: 'cloudflare-containers',
            })
          ).snapshot
        ).toBeNull();
      }
    );

    it('makes a queued build obsolete when a repository is removed', async () => {
      const harness = await setup();
      harness.repositories = members;
      const accepted = await manualBuild(harness);
      if (accepted.status !== 'accepted') throw new Error('not accepted');
      harness.repositories = members.slice(0, 1);
      await tick(harness);

      expect(harness.launches).toHaveLength(0);
      expect((await status(harness)).latestBuild).toMatchObject({
        buildId: accepted.buildId,
        state: 'obsolete',
        failureReason: 'configuration_changed',
      });
    });
  });

  it('ignores a deletion notice for a draft that is still stored', async () => {
    const harness = await setup();
    harness.environment.draft = true;
    await harness.stub.environmentDeleted({ environmentId: harness.environmentId });

    harness.environment.draft = false;
    await expect(manualBuild(harness)).resolves.toMatchObject({ status: 'accepted' });
  });

  it('stops a build when the environment is deleted and refuses new admission', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);
    harness.environment.deleted = true;
    await harness.stub.environmentDeleted({ environmentId: harness.environmentId });
    await drive(harness);

    const after = await status(harness);
    expect(after.latestBuild).toMatchObject({ buildId, state: 'obsolete' });
    // A late builder result cannot publish into a deleted environment.
    await expect(
      harness.stub.runnerResult(auth, {
        outcome: 'ready',
        commit: 'a'.repeat(40),
        branch: 'main',
        setupDurationMs: 1,
      })
    ).resolves.toEqual({ refused: 'gone' });
    expect((await status(harness)).published).toBeNull();
    await expect(manualBuild(harness)).resolves.toEqual({
      status: 'rejected',
      reason: 'not_found',
    });
  });

  it('cancels the exact allocation and tells the builder to stop', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);

    await expect(
      harness.stub.cancel({ environmentId: harness.environmentId, buildId })
    ).resolves.toEqual({ status: 'canceling' });
    await expect(harness.stub.runnerEvents(auth, { sequence: 1 })).resolves.toEqual({
      action: 'cancel',
    });
    await drive(harness);

    expect((await status(harness)).latestBuild).toMatchObject({ buildId, state: 'canceled' });
    expect(harness.stops.map(stop => stop.allocationId)).toEqual([auth.allocationId]);
  });

  it('fails a builder that stops reporting', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);
    await harness.stub.runnerEvents(auth, { sequence: 0 });
    await runInDurableObject(harness.stub, async (instance: EnvironmentBuild) => {
      const host = instance as unknown as { store: BuildStore };
      host.store.update(buildId, { last_heartbeat_at: Date.now() - 120_000 });
    });
    await drive(harness);

    expect((await status(harness)).latestBuild).toMatchObject({
      buildId,
      state: 'failed',
      failureReason: 'builder_lost',
    });
  });

  it('blocks a new build until an unconfirmed stop is confirmed', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);
    harness.stopResult = 'retryable';
    await harness.stub.runnerResult(auth, {
      outcome: 'failed',
      step: 'setup',
      reason: 'setup_failed',
    });
    await tick(harness);

    expect((await status(harness)).activeBuild).toMatchObject({
      buildId,
      state: 'stopping',
      outcome: 'failed',
      cleanup: 'pending',
    });
    await expect(manualBuild(harness)).resolves.toMatchObject({
      status: 'conflict',
      reason: 'cleanup_pending',
    });
    harness.stopResult = 'terminal';
    await runInDurableObject(harness.stub, async (instance: EnvironmentBuild) => {
      (instance as unknown as { store: BuildStore }).store.update(buildId, { next_cleanup_at: 0 });
    });
    await drive(harness);
    expect((await status(harness)).latestBuild).toMatchObject({ buildId, state: 'failed' });
  });

  it('bounds the stored log of one build', async () => {
    const harness = await setup();
    const { buildId, auth } = await readyBuild(harness);
    const line = 'x'.repeat(8_000);
    let sequence = 0;
    for (let written = 0; written <= MAX_BUILD_LOG_BYTES; written += line.length * 100) {
      await harness.stub.runnerEvents(auth, {
        sequence: sequence++,
        logs: Array.from({ length: 100 }, () => line),
      });
    }
    const logs = await harness.stub.logs({
      environmentId: harness.environmentId,
      buildId,
      cursor: 0,
      limit: 1000,
    });
    expect(logs?.truncated).toBe(true);
    expect(logs?.lines.at(-1)?.text).toContain('truncated');
    const bytes = logs?.lines.reduce((sum, entry) => sum + entry.text.length, 0) ?? 0;
    expect(bytes).toBeLessThanOrEqual(MAX_BUILD_LOG_BYTES + 100);
  });
});

describe('running build actor access', () => {
  const revoke = (harness: Harness, kind: 'revoked' | 'blocked') => {
    if (kind === 'revoked') harness.environment.access = 'none';
    else harness.accountError = new ContainerAccountBlockedError();
  };

  const failureReason = (kind: 'revoked' | 'blocked') =>
    kind === 'revoked' ? 'actor_unauthorized' : 'account_blocked';

  const expireLeaseRenewal = (harness: Harness) =>
    runInDurableObject(harness.stub, instance => {
      (
        instance as unknown as { coordinator: { lastLeaseRenewalAt: number } }
      ).coordinator.lastLeaseRenewalAt = 0;
    });

  it.each(['revoked', 'blocked'] as const)(
    'stops a %s preparing build before renewing its lease',
    async kind => {
      const harness = await setup();
      const { buildId, auth } = await readyBuild(harness);
      revoke(harness, kind);
      await expireLeaseRenewal(harness);

      await tick(harness);

      expect(await status(harness)).toMatchObject({
        activeBuild: {
          buildId,
          state: 'stopping',
          failureReason: failureReason(kind),
        },
      });
      expect(harness.renewals).toEqual([]);
      await drive(harness);
      expect(await status(harness)).toMatchObject({
        activeBuild: null,
        latestBuild: {
          buildId,
          state: 'failed',
          failureReason: failureReason(kind),
        },
      });
      expect(harness.stops.map(stop => stop.allocationId)).toEqual([auth.allocationId]);
    }
  );

  it.each(['revoked', 'blocked'] as const)(
    'cancels a %s runner heartbeat without renewing its lease',
    async kind => {
      const harness = await setup();
      const { buildId, auth } = await readyBuild(harness);
      revoke(harness, kind);
      await expireLeaseRenewal(harness);

      await expect(harness.stub.runnerEvents(auth, { sequence: 1, logs: ['x'] })).resolves.toEqual({
        action: 'cancel',
      });

      expect(harness.renewals).toEqual([]);
      expect(await status(harness)).toMatchObject({
        activeBuild: {
          buildId,
          state: 'stopping',
          failureReason: failureReason(kind),
        },
      });
      await drive(harness);
      expect(await status(harness)).toMatchObject({
        activeBuild: null,
        latestBuild: {
          buildId,
          state: 'failed',
          failureReason: failureReason(kind),
        },
      });
    }
  );

  it.each(['revoked', 'blocked'] as const)(
    'stops a %s capturing build before renewing or polling capture',
    async kind => {
      const harness = await setup();
      const { buildId, auth } = await servedBuild(harness);
      await expect(
        harness.stub.runnerResult(auth, {
          outcome: 'ready',
          commit: 'a'.repeat(40),
          branch: 'main',
          setupDurationMs: 1,
        })
      ).resolves.toBe('ok');
      expect((await status(harness)).activeBuild?.state).toBe('capturing');
      revoke(harness, kind);

      await tick(harness);

      expect(harness.renewals).toEqual([]);
      expect(harness.captures).toEqual([]);
      expect(await status(harness)).toMatchObject({
        activeBuild: {
          buildId,
          state: 'stopping',
          failureReason: failureReason(kind),
        },
      });
      await drive(harness);
      expect(await status(harness)).toMatchObject({
        activeBuild: null,
        latestBuild: {
          buildId,
          state: 'failed',
          failureReason: failureReason(kind),
        },
      });
    }
  );
});

describe('environment snapshot resolution', () => {
  const sessionReference = (harness: Harness, revision: number) => ({
    environmentId: harness.environmentId,
    owner: OWNER,
    configurationRevision: revision,
    repository: REPOSITORY,
  });

  const UNSUPPORTED = 'Native containers are not configured';

  it('denies manual and automatic builds while builds are unsupported', async () => {
    const harness = await setup();
    harness.unsupportedReason = UNSUPPORTED;
    expect(await manualBuild(harness)).toEqual({
      status: 'rejected',
      reason: 'unsupported_provider',
    });
    expect(
      await harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 1),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).toEqual({
      snapshot: null,
      reason: 'unsupported',
      admission: { status: 'skipped', reason: 'unsupported' },
    });
    expect(await status(harness)).toMatchObject({
      supported: false,
      unsupportedReason: UNSUPPORTED,
      activeBuild: null,
      published: null,
    });
    expect(harness.launches).toHaveLength(0);
  });

  it('retains a published snapshot but refuses restore once builds become unsupported', async () => {
    const harness = await setup();
    const { auth } = await servedBuild(harness);
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);
    expect((await status(harness)).published).not.toBeNull();
    harness.unsupportedReason = UNSUPPORTED;
    expect(
      await harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 1),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).toMatchObject({
      snapshot: null,
      reason: 'unsupported',
      admission: { status: 'skipped', reason: 'unsupported' },
    });
    expect(await status(harness)).toMatchObject({
      supported: false,
      published: expect.any(Object),
    });
  });

  it('does not launch a queued build once builds become unsupported', async () => {
    const harness = await setup();
    await manualBuild(harness);
    harness.unsupportedReason = UNSUPPORTED;
    await drive(harness);
    expect(harness.launches).toHaveLength(0);
    expect(await status(harness)).toMatchObject({
      activeBuild: null,
      latestBuild: { state: 'obsolete', failureReason: 'snapshots_disabled' },
    });
  });

  it('stops a running builder once builds become unsupported', async () => {
    const harness = await setup();
    await readyBuild(harness);
    harness.unsupportedReason = UNSUPPORTED;
    await drive(harness);
    expect(harness.stops).toHaveLength(1);
    expect(harness.captures).toHaveLength(0);
    expect(await status(harness)).toMatchObject({
      activeBuild: null,
      latestBuild: { state: 'obsolete' },
    });
  });

  it.each(['queued', 'preparing'] as const)(
    'retires a legacy all-in-one build in %s state without capture',
    async buildState => {
      const harness = await setup();
      const accepted = await manualBuild(harness);
      if (accepted.status !== 'accepted') throw new Error('Expected an accepted build');
      if (buildState === 'preparing') await tick(harness);
      await runInDurableObject(harness.stub, async (instance: EnvironmentBuild) => {
        const host = instance as unknown as { store: BuildStore };
        host.store.update(accepted.buildId, { runtime_release: null });
      });
      await drive(harness);
      expect(harness.captures).toHaveLength(0);
      expect(harness.launches).toHaveLength(buildState === 'queued' ? 0 : 1);
      expect(harness.stops).toHaveLength(buildState === 'queued' ? 0 : 1);
      expect(await status(harness)).toMatchObject({
        activeBuild: null,
        published: null,
        latestBuild: { state: 'obsolete', failureReason: 'runtime_changed' },
      });
    }
  );

  it('admits one build however many sessions start without a snapshot', async () => {
    const harness = await setup();
    const first = await harness.stub.resolveSnapshot({
      reference: sessionReference(harness, 1),
      actorUserId: 'user-2',
      provider: 'cloudflare-containers',
    });
    const second = await harness.stub.resolveSnapshot({
      reference: sessionReference(harness, 1),
      actorUserId: 'user-3',
      provider: 'cloudflare-containers',
    });

    expect(first).toMatchObject({
      snapshot: null,
      reason: 'missing',
      admission: { status: 'admitted' },
    });
    expect(second).toMatchObject({
      snapshot: null,
      admission: { status: 'active', buildId: (first.admission as { buildId: string }).buildId },
    });
    expect((await status(harness)).activeBuild).toMatchObject({ trigger: 'session', revision: 1 });
  });

  it('reuses an older snapshot after an edit and admits the current revision', async () => {
    const harness = await setup();
    const { auth } = await servedBuild(harness);
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);
    await expect(
      harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 1),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).resolves.toMatchObject({
      reason: 'eligible',
      snapshot: { revision: 1, stale: null },
      admission: { status: 'not_needed' },
    });

    harness.environment.revision = 2;
    const after = await harness.stub.resolveSnapshot({
      reference: sessionReference(harness, 2),
      actorUserId: 'user-1',
      provider: 'cloudflare-containers',
    });
    expect(after).toMatchObject({
      reason: 'eligible',
      snapshot: { revision: 1, stale: 'revision', baseImage: 'registry.example/runtime-free:1' },
      admission: { status: 'admitted' },
    });
    // An older admitted session never gets a newer snapshot.
    harness.environment.revision = 1;
  });

  it('uses an earlier-image snapshot and admits its replacement', async () => {
    const harness = await setup();
    const { auth } = await servedBuild(harness);
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);

    harness.currentImage = 'registry.example/runtime-free:2';
    await expect(
      harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 1),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).resolves.toMatchObject({
      reason: 'eligible',
      snapshot: {
        revision: 1,
        stale: 'image',
        baseImage: 'registry.example/runtime-free:1',
      },
      currentBaseImage: 'registry.example/runtime-free:2',
      admission: { status: 'admitted' },
      build: { state: 'queued', outcome: null, failureReason: null },
    });
    const view = await status(harness);
    expect(view.published).toMatchObject({ revision: 1, stale: 'image' });
    expect(view.activeBuild).toMatchObject({ trigger: 'session', revision: 1 });
  });

  it('skips admission for a superseded session revision and for a deleted environment', async () => {
    const harness = await setup();
    harness.environment.revision = 3;
    await expect(
      harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 2),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).resolves.toMatchObject({ admission: { status: 'skipped', reason: 'revision_superseded' } });

    harness.environment.deleted = true;
    await harness.stub.environmentDeleted({ environmentId: harness.environmentId });
    await expect(
      harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 3),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).resolves.toMatchObject({ reason: 'deleted', admission: { status: 'skipped' } });
  });

  it('backs off capacity-refused automatic builds and still permits manual recovery', async () => {
    const harness = await setup();
    harness.billingAdmission = async () => {
      throw containerLimitError();
    };
    await harness.stub.resolveSnapshot({
      reference: sessionReference(harness, 1),
      actorUserId: 'user-1',
      provider: 'cloudflare-containers',
    });
    await drive(harness);
    await expect(
      harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 1),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).resolves.toMatchObject({ admission: { status: 'skipped', reason: 'backoff' } });
    expect((await status(harness)).automaticBackoff).toMatchObject({ revision: 1, failures: 1 });
    expect(harness.launches).toHaveLength(0);
    await expect(manualBuild(harness)).resolves.toMatchObject({
      status: 'accepted',
      created: true,
    });
  });

  it('backs off a failed automatic build while a manual build still admits', async () => {
    const harness = await setup();
    const lookup = await harness.stub.resolveSnapshot({
      reference: sessionReference(harness, 1),
      actorUserId: 'user-1',
      provider: 'cloudflare-containers',
    });
    const buildId = (lookup.admission as { buildId: string }).buildId;
    await tick(harness);
    const auth = runnerAuth(harness, buildId);
    await harness.stub.runnerResult(auth, {
      outcome: 'failed',
      step: 'setup',
      reason: 'setup_failed',
    });
    await drive(harness);

    await expect(
      harness.stub.resolveSnapshot({
        reference: sessionReference(harness, 1),
        actorUserId: 'user-1',
        provider: 'cloudflare-containers',
      })
    ).resolves.toMatchObject({ admission: { status: 'skipped', reason: 'backoff' } });
    expect((await status(harness)).automaticBackoff).toMatchObject({ revision: 1, failures: 1 });
    await expect(manualBuild(harness)).resolves.toMatchObject({
      status: 'accepted',
      created: true,
    });
  });

  it('keeps status readable and the snapshot current while the target cannot be resolved', async () => {
    const harness = await setup();
    const { auth } = await servedBuild(harness);
    await harness.stub.runnerResult(auth, {
      outcome: 'ready',
      commit: 'a'.repeat(40),
      branch: 'main',
      setupDurationMs: 1,
    });
    await drive(harness);

    harness.targetError = new Error('resolver unavailable');
    const read = await status(harness);
    expect(read.supported).toBe(true);
    expect(read.published).toMatchObject({ stale: null });
  });

  it('retries a retryable builder launch instead of failing the build', async () => {
    const harness = await setup();
    harness.launchError = new BuilderRetryableError('lost');
    const accepted = await manualBuild(harness);
    if (accepted.status !== 'accepted') throw new Error('not accepted');

    await tick(harness);
    expect(harness.launches).toHaveLength(0);
    expect((await status(harness)).activeBuild?.state).toBe('preparing');

    harness.launchError = null;
    await tick(harness);
    expect(harness.launches).toHaveLength(1);
  });
});

describe('transactional shared builder state', () => {
  it('preserves compute, SCM and archive changes across concurrent completions', async () => {
    const harness = await setup();
    const accepted = await manualBuild(harness);
    if (accepted.status !== 'accepted') throw new Error('Build was not accepted');
    await runInDurableObject(harness.stub, async (instance, state) => {
      const store = (instance as unknown as { store: BuildStore }).store;
      const lifecycle = createBuilderLifecycleState({
        read: () => store.providerState(accepted.buildId),
        write: value => store.setProviderState(accepted.buildId, value),
        transaction: write => state.storage.transactionSync(write),
      });
      await lifecycle.set({ operation: { phase: 'launching' } });
      await Promise.all([
        lifecycle.update(current => ({
          ...(current as Record<string, unknown>),
          scm: { alias: 'synthetic-alias' },
        })),
        lifecycle.update(current => ({
          ...(current as Record<string, unknown>),
          archive: { reservedAt: 100 },
        })),
        lifecycle.update(current => ({
          ...(current as Record<string, unknown>),
          operation: { phase: 'running', id: 'synthetic-compute' },
        })),
      ]);
      expect(store.providerState(accepted.buildId)).toEqual({
        operation: { phase: 'running', id: 'synthetic-compute' },
        scm: { alias: 'synthetic-alias' },
        archive: { reservedAt: 100 },
      });
    });
  });
  it('rejects asynchronous or failed transitions without changing persisted state', async () => {
    const harness = await setup();
    const accepted = await manualBuild(harness);
    if (accepted.status !== 'accepted') throw new Error('Build was not accepted');
    await runInDurableObject(harness.stub, async (instance, state) => {
      const store = (instance as unknown as { store: BuildStore }).store;
      const lifecycle = createBuilderLifecycleState({
        read: () => store.providerState(accepted.buildId),
        write: value => store.setProviderState(accepted.buildId, value),
        transaction: write => state.storage.transactionSync(write),
      });
      await lifecycle.set({ operation: { phase: 'launching' } });
      await expect(lifecycle.update(() => Promise.resolve({ operation: null }))).rejects.toThrow(
        'must be synchronous'
      );
      await expect(
        lifecycle.update(current => {
          delete (current as Record<string, unknown>).operation;
          throw new Error('Synthetic failed transition');
        })
      ).rejects.toThrow('Synthetic failed transition');
      expect(store.providerState(accepted.buildId)).toEqual({ operation: { phase: 'launching' } });
    });
  });
});

describe('environment build alarm fault isolation', () => {
  /** Insert an older stopping build with no allocation so its due cleanup is independent. */
  async function seedOrphanCleanup(harness: Harness, activeBuildId: string): Promise<string> {
    const orphanId = crypto.randomUUID();
    await runInDurableObject(harness.stub, instance => {
      const store = (instance as unknown as { store: BuildStore }).store;
      const active = store.build(activeBuildId);
      if (active === null) throw new Error('active build not found');
      store.insertBuild({
        ...active,
        id: orphanId,
        request_id: crypto.randomUUID(),
        state: 'stopping',
        outcome: 'canceled',
        failure_reason: 'canceled',
        allocation_id: null,
        created_at: active.created_at - 1,
        next_cleanup_at: null,
      });
    });
    return orphanId;
  }

  it('isolates a transient reference failure, runs due cleanups and re-arms the active build', async () => {
    const harness = await setup();
    const accepted = await manualBuild(harness);
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    const orphanId = await seedOrphanCleanup(harness, accepted.buildId);
    harness.referenceErrors.push(new Error('transient environment reference failure'));

    const before = Date.now();
    await expect(tick(harness)).resolves.toBeUndefined();

    expect(await status(harness)).toMatchObject({
      activeBuild: { buildId: accepted.buildId, state: 'queued' },
    });
    expect(harness.launches).toHaveLength(0);
    expect(harness.alarms.at(-1)).toBeGreaterThanOrEqual(before + PREPARING_TICK_MS);
    await runInDurableObject(harness.stub, instance => {
      expect((instance as unknown as { store: BuildStore }).store.build(orphanId)).toMatchObject({
        state: 'canceled',
      });
    });
    expect(
      harness.logs.some(entry => entry.message === 'Environment build alarm step failed; retrying')
    ).toBe(true);

    await tick(harness);
    expect(harness.launches).toHaveLength(1);
    expect((await status(harness)).activeBuild?.state).toBe('preparing');
  });

  it('isolates a transient storage failure during stopping, bounds the retry and cleans up independently', async () => {
    const harness = await setup();
    const { buildId } = await readyBuild(harness);
    await expect(
      harness.stub.cancel({ environmentId: harness.environmentId, buildId })
    ).resolves.toEqual({ status: 'canceling' });
    harness.stopResult = 'retryable';
    const orphanId = await seedOrphanCleanup(harness, buildId);
    await runInDurableObject(harness.stub, instance => {
      const store = (instance as unknown as { store: BuildStore }).store;
      const original = store.transition.bind(store);
      let failed = false;
      store.transition = (...args) => {
        if (!failed) {
          failed = true;
          throw new Error('transient Durable Object storage failure');
        }
        return original(...args);
      };
    });

    const before = Date.now();
    await expect(tick(harness)).resolves.toBeUndefined();

    expect(await status(harness)).toMatchObject({
      activeBuild: { buildId, state: 'stopping' },
    });
    expect(harness.alarms.at(-1)).toBeGreaterThanOrEqual(before + PREPARING_TICK_MS);
    await runInDurableObject(harness.stub, instance => {
      expect((instance as unknown as { store: BuildStore }).store.build(orphanId)).toMatchObject({
        state: 'canceled',
      });
    });

    harness.stopResult = 'terminal';
    await drive(harness);
    expect(await status(harness)).toMatchObject({
      activeBuild: null,
      latestBuild: { buildId, state: 'canceled' },
    });
  });

  it('isolates a snapshot cleanup failure and still advances the active build', async () => {
    const harness = await setup();
    harness.snapshotCleanup = {
      manages: () => true,
      release: async () => 'done',
    };
    const accepted = await manualBuild(harness);
    if (accepted.status !== 'accepted') throw new Error('build not accepted');
    await runInDurableObject(harness.stub, instance => {
      const store = (instance as unknown as { store: BuildStore }).store;
      const original = store.snapshotCleanups.bind(store);
      let failed = false;
      store.snapshotCleanups = () => {
        if (!failed) {
          failed = true;
          throw new Error('transient snapshot cleanup storage failure');
        }
        return original();
      };
    });

    const before = Date.now();
    await expect(tick(harness)).resolves.toBeUndefined();

    expect(harness.launches).toHaveLength(1);
    expect(harness.alarms.at(-1)).toBeGreaterThanOrEqual(before + PREPARING_TICK_MS);
  });
});

describe('environment build admission-alarm fault injection', () => {
  /** Route coordinator alarm writes through the Durable Object's real storage slot. */
  async function useRuntimeAlarm(harness: Harness): Promise<void> {
    await runInDurableObject(harness.stub, instance => {
      const host = instance as unknown as {
        armAlarm(at: number): Promise<void>;
        coordinator: EnvironmentBuildCoordinator;
      };
      const coordinator = host.coordinator as unknown as { deps: CoordinatorDeps };
      coordinator.deps.armAlarm = at => host.armAlarm(at);
    });
  }

  function currentAlarm(harness: Harness): Promise<number | null> {
    return runInDurableObject(harness.stub, (_instance, state) => state.storage.getAlarm());
  }

  /** Move `Date.now()` far forward without waiting on the real clock so alarms stay pending. */
  function futureAdmissionClock(): { target: number; restore: () => void } {
    const target = Date.now() + 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(target);
    return { target, restore: () => clock.mockRestore() };
  }

  it('rejects a failed alarm write without committing the queued build, then retries once', async () => {
    const harness = await setup();
    await useRuntimeAlarm(harness);
    // Keep the admitted wakeup in the future so the runtime cannot consume it before the
    // assertion observes the persisted alarm.
    const clock = futureAdmissionClock();
    try {
      const requestId = crypto.randomUUID();
      let failureArmed = true;
      let restoreSetAlarm: () => void = () => {};
      await runInDurableObject(harness.stub, (_instance, state) => {
        const original = state.storage.setAlarm;
        Object.assign(state.storage, {
          setAlarm: async (at: number | Date) => {
            if (failureArmed) {
              failureArmed = false;
              throw new Error('injected alarm write failure');
            }
            await Reflect.apply(original, state.storage, [at]);
          },
        });
        restoreSetAlarm = () => {
          Object.assign(state.storage, { setAlarm: original });
        };
      });

      await expect(manualBuild(harness, requestId)).rejects.toThrow('injected alarm write failure');
      expect(failureArmed).toBe(false);
      expect(await status(harness)).toMatchObject({ activeBuild: null, latestBuild: null });

      restoreSetAlarm();
      const retried = await manualBuild(harness, requestId);
      expect(retried).toMatchObject({ status: 'accepted', created: true });
      expect(await status(harness)).toMatchObject({
        activeBuild: { state: 'queued' },
      });
      expect(await currentAlarm(harness)).toBe(clock.target);
    } finally {
      clock.restore();
    }
  });

  it('keeps a future wakeup when a crash happens after the admission commit', async () => {
    const harness = await setup();
    await useRuntimeAlarm(harness);
    const clock = futureAdmissionClock();
    try {
      let crashed = false;
      let restoreTransactionSync: () => void = () => {};
      await runInDurableObject(harness.stub, (_instance, state) => {
        const original = state.storage.transactionSync;
        Object.assign(state.storage, {
          transactionSync: <T>(write: () => T): T => {
            const result = Reflect.apply(original, state.storage, [write]) as T;
            if (!crashed) {
              crashed = true;
              throw new Error('injected crash after commit');
            }
            return result;
          },
        });
        restoreTransactionSync = () => {
          Object.assign(state.storage, { transactionSync: original });
        };
      });

      await expect(manualBuild(harness)).rejects.toThrow('injected crash after commit');
      expect(crashed).toBe(true);
      expect(await status(harness)).toMatchObject({ activeBuild: { state: 'queued' } });
      expect(await currentAlarm(harness)).toBe(clock.target);
      restoreTransactionSync();
    } finally {
      clock.restore();
    }
  });

  it('re-arms a missing queued wakeup on acceptedBuild recovery and preserves an earlier valid alarm', async () => {
    const harness = await setup();
    const requestId = crypto.randomUUID();
    const accepted = await harness.stub.requestBuild({
      environmentId: harness.environmentId,
      owner: OWNER,
      expectedRevision: harness.environment.revision,
      requestId,
      trigger: 'manual',
      actorUserId: 'user-1',
      admission: 'sandbox_v1',
    });
    expect(accepted).toMatchObject({ status: 'accepted', created: true });

    // Queue admission uses the fixture's recording alarm; switch to the runtime alarm slot
    // only after the build is queued so its immediate admission alarm cannot race the test.
    await useRuntimeAlarm(harness);
    await runInDurableObject(harness.stub, (_instance, state) => state.storage.deleteAlarm());
    expect(await currentAlarm(harness)).toBeNull();
    const before = Date.now();
    await expect(
      harness.stub.acceptedBuild({ environmentId: harness.environmentId, requestId })
    ).resolves.toMatchObject({ kind: 'accepted' });
    const recovered = await currentAlarm(harness);
    expect(recovered).not.toBeNull();
    expect(recovered!).toBeGreaterThanOrEqual(before + PREPARING_TICK_MS);
    expect(recovered!).toBeLessThanOrEqual(Date.now() + PREPARING_TICK_MS);

    const earlier = Date.now() + 10_000;
    await runInDurableObject(harness.stub, (_instance, state) => state.storage.setAlarm(earlier));
    await harness.stub.acceptedBuild({ environmentId: harness.environmentId, requestId });
    expect(await currentAlarm(harness)).toBe(earlier);
  });

  it.each(['far-first', 'near-first'] as const)(
    'serializes concurrent near-term and expiry alarms (%s) and keeps the earlier wakeup',
    async order => {
      const harness = await setup();
      await useRuntimeAlarm(harness);
      const now = Date.now();
      const near = now + PREPARING_TICK_MS;
      const far = now + 120_000;
      await runInDurableObject(harness.stub, async (instance, state) => {
        const host = instance as unknown as { armAlarm(at: number): Promise<void> };
        const originalGet = state.storage.getAlarm.bind(state.storage);
        const originalSet = state.storage.setAlarm.bind(state.storage);
        let reads = 0;
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>(resolve => {
          releaseFirst = resolve;
        });
        let firstCaptured!: () => void;
        const captured = new Promise<void>(resolve => {
          firstCaptured = resolve;
        });
        Object.assign(state.storage, {
          getAlarm: async () => {
            const value = await originalGet();
            if (reads++ === 0) {
              firstCaptured();
              await firstGate;
            }
            return value;
          },
          setAlarm: async (at: number | Date) => {
            await originalSet(at);
          },
        });
        try {
          const first = host.armAlarm(order === 'far-first' ? far : near);
          await captured;
          const second = host.armAlarm(order === 'far-first' ? near : far);
          // Let an unsynchronized second schedule finish before releasing the first read.
          await new Promise(resolve => setTimeout(resolve, 0));
          releaseFirst();
          await Promise.all([first, second]);
        } finally {
          Object.assign(state.storage, { getAlarm: originalGet, setAlarm: originalSet });
        }
      });
      expect(await currentAlarm(harness)).toBe(near);
    }
  );

  it('keeps a queued build wakeup when secret-read expiry races admission', async () => {
    const harness = await setup();
    await useRuntimeAlarm(harness);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let firstCaptured!: () => void;
    const captured = new Promise<void>(resolve => {
      firstCaptured = resolve;
    });
    let farExpiry = 0;
    await runInDurableObject(harness.stub, async (instance, state) => {
      const originalGet = state.storage.getAlarm.bind(state.storage);
      const originalSet = state.storage.setAlarm.bind(state.storage);
      let reads = 0;
      Object.assign(state.storage, {
        getAlarm: async () => {
          const value = await originalGet();
          if (reads++ === 0) {
            firstCaptured();
            await firstGate;
          }
          return value;
        },
        setAlarm: async (at: number | Date) => {
          await originalSet(at);
        },
      });
      try {
        const before = Date.now();
        farExpiry = before + 120_000;
        const marker = instance.recordSecretRead({
          ownerType: 'user',
          ownerId: 'user-1',
          ttlMs: 120_000,
        });
        await captured;
        const admitted = instance.requestBuild({
          environmentId: harness.environmentId,
          owner: OWNER,
          expectedRevision: harness.environment.revision,
          requestId: crypto.randomUUID(),
          trigger: 'manual',
          actorUserId: 'user-1',
        });
        // Let an unsynchronized build admission finish before releasing the expiry read.
        await new Promise(resolve => setTimeout(resolve, 0));
        releaseFirst();
        await marker;
        await expect(admitted).resolves.toMatchObject({ status: 'accepted', created: true });
      } finally {
        Object.assign(state.storage, { getAlarm: originalGet, setAlarm: originalSet });
      }
    });

    const alarm = await currentAlarm(harness);
    // The near-term wakeup may already have fired while the test observed storage.
    expect(alarm === null || alarm < farExpiry).toBe(true);

    await tick(harness);
    expect(harness.launches).toHaveLength(1);
  });
});

describe('preflight secret-read markers', () => {
  it('prunes its marker through the alarm and leaves later build operations working', async () => {
    const harness = await setup();
    const now = Date.now() + 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await harness.stub.recordSecretRead({ ownerType: 'user', ownerId: 'user-1', ttlMs: 60_000 });
      await expect(
        harness.stub.hasRecentSecretRead({ ownerType: 'user', ownerId: 'user-1' })
      ).resolves.toBe(true);
      // The marker methods bind nothing: no build requested a coordinator yet.
      const bound = await runInDurableObject(harness.stub, instance =>
        (instance as unknown as { store: BuildStore }).store.environment()
      );
      expect(bound).toBeNull();

      clock.mockReturnValue(now + 60_001);
      await expect(runDurableObjectAlarm(harness.stub)).resolves.toBe(true);
      await expect(
        harness.stub.hasRecentSecretRead({ ownerType: 'user', ownerId: 'user-1' })
      ).resolves.toBe(false);

      const accepted = await manualBuild(harness);
      expect(accepted.status).toBe('accepted');
      await tick(harness);
      expect(harness.launches).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });
});
