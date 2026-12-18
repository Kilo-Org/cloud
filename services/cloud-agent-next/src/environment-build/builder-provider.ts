import {
  resolveBuilderSnapshotBase,
  type BuilderSnapshotBaseInput,
} from './builder-snapshot-base.js';
import type { PublishedSnapshot, SnapshotBase } from './policy.js';
import { builderAllocationSandboxName } from './builder-identity.js';
import type { EnvironmentBuildTarget } from './target.js';
import type { AwsEc2BuilderAllocation } from './aws-ec2-build-target.js';
import { builderSandboxIdForBuild } from './builder-identity.js';
import type { AwsEnvironmentBuildServices } from './aws-build.js';
import type { ProviderBillingAdmission } from '../sandbox-control/provider.js';

export type BuilderBillingGeneration =
  | { kind: 'generation'; generation: string }
  | { kind: 'unavailable' };
export { builderAllocationSandboxName } from './builder-identity.js';
import type { CloudflareContainersInstance } from '@kilocode/worker-utils/sandbox-allocation';
import { hashToSandboxId } from '../sandbox-id.js';
import type { EnvironmentBuildRunner } from '../shared/environment-build-protocol.js';
import type { SandboxBillingInput } from '../container-usage-context.js';
import { ProviderCreationError } from '../sandbox-control/provider.js';
import { buildNativeEgressAllowlist } from '../sandbox-control/egress-policy.js';
import { createCloudflareContainersProviderAdapter } from '../sandbox-control/cloudflare-containers-provider.js';
import { encodeCloudflareProviderRef } from '../sandbox-control/provider-ref.js';
import { leaseAtLeastMs } from '../sandbox-control/deadlines.js';
import { downloadedStartup } from '../sandbox-control/downloaded-startup.js';
import { SHA256_PATTERN } from '../sandbox-control/runtime-release.js';
import type { Env } from '../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { SandboxContainers } from '../sandbox-containers/SandboxContainers.js';
import type { SnapshotCaptureResult } from '../sandbox-control/snapshots.js';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { builderInstance, builderRuntimeUnsupportedReason } from './target.js';
import { BuilderRetryableError } from './builder-errors.js';

/**
 * Physical builder lifecycle over the native Containers primitives and the AWS
 * BYOC builder. The builder for an environment is named per build, so two
 * builds can never share a sandbox, and the environment-level native container
 * DO keeps its existing name.
 */

export type NativeBuilderAllocation = {
  provider: 'cloudflare-containers';
  /** The container DO name and the billing sandbox key (`sbx-` placed key, isolated kind). */
  sandboxId: string;
  allocationId: string;
  instance: CloudflareContainersInstance;
};

/** A build admitted on the retired Vercel BYOC compute. It starts and captures nothing. */
export type RetiredVercelBuilderAllocation = {
  provider: 'vercel';
  sandboxId: string;
  allocationId: string;
};

export type BuilderAllocation =
  | NativeBuilderAllocation
  | RetiredVercelBuilderAllocation
  | AwsEc2BuilderAllocation;

export type { BuilderLifecycleState } from './builder-state.js';
import type { BuilderLifecycleState } from './builder-state.js';

export type BuilderLaunch = {
  networkSecretHosts?: string[];
  /** Present only for an allowlist build; absent means the builder has unrestricted egress. */
  egressAllowlist?: string[];
  /** GitLab repository clone URLs that the builder must reach through the allowlist. */
  repositoryUrls?: string[];
  /** Delivered to the running builder by exec or write, never as image environment. */
  runner: EnvironmentBuildRunner;
  deadlineAt: number;
};

type BoundBuilderProvider = {
  /** Container billing admission and attribution; throws `ProviderCreationError` when refused. */
  admitBilling(billing: SandboxBillingInput): Promise<ProviderBillingAdmission | void>;
  launch(launch: BuilderLaunch, state: BuilderLifecycleState): Promise<void>;
  capture(captureId: string, state: BuilderLifecycleState): Promise<SnapshotCaptureResult>;
  stop(state: BuilderLifecycleState): Promise<'terminal' | 'retryable'>;
  renewLease(): Promise<void>;
};

export type BuilderProvider = {
  bind(allocation: BuilderAllocation): BoundBuilderProvider;
  /** SHA-256 of the runtime release descriptor, or null when unavailable. */
  runtimeReleaseId(): Promise<string | null>;
  /**
   * The current admitted billing generation of a native builder. `unavailable`
   * means the projection lookup failed; `undefined` means no generation applies
   * or no context exists yet.
   */
  billingGeneration?(allocation: BuilderAllocation): Promise<BuilderBillingGeneration | undefined>;
  snapshotBase(input: BuilderSnapshotBaseInput): Promise<SnapshotBase>;
  snapshotCleanup?: {
    manages(provider: PublishedSnapshot['provider']): boolean;
    release(
      snapshot: PublishedSnapshot,
      allocation: BuilderAllocation,
      state: BuilderLifecycleState
    ): Promise<'done' | 'pending'>;
  };
};

export { builderInstance, builderRuntimeUnsupportedReason };
export { BuilderRetryableError };

/** The one builder container DO name for an environment. */
export function builderSandboxId(environmentId: string): Promise<string> {
  return hashToSandboxId(`environment-build:v1:${environmentId}`, 'sbx');
}

