import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { isValidSandboxId } from '../../sandbox-id.js';
import { ScmCapabilityIssueError } from '../../scm-broker/failure.js';
import { issueCloudAgentGitHubSessionCapability } from '../../services/git-token-service-client.js';
import type { SandboxPrepareSpec } from '../../shared/control-plane-protocol.js';
import { isolatedReadOnlyRepositorySchema } from '../../shared/isolated-repository.js';
import type { AgentSandboxProvider, Env } from '../../types.js';
import type { AllocationState } from './allocation.js';
import {
  OrganizationAccessRevokedError,
  OrganizationMembershipUnavailableError,
} from './organization-membership.js';
import type { Platform } from './platform.js';
import { parsePersistedPrepareSpec } from './prepare-spec.js';
import type { GrantRepositories } from '../../sandbox-control/session-credential-members.js';
import {
  isSandboxV1Workspace,
  readWorkspaceSpec,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import {
  issueWorkspaceScmGrant,
  readOnlyRepositoryAuthority,
  readWorkspaceScmGrant,
  revokeWorkspaceScmGrant,
  WORKSPACE_SCM_PROVIDERS,
  withoutCachedCapabilities,
  workspaceScmGrantCurrent,
  workspaceScmIssueFailure,
  workspaceScmTargets,
  beforeDeadline,
  WorkspaceScmRefusal,
  writeWorkspaceScmGrant,
  type ReadOnlyWorkspaceRepository,
  type WorkspaceScmDatabase,
  type WorkspaceScmGrant,
  type WorkspaceScmIssueFailure,
  type WorkspaceScmOwner,
  type WorkspaceScmProvider,
  type WorkspaceScmTarget,
} from './workspace-scm-grant.js';

/**
 * The Sandbox DO's side of the workspace SCM grant: when it is issued, which grant admission may
 * use, and when it is renewed or revoked. Storage and capability rules live in
 * `workspace-scm-grant.ts`.
 */

/**
 * Which grant holds the repositories of a chat on this sandbox. On a sandbox v1 workspace the
 * workspace grant does, and the chat mints none (spec: Repository credentials rule 6).
 */
export type ChatRepositories =
  /** Not a sandbox v1 workspace: the chat's own grant holds its repositories. */
  | { kind: 'session' }
  /** A sandbox v1 workspace that clones nothing. */
  | { kind: 'none' }
  /** The current workspace grant's repositories, with its aliases. */
  | { kind: 'workspace'; repositories: GrantRepositories }
  /** A sandbox v1 workspace that clones repositories, with no grant for this allocation. */
  | { kind: 'unavailable' };

/** The allocation still serves a grant issued for `allocationId`. */
function serves(state: Pick<AllocationState, 'kind' | 'allocationId'>, allocationId: string) {
  return (
    state.kind !== 'stopped' && state.kind !== 'stopping' && state.allocationId === allocationId
  );
}

function logRevoked(platform: Platform, workspaceId: string | null, reason: string): void {
  logControlDiagnostic('workspace_scm_grant_revoked', {
    sandboxId: platform.sandboxId,
    ...(workspaceId === null ? {} : { workspaceId }),
    reason,
  });
}

/** Revokes the grant, if any, and records why. Synchronous, so it may run inside a transaction. */
export function dropWorkspaceScmGrant(
  platform: Platform,
  db: WorkspaceScmDatabase,
  reason: string
): void {
  const workspaceId = readWorkspaceScmGrant(db)?.workspaceId ?? null;
  if (revokeWorkspaceScmGrant(db)) logRevoked(platform, workspaceId, reason);
}

/** Revokes a grant its allocation no longer serves: every stop, and a replacement allocation. */
export function revokeStaleWorkspaceScmGrant(
  platform: Platform,
  db: WorkspaceScmDatabase,
  state: Pick<AllocationState, 'kind' | 'allocationId'>
): void {
  const grant = readWorkspaceScmGrant(db);
  if (grant === null || serves(state, grant.allocationId)) return;
  dropWorkspaceScmGrant(
    platform,
    db,
    state.kind === 'stopped' || state.kind === 'stopping'
      ? 'allocation_stopped'
      : 'allocation_replaced'
  );
}

type ScmEnv = Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>;

export async function preflightIsolatedReadOnlyWorkspaceScm(
  env: ScmEnv,
  input: {
    organizationId: string;
    userId: string;
    repository: string;
    expectedIntegrationId?: string;
    repositoryId?: number;
  }
): Promise<Omit<ReadOnlyWorkspaceRepository, 'repo'>> {
  if (
    !input.organizationId ||
    !isolatedReadOnlyRepositorySchema.safeParse(input.repository).success
  )
    throw new WorkspaceScmRefusal('invalid_read_only_repository_scope');
  const result = await beforeDeadline(
    issueCloudAgentGitHubSessionCapability(env, {
      orgId: input.organizationId,
      userId: input.userId,
      githubRepo: input.repository,
      outboundContainerId: `preflight-${crypto.randomUUID()}`,
      readOnly: true,
      accessPurpose: 'workflow',
      allowUserAuthorization: false,
      ...(input.expectedIntegrationId === undefined
        ? {}
        : { expectedIntegrationId: input.expectedIntegrationId }),
      ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
    }),
    Date.now() + 15_000
  );
  if (!result.success || result.value.readOnly !== true)
    throw new ScmCapabilityIssueError(
      'github',
      result.success ? 'capability_configuration_error' : result.error.reason,
      !result.success && 'rejectionProvenance' in result.error
        ? result.error.rejectionProvenance
        : undefined
    );
  return { integrationId: result.value.integrationId, repositoryId: result.value.repositoryId };
}

function workspaceReadOnlyRepository(
  workspace: WorkspaceSpecRecord
): ReadOnlyWorkspaceRepository | undefined {
  if (workspace.spec.repositoryPolicy !== 'isolated-read-only') return undefined;
  const [repository] = workspace.spec.repositories;
  const authority = workspace.spec.repositoryAuthority;
  if (
    !workspace.spec.owner.orgId ||
    repository === undefined ||
    workspace.spec.repositories.length !== 1 ||
    authority === undefined
  )
    throw new WorkspaceScmRefusal('invalid_read_only_repository_scope');
  return { repo: repository.fullName, ...authority };
}

/** Issuance attempts for one preparation; a refusal is never retried. */
const ISSUE_ATTEMPTS = 3;
const ISSUE_RETRY_DELAYS_MS = [500, 1500] as const;

export function createWorkspaceScm(
  db: WorkspaceScmDatabase,
  deps: {
    platform(): Platform;
    env(): ScmEnv;
    provider(): AgentSandboxProvider;
    outboundContainerId(): string | null;
    membership(userId: string, organizationId: string): Promise<boolean>;
    allocation(): Promise<Pick<AllocationState, 'kind' | 'allocationId'>>;
    /** How long one broker exchange may take: a renewal, as an issuance or an admission. */
    issueMs(): number;
  }
) {
  /** The owner a grant for `workspace` on `allocationId` is issued to. */
  async function ownerFor(
    workspace: WorkspaceSpecRecord,
    allocationId: string,
    deadlineAt: number
  ): Promise<WorkspaceScmOwner> {
    const provider = deps.provider();
    if (!WORKSPACE_SCM_PROVIDERS.includes(provider as WorkspaceScmProvider))
      throw new WorkspaceScmRefusal('unsupported_repository_host');
    const outboundContainerId = deps.outboundContainerId();
    if (outboundContainerId === null) throw new Error('Credential containment is unavailable');
    const sandboxId = deps.platform().sandboxId;
    if (!isValidSandboxId(sandboxId)) throw new Error('Invalid sandbox id');
    const { userId, orgId } = workspace.spec.owner;
    if (orgId !== null) {
      let member: boolean;
      try {
        member = await beforeDeadline(deps.membership(userId, orgId), deadlineAt);
      } catch {
        throw new OrganizationMembershipUnavailableError();
      }
      if (!member) throw new OrganizationAccessRevokedError();
    }
    return {
      workspaceId: workspace.workspaceId,
      allocationId,
      sandboxId,
      userId,
      ...(orgId === null ? {} : { orgId }),
      provider: provider as WorkspaceScmProvider,
      outboundContainerId,
    };
  }

  /**
   * Every call issuance waits on has the bound `deadlineAt` itself. One bound over the whole
   * issuance would race these and could hide a repository's final refusal behind a timeout.
   */
  async function issue(
    workspace: WorkspaceSpecRecord,
    allocationId: string,
    targets: readonly WorkspaceScmTarget[],
    existing: WorkspaceScmGrant | null,
    deadlineAt: number
  ): Promise<WorkspaceScmGrant> {
    const timers = deps.platform().timers();
    const owner = await ownerFor(workspace, allocationId, deadlineAt);
    const now = Date.now();
    if (
      workspaceScmGrantCurrent(existing, owner, targets, now + timers.credentialGrantReissueBelowMs)
    )
      return existing;
    return issueWorkspaceScmGrant({
      env: deps.env(),
      owner,
      targets,
      existing,
      now,
      expiresAt: now + timers.credentialGrantMs,
      deadlineAt,
    });
  }

  /**
   * The grant SCM admission may use now, on either provider, or null. It must belong to the
   * live workspace and its exact owner, and to the allocation that is running.
   */
  function authority(state: Pick<AllocationState, 'kind' | 'allocationId'>) {
    const workspace = readWorkspaceSpec(db);
    if (
      workspace === null ||
      (workspace.desiredState !== 'preparing' && workspace.desiredState !== 'ready')
    )
      return null;
    const grant = readWorkspaceScmGrant(db);
    if (
      grant === null ||
      grant.workspaceId !== workspace.workspaceId ||
      grant.expiresAt <= Date.now() ||
      !serves(state, grant.allocationId) ||
      grant.userId !== workspace.spec.owner.userId ||
      (grant.orgId ?? null) !== workspace.spec.owner.orgId
    )
      return null;
    try {
      const expected = workspaceReadOnlyRepository(workspace);
      const granted = readOnlyRepositoryAuthority(grant.repository);
      if (
        expected?.repo !== granted?.repo ||
        expected?.integrationId !== granted?.integrationId ||
        expected?.repositoryId !== granted?.repositoryId
      )
        return null;
    } catch {
      return null;
    }
    return grant;
  }

  function chatRepositories(
    state: Pick<AllocationState, 'kind' | 'allocationId'>
  ): ChatRepositories {
    const workspace = readWorkspaceSpec(db);
    if (workspace === null || !isSandboxV1Workspace(workspace)) return { kind: 'session' };
    const prepared =
      workspace.prepareSpecJson === null
        ? null
        : parsePersistedPrepareSpec(workspace.prepareSpecJson);
    if (
      workspace.spec.repositoryPolicy !== 'isolated-read-only' &&
      prepared !== null &&
      workspaceScmTargets(prepared).length === 0
    )
      return { kind: 'none' };
    const grant = authority(state);
    if (prepared === null || grant === null) return { kind: 'unavailable' };
    return {
      kind: 'workspace',
      repositories: {
        repository: grant.repository,
        scm: grant.scm,
        ...(grant.additionalRepositories === undefined
          ? {}
          : { additionalRepositories: grant.additionalRepositories }),
      },
    };
  }

  /**
   * The grant a preparation on `allocationId` clones with, or null when it clones nothing.
   * Runs outside the serial queue; the caller persists it at its handoff fence. A transient
   * failure is retried within the preparation deadline; a refusal fails at once.
   */
  async function issueForPrepare(input: {
    spec: SandboxPrepareSpec;
    workspaceId: string;
    allocationId: string;
    deadlineAt: number;
  }): Promise<{ grant: WorkspaceScmGrant | null } | { failure: WorkspaceScmIssueFailure }> {
    let failure: WorkspaceScmIssueFailure | undefined;
    for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
      try {
        const workspace = readWorkspaceSpec(db);
        if (workspace === null || workspace.workspaceId !== input.workspaceId)
          throw new Error('The workspace changed during preparation');
        const targets = workspaceScmTargets(input.spec, workspaceReadOnlyRepository(workspace));
        if (targets.length === 0) return { grant: null };
        // Each attempt has the broker bound, so a call that never answers leaves time to retry.
        const deadlineAt = Math.min(input.deadlineAt, Date.now() + deps.issueMs());
        return {
          grant: await issue(
            workspace,
            input.allocationId,
            targets,
            readWorkspaceScmGrant(db),
            deadlineAt
          ),
        };
      } catch (error) {
        failure = workspaceScmIssueFailure(error);
        const delay = ISSUE_RETRY_DELAYS_MS[attempt];
        if (!failure.retryable || delay === undefined || Date.now() + delay >= input.deadlineAt)
          break;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    return { failure: failure ?? workspaceScmIssueFailure(undefined) };
  }

  /**
   * Issues the grant for an allocation that connected to a ready workspace with no grant. A
   * replacement that restores the retained disk does this: no preparation runs on it, so nothing
   * else issues one, and every chat would fail. A preparation issues its own grant. Call it on
   * the serial queue; a failure leaves no grant, so each chat fails with the reason.
   */
  async function issueForConnected(state: Pick<AllocationState, 'kind' | 'allocationId'>) {
    const { allocationId } = state;
    const workspace = readWorkspaceSpec(db);
    if (
      state.kind !== 'connected' ||
      allocationId === null ||
      workspace === null ||
      !isSandboxV1Workspace(workspace) ||
      workspace.desiredState !== 'ready' ||
      workspace.prepareSpecJson === null ||
      authority(state) !== null
    )
      return;
    const prepared = parsePersistedPrepareSpec(workspace.prepareSpecJson);
    if (prepared === null) return;
    const issued = await issueForPrepare({
      spec: prepared,
      workspaceId: workspace.workspaceId,
      allocationId,
      deadlineAt: Date.now() + deps.issueMs(),
    });
    if ('failure' in issued) {
      logControlDiagnostic(
        'workspace_scm_grant_refused',
        {
          sandboxId: deps.platform().sandboxId,
          workspaceId: workspace.workspaceId,
          code: issued.failure.code,
          retryable: issued.failure.retryable,
          reason: issued.failure.reason,
        },
        'warn'
      );
      return;
    }
    if (issued.grant === null) return;
    // The broker call yields: store the grant only while its allocation still runs this workspace.
    const current = await deps.allocation();
    if (
      current.kind === 'connected' &&
      current.allocationId === allocationId &&
      readWorkspaceSpec(db)?.desiredState === 'ready' &&
      authority(current) === null
    )
      writeWorkspaceScmGrant(db, issued.grant);
  }

  /**
   * Renews a grant that is due, asking the broker again and keeping every alias. A refusal
   * revokes the grant; a transient failure throws, so the alarm retries with backoff.
   */
  async function renewDue(state: Pick<AllocationState, 'kind' | 'allocationId'>): Promise<void> {
    const platform = deps.platform();
    const grant = readWorkspaceScmGrant(db);
    if (grant === null) return;
    if (grant.expiresAt - Date.now() >= platform.timers().credentialGrantReissueBelowMs) return;
    const workspace = readWorkspaceSpec(db);
    const persisted =
      workspace?.prepareSpecJson == null
        ? null
        : parsePersistedPrepareSpec(workspace.prepareSpecJson);
    if (workspace === null || persisted === null || authority(state) === null) {
      await platform.enqueue(async () => {
        if (sameGrant(readWorkspaceScmGrant(db), grant))
          dropWorkspaceScmGrant(platform, db, 'renewal_not_live');
      });
      return;
    }
    let renewed: WorkspaceScmGrant;
    const deadlineAt = Math.min(grant.expiresAt, Date.now() + deps.issueMs());
    try {
      renewed = await issue(
        workspace,
        grant.allocationId,
        workspaceScmTargets(persisted, workspaceReadOnlyRepository(workspace)),
        withoutCachedCapabilities(grant),
        deadlineAt
      );
    } catch (error) {
      const failure = workspaceScmIssueFailure(error);
      if (failure.retryable) throw error;
      await platform.enqueue(async () => {
        if (sameGrant(readWorkspaceScmGrant(db), grant))
          dropWorkspaceScmGrant(platform, db, failure.reason);
      });
      return;
    }
    await platform.enqueue(async () => {
      // Only the grant this renewal read may be replaced: a stop, a deletion or a new
      // allocation in between keeps its own outcome.
      if (sameGrant(readWorkspaceScmGrant(db), grant) && authority(await deps.allocation()))
        writeWorkspaceScmGrant(db, renewed);
    });
  }

  return {
    issueForPrepare,
    issueForConnected,
    authority,
    chatRepositories,
    /** Stores a capability that admission renewed for the grant it read. */
    persist(grant: WorkspaceScmGrant): void {
      if (sameGrant(readWorkspaceScmGrant(db), grant)) writeWorkspaceScmGrant(db, grant);
    },
    /** When the alarm renews the grant, or null when there is none. */
    renewalAt(): number | null {
      const grant = readWorkspaceScmGrant(db);
      if (grant === null) return null;
      return grant.expiresAt - deps.platform().timers().credentialGrantReissueBelowMs;
    },
    renewDue,
  };
}

/**
 * Both are the same issued grant: the same workspace, allocation, issuance and aliases. A grant a
 * later preparation or renewal stored is another grant, so a stale write or revocation skips it.
 */
function sameGrant(current: WorkspaceScmGrant | null, read: WorkspaceScmGrant): boolean {
  return (
    current !== null &&
    current.workspaceId === read.workspaceId &&
    current.allocationId === read.allocationId &&
    current.preparedAt === read.preparedAt &&
    JSON.stringify(current.repository) === JSON.stringify(read.repository) &&
    JSON.stringify(grantAliases(current)) === JSON.stringify(grantAliases(read))
  );
}

/** The aliases a grant issued, in grant order; they leave the DO only in preparation frames. */
function grantAliases(grant: WorkspaceScmGrant): Array<string | undefined> {
  return [grant.scm.alias, ...(grant.additionalRepositories ?? []).map(entry => entry.scm.alias)];
}

export type WorkspaceScm = ReturnType<typeof createWorkspaceScm>;
