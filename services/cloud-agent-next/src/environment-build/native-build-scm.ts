import { z } from 'zod';
import { timingSafeEqual } from '@kilocode/encryption';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { classifyScmAuthorization } from '../scm-broker/authorization.js';
import { hasManagedScmCapability, managedScmHosts } from '../scm-broker/targets.js';
import { parseControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import { grantScmEntries, selectScmEntry } from '../sandbox-control/session-credential-members.js';
import type { Env } from '../types.js';
import { BuildInactiveError, BuilderStateInvalidError } from './builder-errors.js';
import { buildInputMembers } from './build-input.js';
import {
  assertBuildActive,
  createBuildScm,
  grantMatchesIssue,
  type BuildScmCell,
  type BuildScmTarget,
} from './build-scm.js';
import { buildScmGrantSchema, resolveBuildScmCredential } from './scm-credentials.js';
import { parseBuildInput, type BuildRow, type BuildStore } from './store.js';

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

type ParsedBuildInput = ReturnType<typeof parseBuildInput>;

const CACHE_MAX_ENTRIES = 4;
const CACHE_TTL_MS = 60_000;
const MAX_ALIAS_LENGTH = 256;

type CacheEntry<T> = {
  rawInput: string;
  rawProviderState: string | null;
  allocationId: string | null;
  actorUserId: string;
  deadlineAt: number;
  cachedAt: number;
  value: T;
};

/** Bounded FIFO cache keyed by build id and fenced by the raw SQLite columns it parsed. */
function createBoundedCache<T>() {
  const entries = new Map<string, CacheEntry<T>>();
  return {
    get(build: BuildRow, at: number): { value: T } | undefined {
      const entry = entries.get(build.id);
      if (!entry) return undefined;
      if (
        entry.rawInput !== build.input ||
        entry.rawProviderState !== build.provider_state ||
        entry.allocationId !== build.allocation_id ||
        entry.actorUserId !== build.actor_user_id ||
        entry.deadlineAt !== build.deadline_at ||
        at < entry.cachedAt ||
        at - entry.cachedAt >= CACHE_TTL_MS
      ) {
        entries.delete(build.id);
        return undefined;
      }
      return { value: entry.value };
    },
    set(build: BuildRow, at: number, value: T): void {
      entries.delete(build.id);
      entries.set(build.id, {
        rawInput: build.input,
        rawProviderState: build.provider_state,
        allocationId: build.allocation_id,
        actorUserId: build.actor_user_id,
        deadlineAt: build.deadline_at,
        cachedAt: at,
        value,
      });
      while (entries.size > CACHE_MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    invalidate(buildId: string): void {
      entries.delete(buildId);
    },
  };
}

function parseProviderStateColumn(value: string | null): unknown {
  if (value == null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function validateCell(raw: unknown, issue: BuildScmTarget['issue']): BuildScmCell {
  if (raw === undefined) return undefined;
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) throw new BuilderStateInvalidError();
  const value = parsed.data.scm;
  if (value !== 'pending' && value !== 'retired' && !grantMatchesIssue(value, issue))
    throw new BuilderStateInvalidError();
  return value;
}

function sameAlias(presented: string, stored: string | undefined): boolean {
  return (
    presented.length > 0 &&
    presented.length <= MAX_ALIAS_LENGTH &&
    stored !== undefined &&
    timingSafeEqual(presented, stored)
  );
}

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
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const scope = builderCredentialScope(deps.environmentId);
  const outboundContainerId = deps.env.SANDBOX_CONTAINERS.idFromName(
    deps.physicalSandboxId
  ).toString();
  const scm = createBuildScm({ env: deps.env, transaction: write => deps.transaction(write), now });
  const inputCache = createBoundedCache<ParsedBuildInput>();
  const providerStateCache = createBoundedCache<BuildScmCell>();

  function invalidateCaches(buildId: string): void {
    inputCache.invalidate(buildId);
    providerStateCache.invalidate(buildId);
  }

  function parsedBuildInput(build: BuildRow, at: number): ParsedBuildInput {
    const cached = inputCache.get(build, at);
    if (cached) return cached.value;
    const parsed = parseBuildInput(build);
    inputCache.set(build, at, parsed);
    return parsed;
  }

  function buildIssue(build: BuildRow, at: number): BuildScmTarget['issue'] {
    if (build.allocation_id === null) throw new BuildInactiveError();
    const input = parsedBuildInput(build, at);
    if (
      (input.target?.provider ?? 'cloudflare-containers') !== 'cloudflare-containers' ||
      input.reference.environmentId !== deps.environmentId
    )
      throw new BuilderStateInvalidError();
    const owner = input.reference.owner;
    return {
      provider: 'cloudflare-containers',
      owner: {
        environmentId: deps.environmentId,
        buildId: build.id,
        allocationId: build.allocation_id,
        sandboxId: scope,
        userId: build.actor_user_id,
        ...(owner.type === 'organization' ? { orgId: owner.id } : {}),
      },
      outboundContainerId,
      members: buildInputMembers(input),
      deadlineAt: build.deadline_at,
    };
  }

  function providerStateCell(
    build: BuildRow,
    issue: BuildScmTarget['issue'],
    at: number
  ): BuildScmCell {
    const cached = providerStateCache.get(build, at);
    if (cached) return cached.value;
    const value = validateCell(parseProviderStateColumn(build.provider_state), issue);
    providerStateCache.set(build, at, value);
    return value;
  }

  /** The build as this environment's Cloudflare builder; throws when it is not one. */
  function pinned(buildId: string): BuildScmTarget {
    const build = deps.store.build(buildId);
    if (!build || build.allocation_id === null) throw new BuildInactiveError();
    const issue = buildIssue(build, now());
    return {
      issue,
      assertActive: () => assertBuildActive({ store: deps.store, now }, build, deps.environmentId),
      read: () => validateCell(deps.store.providerState(buildId), issue),
      write: value => {
        const next = { format: 1, scm: value };
        validateCell(next, issue);
        invalidateCaches(buildId);
        deps.store.setProviderState(buildId, next);
      },
    };
  }

  async function active(buildId: string): Promise<BuildScmTarget> {
    const target = pinned(buildId);
    target.assertActive();
    return target;
  }

  return {
    /**
     * Records that a build starting to prepare will hold repository authority. Runs in the
     * transaction that admits the build, before its runner can ask for input or report.
     */
    admit(buildId: string): void {
      const target = pinned(buildId);
      if (target.read() === undefined)
        deps.store.setProviderState(buildId, { format: 1, scm: 'pending' });
      invalidateCaches(buildId);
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
      if (request.outboundContainerId !== outboundContainerId) return null;
      const authorization = classifyScmAuthorization({
        authorization: `Bearer ${request.credential}`,
      });
      if (authorization.type !== 'managed') return null;
      const provider = authorization.value.provider;
      const alias = authorization.value.capability;
      if (alias.length === 0 || alias.length > MAX_ALIAS_LENGTH) return null;
      const parsedAlias = parseControlPlaneCredential(alias);
      if (!parsedAlias || parsedAlias.sandboxId !== scope || parsedAlias.purpose !== provider)
        return null;
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return null;
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;

      return scm.serial(async () => {
        const readAt = now();
        const build = deps.store.activeBuild();
        if (
          !build ||
          build.allocation_id === null ||
          build.state !== 'preparing' ||
          build.deadline_at <= readAt
        )
          return null;
        const environment = deps.store.environment();
        if (
          !environment ||
          environment.environmentId !== deps.environmentId ||
          environment.deletedAt != null
        )
          return null;

        let issue: BuildScmTarget['issue'];
        let cell: BuildScmCell;
        try {
          issue = buildIssue(build, readAt);
          cell = providerStateCell(build, issue, readAt);
        } catch {
          return null;
        }
        if (cell === undefined || cell === 'pending' || cell === 'retired') return null;
        const grant = cell;
        if (!hasManagedScmCapability(grant)) return null;
        const grantNow = now();
        if (grant.preparedAt > grantNow || grant.expiresAt <= grantNow) return null;
        const aliasMatches = grantScmEntries(grant).some(
          entry => entry.scm.purpose === provider && sameAlias(alias, entry.scm.alias)
        );
        if (!aliasMatches) return null;
        if (!managedScmHosts(grant).includes(url.host)) return null;
        const selected = selectScmEntry(grant, alias, url);
        if (!selected || selected.scm.purpose !== provider || selected.scm.alias !== alias)
          return null;
        const capability = selected.scm.capability;
        if (!capability) return null;

        const repository = selected.repository;
        const needsBrokerAuthorization =
          repository.type === 'github' &&
          repository.expectedIntegrationId !== undefined &&
          repository.hostedRepositoryId === undefined &&
          repository.githubRepositoryId === undefined;
        const cachedCapability =
          capability.outboundContainerId === outboundContainerId &&
          capability.issuedAt <= grantNow &&
          grantNow < capability.expiresAt &&
          (repository.type !== 'github' || selected.scm.githubAppType !== undefined) &&
          !needsBrokerAuthorization;
        if (cachedCapability) return { credential: capability.credential };

        const resolved = await resolveBuildScmCredential({
          env: deps.env,
          grant: structuredClone(grant),
          credential: alias,
          url: request.url,
          outboundContainerId: grant.outboundContainerId,
          now: now(),
        });
        const resolvedSelected = resolved ? selectScmEntry(resolved.grant, alias, url) : null;
        const resolvedNow = now();
        if (
          !resolved ||
          !resolvedSelected ||
          !hasManagedScmCapability(resolved.grant) ||
          resolvedSelected.scm.purpose !== provider ||
          resolvedSelected.scm.alias !== alias
        )
          return null;
        const resolvedCapability = resolvedSelected.scm.capability;
        if (
          !resolvedCapability ||
          resolved.credential !== resolvedCapability.credential ||
          resolved.grant.expiresAt <= resolvedNow
        )
          return null;

        const currentBuild = deps.store.activeBuild();
        const currentEnvironment = deps.store.environment();
        if (
          !currentBuild ||
          currentBuild.id !== build.id ||
          currentBuild.state !== 'preparing' ||
          currentBuild.allocation_id !== build.allocation_id ||
          currentBuild.actor_user_id !== build.actor_user_id ||
          currentBuild.deadline_at !== build.deadline_at ||
          currentBuild.revision !== build.revision ||
          currentBuild.input !== build.input ||
          currentBuild.deadline_at <= resolvedNow ||
          currentBuild.provider_state !== build.provider_state ||
          !currentEnvironment ||
          currentEnvironment.environmentId !== deps.environmentId ||
          currentEnvironment.deletedAt != null
        )
          return null;

        if (JSON.stringify(resolved.grant) !== JSON.stringify(grant))
          scm.persist(pinned(grant.buildId), resolved.grant);
        return { credential: resolved.credential };
      });
    },
  };
}
export type NativeBuildScm = ReturnType<typeof createNativeBuildScm>;
