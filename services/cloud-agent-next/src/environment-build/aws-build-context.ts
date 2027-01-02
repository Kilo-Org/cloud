import type { BuilderRefusal } from './builder-errors.js';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type { Env } from '../types.js';
import { enrolledByocOwner } from '../byoc/owner.js';
import type { EnvironmentActorAccess } from './access.js';
import { awsEc2BuildTargetSchema, type AwsEc2BuilderAllocation } from './aws-ec2-build-target.js';
import { builderSandboxIdForBuild } from './builder-identity.js';
import { readAwsBuildState } from './aws-build-state.js';
import { assertBuildActive } from './build-scm.js';
import { createBuildAuthority, type BuildAuthoritySubject } from './build-authority.js';
import { parseBuildInput, parseProviderState, type BuildStore } from './store.js';
import { BuildInactiveError, BuilderStateInvalidError } from './builder-errors.js';

const INPUT_CACHE_MAX = 64;
const INPUT_CACHE_TTL_MS = 60_000;

type ValidatedBuildInput = {
  raw: string;
  input: ReturnType<typeof parseBuildInput>;
  target: AwsEc2BuilderAllocation['target'];
  at: number;
};

export type AwsBuildAuthority = { ok: true } | { ok: false; reason: BuilderRefusal };

export type AwsBuildContextDeps = {
  env: Env;
  store: Pick<BuildStore, 'build' | 'environment' | 'providerState' | 'setProviderState'>;
  transaction<T>(write: () => T): T;
  reference(environmentId: string): Promise<EnvironmentReference | null>;
  actorAccess(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess>;
  refuse(buildId: string, reason: BuilderRefusal): Promise<void>;
  now?: () => number;
};

/** The environment DO owns lifecycle and synchronous state writes; PostgreSQL owns current actor access. */
export function createAwsBuildContexts(deps: AwsBuildContextDeps) {
  const now = deps.now ?? Date.now;
  const inputCache = new Map<string, ValidatedBuildInput>();

  function putInputCache(buildId: string, entry: ValidatedBuildInput): void {
    if (inputCache.has(buildId)) inputCache.delete(buildId);
    else if (inputCache.size >= INPUT_CACHE_MAX) {
      const oldest = inputCache.keys().next().value;
      if (oldest !== undefined) inputCache.delete(oldest);
    }
    inputCache.set(buildId, entry);
  }

  function cachedInput(
    build: NonNullable<ReturnType<BuildStore['build']>>
  ): Pick<ValidatedBuildInput, 'input' | 'target'> {
    const at = now();
    const cached = inputCache.get(build.id);
    if (
      cached &&
      cached.raw === build.input &&
      at >= cached.at &&
      at - cached.at < INPUT_CACHE_TTL_MS
    ) {
      inputCache.delete(build.id);
      inputCache.set(build.id, cached);
      return cached;
    }
    if (cached) inputCache.delete(build.id);
    const input = parseBuildInput(build);
    const parsedTarget = awsEc2BuildTargetSchema.safeParse(input.target);
    if (!parsedTarget.success) throw new BuilderStateInvalidError();
    const entry: ValidatedBuildInput = { raw: build.input, input, target: parsedTarget.data, at };
    putInputCache(build.id, entry);
    return entry;
  }

  function invalidate(buildId?: string): void {
    if (buildId === undefined) inputCache.clear();
    else inputCache.delete(buildId);
  }

  function pin(buildId: string) {
    const build = deps.store.build(buildId);
    if (!build || !build.allocation_id) throw new BuildInactiveError();
    const { input, target } = cachedInput(build);
    const environment = deps.store.environment();
    if (
      !environment ||
      environment.environmentId !== input.reference.environmentId ||
      build.revision !== input.reference.configurationRevision
    )
      throw new BuilderStateInvalidError();
    const scope = {
      environmentId: environment.environmentId,
      buildId: build.id,
      allocationId: build.allocation_id,
      actorUserId: build.actor_user_id,
      owner: input.reference.owner,
    };
    const allocation: AwsEc2BuilderAllocation = {
      ...scope,
      target,
      provider: 'aws-ec2',
      sandboxId: builderSandboxIdForBuild(build.id),
    };
    return { build, input, allocation, environment };
  }
  type Pinned = ReturnType<typeof pin>;
  type Context = {
    build: Pinned['build'];
    input: Pinned['input'];
    allocation: Pinned['allocation'];
    state: ReturnType<typeof readAwsBuildState>;
  };
  function contextFor(initial: Pinned, build: Context['build']): Context {
    return {
      build,
      input: initial.input,
      allocation: initial.allocation,
      state: readAwsBuildState(
        parseProviderState(build.provider_state ?? null),
        initial.allocation
      ),
    };
  }
  function pinned(buildId: string): Context {
    const initial = pin(buildId);
    return contextFor(initial, initial.build);
  }
  function assertActive(initial: Pick<Pinned, 'build' | 'allocation'>): Context['build'] {
    return assertBuildActive(
      { store: deps.store, now },
      initial.build,
      initial.allocation.environmentId
    );
  }
  async function refuse(context: Pick<Pinned, 'build'>, reason: BuilderRefusal): Promise<never> {
    invalidate(context.build.id);
    await deps.refuse(context.build.id, reason);
    throw new BuildInactiveError();
  }
  const buildAuthority = createBuildAuthority({
    reference: id => deps.reference(id),
    actorAccess: (owner, userId) => deps.actorAccess(owner, userId),
  });
  function authoritySubject(
    initial: Pick<Pinned, 'build' | 'allocation' | 'input'>
  ): BuildAuthoritySubject {
    return {
      buildId: initial.build.id,
      allocationId: initial.allocation.allocationId,
      revision: initial.build.revision,
      deadlineAt: initial.build.deadline_at,
      trigger: initial.build.trigger,
      actorUserId: initial.allocation.actorUserId,
      environmentId: initial.allocation.environmentId,
      owner: initial.allocation.owner,
      reference: initial.input.reference,
    };
  }
  /**
   * Current PostgreSQL build authority, coalesced across concurrent callers of one build state.
   * `fresh` bypasses an in-flight check so serialized revalidation cannot reuse a lookup that
   * started before the caller entered the serialized section.
   */
  function authority(
    initial: Pick<Pinned, 'build' | 'allocation' | 'input'>,
    options: { fresh?: boolean } = {}
  ): Promise<AwsBuildAuthority> {
    return buildAuthority.authority(authoritySubject(initial), options);
  }
  function admissionEligibility(
    initial: Pinned
  ):
    | { ok: true }
    | { ok: false; kind: 'inactive' }
    | { ok: false; kind: 'refused'; reason: BuilderRefusal } {
    if (initial.build.state !== 'preparing') return { ok: false, kind: 'inactive' };
    if (initial.build.deadline_at <= now())
      return { ok: false, kind: 'refused', reason: 'deadline' };
    if (initial.environment.deletedAt != null)
      return { ok: false, kind: 'refused', reason: 'environment_deleted' };
    const owner = initial.allocation.owner;
    if (
      !enrolledByocOwner(
        deps.env.BYOC_AWS_IDS,
        owner.type === 'organization' ? { orgId: owner.id } : { userId: owner.id }
      )
    )
      return { ok: false, kind: 'refused', reason: 'unsupported' };
    return { ok: true };
  }
  /**
   * Synchronous local state for an admission. It never performs PostgreSQL or HTTP I/O, so callers
   * may read it while holding the Durable Object admission mutex.
   */
  function local(buildId: string): {
    context: Context;
    available: boolean;
    refusal?: BuilderRefusal;
  } {
    const initial = pin(buildId);
    const context = contextFor(initial, initial.build);
    const eligibility = admissionEligibility(initial);
    if (!eligibility.ok) {
      if (eligibility.kind === 'inactive') {
        invalidate(buildId);
        return { context, available: false };
      }
      return { context, available: false, refusal: eligibility.reason };
    }
    return { context, available: true };
  }
  async function active(buildId: string): Promise<Context> {
    const initial = pin(buildId);
    const eligibility = admissionEligibility(initial);
    if (!eligibility.ok) {
      if (eligibility.kind === 'inactive') {
        invalidate(buildId);
        throw new BuildInactiveError();
      }
      return refuse(initial, eligibility.reason);
    }
    const verdict = await authority(initial);
    if (!verdict.ok) return refuse(initial, verdict.reason);
    const current = assertActive(initial);
    if (current.revision !== initial.build.revision) throw new BuilderStateInvalidError();
    return contextFor(initial, current);
  }
  function assertAllocation(context: Context, allocation: AwsEc2BuilderAllocation): void {
    const stored = context.allocation;
    if (
      stored.provider !== allocation.provider ||
      stored.sandboxId !== allocation.sandboxId ||
      stored.environmentId !== allocation.environmentId ||
      stored.buildId !== allocation.buildId ||
      stored.allocationId !== allocation.allocationId ||
      stored.actorUserId !== allocation.actorUserId ||
      stored.owner.type !== allocation.owner.type ||
      stored.owner.id !== allocation.owner.id ||
      stored.target.provider !== allocation.target.provider ||
      stored.target.credentialId !== allocation.target.credentialId ||
      stored.target.baseImage !== allocation.target.baseImage ||
      stored.target.instance !== allocation.target.instance
    )
      throw new BuilderStateInvalidError();
  }

  return { pinned, active, local, authority, assertActive, assertAllocation, invalidate, now };
}
export type AwsBuildContexts = ReturnType<typeof createAwsBuildContexts>;
export type AwsPinnedBuild = ReturnType<AwsBuildContexts['pinned']>;
