import { eq } from 'drizzle-orm';
import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import { isValidSandboxId } from '../../sandbox-id.js';
import { parseControlPlaneCredential } from '../../sandbox-control/managed-credential.js';
import {
  EnvironmentMemberCredentialError,
  grantScmAliases,
  grantScmEntries,
  shareMemberAliases,
} from '../../sandbox-control/session-credential-members.js';
import {
  addContainedScmEntryIssues,
  containedScmAdditionalRepositorySchema,
  containedScmGrantFields,
  resolveContainedScmCredential,
} from '../../sandbox-control/contained-scm-grant.js';
import {
  canonicalRepositoryUrl,
  refreshScmCapability,
  type AdditionalScmRepository,
} from '../../sandbox-control/session-credentials.js';
import { classifyScmAuthorization } from '../../scm-broker/authorization.js';
import { AwsScmContainmentError, assertAwsScmRepositories } from '../../scm-broker/aws-policy.js';
import { ScmCapabilityIssueError } from '../../scm-broker/failure.js';
import { hasManagedScmCapability, managedScmHosts } from '../../scm-broker/targets.js';
import type {
  ControlPlaneScmForwardAdmission,
  SandboxPrepareCredentials,
  SandboxPrepareSpec,
} from '../../shared/control-plane-protocol.js';
import { isolatedReadOnlyRepositorySchema } from '../../shared/isolated-repository.js';
import {
  MANAGED_REPOSITORY_PROVIDERS,
  type ManagedRepositoryProvider,
} from '../../shared/sandbox-provider.js';
import type { Env } from '../../types.js';
import {
  OrganizationAccessRevokedError,
  OrganizationMembershipUnavailableError,
} from './organization-membership.js';
import { workspaceScmGrant as workspaceScmGrantTable } from './sqlite-schema.js';

/**
 * The workspace's own repository authority. The Sandbox DO issues it for the repositories the
 * workspace clones, binds it to one allocation, renews it and revokes it. A sandbox receives only
 * its placeholder aliases; the contained capabilities behind them never leave the control plane.
 * It needs no chat, so a workspace with no chat can still clone and fetch.
 */

/** Retained export for existing consumers; the sandbox provider registry owns the list. */
export const WORKSPACE_SCM_PROVIDERS = MANAGED_REPOSITORY_PROVIDERS;
export type WorkspaceScmProvider = ManagedRepositoryProvider;

/** A workspace repository always has a contained capability, so it is never plain git. */
type WorkspaceScmRepository = AdditionalScmRepository['repository'];

const workspaceScmShape = z
  .object({
    workspaceId: z.string().min(1).max(128),
    allocationId: z.string().min(1).max(256),
    sandboxId: z.string().refine(isValidSandboxId),
    userId: z.string().min(1).max(128),
    orgId: z.string().min(1).max(128).optional(),
    provider: z.enum(WORKSPACE_SCM_PROVIDERS),
    ...containedScmGrantFields,
    additionalRepositories: z
      .array(containedScmAdditionalRepositorySchema)
      .max(ENVIRONMENT_LIMITS.MAX_REPOSITORIES - 1)
      .optional(),
  })
  .strict();

