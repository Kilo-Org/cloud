import { z } from 'zod';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { parseControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import {
  admitScopedScmRequest,
  type ScopedScmAdmissionContext,
} from '../scm-broker/scoped-admission.js';
import { encodeCloudflareProviderRef } from '../sandbox-control/provider-ref.js';
import { grantScmAliases } from '../sandbox-control/session-credential-members.js';
import type { Env } from '../types.js';
import {
  BuildInactiveError,
  BuilderStateInvalidError,
  type BuilderRefusal,
} from './builder-errors.js';
import { buildInputMembers } from './build-input.js';
import {
  assertBuildActive,
  createBuildScm,
  grantMatchesIssue,
  type BuildScmCell,
  type BuildScmTarget,
} from './build-scm.js';
import { resolveBuildAuthorityChecker, type BuildAuthoritySource } from './build-authority.js';
import {
  buildScmGrantSchema,
  resolveBuildScmCredential,
  type BuildScmGrant,
} from './scm-credentials.js';
import { invalidateBuilderNetworkSecretCache } from './network-secrets.js';
import { parseBuildInput, type BuildInputRecord, type BuildRow, type BuildStore } from './store.js';

const stateSchema = z
  .object({
    format: z.literal(1),
    scm: z.union([buildScmGrantSchema, z.literal('pending'), z.literal('retired')]),
  })
  .strict();

type OutboundRequest = {
  credential: string;
  outboundContainerId: string;
  url: string;
  method: string;
};

type NativeScmAuthorityDeps = BuildAuthoritySource & {
  refuse(buildId: string, reason: BuilderRefusal): Promise<void>;
};

/**
 * Repository aliases of the builders that run in this environment's Cloudflare container. One
 * container serves every build of the environment, so an alias is bound to its build as well:
 * only the current `preparing` build's own grant resolves, and only from that container.
 */
export function createNativeBuildScm(
  deps: {
    env: Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>> & Pick<Env, 'SANDBOX_CONTAINERS'>;
    store: Pick<
      BuildStore,
      'build' | 'activeBuild' | 'environment' | 'providerState' | 'setProviderState'
    >;
    transaction<T>(write: () => T): T;
    environmentId: string;
    /** The environment's builder container name. Its container id is the builder's outbound identity. */
    physicalSandboxId: string;
    now?: () => number;
  } & NativeScmAuthorityDeps
) {
  const now = deps.now ?? Date.now;
  const scope = builderCredentialScope(deps.environmentId);
  const outboundContainerId = deps.env.SANDBOX_CONTAINERS.idFromName(
    deps.physicalSandboxId
  ).toString();
  const scm = createBuildScm({ env: deps.env, transaction: write => deps.transaction(write), now });
  const checkAuthority = resolveBuildAuthorityChecker(deps);

  async function refuseAuthority(buildId: string, reason: BuilderRefusal): Promise<void> {
    // An admission that outlived its turn answers no one; its late refusal must not stop the build.
    if (scm.admissionExpired()) return;
    invalidateBuilderNetworkSecretCache(deps.store);
    await deps.refuse(buildId, reason);
  }

  type Pinned = { target: BuildScmTarget; build: BuildRow; input: BuildInputRecord };

  /** The build as this environment's Cloudflare builder; throws when it is not one. */
  function pin(buildId: string): Pinned {
    const build = deps.store.build(buildId);
    if (!build || build.allocation_id === null) throw new BuildInactiveError();
    const input = parseBuildInput(build);
    if (
      (input.target?.provider ?? 'cloudflare-containers') !== 'cloudflare-containers' ||
      input.reference.environmentId !== deps.environmentId
    )
      throw new BuilderStateInvalidError();
    const owner = input.reference.owner;
    const issue: BuildScmTarget['issue'] = {
      provider: 'cloudflare-containers',
      owner: {
        environmentId: deps.environmentId,
        buildId,
        allocationId: build.allocation_id,
        sandboxId: scope,
        userId: build.actor_user_id,
        ...(owner.type === 'organization' ? { orgId: owner.id } : {}),
      },
      outboundContainerId,
      members: buildInputMembers(input),
      deadlineAt: build.deadline_at,
    };
    const cell = (raw: unknown): BuildScmCell => {
      if (raw === undefined) return undefined;
      const parsed = stateSchema.safeParse(raw);
      if (!parsed.success) throw new BuilderStateInvalidError();
      const value = parsed.data.scm;
      if (value !== 'pending' && value !== 'retired' && !grantMatchesIssue(value, issue))
        throw new BuilderStateInvalidError();
      return value;
    };
    const target: BuildScmTarget = {
      issue,
      assertActive: () => assertBuildActive({ store: deps.store, now }, build, deps.environmentId),
      read: () => cell(deps.store.providerState(buildId)),
      write: value => {
        const next = { format: 1, scm: value };
        cell(next);
        deps.store.setProviderState(buildId, next);
      },
    };
    return { target, build, input };
  }

  function pinned(buildId: string): BuildScmTarget {
    return pin(buildId).target;
  }

  function authoritySubject(initial: Pinned) {
    const allocationId = initial.build.allocation_id;
    if (allocationId === null) throw new BuildInactiveError();
    return {
      buildId: initial.build.id,
      allocationId,
      environmentId: deps.environmentId,
      owner: initial.input.reference.owner,
      actorUserId: initial.build.actor_user_id,
      trigger: initial.build.trigger,
      revision: initial.build.revision,
      deadlineAt: initial.build.deadline_at,
      reference: initial.input.reference,
    };
  }

  async function active(buildId: string): Promise<BuildScmTarget> {
    const initial = pin(buildId);
    initial.target.assertActive();
    const verdict = await checkAuthority(authoritySubject(initial));
    if (!verdict.ok) {
      await refuseAuthority(buildId, verdict.reason);
      throw new BuildInactiveError();
    }
    const current = pin(buildId);
    current.target.assertActive();
    return current.target;
  }

  const closed: ScopedScmAdmissionContext<BuildScmGrant> = {
    sandboxId: scope,
    ownerId: null,
    provider: 'cloudflare-containers',
    containmentEnabled: true,
    allocation: { active: false, allocationId: null, providerRef: null },
    outboundContainerId,
    grants: [],
    liveMemberIds: [],
    identityBinding: '',
    available: false,
  };

  /** Retirement and every build change alter the identity binding, fencing a renewal in flight. */
  function admissionContext(buildId: string): typeof closed {
    const activeBuild = deps.store.activeBuild();
    if (!activeBuild?.allocation_id || activeBuild.id !== buildId) return closed;
    let initial: Pinned;
    let cell: BuildScmCell;
    try {
      initial = pin(buildId);
      initial.target.assertActive();
      cell = initial.target.read();
    } catch {
      return closed;
    }
    const { build } = initial;
    const allocationId = build.allocation_id;
    if (!allocationId) return closed;
    const { owner } = initial.target.issue;
    return {
      ...closed,
      ownerId: owner.userId,
      ...(owner.orgId === undefined ? {} : { organizationId: owner.orgId }),
      available: true,
      allocation: {
        active: true,
        allocationId,
        providerRef: encodeCloudflareProviderRef({
          sandboxId: deps.physicalSandboxId,
          containment: false,
          instanceId: allocationId,
        }),
      },
      grants: cell === undefined || cell === 'pending' || cell === 'retired' ? [] : [cell],
      liveMemberIds: [build.id],
      identityBinding: JSON.stringify([
        build.id,
        build.revision,
        build.deadline_at,
        build.input,
        cell === 'retired' ? 'retired' : 'active',
      ]),
    };
  }

  return {
    /**
     * Records that a build starting to prepare will hold repository authority. Runs in the
     * transaction that admits the build, before its runner can ask for input or report.
     */
    admit(buildId: string): void {
      if (pinned(buildId).read() === undefined)
        deps.store.setProviderState(buildId, { format: 1, scm: 'pending' });
    },
    input: (buildId: string): Promise<EnvironmentBuildGit[]> => scm.input(() => active(buildId)),
    retireScm: (buildId: string): void => scm.retire(pinned(buildId)),
    /**
     * A build must retire the grant it was issued. Only a build admitted before builders received
     * aliases has no state; it holds no authority to retire.
     */
    assertReady(buildId: string): void {
      const state = scm.state(pinned(buildId));
      if (state !== 'retired' && state !== 'absent') throw new BuildInactiveError();
    },
    /** True only inside an admission that outlived its turn; its late result changes nothing. */
    admissionExpired: (): boolean => scm.admissionExpired(),
    /** The SCM capability behind an alias of the current build, or null. Exactly `{ credential }`. */
    async resolveCredential(request: OutboundRequest): Promise<{ credential: string } | null> {
      // Malformed aliases, wrong scopes and another container's identity reject before PostgreSQL.
      const parsed = parseControlPlaneCredential(request.credential);
      if (
        !parsed ||
        parsed.sandboxId !== scope ||
        (parsed.purpose !== 'github' &&
          parsed.purpose !== 'gitlab' &&
          parsed.purpose !== 'bitbucket') ||
        request.outboundContainerId !== outboundContainerId
      )
        return null;
      try {
        new URL(request.url);
      } catch {
        return null;
      }
      const activeBuild = deps.store.activeBuild();
      if (!activeBuild?.allocation_id || activeBuild.state !== 'preparing') return null;
      const buildId = activeBuild.id;
      let initial: Pinned;
      try {
        initial = pin(buildId);
        initial.target.assertActive();
        // A stale alias from another build, or one retired by this build, never queries authority.
        const state = initial.target.read();
        if (
          state === undefined ||
          state === 'pending' ||
          state === 'retired' ||
          !grantScmAliases(state).includes(request.credential)
        )
          return null;
      } catch {
        return null;
      }
      try {
        const verdict = await checkAuthority(authoritySubject(initial));
        if (!verdict.ok) {
          await refuseAuthority(buildId, verdict.reason);
          return null;
        }
      } catch {
        // A transient PostgreSQL failure or authority timeout fails closed without stopping the build.
        return null;
      }
      const result = await admitScopedScmRequest<BuildScmGrant, typeof closed>(
        {
          target: { url: request.url, method: request.method },
          authorization: { authorization: `Bearer ${request.credential}` },
        },
        {
          serial: scm.serial,
          readContext: async () => admissionContext(buildId),
          // Only the platform outbound handler supplies this container identity.
          authenticate: async context =>
            context.outboundContainerId === request.outboundContainerId
              ? { ok: true, isCurrent: () => true }
              : { ok: false, status: 403, code: 'invalid_identity' },
          resolve: input => resolveBuildScmCredential({ ...input, env: deps.env, now: now() }),
          persist: grant => scm.persist(pinned(grant.buildId), grant),
          revalidate: async () => {
            try {
              const current = pin(buildId);
              current.target.assertActive();
              const verdict = await checkAuthority(authoritySubject(current), { fresh: true });
              if (!verdict.ok) {
                await refuseAuthority(buildId, verdict.reason);
                return false;
              }
              return admissionContext(buildId).available;
            } catch {
              return false;
            }
          },
          memberIds: grant => [grant.buildId],
          now,
        }
      );
      return result.ok && result.authority.type === 'managed'
        ? { credential: result.authority.capability }
        : null;
    },
  };
}
export type NativeBuildScm = ReturnType<typeof createNativeBuildScm>;
