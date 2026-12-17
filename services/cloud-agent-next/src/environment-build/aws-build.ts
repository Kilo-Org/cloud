import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { buildNativeEgressAllowlist } from '../sandbox-control/egress-policy.js';
import type { AwsEgressProof } from '../egress/aws-scoped-admission.js';
import type { SnapshotCaptureResult } from '../sandbox-control/snapshots.js';
import type { BuilderLifecycleState } from './builder-state.js';
import type { BuilderLaunch } from './builder-provider.js';
import { awsBuildOwner, type AwsEc2BuilderAllocation } from './aws-ec2-build-target.js';
import { createAwsEc2BuilderLifecycle } from './aws-ec2-builder.js';
import { awsEc2Ref } from '../sandbox-control/aws-ec2-lifecycle.js';
import { readAwsBuildState } from './aws-build-state.js';
import {
  createAwsBuildContexts,
  type AwsBuildContextDeps,
  type AwsPinnedBuild,
} from './aws-build-context.js';
import {
  createAwsBuildEgressAdmission,
  type AwsBuildEgressContext,
} from './aws-egress-admission.js';
import { resolveBuildScmCredential, awsBuildOutboundContainerId } from './scm-credentials.js';
import { buildInputMembers } from './build-input.js';
import { BuildInactiveError, BuilderStateInvalidError } from './builder-errors.js';
import { createBuildScm, type BuildScmTarget } from './build-scm.js';
import type { BuilderProvider } from './builder-provider.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

/** The build's requested destinations, before the shared builder adds Kilo's own. */
function buildAllowlist({ input }: AwsPinnedBuild): readonly string[] | undefined {
  return input.egressPolicy?.egressMode === 'allowlist'
    ? (input.egressPolicy.egressAllowlist ?? [])
    : undefined;
}

/**
 * Egress authority for one build. A retired grant, or a build that left `preparing`, yields no SCM
 * grant or live member, and the identity binding changes on retirement to fence in-flight admissions.
 */
export function awsBuildEgressContext(
  env: AwsBuildContextDeps['env'],
  context: AwsPinnedBuild,
  available: boolean
): AwsBuildEgressContext {
  const { allocation, build, state } = context;
  const allowlist = buildAllowlist(context);
  const scm = state.scm === 'retired' ? undefined : state.scm;
  const scmActive = available && scm !== undefined;
  const ec2 = state.workspace ?? null;
  const providerRef = ec2 ? awsEc2Ref(ec2) : null;
  return {
    environmentId: allocation.environmentId,
    buildId: build.id,
    actorUserId: allocation.actorUserId,
    sandboxId: allocation.sandboxId,
    ownerId: allocation.actorUserId,
    provider: allocation.provider,
    containmentEnabled: true,
    available,
    byoc: { ...awsBuildOwner(allocation.owner), credentialId: allocation.target.credentialId },
    ec2,
    allocation: { active: available, allocationId: allocation.allocationId, providerRef },
    outboundContainerId: awsBuildOutboundContainerId(allocation),
    grants: scmActive && scm ? [scm] : [],
    liveMemberIds: scmActive ? [build.id] : [],
    identityBinding: JSON.stringify([
      build.id,
      build.revision,
      build.deadline_at,
      build.input,
      state.scm === 'retired' ? 'retired' : 'active',
    ]),
    allowlist:
      allowlist === undefined
        ? undefined
        : buildNativeEgressAllowlist({ env, allowlist, providerRoutingTargets: [] }),
    // Build input stores no audit setting, so build egress is not audited.
    audit: false,
  };
}

