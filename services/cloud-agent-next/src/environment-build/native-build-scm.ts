import { z } from 'zod';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import {
  admitScopedScmRequest,
  type ScopedScmAdmissionContext,
} from '../scm-broker/scoped-admission.js';
import { encodeCloudflareProviderRef } from '../sandbox-control/provider-ref.js';
import type { Env } from '../types.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import type { BuildAuthoritySubject, CheckBuildAuthority } from './build-authority.js';
import {
  BuildInactiveError,
  BuilderStateInvalidError,
  type BuilderRefusal,
} from './builder-errors.js';
import { buildInputMembers } from './build-input.js';
import {
  assertBuildActive,
  assertBuildRowActive,
  createBuildScm,
  type BuildScmCell,
  type BuildScmTarget,
} from './build-scm.js';
import {
  buildScmGrantMatchesIdentity,
  buildScmGrantSchema,
  resolveBuildScmCredential,
  type BuildScmGrant,
} from './scm-credentials.js';
import { parseBuildInput, parseProviderState, type BuildRow, type BuildStore } from './store.js';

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

/**
 * Repository aliases of the builders that run in this environment's Cloudflare container. One
 * container serves every build of the environment, so an alias is bound to its build as well:
 * only the current `preparing` build's own grant resolves, and only from that container.
 */
export function createNativeBuildScm(deps: {
  env: Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>> & Pick<Env, 'SANDBOX_CONTAINERS'>;
  store: Pick<
    BuildStore,
    'build' | 'activeBuild' | 'environment' | 'providerState' | 'setProviderState'
  >;
  transaction<T>(write: () => T): T;
  environmentId: string;
  /** The environment's builder container name. Its container id is the builder's outbound identity. */
  physicalSandboxId: string;
  authority: CheckBuildAuthority;
  refuse(buildId: string, reason: BuilderRefusal): Promise<void>;
  now?: () => number;
}) {
  type NativeBuildScmTarget = BuildScmTarget & {
    authoritySubject: BuildAuthoritySubject;
  };
  const now = deps.now ?? Date.now;
  const scope = builderCredentialScope(deps.environmentId);
  const outboundContainerId = deps.env.SANDBOX_CONTAINERS.idFromName(
    deps.physicalSandboxId
  ).toString();
  const scm = createBuildScm({ env: deps.env, transaction: write => deps.transaction(write), now });

  function cellFor(issue: BuildScmTarget['issue'], raw: unknown): BuildScmCell {
    if (raw === undefined) return undefined;
    const parsed = stateSchema.safeParse(raw);
    if (!parsed.success) throw new BuilderStateInvalidError();
    const value = parsed.data.scm;
    if (
      value !== 'pending' &&
      value !== 'retired' &&
      !buildScmGrantMatchesIdentity(value, {
        provider: issue.provider,
        ...issue.owner,
        outboundContainerId: issue.outboundContainerId,
      })
    )
      throw new BuilderStateInvalidError();
    return value;
  }

  /** The Cloudflare target of one build row, always checking live store state when used. */
  function targetFor(build: BuildRow): NativeBuildScmTarget {
    if (build.allocation_id === null) throw new BuildInactiveError();
    const buildId = build.id;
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
    return {
      issue,
      assertActive: () => assertBuildActive({ store: deps.store, now }, build, deps.environmentId),
      read: () => cellFor(issue, deps.store.providerState(buildId)),
      write: value => {
        const next = { format: 1, scm: value };
        cellFor(issue, next);
        deps.store.setProviderState(buildId, next);
      },
      authoritySubject: {
        buildId,
        allocationId: build.allocation_id,
        revision: build.revision,
        deadlineAt: build.deadline_at,
        trigger: build.trigger,
        actorUserId: build.actor_user_id,
        environmentId: input.reference.environmentId,
        owner: input.reference.owner,
        reference: input.reference,
      },
    };
  }

  /** The build as this environment's Cloudflare builder; throws when it is not one. */
  function pinned(buildId: string): NativeBuildScmTarget {
    const build = deps.store.build(buildId);
    if (!build) throw new BuildInactiveError();
    return targetFor(build);
  }

  async function authorityAllowed(
    subject: BuildAuthoritySubject,
    options?: { fresh?: boolean }
  ): Promise<boolean> {
    const verdict = await deps.authority(subject, options);
    if (verdict.ok) return true;
    if (!scm.admissionExpired()) await deps.refuse(subject.buildId, verdict.reason);
    return false;
  }

  async function active(buildId: string): Promise<NativeBuildScmTarget> {
    const target = pinned(buildId);
    target.assertActive();
    if (!(await authorityAllowed(target.authoritySubject))) throw new BuildInactiveError();
    target.assertActive();
    return target;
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

  /** Live PostgreSQL authority of the active build; run outside the serialized admission. */
  async function confirmAdmissionAuthority(options?: { fresh?: boolean }): Promise<boolean> {
    const build = deps.store.activeBuild();
    if (!build?.allocation_id) return false;
    let target: NativeBuildScmTarget;
    try {
      target = targetFor(
        assertBuildRowActive({ store: deps.store, now }, build, deps.environmentId)
      );
    } catch {
      return false;
    }
    return authorityAllowed(target.authoritySubject, options);
  }

  /** Retirement and every build change alter the identity binding, fencing a renewal in flight. */
  function admissionContext(): typeof closed {
    const build = deps.store.activeBuild();
    if (!build?.allocation_id) return closed;
    let target: NativeBuildScmTarget;
    let cell: BuildScmCell;
    try {
      const row = assertBuildRowActive({ store: deps.store, now }, build, deps.environmentId);
      target = targetFor(row);
      cell = cellFor(target.issue, parseProviderState(row.provider_state));
    } catch {
      return closed;
    }
    const { owner } = target.issue;
    return {
      ...closed,
      ownerId: owner.userId,
      ...(owner.orgId === undefined ? {} : { organizationId: owner.orgId }),
      available: true,
      allocation: {
        active: true,
        allocationId: build.allocation_id,
        providerRef: encodeCloudflareProviderRef({
          sandboxId: deps.physicalSandboxId,
          containment: false,
          instanceId: build.allocation_id,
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
    /** The SCM capability behind an alias of the current build, or null. Exactly `{ credential }`. */
    async resolveCredential(request: OutboundRequest): Promise<{ credential: string } | null> {
      const alias = parseControlPlaneCredential(request.credential);
      if (
        alias === null ||
        alias.sandboxId !== scope ||
        alias.purpose === 'kilo' ||
        alias.purpose === 'secret' ||
        request.outboundContainerId !== outboundContainerId
      )
        return null;
      if (!(await confirmAdmissionAuthority())) return null;
      const result = await admitScopedScmRequest<BuildScmGrant, typeof closed>(
        {
          target: { url: request.url, method: request.method },
          authorization: { authorization: `Bearer ${request.credential}` },
        },
        {
          serial: scm.serial,
          readContext: async () => admissionContext(),
          // Only the platform outbound handler supplies this container identity.
          authenticate: async context =>
            context.outboundContainerId === request.outboundContainerId
              ? { ok: true, isCurrent: () => true }
              : { ok: false, status: 403, code: 'invalid_identity' },
          resolve: input => resolveBuildScmCredential({ ...input, env: deps.env, now: now() }),
          persist: grant => scm.persist(pinned(grant.buildId), grant),
          revalidate: () => confirmAdmissionAuthority({ fresh: true }),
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
