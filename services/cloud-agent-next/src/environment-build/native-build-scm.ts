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
const RESOLVE_TIMEOUT_MS = 15_000;
const MAX_PERSIST_RETRIES = 3;

class ProviderStateChangedError extends Error {
  constructor(readonly row: BuildRow) {
    super('Build provider state changed');
  }
}

async function bounded<T>(run: (isExpired: () => boolean) => Promise<T>): Promise<T> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error('Build admission timed out'));
    }, RESOLVE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([run(() => expired), expiry]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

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
        current.revision !== fence.revision
      )
        throw new BuildInactiveError();
      const activeRow = assertBuildRowActive(
        { store: deps.store, now },
        current,
        deps.environmentId
      );
      if (current.provider_state !== fence.providerState)
        throw new ProviderStateChangedError(activeRow);
      loaded = activeRow;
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
    options?: { fresh?: boolean },
    isExpired: () => boolean = () => scm.admissionExpired()
  ): Promise<boolean> {
    const verdict = await deps.authority(subject, options);
    if (verdict.ok) return true;
    if (!isExpired()) await deps.refuse(subject.buildId, verdict.reason);
    return false;
  }

  async function active(buildId: string): Promise<NativeBuildScmTarget> {
    const target = pinned(buildId);
    target.assertActive();
    if (!(await authorityAllowed(target.authoritySubject))) throw new BuildInactiveError();
    target.assertActive();
    return target;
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

  type AdmissionContext = NonNullable<ReturnType<typeof admission>>;

  function eligibleGrant(context: AdmissionContext, grant: BuildScmGrant, at: number): boolean {
    return (
      grant.userId === context.ownerId &&
      grant.sandboxId === scope &&
      grant.provider === 'cloudflare-containers' &&
      grant.outboundContainerId === outboundContainerId &&
      grant.preparedAt <= at &&
      grant.expiresAt > at &&
      grant.buildId === context.row.id &&
      (context.organizationId === undefined || grant.orgId === context.organizationId)
    );
  }

  function eligibleGrants(context: AdmissionContext, at: number): BuildScmGrant[] {
    return context.grants.filter(grant => eligibleGrant(context, grant, at));
  }

  function credentialFromGrant(
    grant: BuildScmGrant,
    context: AdmissionContext,
    url: URL,
    credential: string,
    purpose: BuildScmGrant['scm']['purpose'],
    at: number
  ): string | null {
    if (
      !eligibleGrant(context, grant, at) ||
      !grant.scm?.alias ||
      !grant.outboundContainerId ||
      !hasManagedScmCapability(grant) ||
      !admittedTarget(url, [grant])
    )
      return null;
    const selected = selectScmEntry(grant, credential, url);
    if (
      !selected ||
      selected.scm.purpose !== purpose ||
      selected.scm.alias !== credential ||
      !selected.scm.capability ||
      selected.scm.capability.issuedAt > at ||
      selected.scm.capability.expiresAt <= at
    )
      return null;
    return selected.scm.capability.credential;
  }

  function resolvedCredential(
    resolved: { grant: BuildScmGrant; credential: string } | null,
    url: URL,
    credential: string,
    purpose: BuildScmGrant['scm']['purpose'],
    at: number
  ): string | null {
    const selected = resolved ? selectScmEntry(resolved.grant, credential, url) : null;
    if (
      !resolved ||
      !selected ||
      !hasManagedScmCapability(resolved.grant) ||
      selected.scm.purpose !== purpose ||
      selected.scm.alias !== credential ||
      !selected.scm.capability ||
      resolved.credential !== selected.scm.capability.credential ||
      resolved.grant.expiresAt <= at ||
      selected.scm.capability.issuedAt > at ||
      selected.scm.capability.expiresAt <= at
    )
      return null;
    return resolved.credential;
  }

  function mergeRefreshedEntry(
    fresh: BuildScmGrant,
    refreshed: BuildScmGrant,
    credential: string,
    url: URL
  ): { grant: BuildScmGrant; credential: string } | null {
    const selected = selectScmEntry(refreshed, credential, url);
    const current = selectScmEntry(fresh, credential, url);
    if (
      !selected?.scm.capability ||
      !current ||
      current.additionalIndex !== selected.additionalIndex ||
      JSON.stringify(current.repository) !== JSON.stringify(selected.repository)
    )
      return null;
    const parsed = buildScmGrantSchema.safeParse({
      ...fresh,
      ...(selected.additionalIndex === undefined
        ? { scm: selected.scm }
        : {
            additionalRepositories: fresh.additionalRepositories?.map((value, index) =>
              index === selected.additionalIndex ? { ...value, scm: selected.scm } : value
            ),
          }),
    });
    return parsed.success
      ? { grant: parsed.data, credential: selected.scm.capability.credential }
      : null;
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
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return null;
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
      return bounded(async isExpired => {
        const context = admission();
        if (!context) return null;
        const subject = context.target.authoritySubject;
        const denied = async (): Promise<null> => {
          if (!isExpired()) await authorityAllowed(subject, { fresh: true }, isExpired);
          return null;
        };
        const nowValue = now();
        const grants = eligibleGrants(context, nowValue);
        const grant = admittedTarget(url, grants)
          ? await grantForPresentedAlias(grants, request.credential, purpose)
          : undefined;
        if (!grant?.scm?.alias || !grant.outboundContainerId || !admittedTarget(url, [grant]))
          return await denied();
        if (isExpired()) return null;
        const resolved = await resolveBuildScmCredential({
          env: deps.env,
          grant,
          credential: request.credential,
          url: request.url,
          outboundContainerId: grant.outboundContainerId,
          now: nowValue,
          grantValidated: true,
        });
        if (isExpired()) return null;
        const resolvedCapability = resolvedCredential(
          resolved,
          url,
          request.credential,
          purpose,
          now()
        );
        if (resolved === null || resolvedCapability === null) return await denied();
        if (!(await authorityAllowed(subject, { fresh: true }, isExpired))) return null;
        if (isExpired()) return null;
        const committed = await scm.serial(
          async (): Promise<{ status: 'resolved'; credential: string } | { status: 'denied' }> => {
            let candidate = resolved;
            let credential = resolvedCapability;
            let providerState = context.fence.providerState;
            for (let attempt = 0; ; attempt++) {
              if (isExpired()) return { status: 'denied' };
              try {
                scm.persist(
                  persistTarget({ ...context.fence, providerState }, context.target.issue),
                  candidate.grant
                );
                return { status: 'resolved', credential };
              } catch (error) {
                if (!(error instanceof ProviderStateChangedError)) throw error;
                if (isExpired()) return { status: 'denied' };
                const fresh = cachedCell(
                  context.target.issue,
                  context.fence.id,
                  error.row.provider_state ?? null
                );
                if (fresh === 'retired') throw new BuildInactiveError();
                if (fresh === undefined || fresh === 'pending') return { status: 'denied' };
                const existing = credentialFromGrant(
                  fresh,
                  context,
                  url,
                  request.credential,
                  purpose,
                  now()
                );
                if (existing !== null) return { status: 'resolved', credential: existing };
                if (attempt >= MAX_PERSIST_RETRIES) return { status: 'denied' };
                const merged = mergeRefreshedEntry(fresh, candidate.grant, request.credential, url);
                if (merged === null) return { status: 'denied' };
                const mergedCredential = resolvedCredential(
                  merged,
                  url,
                  request.credential,
                  purpose,
                  now()
                );
                if (mergedCredential === null) return { status: 'denied' };
                candidate = merged;
                credential = mergedCredential;
                providerState = error.row.provider_state;
              }
            }
          }
        );
        if (committed.status !== 'resolved') return null;
        return { credential: committed.credential };
      });
    },
  };
}
export type NativeBuildScm = ReturnType<typeof createNativeBuildScm>;