export const workspaceScmGrantSchema = workspaceScmShape.superRefine((grant, ctx) => {
  if (grant.expiresAt <= grant.preparedAt || !hasManagedScmCapability(grant))
    ctx.addIssue({ code: 'custom', message: 'Invalid workspace SCM authority' });
  addContainedScmEntryIssues(grant, ctx, 'Invalid workspace repository authority');
  for (const entry of grantScmEntries(grant)) {
    const readOnly = entry.repository.type === 'github' ? entry.repository.readOnly : undefined;
    if (
      readOnly !== entry.scm.capability?.readOnly ||
      (readOnly === true &&
        (grant.provider !== 'cloudflare-containers' ||
          grant.orgId === undefined ||
          grant.additionalRepositories !== undefined ||
          entry.scm.signing !== undefined ||
          readOnlyRepositoryAuthority(entry.repository) === undefined))
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid read-only workspace repository authority' });
  }
});
export type WorkspaceScmGrant = z.infer<typeof workspaceScmGrantSchema>;

/** A chat on a workspace that clones repositories found no grant serving this allocation. */
export class WorkspaceScmUnavailableError extends Error {
  constructor() {
    super('The workspace repository grant is unavailable');
    this.name = 'WorkspaceScmUnavailableError';
  }
}

/** Issuance did not answer before the deadline of the work that needed it. */
export class WorkspaceScmIssueTimeout extends Error {
  constructor() {
    super('Workspace SCM issuance did not answer in time');
    this.name = 'WorkspaceScmIssueTimeout';
  }
}

/**
 * Settles with `work`, or rejects with a timeout once `deadlineAt` passes. A membership read or a
 * broker call that never answers then cannot hold the work that waits on it; its late answer is
 * ignored.
 */
export async function beforeDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new WorkspaceScmIssueTimeout()),
      Math.max(0, deadlineAt - Date.now())
    );
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The workspace names a repository the platform cannot issue a contained capability for. */
export class WorkspaceScmRefusal extends Error {
  constructor(
    readonly reason:
      | 'unsupported_repository_platform'
      | 'unsupported_repository_host'
      | 'invalid_read_only_repository_scope'
  ) {
    super('The workspace repository cannot use a contained credential');
    this.name = 'WorkspaceScmRefusal';
  }
}

/** One repository the preparation clones: its URL as the spec names it, and as the broker does. */
export type WorkspaceScmTarget = {
  url: string;
  platform: 'github' | 'gitlab';
  repository: WorkspaceScmRepository;
};

export type ReadOnlyWorkspaceRepository = {
  repo: string;
  integrationId: string;
  repositoryId: number;
};

export function readOnlyRepositoryAuthority(
  repository: WorkspaceScmGrant['repository']
): ReadOnlyWorkspaceRepository | undefined {
  if (
    repository.type === 'github' &&
    repository.readOnly === true &&
    isolatedReadOnlyRepositorySchema.safeParse(repository.repo).success &&
    repository.expectedIntegrationId !== undefined &&
    repository.githubRepositoryId !== undefined
  ) {
    return {
      repo: repository.repo,
      integrationId: repository.expectedIntegrationId,
      repositoryId: repository.githubRepositoryId,
    };
  }
  return undefined;
}

function targetOf(url: string, platform: string | undefined): WorkspaceScmTarget {
  const parsed = URL.parse(url);
  if (parsed === null) throw new WorkspaceScmRefusal('unsupported_repository_host');
  const kind = platform ?? (parsed.host === 'github.com' ? 'github' : undefined);
  if (kind === 'github') {
    if (parsed.host !== 'github.com') throw new WorkspaceScmRefusal('unsupported_repository_host');
    // The exact clone URL the wrapper uses names the repository, never a display name.
    const repo = new URL(canonicalRepositoryUrl(url, true)).pathname
      .slice(1)
      .replace(/\.git$/i, '');
    return {
      url,
      platform: 'github',
      repository: {
        type: 'github',
        repo,
        authentication: 'managed',
        accessPurpose: 'workflow',
        allowUserAuthorization: false,
      },
    };
  }
  if (kind === 'gitlab') {
    if (parsed.host === 'github.com') throw new WorkspaceScmRefusal('unsupported_repository_host');
    return {
      url,
      platform: 'gitlab',
      repository: { type: 'gitlab', url: canonicalRepositoryUrl(url, true) },
    };
  }
  throw new WorkspaceScmRefusal('unsupported_repository_platform');
}

/**
 * The repository a clone URL names on `platform`, as one comparable key, or null when the platform
 * and host do not name a repository the Sandbox DO can issue for.
 */
export function workspaceScmRepositoryKey(
  url: string,
  platform: string | undefined
): string | null {
  try {
    return JSON.stringify(targetOf(url, platform).repository).toLowerCase();
  } catch {
    return null;
  }
}

