import { z } from 'zod';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import {
  hashSandboxCredential,
  sandboxCredentialMatchesHash,
} from '../sandbox-control/credential.js';
import { grantScmEntries, selectScmEntry } from '../sandbox-control/session-credential-members.js';
import { hasManagedScmCapability, managedScmHosts } from '../scm-broker/targets.js';
import type { Env } from '../types.js';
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
import {
  parseBuildInput,
  parseProviderState,
  type BuildInputRecord,
  type BuildRow,
  type BuildStore,
} from './store.js';

const stateSchema = z
  .object({
    format: z.literal(1),
    scm: z.union([buildScmGrantSchema, z.literal('pending'), z.literal('retired')]),
  })
  .strict();

const CACHE_MAX = 64;
const CACHE_TTL_MS = 60_000;

type CacheEntry<T> = { raw: string; value: T; at: number };
type CellCacheEntry = CacheEntry<BuildScmCell> & { issue: BuildScmTarget['issue'] };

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

  const inputCache = new Map<string, CacheEntry<BuildInputRecord>>();
  const cellCache = new Map<string, CellCacheEntry>();

  function putCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  }

  function cachedBuildInput(build: BuildRow): BuildInputRecord {
    const cached = inputCache.get(build.id);
    const at = now();
    if (cached && cached.raw === build.input && at - cached.at < CACHE_TTL_MS) return cached.value;
    if (cached) inputCache.delete(build.id);
    const value = parseBuildInput(build);
    putCache(inputCache, build.id, { raw: build.input, value, at });
    return value;
  }

  function sameIssue(a: BuildScmTarget['issue'], b: BuildScmTarget['issue']): boolean {
    return (
      a.provider === b.provider &&
      a.outboundContainerId === b.outboundContainerId &&
      a.owner.environmentId === b.owner.environmentId &&
      a.owner.buildId === b.owner.buildId &&
      a.owner.allocationId === b.owner.allocationId &&
      a.owner.sandboxId === b.owner.sandboxId &&
      a.owner.userId === b.owner.userId &&
      a.owner.orgId === b.owner.orgId
    );
  }

  function invalidate(buildId: string, includeInput = false): void {
    cellCache.delete(buildId);
    if (includeInput) inputCache.delete(buildId);
  }

  function writeProviderState(buildId: string, value: unknown): void {
    deps.store.setProviderState(buildId, value);
    cellCache.delete(buildId);
  }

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

  /** Parses a raw provider-state string through the bounded, invalidated cell cache. */
  function cachedCell(
    issue: BuildScmTarget['issue'],
    buildId: string,
    raw: string | null
  ): BuildScmCell {
    if (raw === null) {
      cellCache.delete(buildId);
      return undefined;
    }
    const cached = cellCache.get(buildId);
    const at = now();
    if (
      cached &&
      cached.raw === raw &&
      sameIssue(cached.issue, issue) &&
      at - cached.at < CACHE_TTL_MS
    )
      return cached.value;
    if (cached) cellCache.delete(buildId);
    const value = cellFor(issue, parseProviderState(raw));
    putCache(cellCache, buildId, { raw, value, at, issue });
    return value;
  }

  /** The Cloudflare target of one build row, always checking live store state when used. */
  function targetFor(build: BuildRow): NativeBuildScmTarget {
    if (build.allocation_id === null) throw new BuildInactiveError();
    const buildId = build.id;
    const input = cachedBuildInput(build);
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
        writeProviderState(buildId, next);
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

  type PersistFence = {
    id: string;
    allocationId: string | null;
    actorUserId: string;
    input: string;
    deadlineAt: number;
    revision: number;
    providerState: string | null;
  };

  /** A persist target that reads the fresh build row once inside the persist transaction. */
  function persistTarget(fence: PersistFence, issue: BuildScmTarget['issue']): BuildScmTarget {
    let loaded: BuildRow | undefined;
    const load = (): BuildRow => {
      if (loaded) return loaded;
      const current = deps.store.build(fence.id);
      if (
        !current ||
        current.allocation_id !== fence.allocationId ||
        current.actor_user_id !== fence.actorUserId ||
        current.input !== fence.input ||
        current.deadline_at !== fence.deadlineAt ||
        current.revision !== fence.revision ||
        current.provider_state !== fence.providerState
      )
        throw new BuildInactiveError();
      loaded = assertBuildRowActive({ store: deps.store, now }, current, deps.environmentId);
      return loaded;
    };
    return {
      issue,
      assertActive: () => {
        load();
      },
      read: () => cachedCell(issue, fence.id, load().provider_state ?? null),
      write: value => {
        const next = { format: 1, scm: value };
        cellFor(issue, next);
        writeProviderState(fence.id, next);
      },
    };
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

  /** The active build's admission context, reading the build row and its cell once. */
  function admission(): {
    target: NativeBuildScmTarget;
    row: BuildRow;
    fence: PersistFence;
    ownerId: string;
    organizationId?: string;
    grants: readonly BuildScmGrant[];
  } | null {
    const build = deps.store.activeBuild();
    if (!build?.allocation_id) return null;
    let target: NativeBuildScmTarget;
    let cell: BuildScmCell;
    try {
      const row = assertBuildRowActive({ store: deps.store, now }, build, deps.environmentId);
      target = targetFor(row);
      cell = cachedCell(target.issue, row.id, row.provider_state ?? null);
      const { owner } = target.issue;
      return {
        target,
        row,
        fence: {
          id: row.id,
          allocationId: row.allocation_id,
          actorUserId: row.actor_user_id,
          input: row.input,
          deadlineAt: row.deadline_at,
          revision: row.revision,
          providerState: row.provider_state,
        },
        ownerId: owner.userId,
        ...(owner.orgId === undefined ? {} : { organizationId: owner.orgId }),
        grants: cell === undefined || cell === 'pending' || cell === 'retired' ? [] : [cell],
      };
    } catch {
      return null;
    }
  }

  async function grantForPresentedAlias(
    grants: readonly BuildScmGrant[],
    alias: string,
    purpose: BuildScmGrant['scm']['purpose']
  ): Promise<BuildScmGrant | undefined> {
    for (const candidate of grants) {
      if (!hasManagedScmCapability(candidate)) continue;
      for (const entry of grantScmEntries(candidate)) {
        if (entry.scm.purpose !== purpose || !entry.scm.alias) continue;
        if (await sandboxCredentialMatchesHash(alias, await hashSandboxCredential(entry.scm.alias)))
          return candidate;
      }
    }
    return undefined;
  }

  function admittedTarget(url: URL, grants: readonly BuildScmGrant[]): boolean {
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      grants.some(grant => managedScmHosts(grant).includes(url.host))
    );
  }

  return {
    /**
     * Records that a build starting to prepare will hold repository authority. Runs in the
     * transaction that admits the build, before its runner can ask for input or report.
     */
    admit(buildId: string): void {
      invalidate(buildId, true);
      if (pinned(buildId).read() === undefined)
        writeProviderState(buildId, { format: 1, scm: 'pending' });
    },
    input: (buildId: string): Promise<EnvironmentBuildGit[]> => scm.input(() => active(buildId)),
    retireScm: (buildId: string): void => {
      const target = pinned(buildId);
      scm.retire(target);
      invalidate(buildId, true);
    },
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
        request.outboundContainerId !== outboundContainerId
      )
        return null;
      const purpose = alias.purpose;
      if (purpose === 'kilo' || purpose === 'secret') return null;
      if (!(await confirmAdmissionAuthority())) return null;
      return scm.serial(async () => {
        const context = admission();
        if (!context) return null;
        const nowValue = now();
        const grants = context.grants.filter(
          grant =>
            grant.userId === context.ownerId &&
            grant.sandboxId === scope &&
            grant.provider === 'cloudflare-containers' &&
            grant.outboundContainerId === outboundContainerId &&
            grant.preparedAt <= nowValue &&
            grant.expiresAt > nowValue &&
            grant.buildId === context.row.id &&
            (context.organizationId === undefined || grant.orgId === context.organizationId)
        );
        let url: URL;
        try {
          url = new URL(request.url);
        } catch {
          return null;
        }
        if (!admittedTarget(url, grants)) return null;
        const grant = await grantForPresentedAlias(grants, request.credential, purpose);
        if (!grant?.scm?.alias || !grant.outboundContainerId) return null;
        if (!admittedTarget(url, [grant])) return null;
        const resolved = await resolveBuildScmCredential({
          env: deps.env,
          grant,
          credential: request.credential,
          url: request.url,
          outboundContainerId: grant.outboundContainerId,
          now: nowValue,
          grantValidated: true,
        });
        const selected = resolved ? selectScmEntry(resolved.grant, request.credential, url) : null;
        if (
          !resolved ||
          !selected ||
          !hasManagedScmCapability(resolved.grant) ||
          selected.scm.purpose !== purpose ||
          selected.scm.alias !== request.credential ||
          !selected.scm.capability ||
          resolved.credential !== selected.scm.capability.credential ||
          resolved.grant.expiresAt <= now()
        )
          return null;
        if (!(await confirmAdmissionAuthority({ fresh: true }))) return null;
        scm.persist(persistTarget(context.fence, context.target.issue), resolved.grant);
        return { credential: resolved.credential };
      });
    },
  };
}
export type NativeBuildScm = ReturnType<typeof createNativeBuildScm>;
