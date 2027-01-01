import {
  awsEc2BuildTargetSchema,
  resolveAwsEc2EnvironmentBuildTarget,
} from './aws-ec2-build-target.js';
import type { WorkerDb } from '@kilocode/db/client';
import {
  getSandboxAllocationCandidates,
  type EnvironmentBuildInput,
  type EnvironmentReference,
  type EnvironmentRepositoryIdentity,
  type ProfileOwner,
} from '@kilocode/cloud-agent-profile';
import {
  CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE,
  CLOUDFLARE_CONTAINERS_INSTANCES,
  type CloudflareContainersInstance,
  getSandboxAllocationInstance,
  getSandboxAllocationProvider,
  isSelectableSandboxAllocation,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { egressRequestSupported } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { repoFullNameFromGitUrl } from '@kilocode/worker-utils/git-url';
import { z } from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  containerInstanceBillingAdmitted,
  selectionExemptFromContainerBilling,
} from '../sandbox-selection.js';
import type { Env } from '../types.js';

/**
 * The provider and account a build was admitted against. Admission pins this in
 * the build input because saved allocation and BYOC setup can change without a
 * configuration revision; a running build must never switch accounts midway.
 */
export const environmentBuildTargetSchema = z.discriminatedUnion('provider', [
  awsEc2BuildTargetSchema,
  z
    .object({
      provider: z.literal('cloudflare-containers'),
      instance: z.enum(CLOUDFLARE_CONTAINERS_INSTANCES),
    })
    .strict(),
  // Legacy decode only: a build admitted on the retired Vercel BYOC compute.
  z
    .object({
      provider: z.literal('vercel'),
      credentialId: z.uuid(),
      teamId: z.string().min(1),
      projectId: z.string().min(1),
      runtimeBuildId: z.string().min(1),
      baseSnapshotId: z.string().min(1),
      instance: z.enum(['vercel-small', 'vercel-large']),
    })
    .strict(),
]);
export type EnvironmentBuildTarget = z.infer<typeof environmentBuildTargetSchema>;

export type BuildTargetResolution =
  | { ok: true; target: EnvironmentBuildTarget }
  | { ok: false; provider: EnvironmentBuildTarget['provider'] | null; reason: string };

/** `standard-4` when setup commands exist, otherwise the default native instance. */
export function builderInstance(commands: readonly string[]): CloudflareContainersInstance {
  return commands.length > 0 ? 'standard-4' : CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE;
}

/** Snapshot enrollment is separate from the interactive session runtime cohort. */
export function builderRuntimeUnsupportedReason(
  env: Pick<
    Env,
    | 'RUNTIME_STARTUP_MODE'
    | 'NATIVE_RUNTIME_IMAGE'
    | 'RUNTIME_RELEASE_DESCRIPTOR'
    | 'RUNTIME_RELEASE_BUCKET'
  >
): string | null {
  return env.RUNTIME_STARTUP_MODE === 'downloaded' &&
    env.NATIVE_RUNTIME_IMAGE === 'runtime-free' &&
    env.RUNTIME_RELEASE_DESCRIPTOR &&
    env.RUNTIME_RELEASE_BUCKET
    ? null
    : 'Environment snapshots require the downloaded runtime-free image and runtime release';
}

/** Both providers run the downloaded builder, so the runtime release is still required. */
export function snapshotsRuntimeUnsupportedReason(
  env: Pick<Env, 'RUNTIME_RELEASE_DESCRIPTOR' | 'RUNTIME_RELEASE_BUCKET'>
): string | null {
  return env.RUNTIME_RELEASE_DESCRIPTOR && env.RUNTIME_RELEASE_BUCKET
    ? null
    : 'Environment snapshots require a runtime release';
}

function selectionOwner(reference: EnvironmentReference): { userId: string; orgId?: string } {
  return reference.owner.type === 'organization'
    ? { userId: '', orgId: reference.owner.id }
    : { userId: reference.owner.id };
}

type SelectionRepository = {
  identity: EnvironmentRepositoryIdentity;
  repoFullName: string;
};

/**
 * The repository whose saved allocation decides the target. A V1 build names its
 * one repository; a V2 build has every repository in the reference, and the
 * first one decides the allocation subject the same way a session does.
 */
function selectionRepository(
  reference: EnvironmentReference,
  repoFullName: string | undefined
): SelectionRepository | null {
  if (reference.repositories !== undefined) {
    const first = reference.repositories[0];
    return first === undefined
      ? null
      : { identity: first.identity, repoFullName: first.repoFullName };
  }
  return repoFullName === undefined ? null : { identity: reference.repository, repoFullName };
}

function allocationTarget(
  repository: SelectionRepository
): { platform: 'github' | 'gitlab'; fullName: string } | undefined {
  switch (repository.identity.platform) {
    case 'github':
      return { platform: 'github', fullName: repository.repoFullName };
    case 'gitlab': {
      const fullName =
        repoFullNameFromGitUrl(repository.identity.cloneUrl, repository.identity.cloneUrl) ??
        repository.repoFullName;
      return { platform: 'gitlab', fullName };
    }
    case 'bitbucket':
      return undefined;
  }
}