/** The repositories a preparation clones, the launch repository first, each once. */
export function workspaceScmTargets(
  spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>,
  readOnly?: ReadOnlyWorkspaceRepository
): WorkspaceScmTarget[] {
  const targets: WorkspaceScmTarget[] = [];
  const seen = new Set<string>();
  const sources = [
    ...(spec.git === undefined ? [] : [spec.git]),
    ...(spec.roots ?? []).map(root => root.git),
  ];
  if (readOnly !== undefined) {
    const [source] = sources;
    if (source === undefined || sources.length !== 1)
      throw new WorkspaceScmRefusal('invalid_read_only_repository_scope');
    const target = targetOf(source.url, source.platform);
    if (
      target.repository.type !== 'github' ||
      !isolatedReadOnlyRepositorySchema.safeParse(readOnly.repo).success ||
      target.repository.repo.toLowerCase() !== readOnly.repo.toLowerCase()
    )
      throw new WorkspaceScmRefusal('invalid_read_only_repository_scope');
    return [
      {
        ...target,
        repository: {
          type: 'github',
          repo: readOnly.repo,
          authentication: 'managed',
          expectedIntegrationId: readOnly.integrationId,
          githubRepositoryId: readOnly.repositoryId,
          accessPurpose: 'workflow',
          allowUserAuthorization: false,
          readOnly: true,
        },
      },
    ];
  }
  for (const source of sources) {
    const target = targetOf(source.url, source.platform);
    const key = JSON.stringify(target.repository);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(target);
  }
  return targets;
}

/**
 * Throws the refusal issuance meets for these repositories on `provider` before any broker call:
 * an AWS stack proxy forwards only the standard SCM hosts.
 */
function assertWorkspaceScmSupported(
  targets: readonly WorkspaceScmTarget[],
  provider: string
): void {
  if (!MANAGED_REPOSITORY_PROVIDERS.some(supported => supported === provider))
    throw new WorkspaceScmRefusal('unsupported_repository_host');
  if (
    targets.some(target => target.repository.type === 'github' && target.repository.readOnly) &&
    (targets.length !== 1 || provider !== 'cloudflare-containers')
  )
    throw new WorkspaceScmRefusal('invalid_read_only_repository_scope');
  if (provider === 'aws-ec2') assertAwsScmRepositories(targets.map(target => target.repository));
}

/**
 * The refusal a preparation's repositories meet on `provider`, known before compute starts, or
 * null. Only a final refusal is answered early; anything else is left to issuance.
 */
export function workspaceScmPreflight(
  spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>,
  provider: string
): WorkspaceScmIssueFailure | null {
  try {
    const targets = workspaceScmTargets(spec);
    if (targets.length > 0) assertWorkspaceScmSupported(targets, provider);
    return null;
  } catch (error) {
    const failure = workspaceScmIssueFailure(error);
    return failure.retryable ? null : failure;
  }
}

/** The grant holds a capability for exactly these repositories, in this order. */
function coversTargets(grant: WorkspaceScmGrant, targets: readonly WorkspaceScmTarget[]): boolean {
  const entries = grantScmEntries(grant);
  return (
    entries.length === targets.length &&
    entries.every(
      (entry, index) =>
        JSON.stringify(entry.repository) === JSON.stringify(targets[index]?.repository)
    )
  );
}

export type WorkspaceScmOwner = Pick<
  WorkspaceScmGrant,
  'workspaceId' | 'allocationId' | 'sandboxId' | 'userId' | 'orgId' | 'provider'
> & { outboundContainerId: string };

function sameOwner(grant: WorkspaceScmGrant, owner: WorkspaceScmOwner): boolean {
  return (
    grant.workspaceId === owner.workspaceId &&
    grant.allocationId === owner.allocationId &&
    grant.sandboxId === owner.sandboxId &&
    grant.userId === owner.userId &&
    grant.orgId === owner.orgId &&
    grant.provider === owner.provider &&
    grant.outboundContainerId === owner.outboundContainerId
  );
}

/**
 * Whether `grant` already serves `owner` for `targets` until at least `until`: a repeated
 * preparation on the same allocation keeps its aliases and capabilities.
 */
