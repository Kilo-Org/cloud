import { z } from 'zod';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import {
  activeScopedScmGrants,
  admitScopedScmRequest,
  type ScopedScmAdmissionContext,
} from '../scm-broker/scoped-admission.js';
import { encodeCloudflareProviderRef } from '../sandbox-control/provider-ref.js';
import { grantScmAliases } from '../sandbox-control/session-credential-members.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import type { Env } from '../types.js';
import {
  BuildInactiveError,
  BuilderStateInvalidError,
  type BuilderRefusal,
} from './builder-errors.js';
import type {
  BuildAuthority,
  BuildAuthorityChecker,
  BuildAuthoritySubject,
} from './build-authority.js';
import { buildInputMembers } from './build-input.js';
import { invalidateBuilderNetworkSecretCache } from './network-secrets.js';
import {
  assertBuildActive,
  createBuildScm,
  grantMatchesIssue,
  type BuildScmCell,
  type BuildScmTarget,
} from './build-scm.js';
import {
  buildScmGrantSchema,
  resolveBuildScmCredential,
  type BuildScmGrant,
} from './scm-credentials.js';
import { parseBuildInput, type BuildStore } from './store.js';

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
  authority: BuildAuthorityChecker;
  refuse: (buildId: string, reason: BuilderRefusal) => Promise<void>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const scope = builderCredentialScope(deps.environmentId);
  const outboundContainerId = deps.env.SANDBOX_CONTAINERS.idFromName(
    deps.physicalSandboxId
  ).toString();
  const scm = createBuildScm({ env: deps.env, transaction: write => deps.transaction(write), now });

  /** The build as this environment's Cloudflare builder; throws when it is not one. */
  function pinned(buildId: string): BuildScmTarget {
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
    return {
      issue,
      assertActive: () => assertBuildActive({ store: deps.store, now }, build, deps.environmentId),
      read: () => cell(deps.store.providerState(buildId)),
      write: value => {
        const next = { format: 1, scm: value };
        cell(next);
        deps.store.setProviderState(buildId, next);
      },
    };
  }

  function authoritySubject(buildId: string): BuildAuthoritySubject {
    const build = deps.store.build(buildId);
    if (!build || build.allocation_id === null) throw new BuildInactiveError();
    const input = parseBuildInput(build);
    if (input.reference.environmentId !== deps.environmentId) throw new BuilderStateInvalidError();
    return {
      buildId: build.id,
      allocationId: build.allocation_id,
      actorUserId: build.actor_user_id,
      trigger: build.trigger,
      environmentId: deps.environmentId,
      owner: input.reference.owner,
      revision: build.revision,
      deadlineAt: build.deadline_at,
      reference: input.reference,
    };
  }
  async function recordDenial(buildId: string, reason: BuilderRefusal): Promise<void> {
    invalidateBuilderNetworkSecretCache(deps.store);
    if (!scm.admissionExpired()) await deps.refuse(buildId, reason);
  }
  async function active(buildId: string): Promise<BuildScmTarget> {
    const target = pinned(buildId);
    target.assertActive();
    const verdict = await deps.authority.check(authoritySubject(buildId));
    if (!verdict.ok) {
      await recordDenial(buildId, verdict.reason);
      throw new BuildInactiveError();
    }
    // The Durable Object may have changed while PostgreSQL was checked.
    const current = pinned(buildId);
    current.assertActive();
    return current;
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
  function admissionContext(): typeof closed {
    const build = deps.store.activeBuild();
    if (!build?.allocation_id) return closed;
    let target: BuildScmTarget;
    let cell: BuildScmCell;
    try {
      target = pinned(build.id);
      target.assertActive();
      cell = target.read();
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
        !alias ||
        alias.purpose === 'secret' ||
        alias.purpose === 'kilo' ||
        alias.sandboxId !== scope ||
        request.outboundContainerId !== outboundContainerId
      )
        return null;
      const local = admissionContext();
      if (!local.available) return null;
      const build = deps.store.activeBuild();
      if (!build?.allocation_id) return null;
      const buildId = build.id;
      const aliases = activeScopedScmGrants(local, now(), grant => [grant.buildId]).flatMap(
        grantScmAliases
      );
      if (!aliases.includes(request.credential)) return null;

      let verdict: BuildAuthority;
      try {
        verdict = await deps.authority.check(authoritySubject(buildId));
      } catch {
        return null;
      }
      if (!verdict.ok) {
        await recordDenial(buildId, verdict.reason);
        return null;
      }
      const afterAuthority = admissionContext();
      if (!afterAuthority.available || afterAuthority.identityBinding !== local.identityBinding)
        return null;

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
          revalidate: async () => {
            try {
              const fresh = await deps.authority.check(authoritySubject(buildId), { fresh: true });
              if (fresh.ok) return true;
              await recordDenial(buildId, fresh.reason);
              return false;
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
