import type { BuilderRefusal } from './builder-errors.js';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import type { Env } from '../types.js';
import { enrolledByocOwner } from '../byoc/owner.js';
import { sameEnvironmentScope } from './reference.js';
import { environmentBuildActorAllowed, type EnvironmentActorAccess } from './access.js';
import { awsEc2BuildTargetSchema, type AwsEc2BuilderAllocation } from './aws-ec2-build-target.js';
import { builderSandboxIdForBuild } from './builder-identity.js';
import { readAwsBuildState } from './aws-build-state.js';
import { assertBuildActive } from './build-scm.js';
import { parseBuildInput, type BuildStore } from './store.js';
import {
  BuildInactiveError,
  BuilderRetryableError,
  BuilderStateInvalidError,
} from './builder-errors.js';

const AUTHORITY_CHECK_TIMEOUT_MS = 15_000;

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
  function pin(buildId: string) {
    const build = deps.store.build(buildId);
    if (!build || !build.allocation_id) throw new BuildInactiveError();
    const input = parseBuildInput(build);
    const target = awsEc2BuildTargetSchema.safeParse(input.target);
    const environment = deps.store.environment();
    if (
      !target.success ||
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
      target: target.data,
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
      state: readAwsBuildState(deps.store.providerState(build.id), initial.allocation),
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
    await deps.refuse(context.build.id, reason);
    throw new BuildInactiveError();
  }
  const authorityChecks = new Map<string, Promise<AwsBuildAuthority>>();
  function authorityKey(initial: Pick<Pinned, 'build' | 'allocation' | 'input'>): string {
    return JSON.stringify([
      initial.build.id,
      initial.allocation.allocationId,
      initial.build.revision,
      initial.build.deadline_at,
    ]);
  }
  function authorityWithTimeout(
    promise: Promise<AwsBuildAuthority>,
    key: string,
    entry: Promise<AwsBuildAuthority>
  ): Promise<AwsBuildAuthority> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (authorityChecks.get(key) === entry) authorityChecks.delete(key);
        reject(new BuilderRetryableError('Build authority verification timed out'));
      }, AUTHORITY_CHECK_TIMEOUT_MS);
      promise.then(
        value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      );
    });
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
    const key = authorityKey(initial);
    if (!options.fresh) {
      const existing = authorityChecks.get(key);
      if (existing) return authorityWithTimeout(existing, key, existing);
    }
    const started = Promise.resolve().then(async (): Promise<AwsBuildAuthority> => {
      try {
        // Start both queries together, but let a decisive reference refusal answer without
        // waiting for actor access. Observe its rejection so an early return cannot leak it.
        const referencePromise = deps.reference(initial.allocation.environmentId);
        const accessPromise = deps.actorAccess(
          initial.allocation.owner,
          initial.allocation.actorUserId
        );
        void accessPromise.catch(() => undefined);
        const reference = await referencePromise;
        if (!reference) return { ok: false, reason: 'environment_deleted' };
        if (
          reference.configurationRevision !== initial.build.revision ||
          !sameEnvironmentScope(reference, initial.input.reference)
        )
          return { ok: false, reason: 'configuration_changed' };
        const access = await accessPromise;
        if (!environmentBuildActorAllowed(access, initial.build.trigger))
          return { ok: false, reason: 'actor_unauthorized' };
        return { ok: true };
      } finally {
        if (authorityChecks.get(key) === started) authorityChecks.delete(key);
      }
    });
    authorityChecks.set(key, started);
    return authorityWithTimeout(started, key, started);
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
    const initial = pinned(buildId);
    if (initial.build.state !== 'preparing') return { context: initial, available: false };
    if (initial.build.deadline_at <= now())
      return { context: initial, available: false, refusal: 'deadline' };
    if (deps.store.environment()?.deletedAt != null)
      return { context: initial, available: false, refusal: 'environment_deleted' };
    const owner = initial.allocation.owner;
    if (
      !enrolledByocOwner(
        deps.env.BYOC_AWS_IDS,
        owner.type === 'organization' ? { orgId: owner.id } : { userId: owner.id }
      )
    )
      return { context: initial, available: false, refusal: 'unsupported' };
    try {
      assertActive(initial);
    } catch (error) {
      if (error instanceof BuildInactiveError) return { context: initial, available: false };
      throw error;
    }
    return { context: initial, available: true };
  }
  async function active(buildId: string): Promise<Context> {
    const initial = pin(buildId);
    if (initial.build.state !== 'preparing') throw new BuildInactiveError();
    if (initial.build.deadline_at <= now()) return refuse(initial, 'deadline');
    if (initial.environment.deletedAt != null) return refuse(initial, 'environment_deleted');
    const owner = initial.allocation.owner;
    if (
      !enrolledByocOwner(
        deps.env.BYOC_AWS_IDS,
        owner.type === 'organization' ? { orgId: owner.id } : { userId: owner.id }
      )
    )
      return refuse(initial, 'unsupported');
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

  return { pinned, active, local, authority, assertActive, assertAllocation, now };
}
export type AwsBuildContexts = ReturnType<typeof createAwsBuildContexts>;
export type AwsPinnedBuild = ReturnType<AwsBuildContexts['pinned']>;