export function workspaceScmGrantCurrent(
  grant: WorkspaceScmGrant | null,
  owner: WorkspaceScmOwner,
  targets: readonly WorkspaceScmTarget[],
  until: number
): grant is WorkspaceScmGrant {
  return (
    grant !== null &&
    sameOwner(grant, owner) &&
    coversTargets(grant, targets) &&
    grant.expiresAt > until
  );
}

/** The grant without its cached capabilities, so the next issuance asks the broker again. */
export function withoutCachedCapabilities(grant: WorkspaceScmGrant): WorkspaceScmGrant {
  const strip = <T extends { scm: WorkspaceScmGrant['scm'] }>(entry: T): T => ({
    ...entry,
    scm: { ...entry.scm, capability: undefined },
  });
  return {
    ...strip(grant),
    ...(grant.additionalRepositories === undefined
      ? {}
      : { additionalRepositories: grant.additionalRepositories.map(strip) }),
  };
}

type ScmEnv = Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>;

/**
 * Issues the workspace grant, or renews `existing` when it belongs to the same owner and
 * repositories: renewal keeps every alias. The caller persists the grant before any alias
 * reaches the sandbox.
 */
export async function issueWorkspaceScmGrant(input: {
  env: ScmEnv;
  owner: WorkspaceScmOwner;
  targets: readonly WorkspaceScmTarget[];
  existing: WorkspaceScmGrant | null;
  now: number;
  expiresAt: number;
  /**
   * When each broker call must have answered. Every repository has its own bound, so one call
   * that never answers cannot hide another repository's final refusal.
   */
  deadlineAt: number;
}): Promise<WorkspaceScmGrant> {
  const [launch, ...additional] = input.targets;
  if (launch === undefined || input.targets.length > ENVIRONMENT_LIMITS.MAX_REPOSITORIES)
    throw new Error('Invalid workspace repositories');
  assertWorkspaceScmSupported(input.targets, input.owner.provider);
  const existing =
    input.existing !== null &&
    sameOwner(input.existing, input.owner) &&
    coversTargets(input.existing, input.targets)
      ? input.existing
      : undefined;
  const issue = (
    repository: WorkspaceScmRepository,
    existingScm: WorkspaceScmGrant['scm'] | undefined
  ) =>
    beforeDeadline(
      refreshScmCapability(
        input.env,
        input.owner,
        repository,
        input.owner.outboundContainerId,
        input.now,
        existingScm
      ),
      input.deadlineAt
    );
  // Every repository is issued together. A final refusal of any repository decides the outcome
  // over a transient failure of another, so the grant is revoked rather than retried in vain.
  const settled = await Promise.allSettled([
    issue(launch.repository, existing?.scm),
    ...additional.map((target, index) =>
      issue(target.repository, existing?.additionalRepositories?.[index]?.scm)
    ),
  ]);
  const failures = settled.flatMap((result, index): unknown[] => {
    if (result.status === 'fulfilled') return [];
    const reason: unknown = result.reason;
    const target = input.targets[index];
    return index === 0 || target === undefined
      ? [reason]
      : [
          new EnvironmentMemberCredentialError(new URL(target.url).pathname.slice(1), {
            cause: reason,
          }),
        ];
  });
  const failure = failures.find(error => !workspaceScmIssueFailure(error).retryable) ?? failures[0];
  if (failure !== undefined) throw failure;
  const [scm, ...issued] = settled.flatMap(result =>
    result.status === 'fulfilled' ? [result.value] : []
  );
  if (scm === undefined || issued.length !== additional.length)
    throw new Error('A capability is missing');
  const additionalRepositories = shareMemberAliases(
    scm,
    additional.map((target, index) => ({
      repository: target.repository,
      scm: issued[index] ?? scm,
    }))
  );
  const grant = workspaceScmGrantSchema.parse({
    workspaceId: input.owner.workspaceId,
    allocationId: input.owner.allocationId,
    sandboxId: input.owner.sandboxId,
    userId: input.owner.userId,
    ...(input.owner.orgId === undefined ? {} : { orgId: input.owner.orgId }),
    provider: input.owner.provider,
    containmentEnabled: true,
    outboundContainerId: input.owner.outboundContainerId,
    preparedAt: input.now,
    expiresAt: input.expiresAt,
    repository: launch.repository,
    scm,
    ...(additionalRepositories.length === 0 ? {} : { additionalRepositories }),
  });
  if (managedScmHosts(grant).length === 0) throw new Error('Workspace SCM host is unavailable');
  return grant;
}