function providerRef(allocation: NativeBuilderAllocation): string {
  return encodeCloudflareProviderRef({
    sandboxId: allocation.sandboxId,
    containment: false,
    instanceId: allocation.allocationId,
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

type BuilderRuntimeEnv = Pick<
  Env,
  | 'RUNTIME_STARTUP_MODE'
  | 'NATIVE_RUNTIME_IMAGE'
  | 'RUNTIME_RELEASE_DESCRIPTOR'
  | 'WORKER_URL'
  | 'NEXTAUTH_SECRET'
  | 'RUNTIME_RELEASE_BUCKET'
>;

export function createBuilderProvider(deps: {
  containers: DurableObjectNamespace<SandboxContainers>;
  env: BuilderRuntimeEnv;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  now?: () => number;
  fetch?: typeof fetch;
  aws?: AwsEnvironmentBuildServices;
}): BuilderProvider {
  const skip = async () => {};

  function adapterFor(
    allocation: Extract<BuilderAllocation, { provider: 'cloudflare-containers' }>
  ) {
    return createCloudflareContainersProviderAdapter({
      logicalSandboxId: allocation.sandboxId,
      allocationName: allocation.sandboxId,
      instance: allocation.instance,
      getContainer: id => deps.containers.getByName(id),
    });
  }

  function bind(allocation: BuilderAllocation): BoundBuilderProvider {
    switch (allocation.provider) {
      case 'aws-ec2': {
        const aws = () => {
          if (!deps.aws) throw new ProviderCreationError('invalid_configuration');
          return deps.aws;
        };
        return {
          admitBilling: skip,
          launch: async (launch, state) => aws().launch(allocation, launch, state),
          capture: async (captureId, state) => aws().capture(allocation, captureId, state),
          stop: async state => aws().stop(allocation, state),
          renewLease: skip,
        };
      }
      case 'vercel':
        // Vercel BYOC compute is retired: a build pinned to it fails to start and captures nothing.
        return {
          admitBilling: skip,
          launch: async () => {
            throw new ProviderCreationError('invalid_configuration');
          },
          capture: async () => ({ status: 'failed', reason: 'snapshot_failed' }),
          stop: async () => 'terminal',
          renewLease: skip,
        };
      case 'cloudflare-containers': {
        const ref = providerRef(allocation);
        const stub = () => deps.containers.getByName(allocation.sandboxId);
        const adapter = adapterFor(allocation);
        return {
          admitBilling: billing => adapter.ensureBillingAdmission(ref, billing),
          async launch(launch) {
            const descriptor = deps.env.RUNTIME_RELEASE_DESCRIPTOR;
            if (builderRuntimeUnsupportedReason(deps.env) !== null || !descriptor) {
              throw new ProviderCreationError('invalid_configuration');
            }
            const egressAllowlist =
              launch.egressAllowlist === undefined
                ? undefined
                : buildNativeEgressAllowlist({
                    env: deps.env,
                    allowlist: launch.egressAllowlist,
                    networkSecretHosts: launch.networkSecretHosts,
                    repositoryUrls: launch.repositoryUrls,
                  });
            await stub().launchBuilder({
              allocationRef: ref,
              runner: launch.runner,
              instance: allocation.instance,
              deadlineAt: launch.deadlineAt,
              command: await startup(allocation, launch, descriptor),
              ...(egressAllowlist === undefined ? {} : { egressAllowlist }),
            });
            await stub().ensureLeaseAtLeast(ref, leaseAtLeastMs());
          },
          capture: captureId => stub().captureSnapshot(ref, captureId),
          stop: () => adapter.stop(ref),
          renewLease: () => adapter.ensureLeaseAtLeast(ref, leaseAtLeastMs()),
        };
      }
    }
  }

  const startup = (allocation: BuilderAllocation, launch: BuilderLaunch, descriptor: string) =>
    downloadedStartup({
      env: deps.env,
      descriptor,
      sandboxId: allocation.sandboxId,
      allocationId: allocation.allocationId,
      deadlineAt: launch.deadlineAt,
      mainProcess: 'environment-builder',
      ctx: deps.ctx,
    });

  return {
    bind,
    async billingGeneration(allocation) {
      if (allocation.provider !== 'cloudflare-containers') return undefined;
      try {
        const projection = await adapterFor(allocation).getBillingProjection?.();
        const generation = projection?.admittedGeneration;
        return generation === undefined || generation.length === 0
          ? undefined
          : { kind: 'generation', generation };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async runtimeReleaseId() {
      const descriptor = deps.env.RUNTIME_RELEASE_DESCRIPTOR;
      return !descriptor
        ? null
        : SHA256_PATTERN.test(descriptor)
          ? descriptor
          : sha256Hex(descriptor);
    },
    snapshotBase: input =>
      resolveBuilderSnapshotBase(input, async sandboxId => {
        try {
          return await deps.containers.getByName(sandboxId).currentImage('runtime-free');
        } catch {
          return null;
        }
      }),
    ...(deps.aws ? { snapshotCleanup: deps.aws.snapshotCleanup } : {}),
  };
}

/** Project the pinned build target into its physical allocation identity. */
export function builderAllocation(input: {
  target: EnvironmentBuildTarget;
  environmentId: string;
  buildId: string;
  allocationId: string;
  owner: EnvironmentReference['owner'];
  actorUserId: string;
  nativeSandboxId: string;
}): BuilderAllocation {
  const { target, allocationId, owner } = input;
  if (target.provider === 'aws-ec2')
    return {
      provider: target.provider,
      sandboxId: builderSandboxIdForBuild(input.buildId),
      target,
      environmentId: input.environmentId,
      buildId: input.buildId,
      allocationId,
      owner,
      actorUserId: input.actorUserId,
    };
  if (target.provider === 'vercel')
    return {
      provider: 'vercel',
      sandboxId: builderAllocationSandboxName(input.buildId),
      allocationId,
    };
  return {
    provider: 'cloudflare-containers',
    sandboxId: input.nativeSandboxId,
    allocationId,
    instance: target.instance,
  };
}
