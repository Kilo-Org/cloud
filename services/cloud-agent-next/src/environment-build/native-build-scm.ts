import { z } from 'zod';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import type { Env } from '../types.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import {
  hashSandboxCredential,
  sandboxCredentialMatchesHash,
} from '../sandbox-control/credential.js';
import { grantScmEntries, selectScmEntry } from '../sandbox-control/session-credential-members.js';
import { hasManagedScmCapability, managedScmHosts } from '../scm-broker/targets.js';
import type { BuildAuthoritySubject, CheckBuildAuthority } from './build-authority.js';
import {
  BuildInactiveError,
  BuilderStateInvalidError,
  type BuilderRefusal,
} from './builder-errors.js';
import { buildInputMembers } from './build-input.js';
import {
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

/** Bounded lifetime of parsed build input and provider state in this Durable Object. */
export const NATIVE_BUILD_SCM_CACHE_TTL_MS = 60_000;
/** Bounded number of builds whose parsed input and provider state are cached. */
export const NATIVE_BUILD_SCM_CACHE_MAX_ENTRIES = 32;

type ParsedInput = ReturnType<typeof parseBuildInput>;
type InputCacheEntry = {
  raw: string;
  identity: string;
  value: ParsedInput;
  expiresAt: number;
};
type ProviderStateCacheEntry = {
  raw: string;
  identity: string;
  value: BuildScmCell;
  expiresAt: number;
};

function boundedCacheSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > NATIVE_BUILD_SCM_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type OutboundRequest = {
  credential: string;
  outboundContainerId: string;
  url: string;
  method: string;
};

function inputIdentity(row: BuildRow): string {
  return `${row.id}|${row.allocation_id ?? ''}|${row.actor_user_id}|${row.revision}|${row.trigger}|${row.deadline_at}`;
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
  const parsedInputs = new Map<string, InputCacheEntry>();
  const parsedProviderStates = new Map<string, ProviderStateCacheEntry>();

  function invalidateCaches(buildId: string): void {
    parsedInputs.delete(buildId);
    parsedProviderStates.delete(buildId);
  }

  function parsedInputFor(row: BuildRow): ParsedInput {
    const at = now();
    const identity = inputIdentity(row);
    const cached = parsedInputs.get(row.id);
    if (cached && cached.raw === row.input && cached.identity === identity && cached.expiresAt > at)
      return cached.value;
    const value = parseBuildInput(row);
    boundedCacheSet(parsedInputs, row.id, {
      raw: row.input,
      identity,
      value,
      expiresAt: at + NATIVE_BUILD_SCM_CACHE_TTL_MS,
    });
    return value;
  }

  function providerStateIdentity(issue: BuildScmTarget['issue']): string {
    const { owner } = issue;
    return `${issue.provider}|${owner.environmentId}|${owner.buildId}|${owner.allocationId}|${owner.sandboxId}|${owner.userId}|${owner.orgId ?? ''}|${issue.outboundContainerId}`;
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

  function cellForRow(issue: BuildScmTarget['issue'], row: BuildRow): BuildScmCell {
    const raw = row.provider_state;
    if (raw === null) return undefined;
    const at = now();
    const identity = providerStateIdentity(issue);
    const cached = parsedProviderStates.get(row.id);
    if (cached && cached.raw === raw && cached.identity === identity && cached.expiresAt > at)
      return cached.value;
    const value = cellFor(issue, parseProviderState(raw));
    boundedCacheSet(parsedProviderStates, row.id, {
      raw,
      identity,
      value,
      expiresAt: at + NATIVE_BUILD_SCM_CACHE_TTL_MS,
    });
    return value;
  }

  /** The Cloudflare target of one build row, always checking live store state when used. */
  function targetFor(build: BuildRow): NativeBuildScmTarget {
    if (build.allocation_id === null) throw new BuildInactiveError();
    const buildId = build.id;
    const input = parsedInputFor(build);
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
    let fresh: BuildRow | undefined;
    return {
      issue,
      assertActive: () => {
        const current = deps.store.build(buildId);
        if (
          !current ||
          current.id !== build.id ||
          current.allocation_id !== build.allocation_id ||
          current.actor_user_id !== build.actor_user_id ||
          current.input !== build.input ||
          current.deadline_at !== build.deadline_at
        )
          throw new BuildInactiveError();
        fresh = assertBuildRowActive({ store: deps.store, now }, current, deps.environmentId);
      },
      read: () => cellForRow(issue, fresh ?? build),
      write: value => {
        const next = { format: 1, scm: value };
        cellFor(issue, next);
        deps.store.setProviderState(buildId, next);
        invalidateCaches(buildId);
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

  /** The active grant of this build's state, or undefined when it cannot serve a request. */
  function activeGrant(
    target: NativeBuildScmTarget,
    cell: BuildScmCell
  ): BuildScmGrant | undefined {
    if (cell === undefined || cell === 'pending' || cell === 'retired') return undefined;
    const { owner } = target.issue;
    const at = now();
    if (
      cell.userId !== owner.userId ||
      cell.sandboxId !== scope ||
      cell.provider !== 'cloudflare-containers' ||
      cell.outboundContainerId !== outboundContainerId ||
      cell.preparedAt > at ||
      cell.expiresAt <= at ||
      cell.buildId !== owner.buildId ||
      (owner.orgId !== undefined && cell.orgId !== owner.orgId)
    )
      return undefined;
    return cell;
  }

  function admittedTarget(url: URL, grant: BuildScmGrant | undefined): boolean {
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      grant !== undefined &&
      hasManagedScmCapability(grant) &&
      managedScmHosts(grant).includes(url.host)
    );
  }

  async function grantForPresentedAlias(
    grant: BuildScmGrant | undefined,
    alias: string,
    purpose: BuildScmGrant['scm']['purpose']
  ): Promise<BuildScmGrant | undefined> {
    if (!grant || !hasManagedScmCapability(grant)) return undefined;
    for (const entry of grantScmEntries(grant)) {
      if (entry.scm.purpose !== purpose || !entry.scm.alias) continue;
      if (await sandboxCredentialMatchesHash(alias, await hashSandboxCredential(entry.scm.alias)))
        return grant;
    }
    return undefined;
  }

  /** Persists through a transaction that reads the current build row and environment once. */
  function fencedTarget(base: NativeBuildScmTarget, expected: BuildRow): NativeBuildScmTarget {
    let current: BuildRow | undefined;
    return {
      issue: base.issue,
      assertActive: () => {
        const row = deps.store.build(expected.id);
        if (
          !row ||
          row.id !== expected.id ||
          row.allocation_id !== expected.allocation_id ||
          row.actor_user_id !== expected.actor_user_id ||
          row.input !== expected.input ||
          row.deadline_at !== expected.deadline_at
        )
          throw new BuildInactiveError();
        current = assertBuildRowActive({ store: deps.store, now }, row, deps.environmentId);
      },
      read: () => {
        if (!current) throw new BuildInactiveError();
        return cellForRow(base.issue, current);
      },
      write: value => base.write(value),
      authoritySubject: base.authoritySubject,
    };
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
    retireScm: (buildId: string): void => {
      try {
        scm.retire(pinned(buildId));
      } finally {
        invalidateCaches(buildId);
      }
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
      if (!(await confirmAdmissionAuthority())) return null;
      return scm.serial(async () => {
        const build = deps.store.activeBuild();
        if (!build || build.allocation_id === null) return null;
        let target: NativeBuildScmTarget;
        let cell: BuildScmCell;
        try {
          const row = assertBuildRowActive({ store: deps.store, now }, build, deps.environmentId);
          target = targetFor(row);
          cell = cellForRow(target.issue, row);
        } catch {
          return null;
        }
        const current = activeGrant(target, cell);
        if (!current || !admittedTarget(url, current)) return null;
        const grant = await grantForPresentedAlias(current, request.credential, purpose);
        if (!grant?.scm?.alias || !grant.outboundContainerId || !admittedTarget(url, grant))
          return null;
        const resolved = await resolveBuildScmCredential({
          env: deps.env,
          grant,
          credential: request.credential,
          url: request.url,
          outboundContainerId: grant.outboundContainerId,
          now: now(),
          grantValidated: true,
        });
        const selected = resolved ? selectScmEntry(resolved.grant, request.credential, url) : null;
        if (
          !resolved ||
          !selected ||
          !hasManagedScmCapability(resolved.grant) ||
          selected.scm.purpose !== alias.purpose ||
          selected.scm.alias !== request.credential ||
          !selected.scm.capability ||
          resolved.credential !== selected.scm.capability.credential ||
          resolved.grant.expiresAt <= now()
        )
          return null;
        // Fence the active row and grant identity after the broker call, reading each once.
        const after = deps.store.activeBuild();
        if (!after || after.allocation_id === null) return null;
        let afterTarget: NativeBuildScmTarget;
        let afterCell: BuildScmCell;
        try {
          const row = assertBuildRowActive({ store: deps.store, now }, after, deps.environmentId);
          if (
            row.id !== build.id ||
            row.allocation_id !== build.allocation_id ||
            row.actor_user_id !== build.actor_user_id ||
            row.input !== build.input ||
            row.deadline_at !== build.deadline_at
          )
            return null;
          afterTarget = targetFor(row);
          afterCell = cellForRow(afterTarget.issue, row);
        } catch {
          return null;
        }
        const afterGrant = activeGrant(afterTarget, afterCell);
        if (!afterGrant) return null;
        if (afterGrant !== grant && JSON.stringify(afterGrant) !== JSON.stringify(grant))
          return null;
        if (!(await authorityAllowed(afterTarget.authoritySubject, { fresh: true }))) return null;
        scm.persist(fencedTarget(afterTarget, after), resolved.grant);
        return { credential: resolved.credential };
      });
    },
  };
}
export type NativeBuildScm = ReturnType<typeof createNativeBuildScm>;