/** Why an issuance failed, as the preparation records it. The reason never holds a credential. */
export type WorkspaceScmIssueFailure = {
  code:
    | 'repository_access_denied'
    | 'repository_credential_invalid'
    | 'repository_credential_unavailable';
  retryable: boolean;
  reason: string;
};

export function workspaceScmIssueFailure(error: unknown): WorkspaceScmIssueFailure {
  const cause = error instanceof EnvironmentMemberCredentialError ? error.cause : error;
  const denied = (reason: string): WorkspaceScmIssueFailure => ({
    code: 'repository_access_denied',
    retryable: false,
    reason,
  });
  if (cause instanceof AwsScmContainmentError) return denied(cause.reason);
  if (cause instanceof WorkspaceScmRefusal) return denied(cause.reason);
  if (cause instanceof OrganizationAccessRevokedError) return denied('organization_access_revoked');
  if (cause instanceof WorkspaceScmIssueTimeout)
    return {
      code: 'repository_credential_unavailable',
      retryable: true,
      reason: 'scm_capability_timeout',
    };
  if (cause instanceof ScmCapabilityIssueError && cause.ambiguousInstallation)
    return {
      code: 'repository_credential_unavailable',
      retryable: true,
      reason: 'ambiguous_github_installation',
    };
  if (cause instanceof ScmCapabilityIssueError && cause.kind === 'denied')
    return denied(cause.githubCapabilityDenialReason ?? 'scm_capability_denied');
  if (cause instanceof ScmCapabilityIssueError)
    return {
      code: 'repository_credential_unavailable',
      retryable: true,
      reason: 'scm_capability_unavailable',
    };
  if (cause instanceof OrganizationMembershipUnavailableError)
    return {
      code: 'repository_credential_unavailable',
      retryable: true,
      reason: 'organization_membership_unavailable',
    };
  if (cause instanceof Error && cause.message === 'Invalid contained worktree credentials')
    return {
      code: 'repository_credential_invalid',
      retryable: false,
      reason: 'invalid_repository_credential',
    };
  return { code: 'repository_credential_unavailable', retryable: true, reason: 'unknown' };
}

/**
 * The Git material of one preparation frame: the alias of each repository, keyed as the wrapper
 * reads it. The launch repository travels as `git`; every other repository as a host record.
 */
export function workspaceScmFrameCredentials(
  grant: WorkspaceScmGrant,
  spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>
): Pick<SandboxPrepareCredentials, 'git' | 'gitCredentials'> {
  const targets = workspaceScmTargets(spec, readOnlyRepositoryAuthority(grant.repository));
  if (!coversTargets(grant, targets)) throw new Error('The workspace grant does not match');
  const entries = grantScmEntries(grant);
  const aliasOf = (target: WorkspaceScmTarget) => {
    const alias = entries[targets.indexOf(target)]?.scm.alias;
    if (alias === undefined) throw new Error('The workspace grant has no alias');
    return alias;
  };
  const [launch, ...additional] = targets;
  const git =
    spec.git === undefined || launch === undefined
      ? undefined
      : { token: aliasOf(launch), platform: launch.platform };
  const others = spec.git === undefined ? targets : additional;
  return {
    ...(git === undefined ? {} : { git }),
    ...(others.length === 0
      ? {}
      : {
          gitCredentials: others.map(target => ({
            url: target.url,
            token: aliasOf(target),
            platform: target.platform,
          })),
        }),
  };
}

const REPOSITORY_ALIAS_PURPOSES: ReadonlySet<string> = new Set(['github', 'gitlab', 'bitbucket']);

/**
 * True when every Git token a preparation frame carries is a repository alias for this sandbox.
 * The platform never issues a provider token into a sandbox, so anything else is refused.
 */
