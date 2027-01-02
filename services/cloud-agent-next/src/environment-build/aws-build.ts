import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { buildNativeEgressAllowlist } from '../sandbox-control/egress-policy.js';
import type { AwsEgressProof } from '../egress/aws-scoped-admission.js';
import type { SnapshotCaptureResult } from '../sandbox-control/snapshots.js';
import type { BuilderLifecycleState } from './builder-state.js';
import type { BuilderLaunch } from './builder-provider.js';
import {
  AWS_BYOC_CONFIGURATION_CACHE_TTL_MS,
  awsBuildOwner,
  awsEc2BuildTargetInvalidationToken,
  invalidateAwsEc2BuildTargetRuntimeCache,
  type AwsEc2BuilderAllocation,
} from './aws-ec2-build-target.js';
import { createAwsEc2BuilderLifecycle } from './aws-ec2-builder.js';
import { awsEc2Ref } from '../sandbox-control/aws-ec2-lifecycle.js';
import { readAwsBuildState } from './aws-build-state.js';
import {
  createAwsBuildContexts,
  type AwsBuildAuthority,
  type AwsBuildContextDeps,
  type AwsPinnedBuild,
} from './aws-build-context.js';
import {
  createAwsBuildEgressAdmission,
  type AwsBuildEgressContext,
} from './aws-egress-admission.js';
import { resolveBuildScmCredential, awsBuildOutboundContainerId } from './scm-credentials.js';
import { buildInputMembers } from './build-input.js';
import { memberCloneUrl } from '../session/environment-launch.js';
import {
  BuildInactiveError,
  BuilderStateInvalidError,
  type BuilderRefusal,
} from './builder-errors.js';
import { createBuildScm, type BuildScmTarget } from './build-scm.js';
import type { BuilderProvider } from './builder-provider.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { resolveAwsEc2ByocConfiguration } from '../byoc/aws-credential-resolver.js';
import { byocOwnerFields, byocOwnerKey, type ByocSource } from '../byoc/owner.js';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import { awsEgressFailure, awsEgressFailureResponse } from '../egress/aws-egress-error.js';

const BYOC_CONFIGURATION_MAX = 32;
const BYOC_CONFIGURATION_TTL_MS = AWS_BYOC_CONFIGURATION_CACHE_TTL_MS;

/** Bounded, short-lived cache of decrypted BYOC EC2 configuration for build admissions. */
export function createAwsByocConfigurationCache(input: {
  now: () => number;
  resolve: (source: ByocSource) => Promise<AwsEc2ByocConfiguration>;
}) {
  const values = new Map<
    string,
    { value: AwsEc2ByocConfiguration; expiresAt: number; token: string }
  >();
  const inflight = new Map<
    string,
    { promise: Promise<AwsEc2ByocConfiguration>; token: string; startedAt: number }
  >();
  const key = (source: ByocSource) => `${byocOwnerKey(source)}:${source.credentialId}`;
  const currentToken = (source: ByocSource, now: number = input.now()) =>
    awsEc2BuildTargetInvalidationToken(byocOwnerFields(source), now);
  function invalidate(source: ByocSource): void {
    const sourceKey = key(source);
    values.delete(sourceKey);
    inflight.delete(sourceKey);
    invalidateAwsEc2BuildTargetRuntimeCache(
      {
        owner: byocOwnerFields(source),
        credentialId: source.credentialId,
      },
      input.now()
    );
  }
  function invalidateAll(): void {
    values.clear();
    inflight.clear();
    invalidateAwsEc2BuildTargetRuntimeCache(undefined, input.now());
  }
  function resolve(source: ByocSource): Promise<AwsEc2ByocConfiguration> {
    const sourceKey = key(source);
    const now = input.now();
    const token = currentToken(source, now);
    const cached = values.get(sourceKey);
    if (cached) {
      if (cached.token === token && cached.expiresAt > now) {
        values.delete(sourceKey);
        values.set(sourceKey, cached);
        return Promise.resolve(cached.value);
      }
      values.delete(sourceKey);
    }
    const running = inflight.get(sourceKey);
    if (
      running &&
      running.token === token &&
      now >= running.startedAt &&
      now - running.startedAt < BYOC_CONFIGURATION_TTL_MS
    ) {
      return running.promise;
    }
    if (running) inflight.delete(sourceKey);
    const startedAt = now;
    const started = Promise.resolve().then(async () => {
      try {
        let value: AwsEc2ByocConfiguration;
        try {
          value = await input.resolve(source);
        } catch (error) {
          invalidateAwsEc2BuildTargetRuntimeCache(
            {
              owner: byocOwnerFields(source),
              credentialId: source.credentialId,
            },
            input.now()
          );
          throw error;
        }
        const finishedAt = input.now();
        if (
          finishedAt >= startedAt &&
          finishedAt - startedAt < BYOC_CONFIGURATION_TTL_MS &&
          currentToken(source) === token
        ) {
          values.set(sourceKey, {
            value,
            expiresAt: finishedAt + BYOC_CONFIGURATION_TTL_MS,
            token,
          });
          while (values.size > BYOC_CONFIGURATION_MAX) {
            const oldest = values.keys().next().value;
            if (oldest === undefined) break;
            values.delete(oldest);
          }
        }
        return value;
      } finally {
        if (inflight.get(sourceKey)?.promise === started) inflight.delete(sourceKey);
      }
    });
    inflight.set(sourceKey, { promise: started, token, startedAt });
    return started;
  }
  return { resolve, invalidate, invalidateAll };
}