/**
 * Resolve the saved environment, repository and context allocation once, then
 * validate the provider it names. A missing saved choice falls back to the
 * native builder exactly as before. The environment's saved allowlist skips
 * the same saved defaults as a session of this environment, so the build and
 * the session resolve the same provider.
 */
export async function resolveEnvironmentBuildTarget(args: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  db: WorkerDb;
  reference: EnvironmentReference;
  repoFullName: string | undefined;
  commands: readonly string[];
  sandboxAllocation: string | null;
  egressMode: EnvironmentBuildInput['egressMode'];
  /** Reuse a settled ready connection for repeated active-build status reads. */
  cacheConnection?: boolean;
}): Promise<BuildTargetResolution> {
  const { env, reference } = args;
  const repository = selectionRepository(reference, args.repoFullName);
  if (repository === null) {
    return { ok: false, provider: null, reason: 'The build has no repository' };
  }
  const owner = selectionOwner(reference);

  const requestedAllocation = args.sandboxAllocation ?? undefined;
  const environmentAllocation = isSelectableSandboxAllocation(requestedAllocation)
    ? requestedAllocation
    : undefined;
  if (environmentAllocation !== undefined) {
    if (getSandboxAllocationProvider(environmentAllocation) === 'aws-ec2') {
      return resolveAwsEc2EnvironmentBuildTarget(env, reference, args.ctx, undefined, {
        cacheConnection: args.cacheConnection,
      });
    }
    if (selectionExemptFromContainerBilling(env, owner)) {
      return nativeBuildTarget(env, args.commands);
    }
  }

  const target = allocationTarget(repository);
  const candidates = await getSandboxAllocationCandidates(
    args.db,
    selectionProfileOwner(owner),
    target
  );
  const allocations = [
    ...(environmentAllocation === undefined ? [] : [environmentAllocation]),
    ...defaultAllocations(candidates, args.egressMode),
  ];
  const firstAws = allocations.findIndex(
    allocation => getSandboxAllocationProvider(allocation) === 'aws-ec2'
  );
  if (firstAws === -1) return nativeBuildTarget(env, args.commands);

  const precedingInstances: CloudflareContainersInstance[] = [];
  const seenInstances = new Set<CloudflareContainersInstance>();
  for (const allocation of allocations.slice(0, firstAws)) {
    const instance = getSandboxAllocationInstance(allocation);
    if (instance === undefined || seenInstances.has(instance)) continue;
    seenInstances.add(instance);
    precedingInstances.push(instance);
  }
  // Start every distinct admission together so independent retry chains do not
  // run one after another. Outcomes are still applied in allocation order, and
  // rejections of checks we stop waiting for are consumed here rather than
  // surfacing as unhandled rejections.
  const admissions = precedingInstances.map(instance =>
    containerInstanceBillingAdmitted(env, owner, instance).then(
      admitted => ({ ok: true as const, admitted }),
      (error: unknown) => ({ ok: false as const, error })
    )
  );
  for (const admission of admissions) {
    const outcome = await admission;
    if (!outcome.ok) throw outcome.error;
    if (outcome.admitted) {
      return nativeBuildTarget(env, args.commands);
    }
  }
  return resolveAwsEc2EnvironmentBuildTarget(env, reference, args.ctx, undefined, {
    cacheConnection: args.cacheConnection,
  });
}

function selectionProfileOwner(owner: { userId: string; orgId?: string }): ProfileOwner {
  return owner.orgId
    ? { type: 'organization', id: owner.orgId }
    : { type: 'user', id: owner.userId };
}

function defaultAllocations(
  candidates: Awaited<ReturnType<typeof getSandboxAllocationCandidates>>,
  egressMode: EnvironmentBuildInput['egressMode']
): SandboxAllocation[] {
  const runtime = egressMode === 'allowlist' ? { egressMode: 'allowlist' as const } : undefined;
  return [candidates.repositoryAllocation, candidates.contextAllocation]
    .filter(isSelectableSandboxAllocation)
    .filter(allocation =>
      egressRequestSupported(getSandboxAllocationProvider(allocation), runtime ?? {})
    );
}

function nativeBuildTarget(env: Env, commands: readonly string[]): BuildTargetResolution {
  if (!allowedNativeBuild(env)) {
    return {
      ok: false,
      provider: 'cloudflare-containers',
      reason: nativeUnsupportedReason(env),
    };
  }
  return {
    ok: true,
    target: { provider: 'cloudflare-containers', instance: builderInstance(commands) },
  };
}

function allowedNativeBuild(env: Env): boolean {
  return env.SANDBOX_CONTAINERS !== undefined && builderRuntimeUnsupportedReason(env) === null;
}

function nativeUnsupportedReason(env: Env): string {
  if (!env.SANDBOX_CONTAINERS) return 'Native containers are not configured';
  return builderRuntimeUnsupportedReason(env) ?? 'The saved sandbox allocation is not supported';
}
