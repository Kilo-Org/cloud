import type { BuilderLifecycleState } from './builder-state.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env, SandboxId } from '../types.js';
import type {
  ContainersBuilderLaunchInput,
  SandboxContainers,
} from '../sandbox-containers/SandboxContainers.js';
import { downloadedStartup } from '../sandbox-control/downloaded-startup.js';
import { CLOUD_AGENT_SESSION_SYNC_ORIGIN } from '@kilocode/worker-utils/cloud-agent-session-sync';
import {
  builderInstance,
  builderRuntimeUnsupportedReason,
  createBuilderProvider,
  type NativeBuilderAllocation,
} from './builder-provider.js';

vi.mock('../sandbox-control/downloaded-startup.js', () => ({ downloadedStartup: vi.fn() }));
const allocation: NativeBuilderAllocation = {
  provider: 'cloudflare-containers',
  sandboxId: 'sbx-builder',
  allocationId: 'allocation',
  instance: 'standard-4',
};
const allocationSandboxId: SandboxId = allocation.sandboxId;
const lifecycle: BuilderLifecycleState = {
  get: async () => null,
  set: async () => undefined,
  clear: async () => undefined,
  update: async transition => transition(undefined),
};
const runner = { url: 'https://worker.test/environment-build/test', credential: 'synthetic' };
const command = { argv: ['/bin/sh', '-c', 'download-selected-builder'] };

const runtimeEnv = {
  RUNTIME_STARTUP_MODE: 'downloaded',
  NATIVE_RUNTIME_IMAGE: 'runtime-free',
  RUNTIME_RELEASE_DESCRIPTOR: 'release',
  RUNTIME_RELEASE_BUCKET: {} as R2Bucket,
} satisfies Partial<Env>;

function harness(env: Partial<Env> = {}) {
  const launchBuilder = vi.fn(async (_input: ContainersBuilderLaunchInput) => ({
    started: true,
    startSource: 'image' as const,
  }));
  const ensureLeaseAtLeast = vi.fn(async () => undefined);
  const currentImage = vi.fn(async () => 'registry.example/runtime-free@sha256:base');
  const containers = {
    getByName: () => ({ launchBuilder, ensureLeaseAtLeast, currentImage }),
  } as unknown as DurableObjectNamespace<SandboxContainers>;
  const provider = createBuilderProvider({
    containers,
    env: { WORKER_URL: 'https://worker.test', ...runtimeEnv, ...env } as Env,
  });
  return { provider, launchBuilder, ensureLeaseAtLeast, currentImage };
}

beforeEach(() => vi.mocked(downloadedStartup).mockReset().mockResolvedValue(command));