/** The build's allowlist, including every repository host it checks out from. */
function buildAllowlist(
  env: AwsBuildContextDeps['env'],
  { input }: AwsPinnedBuild
): readonly string[] | undefined {
  if (input.egressPolicy?.egressMode !== 'allowlist') return undefined;
  return buildNativeEgressAllowlist({
    env,
    allowlist: input.egressPolicy.egressAllowlist ?? [],
    providerRoutingTargets: [],
    repositoryUrls: buildInputMembers(input).map(memberCloneUrl),
  });
}

const EGRESS_CACHE_MAX = 64;
const EGRESS_CACHE_TTL_MS = 60_000;

type EgressDerivation = {
  revision: number;
  deadlineAt: number;
  input: string;
  workerUrl: string | undefined;
  allowlist: readonly string[] | undefined;
  identityPrefix: string;
  at: number;
};

/** Bounded, short-lived per-service cache of compiled build egress derivations. */
export function createAwsEgressCache(now: () => number = Date.now) {
  const derivations = new Map<string, EgressDerivation>();
  function pruneExpired(at: number): void {
    for (const [buildId, entry] of derivations) {
      if (at < entry.at || at - entry.at >= EGRESS_CACHE_TTL_MS) derivations.delete(buildId);
    }
  }
  function invalidate(buildId?: string): void {
    if (buildId === undefined) derivations.clear();
    else derivations.delete(buildId);
  }
  function derive(env: AwsBuildContextDeps['env'], context: AwsPinnedBuild): EgressDerivation {
    const { build } = context;
    const at = now();
    pruneExpired(at);
    const workerUrl = env.WORKER_URL;
    const cached = derivations.get(build.id);
    if (
      cached &&
      cached.revision === build.revision &&
      cached.deadlineAt === build.deadline_at &&
      cached.input === build.input &&
      cached.workerUrl === workerUrl
    ) {
      derivations.delete(build.id);
      derivations.set(build.id, cached);
      return cached;
    }
    if (cached) derivations.delete(build.id);
    const allowlist = buildAllowlist(env, context);
    const identityPrefix = JSON.stringify([
      build.id,
      build.revision,
      build.deadline_at,
      build.input,
    ]).slice(0, -1);
    const entry: EgressDerivation = {
      revision: build.revision,
      deadlineAt: build.deadline_at,
      input: build.input,
      workerUrl,
      allowlist,
      identityPrefix,
      at,
    };
    if (derivations.size >= EGRESS_CACHE_MAX) {
      const oldest = derivations.keys().next().value;
      if (oldest !== undefined) derivations.delete(oldest);
    }
    derivations.set(build.id, entry);
    return entry;
  }
  return { derive, invalidate };
}
export type AwsEgressCache = ReturnType<typeof createAwsEgressCache>;

