import { drizzle } from 'drizzle-orm/durable-sqlite';
import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { resolveControlPlaneTimers } from '../../src/shared/control-plane-timers.js';
import {
  env,
  evictAllDurableObjects,
  abortAllDurableObjects,
  reset,
  runInDurableObject,
} from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type {
  ProviderAdapter,
  ProviderLaunchOptions,
  ProviderStartupCommand,
} from '../../src/sandbox-control/provider.js';
import { verifySandboxLaunchCredential } from '../../src/sandbox-control/credential.js';
import { resolveSecret } from '../../src/auth.js';
import {
  readRepositoryLaunch,
  recordRepositoryLaunch,
} from '../../src/control-plane/sandbox/repository-launch.js';
import {
  registerStartupFailureRoute,
  type StartupFailureCode,
} from '../../src/sandbox-control/startup-failure.js';
import { Hono } from 'hono';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import { RUNTIME_BASE_ABI } from '../../src/sandbox-control/runtime-release.js';
import { downloadedStartup } from '../../src/sandbox-control/downloaded-startup.js';
import { runtimeArtifactReleaseKey } from '../../src/sandbox-control/runtime-artifact-keys.js';
import { FakeSessionPeer, createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import {
  createFakeCredentialBroker,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { waitFor } from './wait-for.js';

const namespace = (env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> })
  .SANDBOX_CONTROL;
const workerSecret = (env as unknown as { NEXTAUTH_SECRET: string }).NEXTAUTH_SECRET;
const SESSION = 'workspace_11111111-1111-1111-1111-111111111111';
const TARGET_ORG = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG = '11111111-1111-4111-8111-111111111111';
const SCOPED_SANDBOX = `sbx-${'1'.repeat(48)}`;
const EXCLUDED_SANDBOX = `sbx-${'3'.repeat(48)}`;
const NON_WEB_SANDBOX = `sbx-${'4'.repeat(48)}`;
const ABSENT_PLATFORM_SANDBOX = `sbx-${'5'.repeat(48)}`;
const KILO2_SANDBOX = `sbx-${'6'.repeat(48)}`;
const runtimeEnv = {
  NATIVE_RUNTIME_IMAGE: 'runtime-free',
  RUNTIME_RELEASE_DESCRIPTOR: JSON.stringify({
    format: 1,
    bootstrap: 1,
    platform: { os: 'linux', arch: 'x64', libc: 'glibc', cpu: 'baseline' },
    abi: RUNTIME_BASE_ABI,
    cliVersion: 'kilo2 v0.0.0-v2-13',
    cliExecutable: 'package/bin/kilo2',
    wrapperSdkVersion: '7.8.1',
    protocol: '1',
    artifacts: [
      { role: 'cli', sha256: 'a'.repeat(64), transferBytes: 1, expandedBytes: 1, fileCount: 1 },
      { role: 'control', sha256: 'b'.repeat(64), transferBytes: 1, expandedBytes: 1, fileCount: 1 },
    ],
    caps: { maxTransferBytes: 100, maxExpandedBytes: 100, maxFileCount: 10 },
    inventory: [
      ['cli', 'package/bin/kilo2', 0o755, 1, 'a'.repeat(64)],
      ['control', 'usr/local/bin/wrapper', 0o755, 1, 'b'.repeat(64)],
    ],
  }),
};
const descriptor = runtimeEnv.RUNTIME_RELEASE_DESCRIPTOR;
const scopedEnv = runtimeEnv;

it('loads a hash-selected descriptor through a real R2 binding before rendering startup', async () => {
  const bytes = new TextEncoder().encode(descriptor);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  const bucket = env.RUNTIME_RELEASE_BUCKET;
  if (!bucket) throw new Error('Missing local runtime R2 binding');
  const key = runtimeArtifactReleaseKey(hash);
  const payloadKeys = ['a', 'b'].map(value => 'runtime-artifacts/v1/objects/' + value.repeat(64));
  try {
    await bucket.put(key, bytes);
    for (const payloadKey of payloadKeys) await bucket.put(payloadKey, new Uint8Array([1]));
    const command = await downloadedStartup({
      env: {
        WORKER_URL: 'https://worker.test',
        NEXTAUTH_SECRET: workerSecret,
        RUNTIME_RELEASE_BUCKET: bucket,
      },
      descriptor: hash,
      sandboxId: 'sbx_fixture',
      allocationId: crypto.randomUUID(),
      deadlineAt: Date.now() + 300000,
    });
    // Do not print the command: it contains a short-lived artifact grant.
    expect(command.argv.some(value => value.includes('package/bin/kilo'))).toBe(true);
    expect(command.argv.some(value => value.includes('https://worker.test'))).toBe(true);
  } finally {
    await bucket.delete([key, ...payloadKeys]);
  }
});

function fakeProvider(options: { holdFirst?: boolean; snapshotFailed?: boolean } = {}) {
  const launches: {
    env: Record<string, string>;
    command: ProviderStartupCommand;
    options?: ProviderLaunchOptions;
  }[] = [];
  const releases: (() => void)[] = [];
  const calls = { create: 0, stop: 0, observe: 0, lease: 0 };
  const adapter: ProviderAdapter = {
    async ensureBillingAdmission() {},
    async create(intent) {
      calls.create++;
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, startup, launchOptions) {
      const index = launches.length;
      launches.push({ ...startup, options: launchOptions });
      if (index === 0 && options.holdFirst)
        await new Promise<void>(resolve => {
          releases[index] = resolve;
        });
      return index === 0 && options.snapshotFailed
        ? { startSource: 'repository', snapshotFailed: true }
        : { startSource: 'repository' };
    },
    async observe() {
      calls.observe++;
      return { status: 'active' };
    },
    async stop() {
      calls.stop++;
      return 'terminal';
    },
    async ensureLeaseAtLeast() {
      calls.lease++;
    },
    async logs() {
      return '';
    },
  };
  return { adapter, launches, calls, releases };
}

function configureHarness(
  instance: SandboxControlV2,
  provider: ReturnType<typeof fakeProvider>,
  peer: FakeSessionPeer,
  envOverrides: Record<string, unknown> = {}
) {
  installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
    NEXTAUTH_SECRET: workerSecret,
    WORKER_URL: 'https://worker.test',
    SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
    RUNTIME_STARTUP_MODE: 'downloaded',
    NATIVE_RUNTIME_IMAGE: 'runtime-free',
    RUNTIME_INTERACTIVE_ORG_IDS: undefined,
    RUNTIME_RELEASE_DESCRIPTOR: descriptor,
    RUNTIME_RELEASE_BUCKET: {
      async head() {
        return { size: 1 };
      },
    },
    ...envOverrides,
  });
  peer.runtimeProxyForSession = createRuntimeProxyMintingPeer(instance.env, () => ({
    userId: 'user_123',
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
  }));
  Object.assign(instance, {
    provider: provider.adapter,
    createProviderAdapter: () => provider.adapter,
    sessionPeerFor: (_owner: string, sessionId: string) => peer.forSession(sessionId),
  });
}