export function prepareFrameTokensContained(
  frame: { spec: Pick<SandboxPrepareSpec, 'git'>; credentials?: SandboxPrepareCredentials },
  sandboxId: string
): boolean {
  const tokens = [
    frame.spec.git?.token,
    frame.credentials?.git?.token,
    ...(frame.credentials?.gitCredentials ?? []).map(entry => entry.token),
  ];
  return tokens.every(token => {
    if (token === undefined) return true;
    const alias = parseControlPlaneCredential(token);
    return alias?.sandboxId === sandboxId && REPOSITORY_ALIAS_PURPOSES.has(alias.purpose);
  });
}

/**
 * Whether the workspace grant owns an SCM request, so its admission alone decides it: the alias
 * is one of the grant's, or the request carries no managed credential and the grant serves its
 * host. This only routes; the admission re-checks the alias and the target.
 */
export function workspaceScmClaims(
  grant: WorkspaceScmGrant,
  request: Pick<ControlPlaneScmForwardAdmission, 'target' | 'authorization'>
): boolean {
  const authorization = classifyScmAuthorization(request.authorization);
  if (authorization.type === 'managed')
    return grantScmAliases(grant).includes(authorization.value.capability);
  if (authorization.type !== 'unmanaged') return false;
  const host = URL.parse(request.target.url)?.host;
  return host !== undefined && managedScmHosts(grant).includes(host);
}

/** Selects and renews the capability behind a workspace alias, with the session routing rules. */
export async function resolveWorkspaceScmCredential(input: {
  env: ScmEnv;
  grant: WorkspaceScmGrant;
  credential: string;
  url: string;
  outboundContainerId: string;
  /**
   * When the broker must have answered a refresh. Admission runs on the serial queue, so a broker
   * that does not answer must not hold stop, delete or the alarm.
   */
  deadlineAt: number;
  now?: number;
}): Promise<{ grant: WorkspaceScmGrant; credential: string } | null> {
  const { deadlineAt, ...rest } = input;
  const readOnly = readOnlyRepositoryAuthority(input.grant.repository);
  if (readOnly !== undefined) {
    const url = URL.parse(input.url);
    if (
      url?.origin !== 'https://github.com' ||
      !url.pathname.toLowerCase().startsWith(`/${readOnly.repo.toLowerCase()}.git/`)
    )
      return null;
  }
  return resolveContainedScmCredential({
    ...rest,
    schema: workspaceScmGrantSchema,
    bound: work => beforeDeadline(work, deadlineAt),
  });
}

export type WorkspaceScmDatabase = ReturnType<typeof drizzle>;

const ROW_ID = 'current';

export function readWorkspaceScmGrant(db: WorkspaceScmDatabase): WorkspaceScmGrant | null {
  const row = db
    .select()
    .from(workspaceScmGrantTable)
    .where(eq(workspaceScmGrantTable.id, ROW_ID))
    .get();
  if (row === undefined) return null;
  try {
    const parsed = workspaceScmGrantSchema.safeParse(JSON.parse(row.grant_json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeWorkspaceScmGrant(db: WorkspaceScmDatabase, grant: WorkspaceScmGrant): void {
  const row = {
    id: ROW_ID,
    workspace_id: grant.workspaceId,
    allocation_id: grant.allocationId,
    expires_at: grant.expiresAt,
    grant_json: JSON.stringify(workspaceScmGrantSchema.parse(grant)),
  };
  db.insert(workspaceScmGrantTable)
    .values(row)
    .onConflictDoUpdate({ target: workspaceScmGrantTable.id, set: row })
    .run();
}

/** Drops the grant. Its aliases stop resolving at once; nothing else holds them. */
export function revokeWorkspaceScmGrant(db: WorkspaceScmDatabase): boolean {
  const removed = db
    .delete(workspaceScmGrantTable)
    .where(eq(workspaceScmGrantTable.id, ROW_ID))
    .returning({ id: workspaceScmGrantTable.id })
    .all();
  return removed.length > 0;
}