/**
 * Egress authority for one build. A retired grant, or a build that left `preparing`, yields no SCM
 * grant or live member, and the identity binding changes on retirement to fence in-flight admissions.
 */
export function awsBuildEgressContext(
  env: AwsBuildContextDeps['env'],
  context: AwsPinnedBuild,
  available: boolean,
  cache: AwsEgressCache = createAwsEgressCache()
): AwsBuildEgressContext {
  const { allocation, build, state } = context;
  const { allowlist, identityPrefix } = cache.derive(env, context);
  const scmState = state.scm === 'retired' ? 'retired' : 'active';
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
    identityBinding: `${identityPrefix},${JSON.stringify(scmState)}]`,
    allowlist,
    // Build input stores no audit setting, so build egress is not audited.
    audit: false,
  };
}

/** AWS build behavior uses the same compute, snapshot and admission components as sessions. */
export function createAwsEnvironmentBuildServices(
  deps: AwsBuildContextDeps,
  ctx?: SecretsExecutionContext
) {
  const now = deps.now ?? Date.now;
  const egressCache = createAwsEgressCache(now);
  const byocConfiguration = createAwsByocConfigurationCache({
    now,
    resolve: source => resolveAwsEc2ByocConfiguration(deps.env, source, ctx),
  });
  const scm = createBuildScm({
    env: deps.env,
    transaction: write => deps.transaction(write),
    now,
  });
  // An admission that outlived its turn answers no one; its late refusal must not stop the build.
  const refuseBuild = async (buildId: string, reason: BuilderRefusal) => {
    if (scm.admissionExpired()) return;
    invalidateByocSource(buildId);
    contexts.invalidate(buildId);
    egressCache.invalidate(buildId);
    await deps.refuse(buildId, reason);
  };
  const contexts = createAwsBuildContexts({
    ...deps,
    now,
    refuse: refuseBuild,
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
  /** Reads only synchronous local state; never performs PostgreSQL or HTTP I/O. */
  function localEgressContext(buildId: string): AwsBuildEgressContext {
    const local = contexts.local(buildId);
    return awsBuildEgressContext(deps.env, local.context, local.available, egressCache);
  }
  /** Checks local state and current PostgreSQL authority; false refuses and denies the build. */
  async function confirmAdmissionAuthority(
    buildId: string,
    options: { freshAuthority?: boolean } = {}
  ): Promise<boolean> {
    const local = contexts.local(buildId);
    if (!local.available) {
      if (local.refusal) await refuseBuild(buildId, local.refusal);
      return false;
    }
    const verdict: AwsBuildAuthority = await contexts.authority(
      local.context,
      options.freshAuthority ? { fresh: true } : {}
    );
    if (!verdict.ok) {
      await refuseBuild(buildId, verdict.reason);
      return false;
    }
    const current = contexts.local(buildId);
    if (!current.available) {
      if (current.refusal) await refuseBuild(buildId, current.refusal);
      return false;
    }
    return true;
  }
  async function verifyAdmissionAuthority(
    buildId: string
  ): Promise<{ ok: true } | { ok: false; status: 401 | 403 | 503; code: string }> {
    try {
      if (!(await confirmAdmissionAuthority(buildId)))
        return { ok: false, status: 403, code: 'allocation_unavailable' };
      return { ok: true };
    } catch (error) {
      return { ok: false, ...awsEgressFailure(error) };
    }
  }
  function byocSource(buildId: string): ByocSource | undefined {
    try {
      const { allocation } = contexts.pinned(buildId);
      return {
        ...(allocation.owner.type === 'organization'
          ? { organizationId: allocation.owner.id }
          : { userId: allocation.owner.id }),
        credentialId: allocation.target.credentialId,
      };
    } catch {
      return undefined;
    }
  }
  /** A build whose owner or credential is unknown has no scoped configuration to invalidate. */
  function invalidateByocSource(buildId: string): void {
    const source = byocSource(buildId);
    if (source !== undefined) byocConfiguration.invalidate(source);
  }
  const admissions = new Map<string, ReturnType<typeof createAwsBuildEgressAdmission>>();
  function admission(buildId: string) {
    const cached = admissions.get(buildId);
    if (cached) return cached;
    const created = createAwsBuildEgressAdmission({
      env: deps.env,
      serial: scm.serial,
      readContext: () => Promise.resolve(localEgressContext(buildId)),
      now: contexts.now,
      resolve: input =>
        resolveBuildScmCredential({
          ...input,
          env: deps.env,
          now: contexts.now(),
          grantValidated: true,
        }),
      persist: grant => scm.persist(scmTarget(contexts.pinned(buildId)), grant),
      revalidate: () => confirmAdmissionAuthority(buildId, { freshAuthority: true }),
      resolveEc2Configuration: source => byocConfiguration.resolve(source),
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
      byocConfiguration.invalidate({
        ...(allocation.owner.type === 'organization'
          ? { organizationId: allocation.owner.id }
          : { userId: allocation.owner.id }),
        credentialId: allocation.target.credentialId,
      });
      const context = await contexts.active(allocation.buildId);
      contexts.assertAllocation(context, allocation);
      const allowlist = buildAllowlist(deps.env, context);
      // Build input stores no audit setting, so build egress is not audited.
      return ec2.launch(allocation, launch, state, () => contexts.assertActive(context), {
        ...(allowlist === undefined ? {} : { allowlist }),
        audit: false,
      });
    },
    async stop(allocation: AwsEc2BuilderAllocation, state: BuilderLifecycleState) {
      const context = contexts.pinned(allocation.buildId);
      contexts.assertAllocation(context, allocation);
      contexts.invalidate(allocation.buildId);
      egressCache.invalidate(allocation.buildId);
      byocConfiguration.invalidate({
        ...(allocation.owner.type === 'organization'
          ? { organizationId: allocation.owner.id }
          : { userId: allocation.owner.id }),
        credentialId: allocation.target.credentialId,
      });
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
    retireScm: (buildId: string): void => {
      try {
        scm.retire(scmTarget(contexts.pinned(buildId)));
      } finally {
        invalidateByocSource(buildId);
        contexts.invalidate(buildId);
        egressCache.invalidate(buildId);
      }
    },
    /** An AWS build always holds a grant before its runner can report; it must be retired. */
    assertReady(buildId: string): void {
      if (scm.state(scmTarget(contexts.pinned(buildId))) !== 'retired')
        throw new BuildInactiveError();
    },
    invalidateByocConfig: (): void => byocConfiguration.invalidateAll(),
    async audit(buildId: string, proof: AwsEgressProof, value: unknown) {
      try {
        const verified = await verifyAdmissionAuthority(buildId);
        if (!verified.ok)
          return Response.json({ code: verified.code }, { status: verified.status });
        const response = await admission(buildId).audit(proof, value);
        if (response.status === 403) {
          try {
            const body = await response.clone().json<{ code?: string }>();
            if (body.code === 'connection_changed') invalidateByocSource(buildId);
          } catch {
            // A non-JSON denial is still a denial; no cache invalidation is inferred.
          }
        }
        return response;
      } catch (error) {
        return awsEgressFailureResponse(error);
      }
    },
    async admitScm(buildId: string, proof: AwsEgressProof, request: AwsScmAdmission) {
      try {
        const verified = await verifyAdmissionAuthority(buildId);
        if (!verified.ok)
          return { ok: false as const, status: verified.status, code: verified.code };
        const result = await admission(buildId).admitScm(proof, request);
        if (!result.ok && result.code === 'connection_changed') invalidateByocSource(buildId);
        return result;
      } catch (error) {
        return { ok: false as const, ...awsEgressFailure(error) };
      }
    },
  };
}
export type AwsEnvironmentBuildServices = ReturnType<typeof createAwsEnvironmentBuildServices>;