type Harness = Awaited<ReturnType<typeof setup>>;
async function setup(
  id: string,
  options: Parameters<typeof fakeProvider>[0] = {},
  envOverrides: Record<string, unknown> = {}
) {
  const provider = fakeProvider(options);
  const peer = new FakeSessionPeer();
  const stub = namespace.getByName(id);
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    configureHarness(instance, provider, peer, envOverrides);
  });
  return { id, stub, peer, provider };
}
type PrepareOptions = {
  orgId?: string;
  billingOrigin?: string;
  createdOnPlatform?: string;
  sandboxKind?: 'isolated' | 'isolated-standard' | 'code-review' | 'shared';
};
async function requestPrepare(h: Harness, options: PrepareOptions = {}) {
  await h.stub.prepare({
    spec: {
      sessionId: SESSION,
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      attemptId: 'requested',
      directory: '/workspace/app',
      git: { url: 'https://github.com/acme/widgets.git' },
    },
    credentials: {
      userId: 'user_123',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      orgId: options.orgId,
      ...(options.createdOnPlatform === undefined
        ? {}
        : { createdOnPlatform: options.createdOnPlatform }),
      ...(options.billingOrigin === undefined ? {} : { billingOrigin: options.billingOrigin }),
      repository: { type: 'github', repo: 'acme/widgets' },
      scopeId: SESSION,
    },
    sandboxSelection: {
      provider: 'cloudflare-containers',
      ...(options.sandboxKind === undefined ? {} : { sandboxKind: options.sandboxKind }),
    },
  });
}
async function prepare(h: Harness, options: PrepareOptions = {}) {
  await requestPrepare(h, options);
  await waitFor(() => expect(h.provider.launches.length > 0).toBe(true));
}
async function report(h: Harness, index: number, code: StartupFailureCode) {
  const token = h.provider.launches[index]?.env.SANDBOX_CONTROL_CREDENTIAL;
  if (!token) throw new Error('Missing test launch credential');
  const secret = await resolveSecret(workerSecret);
  const launch = verifySandboxLaunchCredential(token, secret!);
  if (!launch) throw new Error('Invalid test launch credential');
  return h.stub.reportStartupFailure({
    allocationId: launch.allocationId,
    credential: launch.credential,
    code,
  });
}
async function release(h: Harness, index: number) {
  await runInDurableObject(h.stub, async () => {
    h.provider.releases[index]?.();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
}
async function record(h: Harness) {
  return runInDurableObject(h.stub, (_instance, state) => readRepositoryLaunch(state.storage));
}

afterEach(async () => {
  await reset();
});

describe('downloaded startup in the allocation owner', () => {
  it('retains the downloaded mode through recordLaunch and refuses session capture', async () => {
    const h = await setup('sbx__runtime_mode');
    await prepare(h);
    await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('starting'));
    expect((await record(h))?.startupMode).toBe('downloaded');
    const startup = h.provider.launches[0]!;
    expect(startup.options?.snapshot).toBeUndefined();
    const wrapper = await FakeWrapper.connect({
      sandboxId: h.id,
      credential: startup.env.SANDBOX_CONTROL_CREDENTIAL,
    });
    await wrapper.hello({
      wrapperId: 'runtime-B',
      allocationId: startup.env.CONTROL_PLANE_ALLOCATION_ID,
    });
    await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('connected'));
    expect((await wrapper.next())?.type).toBe('session.prepare');
    wrapper.send({ type: 'workspace.capture', sessionId: SESSION });
    expect(await wrapper.next()).toEqual({
      type: 'workspace.captured',
      sessionId: SESSION,
      ok: false,
    });
    expect(await report(h, 0, 'artifact_invalid')).toBe(false);
  });
  it.each(['environment_restore_unavailable', 'environment_restore_failed'] as const)(
    'keeps the authenticated %s report through route failure and allocation fencing',
    async code => {
      const h = await setup(`sbx__restore_${code}`, { holdFirst: true });
      await prepare(h);
      const startup = h.provider.launches[0];
      const app = new Hono<HonoContext>();
      registerStartupFailureRoute(app);
      const send = () =>
        app.request(
          `/sandbox-control/${h.id}/startup-failure`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${startup.env.SANDBOX_CONTROL_CREDENTIAL}` },
            body: JSON.stringify({ allocationId: startup.env.CONTROL_PLANE_ALLOCATION_ID, code }),
          },
          env as unknown as Env
        );
      expect((await send()).status).toBe(204);
      await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('stopped'));
      expect(
        h.peer.routeUpdatesFor(SESSION).some(x => x.state === 'failed' && x.reason === code)
      ).toBe(true);
      expect((await send()).status).toBe(409);
      await release(h, 0);
      expect(h.provider.launches).toHaveLength(1);
    }
  );
  it('stops immediately without image fallback when a permanent report wins', async () => {
    const h = await setup('sbx__runtime_report_first', { holdFirst: true, snapshotFailed: true });
    await prepare(h);
    expect((await h.stub.getAllocationState()).kind).toBe('creating');
    expect(await report(h, 0, 'artifact_unauthorized')).toBe(true);
    await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('stopped'));
    expect(
      h.peer
        .routeUpdatesFor(SESSION)
        .some(x => x.state === 'failed' && x.reason === 'runtime_artifact_unauthorized')
    ).toBe(true);
    expect(await report(h, 0, 'artifact_unauthorized')).toBe(false);
    await release(h, 0);
    expect(h.provider.launches.length).toBe(1);
    expect((await record(h))?.startupMode).toBe('downloaded');
  });
  it.each([true, false])(
    'keeps base incompatibility retryable when creating=%s',
    async holdFirst => {
      const h = await setup(`sbx__runtime_base_${holdFirst}`, { holdFirst });
      await prepare(h);
      if (!holdFirst)
        await waitFor(async () =>
          expect((await h.stub.getAllocationState()).kind).toBe('starting')
        );
      expect(await report(h, 0, 'base_incompatible')).toBe(true);
      if (holdFirst) await release(h, 0);
      await waitFor(() => expect(h.provider.launches.length).toBe(2));
      expect(h.provider.launches[1]?.options?.snapshot).toBeUndefined();
      expect(h.peer.routeUpdatesFor(SESSION).some(x => x.state === 'failed')).toBe(false);
    }
  );
  it('recovers stopped retry work after reconstruction while the old launch remains unresolved', async () => {
    const h = await setup('sbx__runtime_retry_reconstructed', { holdFirst: true });
    try {
      await prepare(h);
      const before = await runInDurableObject(h.stub, (_instance, state) =>
        readRoute(drizzle(state.storage), SESSION)
      );
      expect(await report(h, 0, 'artifact_unavailable')).toBe(true);
      await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('stopped'));
      const oldAllocationId = h.provider.launches[0]?.env.CONTROL_PLANE_ALLOCATION_ID;
      const alarm = await runInDurableObject(h.stub, (_instance, state) =>
        state.storage.getAlarm()
      );
      expect(alarm).not.toBeNull();
      expect(alarm).toBeLessThanOrEqual(
        Date.now() + resolveControlPlaneTimers({}).sandbox.providerCreateRetryMs
      );
      await runInDurableObject(h.stub, instance => instance.alarm());
      expect(h.provider.launches.length).toBe(1);
      expect(h.provider.calls.observe).toBe(0);
      // Graceful eviction waits for this launch; model isolate loss instead.
      await abortAllDurableObjects();
      // The terminated instance cannot resume its old promise.
      h.provider.releases.length = 0;
      h.stub = namespace.getByName(h.id);
      await runInDurableObject(h.stub, async instance => {
        await instance.getAllocationState();
        configureHarness(instance, h.provider, h.peer);
        await instance.alarm();
      });
      await waitFor(() => expect(h.provider.launches.length).toBe(2));
      const resumed = await h.stub.getAllocationState();
      expect(resumed.allocationId).not.toBe(oldAllocationId);
      const after = await runInDurableObject(h.stub, (_instance, state) =>
        readRoute(drizzle(state.storage), SESSION)
      );
      expect(after?.attemptId).toBe(before?.attemptId);
      expect(after?.attemptDeadlineAt).toBe(before?.attemptDeadlineAt);
      expect(after?.state).toBe('preparing');
    } finally {
      await release(h, 0);
    }
  });
  it('rejects a stale allocation and a forged credential without changing state', async () => {
    const h = await setup('sbx__runtime_forged');
    await prepare(h);
    await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('starting'));
    const state = await h.stub.getAllocationState();
    expect(
      await h.stub.reportStartupFailure({
        allocationId: state.allocationId!,
        credential: 'wrong',
        code: 'artifact_invalid',
      })
    ).toBe(false);
    expect(
      await h.stub.reportStartupFailure({
        allocationId: crypto.randomUUID(),
        credential: 'a'.repeat(64),
        code: 'artifact_invalid',
      })
    ).toBe(false);
    expect(await h.stub.getAllocationState()).toEqual(state);
  });
  it('passes the runtime-free image and downloaded command to native allocations', async () => {
    const h = await setup(SCOPED_SANDBOX, {}, scopedEnv);
    await prepare(h, {
      orgId: TARGET_ORG,
      createdOnPlatform: 'cloud-agent-web',
      sandboxKind: 'isolated',
    });
    await waitFor(async () => expect((await record(h))?.startupMode).toBe('downloaded'));
    const startup = h.provider.launches[0]!;
    expect(startup.options?.nativeImage).toBe('runtime-free');
    expect(startup.command.argv.some(value => value.includes('https://worker.test'))).toBe(true);
  });
  it('downloads runtime artifacts for organizations outside the former cohort', async () => {
    let artifactReads = 0;
    const h = await setup(
      EXCLUDED_SANDBOX,
      {},
      {
        ...scopedEnv,
        RUNTIME_RELEASE_BUCKET: {
          async head() {
            artifactReads++;
            return { size: 1 };
          },
        },
      }
    );
    await prepare(h, {
      orgId: OTHER_ORG,
      createdOnPlatform: 'cloud-agent-web',
      sandboxKind: 'isolated',
    });
    await waitFor(async () => expect((await record(h))?.startupMode).toBe('downloaded'));
    const startup = h.provider.launches[0]!;
    expect(startup.options?.nativeImage).toBe('runtime-free');
    expect(startup.command.argv.some(value => value.includes('https://worker.test'))).toBe(true);
    expect(artifactReads).toBeGreaterThan(0);
  });
  it.each([
    { label: 'non-web', createdOnPlatform: 'cloud-agent', sandboxId: NON_WEB_SANDBOX },
    { label: 'absent', createdOnPlatform: undefined, sandboxId: ABSENT_PLATFORM_SANDBOX },
  ])(
    'selects the scoped target for a $label platform',
    async ({ createdOnPlatform, sandboxId }) => {
      const h = await setup(sandboxId, {}, scopedEnv);
      await prepare(h, {
        orgId: TARGET_ORG,
        ...(createdOnPlatform === undefined ? {} : { createdOnPlatform }),
        sandboxKind: 'isolated',
      });
      await waitFor(async () => expect((await record(h))?.startupMode).toBe('downloaded'));
      const startup = h.provider.launches[0]!;
      expect(startup.options?.nativeImage).toBe('runtime-free');
    }
  );
  describe('runtime harness', () => {
    const storedHarness = (h: Harness) =>
      runInDurableObject(h.stub, (_instance, state) => state.storage.get('runtime_harness'));
    const isolatedTarget = {
      orgId: TARGET_ORG,
      billingOrigin: 'cloud-agent-web',
      sandboxKind: 'isolated',
      createdOnPlatform: 'cloud-agent-web',
    } as const;
    async function recreate(h: Harness, envChange: Record<string, string>) {
      await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('starting'));
      await runInDurableObject(h.stub, instance => {
        Object.assign(instance.env, envChange);
      });
      expect(await report(h, 0, 'base_incompatible')).toBe(true);
      await waitFor(() => expect(h.provider.launches.length).toBe(2));
      expect(h.provider.launches[1]?.env.CONTROL_PLANE_ALLOCATION_ID).not.toBe(
        h.provider.launches[0]?.env.CONTROL_PLANE_ALLOCATION_ID
      );
    }

    it('stores kilo2 for a new allocation and keeps it after the environment changes', async () => {
      const h = await setup(KILO2_SANDBOX, {}, runtimeEnv);
      await prepare(h, isolatedTarget);
      expect(await storedHarness(h)).toBe('kilo2');
      await recreate(h, { RUNTIME_STARTUP_MODE: 'downloaded' });
      expect(await storedHarness(h)).toBe('kilo2');
    });
    it.each([undefined, OTHER_ORG])(
      'starts v2 for a web account with organization %s',
      async orgId => {
        const h = await setup(KILO2_SANDBOX, {}, runtimeEnv);
        await prepare(h, { ...isolatedTarget, orgId });
        expect(await storedHarness(h)).toBe('kilo2');
        await runInDurableObject(h.stub, async (_instance, state) => {
          const route = await readRoute(drizzle(state.storage), SESSION);
          expect(route?.credentialSource).toMatchObject({ billingOrigin: 'cloud-agent-web' });
          expect(route?.credentialSource?.orgId).toBe(orgId);
        });
      }
    );
    it('attributes a v2 run to kilo2 before its wrapper connects', async () => {
      const h = await setup(KILO2_SANDBOX, {}, runtimeEnv);
      h.provider.adapter.describeRuntime = ref => ({
        provider: 'cloudflare-containers',
        sandboxId: KILO2_SANDBOX,
        instanceId: ref.slice('mem_'.length),
      });
      await prepare(h, isolatedTarget);
      await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('starting'));
      // A startup failure keeps the container of the last update before the wrapper connects.
      const container = expect.objectContaining({ runtimeHarness: 'kilo2' });
      await waitFor(() =>
        expect(h.peer.routeUpdatesFor(SESSION).at(-1)).toEqual(
          expect.objectContaining({ state: 'preparing', container })
        )
      );
      expect((await h.stub.status({ sessionId: SESSION })).view).toEqual(
        expect.objectContaining({ container })
      );
    });
    it.each(['cloud-agent', 'code-review', 'desktop', 'agent-manager', 'slack', undefined])(
      'starts v2 from origin %s',
      async billingOrigin => {
        const h = await setup(KILO2_SANDBOX, {}, runtimeEnv);
        await prepare(h, { ...isolatedTarget, billingOrigin });
        expect(await storedHarness(h)).toBe('kilo2');
      }
    );
    it('does not pin the sandbox when a preflight rejects a missing descriptor', async () => {
      const h = await setup(KILO2_SANDBOX, {}, { ...runtimeEnv, RUNTIME_RELEASE_DESCRIPTOR: '' });
      await requestPrepare(h, isolatedTarget);
      await waitFor(() =>
        expect(h.peer.routeUpdatesFor(SESSION)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'invalid_configuration' })
        )
      );
      expect(h.provider.calls.create).toBe(0);
      await runInDurableObject(h.stub, async (instance, state) => {
        expect(await state.storage.get('runtime_harness')).toBeUndefined();
        expect(await state.storage.get('wrapper_credential_hash')).toBeUndefined();
        instance.env.RUNTIME_RELEASE_DESCRIPTOR = descriptor;
      });
      await prepare(h, isolatedTarget);
      expect(await storedHarness(h)).toBe('kilo2');
    });
    it.each([
      { name: 'preinstalled mode', env: { RUNTIME_STARTUP_MODE: 'preinstalled' } },
      { name: 'all-in-one image', env: { NATIVE_RUNTIME_IMAGE: 'all-in-one' } },
      { name: 'retired cohort setting', env: { RUNTIME_INTERACTIVE_ORG_IDS: OTHER_ORG } },
    ])('rejects $name before allocating instead of rolling back', async ({ env }) => {
      const h = await setup(KILO2_SANDBOX, {}, { ...runtimeEnv, ...env });
      await requestPrepare(h, isolatedTarget);
      await waitFor(() =>
        expect(h.peer.routeUpdatesFor(SESSION)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'invalid_configuration' })
        )
      );
      expect(h.provider.calls.create).toBe(0);
      expect(h.provider.launches).toHaveLength(0);
      expect(await record(h)).toBeUndefined();
    });
  });
  it.each(['downloaded', 'preinstalled', undefined] as const)(
    'keeps persisted mode %s and live allocation deadlines across configuration changes and reconstruction',
    async startupMode => {
      const h = await setup(`sbx__runtime_existing_${startupMode ?? 'unset'}`);
      await runInDurableObject(h.stub, instance => {
        instance.env.RUNTIME_STARTUP_MODE = undefined;
      });
      await prepare(h);
      await waitFor(async () => expect((await h.stub.getAllocationState()).kind).toBe('starting'));
      await runInDurableObject(h.stub, async (_instance, state) => {
        const launch = await readRepositoryLaunch(state.storage);
        if (!launch) throw new Error('Missing persisted launch fixture');
        await recordRepositoryLaunch(state.storage, { ...launch, startupMode });
      });
      const before = await h.stub.getAllocationState();
      expect((await record(h))?.startupMode).toBe(startupMode);
      await runInDurableObject(h.stub, instance => {
        instance.env.RUNTIME_STARTUP_MODE = 'preinstalled';
        instance.env.NATIVE_RUNTIME_IMAGE = 'all-in-one';
      });
      const calls = { ...h.provider.calls };
      await evictAllDurableObjects();
      const rebuilt = namespace.getByName(h.id);
      expect(await rebuilt.getAllocationState()).toEqual(before);
      await rebuilt.getStatusSnapshot();
      expect(h.provider.calls).toEqual(calls);
      expect((await record(h))?.startupMode).toBe(startupMode);
    }
  );
});