describe('environment builder startup selection', () => {
  it('uses setup size only when setup commands exist', () => {
    expect(builderInstance(['install'])).toBe('standard-4');
    expect(builderInstance([])).toBe('standard-3');
  });

  it.each([
    { RUNTIME_STARTUP_MODE: undefined },
    { RUNTIME_STARTUP_MODE: 'preinstalled' },
    { NATIVE_RUNTIME_IMAGE: 'all-in-one' },
    { RUNTIME_RELEASE_DESCRIPTOR: undefined },
    { RUNTIME_RELEASE_BUCKET: undefined },
  ] satisfies Partial<Env>[])(
    'rejects builds without the split runtime configuration: %j',
    async overrides => {
      const { provider, launchBuilder } = harness(overrides);
      expect(
        builderRuntimeUnsupportedReason({ ...runtimeEnv, ...overrides } as Env)
      ).not.toBeNull();
      await expect(
        provider.bind(allocation).launch({ runner, deadlineAt: 100 }, lifecycle)
      ).rejects.toMatchObject({
        code: 'invalid_configuration',
      });
      expect(downloadedStartup).not.toHaveBeenCalled();
      expect(launchBuilder).not.toHaveBeenCalled();
    }
  );

  it('uses the downloaded builder for environment builds', async () => {
    const { provider, launchBuilder } = harness();
    expect(builderRuntimeUnsupportedReason(runtimeEnv as Env)).toBeNull();
    await provider.bind(allocation).launch({ runner, deadlineAt: 100 }, lifecycle);
    expect(downloadedStartup).toHaveBeenCalledWith(
      expect.objectContaining({
        descriptor: 'release',
        sandboxId: allocationSandboxId,
        allocationId: allocation.allocationId,
        deadlineAt: 100,
        mainProcess: 'environment-builder',
      })
    );
    expect(launchBuilder.mock.calls[0]?.[0]).toMatchObject({ command, runner, deadlineAt: 100 });
  });

  it('compiles and forwards an allowlist policy to the builder container', async () => {
    const { provider, launchBuilder } = harness();
    await provider
      .bind(allocation)
      .launch(
        { runner, deadlineAt: 100, egressAllowlist: [], networkSecretHosts: ['api.axiom.co'] },
        lifecycle
      );
    const forwarded = launchBuilder.mock.calls[0]?.[0]?.egressAllowlist;
    expect(forwarded).toEqual(
      expect.arrayContaining([
        'worker.test',
        'github.com',
        new URL(CLOUD_AGENT_SESSION_SYNC_ORIGIN).hostname,
        'api.axiom.co',
      ])
    );
    expect(forwarded).toEqual([...new Set(forwarded ?? [])].sort());
  });

  it('includes every build repository host in the compiled allowlist', async () => {
    const { provider, launchBuilder } = harness();
    await provider.bind(allocation).launch(
      {
        runner,
        deadlineAt: 100,
        egressAllowlist: [],
        repositoryUrls: [
          'https://gitlab.one.example/team/one.git',
          'https://gitlab.two.example/team/two.git',
        ],
      },
      lifecycle
    );
    expect(launchBuilder.mock.calls[0]?.[0]?.egressAllowlist).toEqual(
      expect.arrayContaining(['gitlab.one.example', 'gitlab.two.example'])
    );
  });

  it('omits the egress allowlist for an unrestricted build', async () => {
    const { provider, launchBuilder } = harness();
    await provider.bind(allocation).launch({ runner, deadlineAt: 100 }, lifecycle);
    expect(launchBuilder.mock.calls[0]?.[0]).not.toHaveProperty('egressAllowlist');
  });

  it('fails the builder launch when the container cannot take the initial lease', async () => {
    const { provider, ensureLeaseAtLeast } = harness();
    ensureLeaseAtLeast.mockRejectedValue(new Error('The container has not been started'));

    await expect(
      provider.bind(allocation).launch({ runner, deadlineAt: 100 }, lifecycle)
    ).rejects.toThrow('The container has not been started');
  });

  it('reads snapshot compatibility from the runtime-free image', async () => {
    const { provider, currentImage } = harness();
    expect(
      (
        await provider.snapshotBase({
          target: {
            ok: true,
            target: { provider: 'cloudflare-containers', instance: 'standard-4' },
          },
          sandboxId: allocationSandboxId,
        })
      ).baseImage
    ).toBe('registry.example/runtime-free@sha256:base');
    expect(currentImage).toHaveBeenCalledWith('runtime-free');
  });

  it('returns no release identity when publication is unavailable', async () => {
    const { provider } = harness({ RUNTIME_RELEASE_DESCRIPTOR: undefined });
    expect(await provider.runtimeReleaseId()).toBeNull();
  });

  it('starts and captures nothing for a build pinned to the retired Vercel compute', async () => {
    const { provider, launchBuilder } = harness();
    const retired = provider.bind({
      provider: 'vercel',
      sandboxId: 'ses-builder',
      allocationId: 'allocation',
    });

    await expect(retired.launch({ runner, deadlineAt: 100 }, lifecycle)).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    expect(await retired.capture('capture', lifecycle)).toEqual({
      status: 'failed',
      reason: 'snapshot_failed',
    });
    expect(await retired.stop(lifecycle)).toBe('terminal');
    expect(launchBuilder).not.toHaveBeenCalled();
  });

  it('keeps an existing descriptor digest as the release identity', async () => {
    const digest = 'a'.repeat(64);
    const { provider } = harness({
      RUNTIME_STARTUP_MODE: 'downloaded',
      RUNTIME_RELEASE_DESCRIPTOR: digest,
    });
    expect(await provider.runtimeReleaseId()).toBe(digest);
  });
});