/** AWS build behavior uses the same compute, snapshot and admission components as sessions. */
export function createAwsEnvironmentBuildServices(
  deps: AwsBuildContextDeps,
  ctx?: SecretsExecutionContext
) {
  const scm = createBuildScm({
    env: deps.env,
    transaction: write => deps.transaction(write),
    now: deps.now ?? Date.now,
  });
  const contexts = createAwsBuildContexts({
    ...deps,
    // An admission that outlived its turn answers no one; its late refusal must not stop the build.
    refuse: async (buildId, reason) => {
      if (!scm.admissionExpired()) await deps.refuse(buildId, reason);
    },
  });
  const ec2 = createAwsEc2BuilderLifecycle(deps.env, deps.now, ctx);
  /** The AWS builder presents its per-build sandbox id; its stack proxy proves the allocation. */
  function scmTarget(initial: AwsPinnedBuild): BuildScmTarget {
    const { allocation, build } = initial;
    const state = () => readAwsBuildState(deps.store.providerState(build.id), allocation);
    return {
      issue: {
        provider: allocation.provider,
        owner: {
          environmentId: allocation.environmentId,
          buildId: build.id,
          allocationId: allocation.allocationId,
          sandboxId: allocation.sandboxId,
          userId: allocation.actorUserId,
          ...(allocation.owner.type === 'organization' ? { orgId: allocation.owner.id } : {}),
        },
        outboundContainerId: awsBuildOutboundContainerId(allocation),
        members: buildInputMembers(initial.input),
        deadlineAt: build.deadline_at,
      },
      assertActive: () => contexts.assertActive(initial),
      read: () => state().scm,
      write: value =>
        deps.store.setProviderState(
          build.id,
          readAwsBuildState({ ...state(), scm: value }, allocation)
        ),
    };
  }
  async function egressContext(buildId: string): Promise<AwsBuildEgressContext> {
    let context: AwsPinnedBuild;
    let available = true;
    try {
      context = await contexts.active(buildId);
    } catch (error) {
      if (!(error instanceof BuildInactiveError)) throw error;
      context = contexts.pinned(buildId);
      available = false;
    }
    return awsBuildEgressContext(deps.env, context, available);
  }
  const admissions = new Map<string, ReturnType<typeof createAwsBuildEgressAdmission>>();
  function admission(buildId: string) {
    const cached = admissions.get(buildId);
    if (cached) return cached;
    const created = createAwsBuildEgressAdmission({
      env: deps.env,
      serial: scm.serial,
      readContext: () => egressContext(buildId),
      now: contexts.now,
      resolve: input => resolveBuildScmCredential({ ...input, env: deps.env, now: contexts.now() }),
      persist: grant => scm.persist(scmTarget(contexts.pinned(buildId)), grant),
    });
    if (admissions.size >= 32) {
      const oldest = admissions.keys().next().value;
      if (oldest) admissions.delete(oldest);
    }
    admissions.set(buildId, created);
    return created;
  }
  return {
    snapshotCleanup: {
      manages: provider => provider === 'aws-ec2',
      async release(snapshot, allocation, state) {
        if (
          snapshot.provider !== 'aws-ec2' ||
          allocation.provider !== 'aws-ec2' ||
          allocation.buildId !== snapshot.buildId ||
          allocation.environmentId !== snapshot.environmentId
        )
          throw new BuilderStateInvalidError();
        return ec2.releaseSnapshot(allocation, state, snapshot.snapshotId);
      },
    } satisfies NonNullable<BuilderProvider['snapshotCleanup']>,
    async launch(
      allocation: AwsEc2BuilderAllocation,
      launch: BuilderLaunch,
      state: BuilderLifecycleState
    ) {
      const context = await contexts.active(allocation.buildId);
      contexts.assertAllocation(context, allocation);
      const allowlist = buildAllowlist(context);
      // Build input stores no audit setting, so build egress is not audited.
      return ec2.launch(allocation, launch, state, () => contexts.assertActive(context), {
        ...(allowlist === undefined ? {} : { allowlist }),
        audit: false,
      });
    },
    async stop(allocation: AwsEc2BuilderAllocation, state: BuilderLifecycleState) {
      const context = contexts.pinned(allocation.buildId);
      contexts.assertAllocation(context, allocation);
      return ec2.stop(allocation, state, context.build.outcome === 'succeeded');
    },
    async capture(
      allocation: AwsEc2BuilderAllocation,
      captureId: string,
      state: BuilderLifecycleState
    ): Promise<SnapshotCaptureResult> {
      const context = contexts.pinned(allocation.buildId);
      contexts.assertAllocation(context, allocation);
      return ec2.capture(allocation, captureId, state);
    },
    /** The workspace must be active: the stack proxy admits only its proven allocation. */
    input: (buildId: string): Promise<EnvironmentBuildGit[]> =>
      scm.input(async () => {
        const context = await contexts.active(buildId);
        if (context.state.workspace?.phase !== 'active') throw new BuildInactiveError();
        return scmTarget(context);
      }),
    retireScm: (buildId: string): void => scm.retire(scmTarget(contexts.pinned(buildId))),
    /** An AWS build always holds a grant before its runner can report; it must be retired. */
    assertReady(buildId: string): void {
      if (scm.state(scmTarget(contexts.pinned(buildId))) !== 'retired')
        throw new BuildInactiveError();
    },
    audit: (buildId: string, proof: AwsEgressProof, value: unknown) =>
      admission(buildId).audit(proof, value),
    admitScm: (buildId: string, proof: AwsEgressProof, request: AwsScmAdmission) =>
      admission(buildId).admitScm(proof, request),
  };
}
export type AwsEnvironmentBuildServices = ReturnType<typeof createAwsEnvironmentBuildServices>;
