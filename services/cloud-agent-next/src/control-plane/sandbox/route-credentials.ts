import jwt from 'jsonwebtoken';
import { WORKTREE_ID_PREFIX } from '@kilocode/session-ingest-contracts';
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import { canShareLegacyRepositoryCredentials, readRuntimeContract } from './runtime-contract.js';
import { gitCommitSigningFacadeUrl } from '../../runtime-credential-proxy.js';
import { snapshotRestorePending } from './workspace-snapshot.js';
import { withTimeout } from '@kilocode/worker-utils';
import { cloudAgentEnvelopeKeys } from '../../kms-envelope.js';
import {
  CLOUD_AGENT_MCP_URL_OVERRIDE_KEY,
  INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE,
  resolveCloudAgentMcpUrl,
  workspaceSessionIdForScope,
  type WorkspaceMcpBinding,
} from '../../cloud-agent-authority.js';
import { errorLogFields } from './error-log-fields.js';
import type { GrantDiagnostic } from '../../sandbox-control/grant-diagnostic.js';
import { routeNetworkSecretSnapshot } from './network-secret-snapshot.js';
import {
  hasRuntimeCredentialProxy,
  prepareCredentialGrant,
  sessionCredentialsPayloadFromGrant,
  unanimousWorkspaceGitSigning,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import { PROVIDER_DESCRIPTORS } from '../../shared/sandbox-provider.js';
import { hasAnyCredentialContainment } from '../../sandbox-control/credential-containment.js';
import { getManagedOutboundContainerId } from '../../sandbox-id.js';
import { logger } from '../../logger.js';
import {
  resolveRuntimeHandleIssuer,
  runtimeHandleVerificationMethod,
  runtimeProxyHandleGrantId,
  sameRuntimeProxyControlBinding,
  runtimeProxyClaimsMatchFence,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleExpiresAtForIssuer,
} from '../../runtime-credential-proxy.js';
import {
  ACCEPTED_HANDLES_MAX,
  constantTimeEqual,
  digestRuntimeProxyHandle,
  loadAcceptedHandles,
  readCanonicalHandle,
  setCanonicalHandleSync,
  validCanonicalHandlePointer,
  type AcceptedHandleView,
} from './accepted-handles.js';
import { markLastSentHandle, readLastSentHandleDigest } from './scope-handle-delivery.js';
import {
  memberHandleForSession,
  selectHandoffCandidate,
  setAllMemberHandles,
  type HandoffMemberState,
} from './scope-handle-rotation.js';
import { isActiveScopeMember } from './scope-view.js';
import {
  canonicalMintKey,
  CanonicalHandleMinter,
  decideCanonicalHandle,
  isAdoptableWorktreeScope,
  isWorkspaceProxyScope,
  MAX_SCOPE_MEMBERS,
  MixedCredentialClassError,
  ScopeHandleConflictError,
  ScopeMemberLimitError,
  scopeMemberCount,
  withMemberHandle,
  type CanonicalHandleMint,
} from './scope-handle-adoption.js';
import type { RuntimeProxyGrantIssuance } from '../../runtime-credential-proxy-rpc.js';
import type { SessionAttachPayload } from '../../shared/sandbox-control-protocol.js';
import { projectRuntimeProfileFields } from '../../shared/workspace-config.js';
import {
  controlPlaneSessionCredentialsPayloadSchema,
  type ControlPlaneGitSigning,
  type ControlPlaneCredentialSource,
  type ControlPlaneRouteSpec,
  type ControlPlaneSessionCredentialsPayload,
} from '../../shared/control-plane-protocol.js';
import {
  OrganizationAccessRevokedError,
  OrganizationMembershipUnavailableError,
  type OrganizationMembershipReader,
} from './organization-membership.js';
import { type AllocationState } from './allocation.js';
import {
  isCurrentPreparingAttempt,
  listRoutes,
  onRouteFailed,
  readRoute,
  writeRoute,
  type RouteDatabase,
  type RouteGrantIssue,
  type RouteRecord,
} from './routes.js';
import type { Platform } from './platform.js';
import { type Allocation } from './allocation-events.js';
import { workspaceComputeAdmission, type LeaseOwners } from './workspace-lease.js';
import { type WorkspaceStopState } from './workspace-stop.js';
import { type ProviderRuntime } from './provider-runtime.js';
import {
  credentialRenewalDueAt,
  nextCredentialRenewalAt,
  pruneCredentialRenewalRetries,
  type CredentialRenewalRetries,
} from './credential-renewal.js';
import { listScopeGrants, scopeGrantId, writeScopeGrant } from './scope-grants.js';
import { type SessionEnvironmentReference } from '../../environment-build/reference.js';
import {
  type CloudAgentMcpGrant,
  type ControlPlaneSessionPeer,
  type ControlRuntimeCredentialProxyFence,
  type SessionPeers,
} from './session-peers.js';
import { type WrapperLink } from './wrapper-link.js';
import { readWorkspaceSpec, requiresSandboxV1 } from './workspace-spec.js';
import type { WorkspaceScm } from './workspace-scm.js';
import { WorkspaceScmUnavailableError } from './workspace-scm-grant.js';
import {
  type createAttemptAnnouncements,
  type createRoutes,
  errorClassName,
  materializationStage,
  type MaterializedPrepareFrame,
  PrepareFrameMaterializationError,
  type RouteRenewal,
} from './route-prepare.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

const READY_RUNTIME_RETRY_KEY = 'ready_runtime_handle_retry';
const READY_RUNTIME_RETRY_MS = 1_000;
type ReadyRuntimeRetryRoute = { sessionId: string; deadline: number };
type ReadyRuntimeRetry = {
  connectionId: string;
  at: number;
  routes?: ReadyRuntimeRetryRoute[];
};

/**
 * The ready runtime's pending handle refresh: the one owner of its key and of the refresh in
 * flight. The key outlives an eviction; the flight does not, so an evicted refresh runs again.
 */
function createReadyRuntimeRetry(kv: DurableObjectStorage['kv']) {
  let flight: string | null = null;
  return {
    /** Remembers that the ready runtime of `connectionId` needs its handles refreshed now. */
    schedule(connectionId: string): void {
      kv.put<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY, {
        connectionId,
        at: Date.now(),
      });
    },
    read: (): ReadyRuntimeRetry | undefined => kv.get<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY),
    /** Whether this object is refreshing the handles of `connectionId` now. */
    running: (connectionId: string): boolean => flight === connectionId,
    start(connectionId: string): void {
      flight = connectionId;
    },
    finish(connectionId: string): void {
      if (flight === connectionId) flight = null;
    },
    /** Keeps the routes a refresh of `connectionId` could not serve, or ends the retry. */
    retain(connectionId: string, routes: ReadyRuntimeRetryRoute[]): void {
      if (routes.length === 0) {
        kv.delete(READY_RUNTIME_RETRY_KEY);
      } else {
        const at = routes.reduce(
          (next, route) => Math.min(next, route.deadline),
          Date.now() + READY_RUNTIME_RETRY_MS
        );
        kv.put<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY, {
          connectionId,
          at,
          routes,
        });
      }
    },
  };
}

// A persisted, already-bound handle only supplies an upper bound; it confers no authority here.
function persistedHandleDeadline(handle: string): number | null {
  const claims = jwt.decode(handle);
  return claims !== null &&
    typeof claims === 'object' &&
    Number.isSafeInteger(claims.exp) &&
    typeof claims.exp === 'number'
    ? claims.exp * 1000
    : null;
}

/** The adopted-handle state a scope is already serving, if any. */
type CanonicalHandleState = CanonicalHandleMint & {
  /** SHA-256 hex of the handle, used to persist the canonical pointer. */
  handleDigest: string;
  /** The requesting member can be served this handle, by holding or by binding it. */
  usable: boolean;
};

/** The serialized outcome of claiming a canonical handle for a preparing route. */
type ScopeHandleClaim =
  | { kind: 'handle'; handle: string }
  | { kind: 'stale' }
  | { kind: 'remint' }
  | { kind: 'per-session' }
  | { kind: 'fail' };

/** What the credential flows ask of the other owners. */
export type CredentialOwners = Pick<LeaseOwners, 'lease'> & {
  allocation: Pick<Allocation, 'read'>;
  wrapper: Pick<WrapperLink, 'attachment' | 'bound' | 'connectionOrdinal' | 'send'>;
  sessions: Pick<SessionPeers, 'owner' | 'peer'>;
  provider: Pick<ProviderRuntime, 'adapter' | 'containment' | 'kind' | 'pin'>;
  stop: Pick<WorkspaceStopState, 'inFlight'>;
  routes: Pick<
    ReturnType<typeof createRoutes>,
    'context' | 'failAttempt' | 'prepareFrame' | 'retire'
  >;
  attempts: Pick<ReturnType<typeof createAttemptAnnouncements>, 'settled'>;
  egress: { awsGitSignUrl(): Promise<string | null> };
  workspaceScm: Pick<WorkspaceScm, 'chatRepositories'>;
};

/** A runtime credential proxy handle a session presents for its route's grant. */
export type RuntimeProxyHandleBinding = {
  ownerId: string;
  sessionId: string;
  kiloSessionId: string;
  directory: string;
  handle: string;
};

/** The seams tests replace. Each is read when it is called. */
type CredentialSeams = {
  /** A shorter grant issuance bound for tests; undefined in production. */
  grantIssueMs(): number | undefined;
  /** A shorter bound for the optional workspace MCP grant alone; undefined in production. */
  mcpGrantIssueMs(): number | undefined;
  membership: OrganizationMembershipReader;
  mcpGrant(ownerId: string, binding: WorkspaceMcpBinding): Promise<CloudAgentMcpGrant | undefined>;
  /** The object's bind RPC, so an internal bind waits for initialization as a caller's does. */
  bind(input: RuntimeProxyHandleBinding): Promise<{ bound: true }>;
};

/** What the credential flows keep in memory between calls, and the seams. */
function createCredentialState(
  kv: DurableObjectStorage['kv'],
  seams: CredentialSeams,
  minter: {
    mint(
      peer: ControlPlaneSessionPeer,
      fence: ControlRuntimeCredentialProxyFence,
      attemptId: string
    ): Promise<RuntimeProxyGrantIssuance>;
    claims(handle: string): Promise<{ exp: number; sessionId: string } | null>;
  }
) {
  return {
    /** Earliest retry per grant scope after a failed renewal; in memory, so eviction retries once. */
    renewalRetries: new Map() as CredentialRenewalRetries,
    /**
     * Single-flight grant re-issues keyed by the route snapshot. The alarm attempts a renewal
     * off the serial queue, while `deliver` can renew the same ready route on it; joining the
     * in-flight attempt keeps one issuance instead of discarding the loser's broker work.
     */
    renewalFlights: new Map() as Map<
      string,
      { grant: SessionCredentialGrant; promise: Promise<RouteGrantReissueAttempt> }
    >,
    /**
     * Expiry (seconds) of the newest workspace MCP credential sent to this
     * allocation, per workspace. In memory: after eviction the next delivery
     * offers one fresh credential, which the wrapper keeps only if it is newer.
     */
    sentMcpExpiresAt: new Map<string, number>(),
    /**
     * Single-flight canonical handle mints, keyed by scope and current fence. Two
     * concurrent preparers of the same scope wait on one Session DO mint so only
     * the winner issues a handle; the loser adopts the winner's string.
     */
    mints: new CanonicalHandleMinter<ControlPlaneSessionPeer, ControlRuntimeCredentialProxyFence>(
      (peer, fence, attemptId) => minter.mint(peer, fence, attemptId),
      handle => minter.claims(handle)
    ),
    readyRetry: createReadyRuntimeRetry(kv),
    grantIssueMs: () => seams.grantIssueMs(),
    mcpGrantIssueMs: () => seams.mcpGrantIssueMs(),
    membership: (userId: string, organizationId: string) =>
      seams.membership(userId, organizationId),
    mcpGrant: (ownerId: string, binding: WorkspaceMcpBinding) => seams.mcpGrant(ownerId, binding),
    bind: (input: RuntimeProxyHandleBinding) => seams.bind(input),
  };
}

type CredentialState = ReturnType<typeof createCredentialState>;

/** The secrets client keeps its unanswered reads alive through this object's `waitUntil`. */
function secretsContext(platform: Platform): SecretsExecutionContext {
  return { waitUntil: work => platform.waitUntil(work) };
}

/**
 * One bound for a credential grant issuance (init and re-issue). A hung token
 * service must not hold this DO's serial queue for the preparation window; a
 * timeout is an issuance failure (`workspace_setup_failed`), not a hang. Reuses
 * the 30 s provider-stop bound, which already bounds provider policy work.
 */
function grantIssueTimeoutMs(platform: Platform, cred: CredentialState): number {
  return cred.grantIssueMs() ?? platform.timers().providerStopAttemptMs;
}

/**
 * The optional workspace MCP grant has its own bound so a test that shortens it
 * cannot also shorten the mandatory route grant or runtime-proxy handle mint.
 */
function mcpGrantIssueTimeoutMs(platform: Platform, cred: CredentialState): number {
  return cred.mcpGrantIssueMs() ?? grantIssueTimeoutMs(platform, cred);
}

/** Bounds one member's scope backing renewal; the Session DO bounds the total. */
function scopeBackingTokenMs(platform: Platform): number {
  return platform.timers().scopeBackingTokenMs;
}

/**
 * Refuses an organization-attributed grant once the session owner is no longer
 * a current member of that organization. Personal sources are not gated. A
 * read that answers "not a member" is proof and denies at once. A read that
 * does not answer is one observation, so it is retried inside the grant
 * issuance bound; only an exhausted read denies, with its own error, because
 * an unreadable membership is not evidence of membership. `issueRouteGrant`
 * throws and each caller decides whether to fail the attempt or keep the route
 * and retry.
 */
async function requireOrganizationMembership(
  platform: Platform,
  cred: CredentialState,
  source: ControlPlaneCredentialSource
): Promise<void> {
  const organizationId = source.orgId;
  if (organizationId === undefined) return;
  const timers = platform.timers();
  for (let attempt = 1; ; attempt += 1) {
    let member: boolean;
    try {
      member = await withTimeout(
        cred.membership(source.userId, organizationId),
        timers.organizationMembershipReadMs,
        'Organization membership read timed out'
      );
    } catch {
      if (attempt >= timers.organizationMembershipReadAttempts) {
        throw new OrganizationMembershipUnavailableError();
      }
      const wait = Promise.withResolvers<void>();
      setTimeout(wait.resolve, timers.organizationMembershipReadRetryMs);
      await wait.promise;
      continue;
    }
    if (!member) throw new OrganizationAccessRevokedError();
    return;
  }
}

async function issueRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  spec: ControlPlaneRouteSpec,
  source: ControlPlaneCredentialSource,
  environment: SessionEnvironmentReference | null,
  diagnostic?: GrantDiagnostic
): Promise<RouteGrantIssue> {
  // Every issuance of an organization-attributed grant re-checks that the
  // session owner still belongs to that organization: preparation, a wrapper
  // rebind after a restart and a warm renewal all pass through here.
  await requireOrganizationMembership(platform, cred, source);
  const provider = owners.provider.kind();
  const allocation = await owners.allocation.read();
  diagnostic?.fact({
    provider,
    containment: credentialContainmentEnabled(owners) ? 'enabled' : 'disabled',
  });
  const runtimeContract = readRuntimeContract(storage.kv, allocation.allocationId);
  const base: SessionAttachPayload = {
    directory: spec.directory,
    ...(spec.branch ? { branch: spec.branch } : {}),
    ...(spec.branchMode ? { branchMode: spec.branchMode } : {}),
    ...(spec.env ? { env: spec.env } : {}),
    ...(spec.setupCommands ? { setupCommands: spec.setupCommands } : {}),
    ...(spec.startCommands ? { startCommands: spec.startCommands } : {}),
    ...(spec.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: spec.environmentSetupCommandCount }),
    ...(spec.runtimeIsolation ? { runtimeIsolation: spec.runtimeIsolation } : {}),
    ...(spec.git ? { git: spec.git } : {}),
  };
  const scopeId = source.scopeId ?? spec.sessionId;
  const secretError = networkSecretProviderError(provider, source.networkSecrets);
  if (secretError) throw new Error(secretError);
  const networkSecrets = routeNetworkSecretSnapshot(db, {
    env: platform.env(),
    source,
    sandboxId: platform.sandboxId,
    sessionId: spec.sessionId,
    environment,
  });
  const scopes = listScopeGrants(db);
  const factoryWorkspace = readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined;
  const stored = scopes.find(
    grant =>
      grant.scopeId === scopeId &&
      hasRuntimeCredentialProxy(grant) &&
      (!factoryWorkspace ||
        grant.members.every(
          member =>
            member.sessionId === spec.sessionId && member.kiloSessionId === source.kiloSessionId
        ))
  );
  // A chat on a sandbox v1 workspace uses the workspace grant's repositories and mints none, so
  // its grant gets no repository, environment member or stored capability to renew.
  const repositories = owners.workspaceScm.chatRepositories(allocation);
  if (repositories.kind === 'unavailable') {
    diagnostic?.record({
      grantPhase: 'compatibility',
      grantFailureReason: 'workspace_scm_grant_unavailable',
    });
    throw new WorkspaceScmUnavailableError();
  }
  const sessionRepositories = repositories.kind === 'session';
  const existing =
    sessionRepositories || stored === undefined ? stored : withoutRepositories(stored);
  const outboundContainerId = outboundContainerIdFor(platform, owners) ?? undefined;
  if (
    runtimeContract !== 'legacy' &&
    !scopes.some(
      grant =>
        grant.scopeId === scopeId &&
        grant.members.some(member => member.sessionId === spec.sessionId)
    ) &&
    scopeMemberCount(scopes, scopeId) >= MAX_SCOPE_MEMBERS
  ) {
    diagnostic?.record({ grantPhase: 'compatibility', grantFailureReason: 'scope_member_limit' });
    throw new ScopeMemberLimitError();
  }
  const { grant, payload } = await prepareCredentialGrant(
    {
      env: platform.env(),
      source: sessionRepositories ? source : withoutRepositorySource(source),
      sessionId: spec.sessionId,
      networkSecrets,
      sandboxId: platform.sandboxId,
      provider,
      containmentEnabled: credentialContainmentEnabled(owners),
      directory: spec.directory,
      scopeId,
      payload: base,
      leaseMs: platform.timers().credentialGrantMs,
      ...(environment && sessionRepositories ? { environment } : {}),
      ...(existing === undefined ? {} : { existing }),
      refreshBacking: existing !== undefined && grantNeedsReissue(platform, existing),
      ...(outboundContainerId === undefined ? {} : { outboundContainerId }),
      ...(repositories.kind === 'workspace'
        ? { repositoryAuthority: repositories.repositories }
        : {}),
    },
    diagnostic
  );
  // A worktree scope may adopt one canonical handle only when it already has
  // an accepted entry under the current fence. Rows on this fence are written
  // in the same transaction as an accepted entry, so once ANY entry exists
  // (including an expired adoption marker) the incumbents are trusted even if
  // pruning has since dropped the exact string one row still holds. A scope
  // with stored rows but no accepted entry at all is the pre-deploy shape
  // (per-session handles this Sandbox never accepted): admitting a joiner
  // would let two different handles share one directory process after the
  // flip, so it is refused. The requesting member is excluded, so an
  // incumbent's own re-issue is never refused.
  if (!factoryWorkspace && runtimeContract !== 'legacy' && isWorkspaceProxyScope(grant)) {
    const incumbents = (grant.kilo.runtimeProxy?.members ?? []).filter(
      member => member.sessionId !== spec.sessionId && member.kiloSessionId !== source.kiloSessionId
    );
    if (incumbents.length > 0) {
      const fence = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
      if (fence !== null) {
        const handles = await loadAcceptedHandles(storage);
        const accepted = handles.listForScopeIncludingExpired(scopeGrantId(grant), fence);
        if (accepted.length === 0) {
          diagnostic?.record({
            grantPhase: 'compatibility',
            grantFailureReason: 'scope_handle_conflict',
          });
          throw new ScopeHandleConflictError();
        }
      }
    }
  }
  for (const otherGrant of scopes) {
    if (scopeGrantId(otherGrant) === scopeGrantId(grant)) continue;
    if (
      runtimeContract === 'legacy' &&
      canShareLegacyRepositoryCredentials(otherGrant, grant, {
        sessionId: spec.sessionId,
        kiloSessionId: source.kiloSessionId,
      })
    )
      continue;
    // Shared runtimes hold one credential class per directory.
    if (
      runtimeContract !== 'legacy' &&
      otherGrant.directory === grant.directory &&
      (otherGrant.kilo.runtimeProxy !== undefined) !== (grant.kilo.runtimeProxy !== undefined)
    ) {
      diagnostic?.record({
        grantPhase: 'compatibility',
        grantFailureReason: 'mixed_credential_class',
      });
      throw new MixedCredentialClassError();
    }
    if (
      otherGrant.scopeId === scopeId ||
      otherGrant.directory === grant.directory ||
      otherGrant.members.some(
        member =>
          member.sessionId === spec.sessionId || member.kiloSessionId === source.kiloSessionId
      )
    ) {
      diagnostic?.record({ grantPhase: 'compatibility', grantFailureReason: 'scope_mismatch' });
      throw new Error('Worktree credential scope mismatch');
    }
  }
  return { grant, spec: projectRouteSpec(spec, payload) };
}

function withoutRepositorySource(
  source: ControlPlaneCredentialSource
): ControlPlaneCredentialSource {
  const { repository: _repository, additionalHostedGitHubRepositories: _hosted, ...rest } = source;
  return rest;
}

/** A grant stored before its chat moved to the workspace grant keeps no repository of its own. */
function withoutRepositories(grant: SessionCredentialGrant): SessionCredentialGrant {
  const {
    repository: _repository,
    scm: _scm,
    additionalRepositories: _additional,
    ...rest
  } = grant;
  return rest;
}

/**
 * The route grant as the wrapper receives it. A chat on a sandbox v1 workspace carries the
 * workspace grant's aliases, so its Git record is the one the sandbox preparation wrote.
 */
function wrapperGrant(
  owners: CredentialOwners,
  state: AllocationState,
  grant: SessionCredentialGrant
): SessionCredentialGrant {
  const repositories = owners.workspaceScm.chatRepositories(state);
  return repositories.kind === 'workspace' ? { ...grant, ...repositories.repositories } : grant;
}

function publishRouteGrant(db: RouteDatabase, route: RouteRecord): void {
  db.transaction(tx => {
    if (route.grant !== null) writeScopeGrant(tx, route.grant);
    writeRoute(tx, route);
  });
}

function projectRouteSpec(
  spec: ControlPlaneRouteSpec,
  payload: {
    directory?: string | undefined;
    env?: Record<string, string> | undefined;
    setupCommands?: string[] | undefined;
    startCommands?: string[] | undefined;
    environmentSetupCommandCount?: number | undefined;
    git?: SessionAttachPayload['git'];
    kilo: NonNullable<SessionAttachPayload['kilo']>;
    githubReviewTarget?: ControlPlaneRouteSpec['githubReviewTarget'];
    reviewPublicationTarget?: ControlPlaneRouteSpec['reviewPublicationTarget'];
  }
): ControlPlaneRouteSpec {
  // Explicit projection: token-bearing fields come only from the issued grant,
  // never from the input spec, so a caller cannot supply a token. MCP plaintext
  // is never projected here; the Sandbox DO adds it only to a `session.prepare`
  // frame.
  return {
    sessionId: spec.sessionId,
    kiloSessionId: spec.kiloSessionId,
    attemptId: spec.attemptId,
    directory: payload.directory ?? spec.directory,
    ...(spec.branch === undefined ? {} : { branch: spec.branch }),
    ...(spec.requestedBranch === undefined ? {} : { requestedBranch: spec.requestedBranch }),
    ...(spec.branchMode === undefined ? {} : { branchMode: spec.branchMode }),
    ...(spec.baseBranch === undefined ? {} : { baseBranch: spec.baseBranch }),
    ...(spec.baseSha === undefined ? {} : { baseSha: spec.baseSha }),
    ...(spec.expectedHeadSha === undefined ? {} : { expectedHeadSha: spec.expectedHeadSha }),
    ...(spec.reviewBaseBranch === undefined ? {} : { reviewBaseBranch: spec.reviewBaseBranch }),
    ...(spec.worktreeRecovery === undefined ? {} : { worktreeRecovery: spec.worktreeRecovery }),
    ...projectRuntimeProfileFields(spec),
    ...(spec.permission === undefined ? {} : { permission: spec.permission }),
    ...(spec.runtimeIsolation === undefined ? {} : { runtimeIsolation: spec.runtimeIsolation }),
    ...(payload.githubReviewTarget === undefined
      ? {}
      : { githubReviewTarget: payload.githubReviewTarget }),
    ...(payload.reviewPublicationTarget === undefined
      ? {}
      : { reviewPublicationTarget: payload.reviewPublicationTarget }),
    env: payload.env ?? {},
    ...(payload.setupCommands === undefined ? {} : { setupCommands: payload.setupCommands }),
    ...(payload.startCommands === undefined ? {} : { startCommands: payload.startCommands }),
    ...(payload.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: payload.environmentSetupCommandCount }),
    ...(payload.git === undefined ? {} : { git: payload.git }),
    // The roots hold no credential; the wrapper takes each root's alias by host.
    ...(spec.roots === undefined ? {} : { roots: spec.roots }),
    kilo: payload.kilo,
  };
}

function grantNeedsReissue(platform: Platform, grant: SessionCredentialGrant): boolean {
  return grant.expiresAt - Date.now() < platform.timers().credentialGrantReissueBelowMs;
}

export type RouteGrantReissueAttempt =
  | { kind: 'skipped' }
  | { kind: 'released' }
  | { kind: 'revoked' }
  | { kind: 'unavailable' }
  | { kind: 'failed' }
  | {
      kind: 'issued';
      spec: ControlPlaneRouteSpec;
      grant: SessionCredentialGrant;
      cloudAgentMcp: CloudAgentMcpGrant | undefined;
    };

export type RouteGrantReissueCommit =
  | { kind: 'issued'; route: RouteRecord }
  | { kind: 'stale' }
  | { kind: 'inactive' }
  | { kind: 'skipped' }
  | { kind: 'released' }
  | { kind: 'unavailable' }
  | { kind: 'failed' };

export type CredentialMcpSentState = { sentMcpExpiresAt: Map<string, number> };

function sameRouteGrantContents(a: SessionCredentialGrant, b: SessionCredentialGrant): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameCredentialSourceContents(
  a: ControlPlaneCredentialSource | null,
  b: ControlPlaneCredentialSource | null
): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function isSameRenewalRoute(
  snapshot: RouteRecord,
  current: RouteRecord | null
): current is RouteRecord {
  return (
    current !== null &&
    current.sessionId === snapshot.sessionId &&
    current.state === 'ready' &&
    current.attemptId === snapshot.attemptId &&
    current.grant !== null &&
    snapshot.grant !== null &&
    sameRouteGrantContents(current.grant, snapshot.grant)
  );
}

/**
 * A revocation may still retire a route whose shared scope membership changed or that failed
 * in the same attempt, but only the attempt and credential source that proved it; a released
 * (deleted) or replaced (new attempt) route is not touched.
 */
function isSameRevocationRoute(
  snapshot: RouteRecord,
  current: RouteRecord | null
): current is RouteRecord {
  return (
    current !== null &&
    current.sessionId === snapshot.sessionId &&
    current.attemptId === snapshot.attemptId &&
    sameCredentialSourceContents(current.credentialSource, snapshot.credentialSource)
  );
}

/** Carries the issued route projection but keeps the latest recovery saved on the stored route. */
function withCurrentWorktreeRecovery(
  issued: ControlPlaneRouteSpec,
  current: ControlPlaneRouteSpec
): ControlPlaneRouteSpec {
  const { worktreeRecovery: _snapshotRecovery, ...rest } = issued;
  const worktreeRecovery = current.worktreeRecovery;
  return worktreeRecovery === undefined ? rest : { ...rest, worktreeRecovery };
}

function routeGrantReissueKey(route: RouteRecord, grant: SessionCredentialGrant): string {
  return [
    route.sessionId,
    route.attemptId,
    grant.scopeId,
    String(grant.preparedAt),
    String(grant.expiresAt),
  ].join('\0');
}

/**
 * Performs the external half of a warm route's grant re-issue: membership, broker and MCP
 * calls. The caller commits the result on the serial queue. Concurrent callers for the same
 * route snapshot join one attempt rather than issuing duplicate credentials.
 */
async function attemptRouteGrantReissue(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<RouteGrantReissueAttempt> {
  const grant = route.grant;
  if (grant === null) {
    return performRouteGrantReissue(platform, storage, db, cred, owners, route, state);
  }
  const key = routeGrantReissueKey(route, grant);
  const inFlight = cred.renewalFlights.get(key);
  if (inFlight !== undefined && sameRouteGrantContents(inFlight.grant, grant)) {
    return inFlight.promise;
  }
  const flight = {
    grant,
    promise: performRouteGrantReissue(platform, storage, db, cred, owners, route, state),
  };
  flight.promise = flight.promise.finally(() => {
    if (cred.renewalFlights.get(key) === flight) cred.renewalFlights.delete(key);
  });
  cred.renewalFlights.set(key, flight);
  return flight.promise;
}

async function performRouteGrantReissue(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<RouteGrantReissueAttempt> {
  const source = route.credentialSource;
  if (source === null) return { kind: 'skipped' };
  const socket = owners.wrapper.bound(state);
  if (socket === null) return { kind: 'skipped' };
  let issued: RouteGrantIssue;
  try {
    // Bound the token-service round trip so a warm-route `deliver` cannot
    // hang forever; the grant-issue bound is the provider-stop bound.
    issued = await withTimeout(
      issueRouteGrant(platform, storage, db, cred, owners, route.spec, source, route.environment),
      grantIssueTimeoutMs(platform, cred),
      'Credential grant re-issue timed out'
    );
  } catch (error) {
    if (error instanceof OrganizationAccessRevokedError) {
      // The sandbox proved the owner left the organization. The route is
      // retired on the serial queue, so organization authority ends here
      // instead of continuing on the grant the route already holds.
      return { kind: 'revoked' };
    }
    if (error instanceof WorkspaceScmUnavailableError) return { kind: 'unavailable' };
    // An unreadable membership read (or any other failure) keeps the retry
    // schedule, because it is not evidence that the grant is still allowed.
    return { kind: 'failed' };
  }
  const cloudAgentMcp = await tryIssueCloudAgentMcpGrant(platform, cred, owners, route);
  return { kind: 'issued', spec: issued.spec, grant: issued.grant, cloudAgentMcp };
}

/**
 * Commits a re-issue attempt on the serial queue. An issued grant is published only when the
 * allocation/connection and stored route grant still match the snapshot the attempt was made for.
 * A proven revocation still retires the matching route even when sibling membership changed.
 */
export async function commitReissuedRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialMcpSentState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState,
  attempt: RouteGrantReissueAttempt
): Promise<RouteGrantReissueCommit> {
  const currentRoute = await readRoute(db, route.sessionId);
  if (attempt.kind === 'revoked') {
    if (!isSameRevocationRoute(route, currentRoute)) return { kind: 'stale' };
    await owners.routes.retire(route.sessionId);
    return { kind: 'released' };
  }
  if (attempt.kind !== 'issued') {
    if (!isSameRenewalRoute(route, currentRoute)) return { kind: 'stale' };
    return { kind: attempt.kind };
  }
  if (!isSameRenewalRoute(route, currentRoute)) return { kind: 'stale' };
  const allocation = await owners.allocation.read();
  if (
    allocation.kind !== 'connected' ||
    allocation.allocationId !== state.allocationId ||
    allocation.connectionId !== state.connectionId
  ) {
    return { kind: 'inactive' };
  }
  const repositories = owners.workspaceScm.chatRepositories(allocation);
  if (repositories.kind === 'unavailable') return { kind: 'unavailable' };
  const socket = owners.wrapper.bound(allocation);
  if (socket === null) return { kind: 'inactive' };
  const next: RouteRecord = {
    ...currentRoute,
    grant: attempt.grant,
    spec: withCurrentWorktreeRecovery(attempt.spec, currentRoute.spec),
  };
  publishRouteGrant(db, next);
  // Git/alias material is independent of the runtime-proxy handle, so a
  // re-issue still sends the frame even when the handle string did not change.
  // The canonical handoff runs separately in `runDeliver` maintenance.
  const payload = controlPlaneSessionCredentialsPayloadSchema.parse({
    ...sessionCredentialsPayloadFromGrant(
      wrapperGrant(owners, allocation, attempt.grant),
      route.sessionId,
      gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners))
    ),
    ...(attempt.cloudAgentMcp ? { cloudAgentMcp: attempt.cloudAgentMcp } : {}),
  });
  if (owners.wrapper.send(socket, { type: 'session.credentials', ...payload })) {
    recordCloudAgentMcpSent(cred, next, attempt.cloudAgentMcp);
    await markRouteCredentialsSent(storage, route.sessionId, attempt.grant);
  }
  return { kind: 'issued', route: next };
}

async function applyRouteRenewalOutcome(
  platform: Platform,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  scopeId: string,
  expiresAt: number,
  outcome: RouteGrantReissueCommit,
  state: AllocationState
): Promise<RouteRenewal> {
  if (outcome.kind === 'stale') {
    return { kind: 'ready', route: (await readRoute(db, route.sessionId)) ?? route };
  }
  if (outcome.kind === 'released') return { kind: 'released' };
  if (outcome.kind === 'unavailable') {
    // Only a preparation or a new wrapper connection issues another workspace grant, so no retry
    // can help.
    cred.renewalRetries.delete(scopeId);
    await onRouteFailed(
      owners.routes.context(state),
      route.sessionId,
      'repository_access_failed',
      undefined,
      true
    );
    return { kind: 'failed' };
  }
  if (outcome.kind === 'issued') {
    cred.renewalRetries.delete(scopeId);
    return { kind: 'ready', route: outcome.route };
  }
  if (Date.now() >= expiresAt) {
    cred.renewalRetries.delete(scopeId);
    await failUnrenewableRoute(owners, route.sessionId, state);
    return { kind: 'failed' };
  }
  cred.renewalRetries.set(scopeId, Date.now() + platform.timers().credentialGrantRenewalRetryMs);
  return { kind: 'ready', route: (await readRoute(db, route.sessionId)) ?? route };
}

/**
 * Re-issues a ready route's grant once it is inside the re-issue window. Both
 * `deliver` and the alarm use this, so a long execution without new messages
 * renews its grant before the lease ends. A failed re-issue keeps the route
 * while its current grant is valid and lets the alarm retry later; once that
 * grant has expired there is no usable grant left, so the route fails now
 * with the real reason. A proven revocation retires the route here, so the
 * caller stops instead of delivering on the grant the route already holds.
 */
async function renewRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<RouteRenewal> {
  if (route.grant === null || !grantNeedsReissue(platform, route.grant)) {
    return { kind: 'ready', route };
  }
  const { scopeId, expiresAt } = route.grant;
  const outcome = await reissueRouteGrant(platform, storage, db, cred, owners, route, state);
  return applyRouteRenewalOutcome(
    platform,
    db,
    cred,
    owners,
    route,
    scopeId,
    expiresAt,
    outcome,
    state
  );
}

async function failUnrenewableRoute(
  owners: CredentialOwners,
  sessionId: string,
  state: AllocationState
): Promise<void> {
  await onRouteFailed(
    owners.routes.context(state),
    sessionId,
    'workspace_setup_failed',
    undefined,
    true
  );
}

/**
 * The alarm half of credential renewal. Call it off the serial queue: admission and per-scope
 * issuance run externally, distinct scopes renew concurrently, and each outcome commits through a
 * short serialized pass guarded by the allocation, connection, attempt and stored grant snapshot.
 * A shared worktree scope is attempted once for all of its members: a success renews the shared
 * grant, a failure sets the scope's retry, and a failure at expiry fails the other members without
 * another external attempt.
 */
async function renewDueRouteGrants(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState
): Promise<void> {
  const routes = await listRoutes(db);
  const retries = cred.renewalRetries;
  pruneCredentialRenewalRetries(retries, routes);
  const threshold = platform.timers().credentialGrantReissueBelowMs;
  const dueByScope = new Map<string, RouteRecord[]>();
  for (const listed of routes) {
    const dueAt = credentialRenewalDueAt(listed, threshold, retries);
    if (dueAt === null || dueAt > Date.now()) continue;
    const route = await readRoute(db, listed.sessionId);
    if (route?.state !== 'ready' || route.grant === null) continue;
    const members = dueByScope.get(route.grant.scopeId);
    if (members === undefined) dueByScope.set(route.grant.scopeId, [route]);
    else members.push(route);
  }
  if (dueByScope.size === 0) return;
  const admission = requiresSandboxV1(db)
    ? await workspaceComputeAdmission(platform, db, owners, state.allocationId)
    : undefined;
  const entries = [...dueByScope.entries()];
  const outcomes = await Promise.allSettled(
    entries.map(([scopeId, members]) =>
      renewDueScope(
        platform,
        storage,
        db,
        cred,
        owners,
        state,
        threshold,
        scopeId,
        members,
        admission
      )
    )
  );
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status !== 'rejected') continue;
    const entry = entries[index];
    if (entry === undefined) continue;
    const [scopeId, members] = entry;
    // Keep the healthy scopes' commits intact, log the failed scope, and
    // retry it later instead of backing off the whole alarm obligation.
    cred.renewalRetries.set(scopeId, Date.now() + platform.timers().credentialGrantRenewalRetryMs);
    logger
      .withFields({
        sandboxId: platform.sandboxId,
        scopeId,
        ...errorLogFields(outcome.reason),
      })
      .error('Route grant renewal failed for scope');
    // A retry time cannot defer an already-expired grant: its due time stays
    // clamped to the past expiry, so re-arming would retry the failing scope in
    // a tight loop. Fail those members now, as an unrenewable grant does.
    for (const listed of members) {
      if (listed.grant === null || Date.now() < listed.grant.expiresAt) continue;
      await platform.enqueue(async () => {
        const current = await readRoute(db, listed.sessionId);
        if (!isSameRenewalRoute(listed, current)) return;
        await failUnrenewableRoute(owners, listed.sessionId, state);
      });
    }
  }
}

async function renewDueScope(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState,
  threshold: number,
  scopeId: string,
  listedMembers: readonly RouteRecord[],
  admission: Awaited<ReturnType<typeof workspaceComputeAdmission>> | undefined
): Promise<void> {
  const retries = cred.renewalRetries;
  let failedScope = false;
  for (const listed of listedMembers) {
    // Re-read each member so a shared scope's first success or retry is seen by its siblings.
    const route = await readRoute(db, listed.sessionId);
    if (route?.state !== 'ready' || route.grant === null) continue;
    if (route.grant.scopeId !== scopeId) continue;
    const dueAt = credentialRenewalDueAt(route, threshold, retries);
    if (dueAt === null || dueAt > Date.now()) continue;
    const { expiresAt } = route.grant;
    if (admission !== undefined && !admission.ok) {
      await platform.enqueue(async () => {
        const current = await readRoute(db, route.sessionId);
        if (!isSameRenewalRoute(route, current)) return;
        if (admission.retryable && Date.now() < expiresAt) {
          retries.set(scopeId, Date.now() + platform.timers().credentialGrantRenewalRetryMs);
        } else {
          await failUnrenewableRoute(owners, route.sessionId, state);
        }
      });
      continue;
    }
    if (failedScope && Date.now() >= expiresAt) {
      await platform.enqueue(async () => {
        const current = await readRoute(db, route.sessionId);
        if (!isSameRenewalRoute(route, current)) return;
        await failUnrenewableRoute(owners, route.sessionId, state);
      });
      continue;
    }
    const attempt = await attemptRouteGrantReissue(
      platform,
      storage,
      db,
      cred,
      owners,
      route,
      state
    );
    const renewal = await platform.enqueue(async () => {
      const outcome = await commitReissuedRouteGrant(
        platform,
        storage,
        db,
        cred,
        owners,
        route,
        state,
        attempt
      );
      return applyRouteRenewalOutcome(
        platform,
        db,
        cred,
        owners,
        route,
        scopeId,
        expiresAt,
        outcome,
        state
      );
    });
    // Only a scope whose shared grant could not be renewed fails its other
    // expired members without another attempt. A released member says
    // nothing about its siblings' membership, so it never does.
    if (renewal.kind === 'failed') failedScope = true;
  }
}

/**
 * Re-issues a warm route's grant on the serial queue. Any non-`issued` outcome means the
 * caller must not send `session.credentials`; `renewRouteGrant` keeps the
 * route while the previous grant is still due and fails it once that grant
 * has expired, so the Session DO starts a fresh attempt instead of waiting
 * for the backstop. A proven revocation retires the route instead, and reports
 * `released`.
 */
async function reissueRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<RouteGrantReissueCommit> {
  const attempt = await attemptRouteGrantReissue(platform, storage, db, cred, owners, route, state);
  return commitReissuedRouteGrant(platform, storage, db, cred, owners, route, state, attempt);
}

/**
 * Keeps a worktree scope's shared canonical handle healthy and every member
 * row converged on it. Convergence does not mint: when rows disagree it
 * rewrites them all to the current canonical and fans out, so a claim that
 * replaced the canonical on one row cannot strand another member. A canonical
 * within the threshold is handed off to an active member whose live delegation
 * outlives it; a canonical that has already ended is recovered through any
 * member whose delegation is still live. A failed mint, a full accepted set,
 * or no live member leaves the grant unchanged, and the caller fails only on
 * verified expiry. Never evicts an unexpired handle.
 *
 * The delegation reads, the mint and the policy update run on the serial
 * queue. Their count is bounded by the scope member cap, each read is bounded
 * by the grant-issue timeout, and no read or mint starts until the canonical is
 * within the threshold or has ended.
 */
async function maintainAdoptedScopeHandle(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  grant: SessionCredentialGrant,
  state: AllocationState,
  forceRotation = false,
  view?: AcceptedHandleView
): Promise<{ grant: SessionCredentialGrant; adopted: boolean }> {
  const proxy = grant.kilo.runtimeProxy;
  if (proxy === undefined || proxy.members.length === 0) return { grant, adopted: false };
  const fence = runtimeProxyFenceFor(platform, owners, state);
  if (fence === null) return { grant, adopted: false };
  const handles = view ?? (await loadAcceptedHandles(storage));
  if (!(await isAdoptedScopeAtFence(storage, db, grant, fence, handles))) {
    return { grant, adopted: false };
  }
  const now = Date.now();
  const scopeKey = scopeGrantId(grant);
  const canonical = await selectCanonicalForScope(platform, storage, grant, fence, null, handles);
  const entries = handles.listForScope(scopeKey, fence, now);

  if (canonical !== null && proxy.members.some(member => member.handle !== canonical.handle)) {
    // Only converge onto a canonical a current member can still serve; a
    // canonical whose issuer left the scope is left to the members that hold
    // it, as admission already decided for the requestor that could not.
    const converged = canonical.usable ? setAllMemberHandles(grant, canonical.handle) : grant;
    if (converged !== grant) {
      storage.transactionSync(() => {
        writeScopeGrant(db, converged);
        setCanonicalHandleSync(storage.kv, scopeKey, {
          handle: canonical.handle,
          handleDigest: canonical.handleDigest,
          exp: canonical.exp,
          fence,
        });
      });
      await fanoutCanonicalCredentials(platform, storage, db, owners, converged, state);
      logScopeHandleMaintenance(grant.scopeId, 'converged');
      return { grant: converged, adopted: true };
    }
  }

  const nearExpiry =
    canonical !== null && canonical.exp - now < platform.timers().credentialGrantReissueBelowMs;
  if (canonical !== null && !nearExpiry && !forceRotation) return { grant, adopted: true };

  const ownerId = await owners.sessions.owner();
  if (ownerId === null) return { grant, adopted: true };
  const canonicalIssuerSessionId = canonical?.issuerSessionId ?? null;
  const routes = await listRoutes(db);
  const members: HandoffMemberState[] = await Promise.all(
    proxy.members.map(async member => {
      const route = routes.find(candidate => candidate.sessionId === member.sessionId);
      const active = isActiveScopeMember(member, route, grant);
      let delegationExpiresAt: number | null = null;
      if (active) {
        const peer = owners.sessions.peer(ownerId, member.sessionId);
        if (peer !== null) {
          try {
            delegationExpiresAt = await withTimeout(
              peer.getRuntimeProxyDelegationExpiresAt({
                sandboxId: platform.sandboxId,
                directory: grant.directory,
                kiloSessionId: member.kiloSessionId,
              }),
              scopeBackingTokenMs(platform),
              'Delegation expiry read timed out'
            );
          } catch {
            delegationExpiresAt = null;
          }
        }
      }
      return { ...member, delegationExpiresAt, active };
    })
  );
  const candidate = selectHandoffCandidate({
    canonicalExp: canonical === null ? now : canonical.exp,
    members,
  });
  if (candidate === null) {
    logScopeHandleMaintenance(
      grant.scopeId,
      canonical === null ? 'no_live_member' : 'no_extending_member'
    );
    return { grant, adopted: true };
  }
  // A same-issuer mint returns the same handle/exp, so never claim an
  // extension that did not happen. Recovery has no issuer to compare against.
  if (
    !forceRotation &&
    canonicalIssuerSessionId !== null &&
    candidate.sessionId === canonicalIssuerSessionId
  ) {
    logScopeHandleMaintenance(grant.scopeId, 'not_needed');
    return { grant, adopted: true };
  }
  const peer = owners.sessions.peer(ownerId, candidate.sessionId);
  if (peer === null) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const candidateAttempt = routes.find(route => route.sessionId === candidate.sessionId)?.attemptId;
  if (candidateAttempt === undefined) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const minted = await cred.mints.direct(peer, fence, candidateAttempt);
  if (minted !== null && 'type' in minted) {
    logScopeHandleMaintenance(grant.scopeId, 'runtime_authorization_denied');
    return { grant, adopted: true };
  }
  if (minted === null || minted.exp <= now || minted.issuerSessionId !== candidate.sessionId) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  if (canonical !== null && minted.exp <= canonical.exp && !forceRotation) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const mintedClaims = await verifyRouteRuntimeProxyHandle(platform, minted.handle);
  if (mintedClaims !== null && !runtimeProxyClaimsMatchFence(mintedClaims, fence)) {
    return { grant, adopted: true };
  }
  if (mintedClaims === null || mintedClaims.userId !== ownerId) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }

  const updated = setAllMemberHandles(grant, minted.handle);
  const candidateDigest = await digestRuntimeProxyHandle(minted.handle);
  const alreadyAccepted = entries.some(entry =>
    constantTimeEqual(entry.handleDigest, candidateDigest)
  );
  // A same-fence mint through a member that already holds the handle returns
  // the same string, so the rows do not change; the handle must still be
  // accepted or the scope keeps looking adopted without a servable entry.
  if (updated === grant && alreadyAccepted) return { grant, adopted: true };
  const exactConnection = 'fence' in mintedClaims;
  const liveCount = exactConnection
    ? entries.filter(entry => entry.fence.connectionId === fence.connectionId).length
    : entries.length;
  if (!alreadyAccepted && liveCount >= ACCEPTED_HANDLES_MAX) {
    logScopeHandleMaintenance(grant.scopeId, 'set_full');
    return { grant, adopted: true };
  }
  const entry = {
    handleDigest: candidateDigest,
    handle: minted.handle,
    issuerSessionId: minted.issuerSessionId,
    scopeId: grant.scopeId,
    exp: minted.exp,
    fence,
  };
  let committed = true;
  storage.transactionSync(() => {
    const added = handles.addSync(storage.kv, scopeKey, entry, now, exactConnection);
    if (added !== 'added' && added !== 'present') {
      committed = false;
      return;
    }
    if (updated !== grant) writeScopeGrant(db, updated);
    setCanonicalHandleSync(storage.kv, scopeKey, {
      handle: minted.handle,
      handleDigest: candidateDigest,
      exp: minted.exp,
      fence,
    });
  });
  if (!committed) {
    logScopeHandleMaintenance(grant.scopeId, 'set_full');
    return { grant, adopted: true };
  }
  await fanoutCanonicalCredentials(platform, storage, db, owners, updated, state);
  logScopeHandleMaintenance(updated.scopeId, canonical === null ? 'expired_recovered' : 'rotated');
  return { grant: updated, adopted: true };
}

function logScopeHandleMaintenance(
  scopeId: string,
  outcome:
    | 'converged'
    | 'not_needed'
    | 'no_extending_member'
    | 'no_live_member'
    | 'set_full'
    | 'mint_failed'
    | 'runtime_authorization_denied'
    | 'rotated'
    | 'expired_recovered'
): void {
  logger.withFields({ scopeId, outcome }).info('Control-plane scope handle maintenance');
}

/**
 * Sends the current canonical credentials to every ready or preparing member
 * of the scope whose last-sent handle differs. A preparing member is sent but
 * not marked delivered: it may be running an older wrapper that drops the
 * frame, and `session.ready` reconciles that. Frames whose handle is not the
 * current canonical are never sent.
 */
async function fanoutCanonicalCredentials(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: CredentialOwners,
  grant: SessionCredentialGrant,
  state: AllocationState
): Promise<void> {
  if (grant.kilo.runtimeProxy === undefined) return;
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  const gitSigning = gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners));
  const scopeKey = scopeGrantId(grant);
  for (const route of await listRoutes(db)) {
    if (route.state !== 'ready' && route.state !== 'preparing') continue;
    if (route.grant === null || scopeGrantId(route.grant) !== scopeKey) continue;
    const handle = memberHandleForSession(grant, route.sessionId);
    if (handle === null) continue;
    const digest = await digestRuntimeProxyHandle(handle);
    const lastSent = await readLastSentHandleDigest(storage, route.sessionId);
    if (lastSent !== null && constantTimeEqual(lastSent, digest)) continue;
    const sent = owners.wrapper.send(socket, {
      type: 'session.credentials',
      ...sessionCredentialsPayloadFromGrant(grant, route.sessionId, gitSigning),
    });
    if (sent && route.state === 'ready') {
      await markLastSentHandle(storage, route.sessionId, digest);
    }
  }
}

/** Records the handle a `session.prepare`/`session.credentials` frame carried. */
async function markRouteCredentialsSent(
  storage: DurableObjectStorage,
  sessionId: string,
  grant: SessionCredentialGrant
): Promise<void> {
  const handle = memberHandleForSession(grant, sessionId);
  if (handle === null) return;
  await markLastSentHandle(storage, sessionId, await digestRuntimeProxyHandle(handle));
}

/**
 * Reconciliation for an adopted route: send the current canonical when the
 * route's last-sent marker no longer matches its row. It covers a preparing
 * route that missed a fanout (an older wrapper drops credentials frames before
 * it is prepared) and a ready route whose socket was down when a fanout was
 * attempted. A no-op when the strings already agree, so a normal prepare sends
 * nothing extra.
 */
async function ensureRouteCredentialsCurrent(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  sessionId: string,
  state: AllocationState,
  view?: AcceptedHandleView
): Promise<void> {
  const route = await readRoute(db, sessionId);
  let grant = route?.grant ?? null;
  if (route === null || grant === null) return;
  const fence = runtimeProxyFenceFor(platform, owners, state);
  const handles = view ?? (await loadAcceptedHandles(storage));
  if (!(await isAdoptedScopeAtFence(storage, db, grant, fence, handles))) return;
  if (
    resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts' &&
    fence !== null
  ) {
    const entries = handles.listForScope(scopeGrantId(grant), fence);
    if (!entries.some(entry => entry.fence.connectionId === fence.connectionId)) {
      const maintained = await maintainAdoptedScopeHandle(
        platform,
        storage,
        db,
        cred,
        owners,
        grant,
        state,
        true,
        handles
      );
      if (maintained.grant === grant) return;
      grant = maintained.grant;
    }
  }
  const handle = memberHandleForSession(grant, sessionId);
  if (handle === null) return;
  const digest = await digestRuntimeProxyHandle(handle);
  const lastSent = await readLastSentHandleDigest(storage, sessionId);
  if (lastSent !== null && constantTimeEqual(lastSent, digest)) return;
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  if (
    owners.wrapper.send(socket, {
      type: 'session.credentials',
      ...sessionCredentialsPayloadFromGrant(
        grant,
        sessionId,
        gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners))
      ),
    })
  ) {
    await markLastSentHandle(storage, sessionId, digest);
  }
}

/** Whether this route's runtime-proxy handle is past its usable lifetime. */
export async function routeRuntimeProxyExpired(
  platform: Platform,
  grant: SessionCredentialGrant,
  sessionId: string,
  factory: boolean
): Promise<boolean> {
  const handle = memberHandleForSession(grant, sessionId);
  if (factory) {
    const deadline = handle === null ? null : persistedHandleDeadline(handle);
    return deadline === null || deadline <= Date.now();
  }
  if (handle === null) return false;
  const issuer = resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER);
  // A handle the issuer policy refuses cannot be served, so it counts as expired.
  if (runtimeHandleVerificationMethod(issuer, handle) === null) return true;
  const expiresAt = await verifyRuntimeCredentialProxyHandleExpiresAtForIssuer(
    platform.env(),
    handle,
    issuer,
    secretsContext(platform)
  );
  return expiresAt !== null && expiresAt <= Date.now();
}

/**
 * The one owner of "is this scope adopted?": a worktree proxy scope with at
 * least one accepted entry under `fence`, including an expired-but-still-stored
 * entry (the adoption marker). Existing allocations retain per-session handles,
 * even when a newer wrapper reconnects or their last scope member leaves.
 */
async function isAdoptedScopeAtFence(
  storage: DurableObjectStorage,
  db: RouteDatabase,
  grant: SessionCredentialGrant,
  fence: ControlRuntimeCredentialProxyFence | null,
  view?: AcceptedHandleView
): Promise<boolean> {
  if (
    fence === null ||
    readRuntimeContract(storage.kv, fence.allocationId) !== 'worktree' ||
    readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined
  )
    return false;
  const handles = view ?? (await loadAcceptedHandles(storage));
  const marker = handles.hasForScope(scopeGrantId(grant), fence);
  return isAdoptableWorktreeScope({ grant, acceptedMarker: marker });
}

/** The managed outbound container id for the current provider/allocation. */
function outboundContainerIdFor(platform: Platform, owners: CredentialOwners): string | null {
  // The container is the containment boundary. When containment is off there
  // is no proxy container to name, and the environment may not even bind the
  // containment namespaces (the e2e Worker strips them).
  if (!credentialContainmentEnabled(owners)) return null;
  const provider = owners.provider.kind();
  const { retired, credentialTransport } = PROVIDER_DESCRIPTORS[provider];
  if (retired) return null;
  if (credentialTransport !== 'outbound-proxy') return platform.sandboxId;
  return (
    getManagedOutboundContainerId(provider, platform.env(), {
      logicalSandboxId: platform.sandboxId,
      physicalSandboxId: platform.sandboxId,
    }) ?? null
  );
}

/** Saved requirements remain authoritative until the old allocation stops. */
function credentialContainmentEnabled(owners: CredentialOwners): boolean {
  return hasAnyCredentialContainment(owners.provider.containment());
}

/** Whether the bound wrapper builds the personal commit-signing Git environment. */
function wrapperSupportsGitSigning(owners: CredentialOwners, socket: WebSocket): boolean {
  return owners.wrapper.attachment(socket)?.supportsGitSigning === true;
}

/**
 * The workspace's signing identity, or null. Every live route must hold a
 * grant whose managed roots agree on one personal identity: the runtime, HOME
 * and Git configuration are shared, so a partial or mixed workspace signs
 * nothing. The endpoint is the same value the shim posts to: the Worker facade
 * for a provider that stamps its origin, or the stack proxy for an EC2 sandbox
 * whose proxy is new enough to answer a signing request.
 */
async function workspaceGitSigning(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners
): Promise<ControlPlaneGitSigning | null> {
  const signUrl =
    owners.provider.kind() === 'aws-ec2'
      ? await owners.egress.awsGitSignUrl()
      : gitCommitSigningFacadeUrl(platform.env().WORKER_URL);
  if (signUrl === null) return null;
  const grants = (await listRoutes(db))
    .filter(route => route.state !== 'failed' && route.grant !== null)
    .map(route => route.grant as SessionCredentialGrant);
  const signing = unanimousWorkspaceGitSigning(grants);
  return signing === null ? null : { publicKey: signing.publicKey, email: signing.email, signUrl };
}

/**
 * The signing projection for one frame: only a wrapper that advertised the
 * capability receives it, so an older strict-schema wrapper never sees a
 * field it would reject.
 */
function gitSigningFor(
  owners: CredentialOwners,
  socket: WebSocket,
  signing: ControlPlaneGitSigning | null
): ControlPlaneGitSigning | undefined {
  return signing !== null && wrapperSupportsGitSigning(owners, socket) ? signing : undefined;
}

/** One sanitized failure line: stage, error class and secret count only. */
function logPrepareFrameMaterializationFailure(
  platform: Platform,
  route: RouteRecord,
  error: unknown
): void {
  const encrypted = route.credentialSource?.encryptedSecrets;
  logger
    .withFields({
      sandboxId: platform.sandboxId,
      sessionId: route.sessionId,
      attemptId: route.attemptId,
      stage: materializationStage(error),
      secretCount: encrypted === undefined ? 0 : Object.keys(encrypted).length,
      errorClass:
        error instanceof PrepareFrameMaterializationError
          ? (error.sourceErrorName ?? error.name)
          : errorClassName(error),
    })
    .warn('session.prepare frame materialization failed');
}

function prepareCredentials(
  grant: SessionCredentialGrant,
  sessionId: string,
  signing: ControlPlaneGitSigning | undefined
): ControlPlaneSessionCredentialsPayload {
  return controlPlaneSessionCredentialsPayloadSchema.parse(
    sessionCredentialsPayloadFromGrant(grant, sessionId, signing)
  );
}

/**
 * Runtime credential proxy: mint the handle through the Session DO (bounded by
 * the grant bound, fence passed in), bind it, then send
 * `session.prepare`. Runs off the serial queue; a mint or bind failure fails
 * the fenced attempt. An adopted worktree scope routes through the canonical-handle path instead.
 */
async function sendSessionPrepareWithRuntimeProxy(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  sessionId: string,
  attemptId: string
): Promise<void> {
  try {
    const route = await readRoute(db, sessionId);
    if (!isCurrentPreparingAttempt(route, attemptId)) return;
    if (route.grant === null || route.grant.kilo.runtimeProxy === undefined) return;
    // One owner per sandbox, stored on first prepare/registration;
    // the Session DO name is `ownerId:sessionId`.
    const ownerId = await owners.sessions.owner();
    const peer = ownerId === null ? null : owners.sessions.peer(ownerId, sessionId);
    const fence = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());

    if (fence !== null && (await isAdoptedScopeAtFence(storage, db, route.grant, fence))) {
      const outcome = await sendSessionPrepareWithAdoptedScope(
        platform,
        storage,
        db,
        cred,
        owners,
        {
          route,
          sessionId,
          attemptId,
          ownerId,
          peer,
          fence,
        }
      );
      if (outcome === 'done') return;
    }

    await sendSessionPrepareWithPerSessionHandle(platform, storage, db, cred, owners, {
      route,
      sessionId,
      attemptId,
      ownerId,
      peer,
      fence,
    });
  } catch (error) {
    // A throw here (read/parse/bind) must still fail the fenced attempt; the
    // failure path is itself guarded so it cannot escape this off-queue task.
    logger
      .withFields({ sandboxId: platform.sandboxId, sessionId, attemptId, ...errorLogFields(error) })
      .warn('session.prepare dispatch failed');
    try {
      await owners.routes.failAttempt(sessionId, attemptId);
    } catch {
      // Best effort only.
    }
  }
}

/** When the ready runtime's credential refresh is due to run again; later while one is in flight. */
function readyRuntimeRetryAt(
  platform: Platform,
  cred: CredentialState,
  state: AllocationState
): number | null {
  const readyRetry =
    resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts' &&
    state.kind === 'connected'
      ? cred.readyRetry.read()
      : undefined;
  return readyRetry !== undefined && readyRetry.connectionId === state.connectionId
    ? cred.readyRetry.running(readyRetry.connectionId)
      ? Math.max(readyRetry.at, Date.now() + READY_RUNTIME_RETRY_MS)
      : readyRetry.at
    : null;
}

function launchReadyRuntimeRefresh(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState
): void {
  if (
    resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) !== 'uts' ||
    state.kind !== 'connected'
  )
    return;
  const pending = cred.readyRetry.read();
  if (
    pending === undefined ||
    pending.connectionId !== state.connectionId ||
    pending.at > Date.now() ||
    cred.readyRetry.running(pending.connectionId)
  )
    return;
  cred.readyRetry.start(pending.connectionId);
  platform.waitUntil(
    (async () => {
      let routes = pending.routes ?? [];
      try {
        routes = await refreshReadyRuntimeHandles(
          platform,
          storage,
          db,
          cred,
          owners,
          state,
          pending.routes
        );
      } finally {
        await platform.enqueue(async () => {
          cred.readyRetry.finish(pending.connectionId);
          const current = await owners.allocation.read();
          if (current.connectionId !== pending.connectionId) return;
          cred.readyRetry.retain(pending.connectionId, routes);
          await platform.reschedule(current);
        });
      }
    })().catch(() => undefined)
  );
}

async function refreshReadyRuntimeHandles(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState,
  retry?: ReadyRuntimeRetryRoute[]
): Promise<ReadyRuntimeRetryRoute[]> {
  const fence = runtimeProxyFenceFor(platform, owners, state);
  if (fence === null) return [];
  const ownerId = await owners.sessions.owner();
  if (ownerId === null) return [];
  const factory = readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined;
  const nextRetry: ReadyRuntimeRetryRoute[] = [];
  const deadlines = retry && new Map(retry.map(route => [route.sessionId, route.deadline]));
  for (const route of await listRoutes(db)) {
    const grant = route.grant;
    if (route.state !== 'ready' || grant?.kilo.runtimeProxy === undefined) continue;
    if (deadlines && !deadlines.has(route.sessionId)) continue;
    const shared = await platform.enqueue(async () => {
      const current = await owners.allocation.read();
      if (current.kind !== 'connected' || current.connectionId !== fence.connectionId) return true;
      const handles = await loadAcceptedHandles(storage);
      if (!(await isAdoptedScopeAtFence(storage, db, grant, fence, handles))) return false;
      await ensureRouteCredentialsCurrent(
        platform,
        storage,
        db,
        cred,
        owners,
        route.sessionId,
        current,
        handles
      ).catch(() => undefined);
      return true;
    });
    if (shared) continue;
    const oldHandle = memberHandleForSession(grant, route.sessionId);
    if (oldHandle === null) continue;
    const originalDeadline = deadlines?.get(route.sessionId) ?? persistedHandleDeadline(oldHandle);
    if (originalDeadline === null || originalDeadline <= Date.now()) {
      if (factory) {
        await platform.enqueue(async () => {
          const current = await owners.allocation.read();
          if (current.kind !== 'connected' || current.connectionId !== fence.connectionId) return;
          const latest = await readRoute(db, route.sessionId);
          if (
            latest?.state === 'ready' &&
            latest.attemptId === route.attemptId &&
            latest.grant !== null &&
            (await routeRuntimeProxyExpired(platform, latest.grant, route.sessionId, factory))
          ) {
            await failUnrenewableRoute(owners, route.sessionId, current);
          }
        });
      }
      continue;
    }
    const retryRoute = { sessionId: route.sessionId, deadline: originalDeadline };
    const peer = owners.sessions.peer(ownerId, route.sessionId);
    const handle =
      peer === null
        ? null
        : await mintRuntimeProxyGrant(platform, cred, owners, peer, fence, route.attemptId);
    if (handle === null || (typeof handle !== 'string' && handle.type === 'unavailable')) {
      nextRetry.push(retryRoute);
      continue;
    }
    if (typeof handle !== 'string') continue;
    const deadline = persistedHandleDeadline(handle);
    if (deadline === null || deadline > originalDeadline || deadline <= Date.now()) continue;
    try {
      await cred.bind({
        ownerId,
        sessionId: route.sessionId,
        directory: route.spec.directory,
        kiloSessionId: route.spec.kiloSessionId,
        handle,
      });
    } catch {
      nextRetry.push(retryRoute);
      continue;
    }
    const sent = await platform.enqueue(async () => {
      const current = await owners.allocation.read();
      if (current.kind !== 'connected' || current.connectionId !== fence.connectionId) return true;
      const latest = await readRoute(db, route.sessionId);
      if (
        latest?.state !== 'ready' ||
        latest.grant === null ||
        memberHandleForSession(latest.grant, route.sessionId) !== handle ||
        deadline <= Date.now()
      )
        return true;
      const socket = owners.wrapper.bound(current);
      if (socket === null) return false;
      const gitSigning = gitSigningFor(
        owners,
        socket,
        await workspaceGitSigning(platform, db, owners)
      );
      return owners.wrapper.send(socket, {
        type: 'session.credentials',
        ...sessionCredentialsPayloadFromGrant(latest.grant, route.sessionId, gitSigning),
      });
    });
    if (!sent) nextRetry.push(retryRoute);
  }
  return nextRetry;
}

/**
 * The per-session path: mint through the requesting member, bind when the
 * stored handle is stale, then send. Used for legacy grants, non-worktree
 * scopes, migration scopes, and an adopted scope the claim re-check rejects.
 */
async function sendSessionPrepareWithPerSessionHandle(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  input: {
    route: RouteRecord;
    sessionId: string;
    attemptId: string;
    ownerId: string | null;
    peer: ControlPlaneSessionPeer | null;
    fence: ControlRuntimeCredentialProxyFence | null;
  }
): Promise<void> {
  const { sessionId, attemptId, ownerId, peer, fence } = input;
  let route = input.route;
  const member = route.grant?.kilo.runtimeProxy?.members.find(
    candidate => candidate.sessionId === sessionId
  );
  // The fence the handle in the frame belongs to; null when we send an
  // already-bound member without a fresh mint.
  let mintedFence: ControlRuntimeCredentialProxyFence | null = null;

  if (fence === null || ownerId === null || peer === null) {
    // No allocation to mint against (or no Session peer): an existing member
    // is the only handle we have; without one the preparation cannot proceed.
    if (member === undefined) {
      await owners.routes.failAttempt(sessionId, attemptId);
      return;
    }
  } else {
    // Fence-keyed and idempotent: the same allocation/wrapper returns the same
    // persisted grant, a restart or reallocation returns a new one.
    const handle = await mintRuntimeProxyGrant(platform, cred, owners, peer, fence, attemptId);
    // A wrapper restart or reallocation supersedes this mint, even if it failed.
    const afterMint = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
    if (afterMint === null || !sameRuntimeProxyControlBinding(fence, afterMint)) return;
    if (typeof handle !== 'string') {
      if (
        handle?.type === 'unavailable' ||
        (handle === null && readWorkspaceSpec(db)?.spec.factoryGrantId !== undefined)
      ) {
        await owners.routes.failAttempt(
          sessionId,
          attemptId,
          'factory_authorization_unavailable',
          'factory_authorization_unavailable'
        );
      } else {
        await owners.routes.failAttempt(
          sessionId,
          attemptId,
          handle === null ? undefined : 'runtime_authorization_denied'
        );
      }
      return;
    }
    // A member minted under the current fence is already bound; a member from
    // a superseded fence (wrapper restart or reallocation while the route is
    // still preparing) must be replaced, or the wrapper receives a stale
    // handle the proxy cannot resolve.
    if (
      member === undefined ||
      runtimeProxyHandleGrantId(member.handle) !== runtimeProxyHandleGrantId(handle) ||
      (resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts' &&
        member.handle !== handle)
    ) {
      try {
        await cred.bind({
          ownerId,
          sessionId,
          kiloSessionId: route.spec.kiloSessionId,
          directory: route.spec.directory,
          handle,
        });
      } catch {
        await owners.routes.failAttempt(sessionId, attemptId);
        return;
      }
      // A restart during the bind supersedes this task too: do not send.
      const afterBind = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
      if (afterBind === null || !sameRuntimeProxyControlBinding(fence, afterBind)) return;
      const refreshed = await readRoute(db, sessionId);
      if (!isCurrentPreparingAttempt(refreshed, attemptId)) return;
      if (refreshed.grant === null || refreshed.grant.kilo.runtimeProxy === undefined) return;
      route = refreshed;
    }
    mintedFence = fence;
  }

  await sendPreparedRouteFrame(
    platform,
    storage,
    db,
    cred,
    owners,
    sessionId,
    attemptId,
    mintedFence
  );
}

/**
 * Canonical adoption: one accepted handle per worktree scope. The first
 * prepare mints through its requesting member (single-flight so concurrent
 * preparers share one mint); a joiner copies the canonical string; a candidate
 * only replaces a canonical when it can be served and expires later. The mint
 * stays off the serial queue; claim/adopt runs on it. Returns `per-session`
 * when the scope must fall back to the legacy path.
 */
async function sendSessionPrepareWithAdoptedScope(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  input: {
    route: RouteRecord;
    sessionId: string;
    attemptId: string;
    ownerId: string | null;
    peer: ControlPlaneSessionPeer | null;
    fence: ControlRuntimeCredentialProxyFence | null;
  }
): Promise<'done' | 'per-session'> {
  const { route, sessionId, attemptId, ownerId, peer, fence } = input;
  const grant = route.grant;
  if (grant === null || grant.kilo.runtimeProxy === undefined) return 'done';
  if (fence === null || ownerId === null || peer === null) return 'per-session';
  const now = Date.now();
  const threshold = platform.timers().credentialGrantReissueBelowMs;
  const canonical = await selectCanonicalForScope(platform, storage, grant, fence, sessionId);
  const needsMint = canonical === null || !canonical.usable || canonical.exp - now < threshold;
  const mintKey = canonicalMintKey(scopeGrantId(grant), fence);
  let candidate: CanonicalHandleMint | null = null;
  let mintDenied = false;
  if (needsMint) {
    const shared = await cred.mints.shared(mintKey, peer, fence, attemptId);
    if (shared !== null && 'handle' in shared) {
      candidate = shared;
    } else if (shared !== null) {
      mintDenied = true;
    } else {
      const own = await cred.mints.direct(peer, fence, attemptId);
      if (own !== null && 'handle' in own) candidate = own;
      else if (own !== null) mintDenied = true;
    }
  }
  let claim = await claimAdoptedScopeHandle(platform, storage, db, owners, {
    sessionId,
    attemptId,
    ownerId,
    kiloSessionId: route.spec.kiloSessionId,
    candidate,
    mintFence: fence,
  });
  if (claim.kind === 'per-session') return 'per-session';
  let failureStage: 'runtime_authorization_denied' | undefined;
  if (claim.kind === 'remint') {
    if (mintDenied) {
      claim = { kind: 'fail' };
      failureStage = 'runtime_authorization_denied';
    } else {
      const own = await cred.mints.direct(peer, fence, attemptId);
      claim = await claimAdoptedScopeHandle(platform, storage, db, owners, {
        sessionId,
        attemptId,
        ownerId,
        kiloSessionId: route.spec.kiloSessionId,
        candidate: own !== null && 'handle' in own ? own : null,
        mintFence: fence,
      });
      if (claim.kind === 'per-session') return 'per-session';
      // A remint that still cannot mint leaves no handle to serve.
      if (claim.kind === 'remint') {
        claim = { kind: 'fail' };
        if (own !== null && 'type' in own) failureStage = 'runtime_authorization_denied';
      }
    }
  }
  if (claim.kind === 'stale') return 'done';
  if (claim.kind === 'fail') {
    await owners.routes.failAttempt(sessionId, attemptId, failureStage);
    return 'done';
  }
  await sendPreparedRouteFrame(platform, storage, db, cred, owners, sessionId, attemptId, fence);
  return 'done';
}

/**
 * Sends `session.prepare` for a preparing route, re-reading the route and the
 * allocation from one read so a restart between adoption and send cannot
 * deliver a stale handle.
 */
async function sendPreparedRouteFrame(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  sessionId: string,
  attemptId: string,
  expectedFence: ControlRuntimeCredentialProxyFence | null
): Promise<void> {
  const state = await owners.allocation.read();
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  if (snapshotRestorePending(db, state.allocationId)) return;
  const latest = await readRoute(db, sessionId);
  if (!isCurrentPreparingAttempt(latest, attemptId)) return;
  if (latest.grant === null || latest.grant.kilo.runtimeProxy === undefined) return;
  if (expectedFence !== null) {
    const sendFence = runtimeProxyFenceFor(platform, owners, state);
    if (sendFence === null || !sameRuntimeProxyControlBinding(expectedFence, sendFence)) return;
  }
  if (
    workspaceMcpBinding(latest) !== null &&
    resolveCloudAgentMcpUrl(platform.env().CLOUD_AGENT_MCP_URL_OVERRIDE) === null
  ) {
    // The frame schema would reject this URL on every attempt. Fail now with
    // a configuration reason; the log names the key but never its value.
    logger
      .withFields({
        sandboxId: platform.sandboxId,
        sessionId,
        attemptId,
        envKey: CLOUD_AGENT_MCP_URL_OVERRIDE_KEY,
      })
      .error(INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE);
    await owners.routes.failAttempt(
      sessionId,
      attemptId,
      'cloud_agent_mcp_url_invalid',
      'invalid_configuration'
    );
    return;
  }
  const cloudAgentMcp = await tryIssueCloudAgentMcpGrant(platform, cred, owners, latest);
  const keys = cloudAgentEnvelopeKeys(platform.env(), 'cloud-agent-env');
  let frame: MaterializedPrepareFrame;
  try {
    frame = await owners.routes.prepareFrame(latest, socket, keys);
  } catch (error) {
    logPrepareFrameMaterializationFailure(platform, latest, error);
    await owners.routes.failAttempt(sessionId, attemptId, materializationStage(error));
    return;
  }

  const workspaceOwned = requiresSandboxV1(db);
  const dispatch = async () => {
    const gitSigning = await workspaceGitSigning(platform, db, owners);
    const sendState = await owners.allocation.read();
    if (owners.wrapper.bound(sendState) !== socket) return null;
    const sendRoute = await readRoute(db, sessionId);
    if (!isCurrentPreparingAttempt(sendRoute, attemptId)) return null;
    if (sendRoute.grant === null || sendRoute.grant.kilo.runtimeProxy === undefined) return null;
    if (expectedFence !== null) {
      const sendFence = runtimeProxyFenceFor(platform, owners, sendState);
      if (sendFence === null || !sameRuntimeProxyControlBinding(expectedFence, sendFence))
        return null;
    }
    if (
      workspaceOwned &&
      (readWorkspaceSpec(db)?.desiredState !== 'ready' ||
        owners.stop.inFlight() ||
        sendRoute.attemptDeadlineAt <= Date.now())
    )
      return null;
    const credentials = controlPlaneSessionCredentialsPayloadSchema.parse({
      ...prepareCredentials(
        wrapperGrant(owners, sendState, sendRoute.grant),
        sessionId,
        gitSigningFor(owners, socket, gitSigning)
      ),
      ...(cloudAgentMcp ? { cloudAgentMcp } : {}),
    });
    if (!owners.wrapper.send(socket, { ...frame, credentials })) return null;
    recordCloudAgentMcpSent(cred, sendRoute, cloudAgentMcp);
    return sendRoute.grant;
  };
  const grant = await (workspaceOwned ? platform.enqueue(dispatch) : dispatch());
  if (grant !== null) await markRouteCredentialsSent(storage, sessionId, grant);
}

/**
 * Claims and commits the handle for one preparing route on the serial queue.
 * Every authorization and policy check runs before the accepted entry and the
 * requesting member's row commit together in one `transactionSync`, so a
 * failed check leaves no orphan. Returns `per-session` when the scope must
 * fall back, `remint` when a shared mint cannot bind for this requestor.
 */
function claimAdoptedScopeHandle(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: CredentialOwners,
  input: {
    sessionId: string;
    attemptId: string;
    ownerId: string;
    kiloSessionId: string;
    candidate: CanonicalHandleMint | null;
    mintFence: ControlRuntimeCredentialProxyFence;
  }
): Promise<ScopeHandleClaim> {
  return platform.enqueue(async () => {
    const route = await readRoute(db, input.sessionId);
    if (!isCurrentPreparingAttempt(route, input.attemptId)) return { kind: 'stale' };
    const grant = route.grant;
    if (grant === null || grant.kilo.runtimeProxy === undefined) return { kind: 'stale' };
    const allocation = await owners.allocation.read();
    const fence = runtimeProxyFenceFor(platform, owners, allocation);
    if (fence === null) return { kind: 'stale' };
    const scopeKey = scopeGrantId(grant);
    const now = Date.now();
    if (grant.expiresAt <= now) return { kind: 'fail' };

    const handles = await loadAcceptedHandles(storage);
    const entries = handles.listForScope(scopeKey, fence, now);
    const acceptedDigests = new Set(entries.map(entry => entry.handleDigest));
    const marker = handles.hasForScope(scopeKey, fence);
    if (
      readRuntimeContract(storage.kv, fence.allocationId) !== 'worktree' ||
      !isAdoptableWorktreeScope({ grant, acceptedMarker: marker })
    ) {
      return { kind: 'per-session' };
    }

    let candidate = input.candidate;
    const staleFence =
      candidate !== null &&
      (!sameRuntimeProxyControlBinding(input.mintFence, fence) ||
        (resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts' &&
          input.mintFence.connectionId !== fence.connectionId));
    if (staleFence) candidate = null;
    const canonical = await selectCanonicalForScope(
      platform,
      storage,
      grant,
      fence,
      input.sessionId,
      handles
    );
    const choice = decideCanonicalHandle({
      canonical: canonical === null ? null : { handle: canonical.handle, exp: canonical.exp },
      canonicalUsable: canonical?.usable ?? false,
      candidate,
      now,
      thresholdMs: platform.timers().credentialGrantReissueBelowMs,
    });

    let finalHandle: string | null = null;
    let adoptCandidate = false;
    let candidateDigest: string | null = null;
    if (choice.action === 'keep-canonical') {
      finalHandle = choice.handle;
    } else if (choice.action === 'adopt-candidate' && candidate !== null) {
      candidateDigest = await digestRuntimeProxyHandle(candidate.handle);
      const present = acceptedDigests.has(candidateDigest);
      const liveCount =
        resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts'
          ? entries.filter(entry => entry.fence.connectionId === fence.connectionId).length
          : entries.length;
      if (!present && liveCount >= ACCEPTED_HANDLES_MAX) {
        // The set is full: keep serving a valid canonical if there is one.
        if (canonical !== null && canonical.usable && canonical.exp > now) {
          finalHandle = canonical.handle;
        }
      } else {
        finalHandle = candidate.handle;
        adoptCandidate = true;
      }
    }
    if (finalHandle === null) {
      if (staleFence) return { kind: 'stale' };
      // The canonical became unusable between the off-queue mint decision and
      // this queued claim (a release of its issuer won the queue). Remint
      // through the requestor rather than failing on a transient condition.
      if (candidate === null) return { kind: 'remint' };
      return { kind: 'fail' };
    }

    // Adopting a candidate that outlives the canonical replaces the scope's
    // canonical string; an already-adopted scope whose canonical has ended
    // (marker present, no live canonical) has no canonical to keep either. In
    // both cases every member row converges on the new handle. A first mint in
    // a scope that was never adopted, or a candidate minted only because this
    // requestor cannot be served by a still-valid canonical, writes only the
    // requestor's row.
    const replacingCanonical =
      adoptCandidate &&
      (canonical !== null ? candidate !== null && candidate.exp > canonical.exp : marker);
    const seeded = withMemberHandle(grant, finalHandle, {
      sessionId: input.sessionId,
      kiloSessionId: input.kiloSessionId,
    });
    const updated =
      adoptCandidate && replacingCanonical ? setAllMemberHandles(seeded, finalHandle) : seeded;
    // A served handle must resolve at the facade for this fence, so a member row
    // that already holds the string is returned only while the accepted set
    // still carries it. A live handle keeps its own unexpired entry, so this
    // normally returns at once; the membership test is the local guarantee that
    // the rows, the accepted set and the adoption marker agree. Otherwise the
    // claim continues to verification and the accepted-entry transaction below.
    if (updated === grant) {
      const accepted = acceptedDigests.has(await digestRuntimeProxyHandle(finalHandle));
      if (accepted) return { kind: 'handle', handle: finalHandle };
    }

    const claims = await verifyRouteRuntimeProxyHandle(platform, finalHandle);
    if (
      !claims ||
      claims.userId !== input.ownerId ||
      !runtimeProxyClaimsMatchFence(claims, fence)
    ) {
      return { kind: 'fail' };
    }
    const issuerIsMember = grant.members.some(member => member.sessionId === claims.sessionId);
    if (claims.sessionId !== input.sessionId && !issuerIsMember) {
      return adoptCandidate ? { kind: 'remint' } : { kind: 'fail' };
    }
    if (!adoptCandidate) {
      const match = await handles.lookup(finalHandle, fence, now);
      if (match === undefined || match.scopeGrantId !== scopeKey) return { kind: 'fail' };
    }
    const entry =
      adoptCandidate && candidate !== null && candidateDigest !== null
        ? {
            handleDigest: candidateDigest,
            handle: finalHandle,
            issuerSessionId: candidate.issuerSessionId,
            scopeId: grant.scopeId,
            exp: candidate.exp,
            fence,
          }
        : null;
    let committed = true;
    storage.transactionSync(() => {
      if (entry !== null) {
        const added = handles.addSync(storage.kv, scopeKey, entry, now, 'fence' in claims);
        if (added !== 'added' && added !== 'present') {
          committed = false;
          return;
        }
      }
      writeScopeGrant(db, updated);
      if (entry !== null && adoptCandidate && replacingCanonical) {
        setCanonicalHandleSync(storage.kv, scopeKey, {
          handle: entry.handle,
          handleDigest: entry.handleDigest,
          exp: entry.exp,
          fence,
        });
      }
    });
    if (!committed) return { kind: 'fail' };
    // The candidate replaced an existing canonical for every member: push it
    // to the members already serving the previous string.
    if (adoptCandidate && replacingCanonical) {
      await fanoutCanonicalCredentials(platform, storage, db, owners, updated, allocation);
    }
    return { kind: 'handle', handle: finalHandle };
  });
}

/**
 * The adopted handle a scope is already serving for the current fence, matched
 * by the digest of a current member's stored string. This is the single
 * canonical selector for both prepare and maintenance. Prefer the max-exp entry
 * a current member can actually serve (its issuer is still a member, or the
 * requestor already holds it); only when none is usable fall back to the
 * max-exp entry. A departed issuer's long-lived handle therefore does not force
 * every joiner to mint another requestor-only handle.
 */
async function selectCanonicalForScope(
  platform: Platform,
  storage: DurableObjectStorage,
  grant: SessionCredentialGrant,
  fence: ControlRuntimeCredentialProxyFence,
  requestorSessionId: string | null,
  view?: AcceptedHandleView
): Promise<CanonicalHandleState | null> {
  const members = grant.kilo.runtimeProxy?.members ?? [];
  if (members.length === 0) return null;
  const now = Date.now();
  const scopeKey = scopeGrantId(grant);
  const handles = view ?? (await loadAcceptedHandles(storage));
  const entries = handles.listForScope(scopeKey, fence, now);
  if (entries.length === 0) return null;
  const pointer = validCanonicalHandlePointer(
    await readCanonicalHandle(storage, scopeKey),
    fence,
    entries,
    now
  );
  if (pointer !== null) {
    const claims = await verifyRouteRuntimeProxyHandle(platform, pointer.handle);
    if (claims !== null && runtimeProxyClaimsMatchFence(claims, fence)) {
      const requestorHolds =
        requestorSessionId !== null &&
        members.some(
          member => member.sessionId === requestorSessionId && member.handle === pointer.handle
        );
      const issuerIsMember = grant.members.some(member => member.sessionId === claims.sessionId);
      return {
        handle: pointer.handle,
        handleDigest: pointer.handleDigest,
        exp: pointer.exp,
        issuerSessionId: claims.sessionId,
        usable: requestorHolds || issuerIsMember,
      };
    }
  }
  const handlesByDigest = new Map<string, string>();
  for (const member of members) {
    handlesByDigest.set(await digestRuntimeProxyHandle(member.handle), member.handle);
  }
  let bestUsable: CanonicalHandleState | null = null;
  let bestAny: CanonicalHandleState | null = null;
  for (const entry of entries) {
    const handle = handlesByDigest.get(entry.handleDigest);
    if (handle === undefined) continue;
    const claims = await verifyRouteRuntimeProxyHandle(platform, handle);
    if (claims === null || !runtimeProxyClaimsMatchFence(claims, fence)) continue;
    const requestorHolds =
      requestorSessionId !== null &&
      members.some(member => member.sessionId === requestorSessionId && member.handle === handle);
    const issuerIsMember = grant.members.some(member => member.sessionId === claims.sessionId);
    const state: CanonicalHandleState = {
      handle,
      handleDigest: entry.handleDigest,
      exp: entry.exp,
      issuerSessionId: claims.sessionId,
      usable: requestorHolds || issuerIsMember,
    };
    if (bestAny === null || state.exp > bestAny.exp) bestAny = state;
    if (state.usable && (bestUsable === null || state.exp > bestUsable.exp)) bestUsable = state;
  }
  return bestUsable ?? bestAny;
}

async function runtimeProxyHandleClaims(
  platform: Platform,
  handle: string
): Promise<{ exp: number; sessionId: string } | null> {
  const claims = await verifyRouteRuntimeProxyHandle(platform, handle);
  return claims === null ? null : { exp: claims.exp, sessionId: claims.sessionId };
}

/** The workspace whose MCP credential this route carries, or null when it has none. */
function workspaceMcpBinding(route: RouteRecord): WorkspaceMcpBinding | null {
  const source = route.credentialSource;
  if (source === null) return null;
  const workspaceSessionId = workspaceSessionIdForScope(source.scopeId, route.sessionId);
  if (workspaceSessionId === undefined) return null;
  return {
    workspaceSessionId,
    worktreeId: source.scopeId?.startsWith(WORKTREE_ID_PREFIX) ? source.scopeId : null,
    ownerId: source.userId,
    organizationId: source.orgId ?? null,
  };
}

async function tryIssueCloudAgentMcpGrant(
  platform: Platform,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord
): Promise<CloudAgentMcpGrant | undefined> {
  const binding = workspaceMcpBinding(route);
  if (binding === null) return undefined;
  try {
    const ownerId = await owners.sessions.owner();
    if (ownerId === null || ownerId !== binding.ownerId) return undefined;
    return await withTimeout(
      cred.mcpGrant(ownerId, binding),
      mcpGrantIssueTimeoutMs(platform, cred),
      'Cloud Agent MCP grant issuance timed out'
    );
  } catch {
    logger
      .withFields({
        sandboxId: platform.sandboxId,
        sessionId: route.sessionId,
        workspaceSessionId: binding.workspaceSessionId,
      })
      .warn('Optional Cloud Agent MCP grant unavailable; continuing without it');
    return undefined;
  }
}

function recordCloudAgentMcpSent(
  cred: CredentialMcpSentState,
  route: RouteRecord,
  grant: CloudAgentMcpGrant | undefined
): void {
  const binding = grant === undefined ? null : workspaceMcpBinding(route);
  if (grant === undefined || binding === null) return;
  const sent = cred.sentMcpExpiresAt.get(binding.workspaceSessionId);
  if (sent === undefined || grant.expiresAt > sent) {
    cred.sentMcpExpiresAt.set(binding.workspaceSessionId, grant.expiresAt);
  }
}

/**
 * Offers a newer workspace MCP credential before a prompt when the one this
 * allocation last received is missing or due. This is how a renewed
 * workspace authority reaches a running runtime without a restart. The
 * current route grant is resent unchanged with it.
 */
async function refreshCloudAgentMcp(
  platform: Platform,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<void> {
  const binding = workspaceMcpBinding(route);
  if (binding === null || route.grant === null) {
    return;
  }
  const sent = cred.sentMcpExpiresAt.get(binding.workspaceSessionId);
  if (
    sent !== undefined &&
    sent * 1000 - Date.now() >= platform.timers().credentialGrantReissueBelowMs
  ) {
    return;
  }
  const grant = await tryIssueCloudAgentMcpGrant(platform, cred, owners, route);
  if (grant === undefined || (sent !== undefined && grant.expiresAt <= sent)) return;
  const socket = owners.wrapper.bound(state);
  const current = await readRoute(db, route.sessionId);
  if (socket === null || current?.state !== 'ready' || current.grant === null) return;
  const payload = controlPlaneSessionCredentialsPayloadSchema.parse({
    ...sessionCredentialsPayloadFromGrant(
      current.grant,
      route.sessionId,
      gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners))
    ),
    cloudAgentMcp: grant,
  });
  if (owners.wrapper.send(socket, { type: 'session.credentials', ...payload })) {
    recordCloudAgentMcpSent(cred, current, grant);
  }
}

/** Mint one runtime proxy handle for `fence`, bounded by the grant timeout. */
async function mintRuntimeProxyGrant(
  platform: Platform,
  cred: CredentialState,
  owners: CredentialOwners,
  peer: ControlPlaneSessionPeer,
  fence: ControlRuntimeCredentialProxyFence,
  attemptId: string
): Promise<RuntimeProxyGrantIssuance> {
  // A restarted attempt mints only after its Session DO made it current, on every dispatch path.
  await owners.attempts.settled(attemptId);
  try {
    return await withTimeout(
      peer.issueRuntimeCredentialProxyGrant(fence, { attemptId }),
      grantIssueTimeoutMs(platform, cred),
      'Runtime credential proxy grant issuance timed out'
    );
  } catch {
    return null;
  }
}

/** Verifies a route handle under the deployment's shared issuer policy. */
async function verifyRouteRuntimeProxyHandle(platform: Platform, handle: string) {
  const issuer = resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER);
  return runtimeHandleVerificationMethod(issuer, handle) === null
    ? null
    : verifyRuntimeCredentialProxyHandle(platform.env(), handle, secretsContext(platform));
}

/** The current allocation's runtime credential proxy fence, or null. */
function runtimeProxyFenceFor(
  platform: Platform,
  owners: CredentialOwners,
  state: AllocationState
): ControlRuntimeCredentialProxyFence | null {
  const { allocationId, connectionId, providerRef, wrapperId } = state;
  if (
    (state.kind !== 'connected' && state.kind !== 'disconnected') ||
    allocationId === null ||
    connectionId === null ||
    providerRef === null ||
    wrapperId === null
  ) {
    return null;
  }
  const connectionOrdinal =
    resolveRuntimeHandleIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts'
      ? owners.wrapper.connectionOrdinal(connectionId)
      : undefined;
  return {
    plane: 'control',
    allocationId,
    providerInstanceId: providerRef,
    connectionId,
    ...(connectionOrdinal === undefined ? {} : { connectionOrdinal }),
    wrapperInstanceId: wrapperId,
  };
}

/** Binds a verified runtime credential proxy handle to the route's grant. */
async function bindRuntimeCredentialProxyHandle(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners,
  input: RuntimeProxyHandleBinding
): Promise<{ bound: true }> {
  if (typeof input.handle !== 'string' || input.handle.length === 0 || input.handle.length > 4096) {
    throw new Error('Invalid runtime credential proxy handle');
  }
  return platform.enqueue(async () => {
    const owner = await owners.sessions.owner();
    if (owner === null || owner !== input.ownerId) {
      throw new Error('Sandbox owner mismatch');
    }
    const route = await readRoute(db, input.sessionId);
    const grant = route?.grant ?? null;
    if (
      route === null ||
      route.state === 'failed' ||
      grant === null ||
      grant.userId !== input.ownerId ||
      grant.directory !== input.directory ||
      grant.expiresAt <= Date.now() ||
      !grant.members.some(
        member =>
          member.sessionId === input.sessionId && member.kiloSessionId === input.kiloSessionId
      ) ||
      grant.kilo.runtimeProxy === undefined
    ) {
      throw new Error('Session has no matching runtime proxy credential grant');
    }
    const claims = await verifyRouteRuntimeProxyHandle(platform, input.handle);
    if (
      !claims ||
      !('sessionId' in claims) ||
      claims.userId !== input.ownerId ||
      claims.sessionId !== input.sessionId ||
      claims.kiloSessionId !== input.kiloSessionId
    ) {
      throw new Error('Invalid runtime credential proxy member handle');
    }
    if ('fence' in claims) {
      const current = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
      if (!current || !runtimeProxyClaimsMatchFence(claims, current)) {
        throw new Error('Runtime credential proxy member connection changed');
      }
    }
    const updated = withMemberHandle(grant, input.handle, {
      sessionId: input.sessionId,
      kiloSessionId: input.kiloSessionId,
    });
    if (updated !== grant) {
      writeScopeGrant(db, updated);
    }
    return { bound: true };
  });
}

/**
 * The credentials owner: issues, renews and publishes route grants, and keeps each route's
 * runtime-proxy handle and workspace MCP credential current on the wrapper. The platform and the
 * owners are read when a member is called.
 */
export function createCredentials(
  storage: DurableObjectStorage,
  db: RouteDatabase,
  wire: { platform(): Platform; owners(): CredentialOwners; seams: CredentialSeams }
) {
  const cred: CredentialState = createCredentialState(storage.kv, wire.seams, {
    mint: (peer, fence, attemptId) =>
      mintRuntimeProxyGrant(wire.platform(), cred, wire.owners(), peer, fence, attemptId),
    claims: handle => runtimeProxyHandleClaims(wire.platform(), handle),
  });
  return {
    issue: (
      spec: ControlPlaneRouteSpec,
      source: ControlPlaneCredentialSource,
      environment: SessionEnvironmentReference | null,
      diagnostic?: GrantDiagnostic
    ) =>
      issueRouteGrant(
        wire.platform(),
        storage,
        db,
        cred,
        wire.owners(),
        spec,
        source,
        environment,
        diagnostic
      ),
    issueTimeoutMs: () => grantIssueTimeoutMs(wire.platform(), cred),
    publish: (route: RouteRecord) => publishRouteGrant(db, route),
    sendPrepare: (sessionId: string, attemptId: string) =>
      sendSessionPrepareWithRuntimeProxy(
        wire.platform(),
        storage,
        db,
        cred,
        wire.owners(),
        sessionId,
        attemptId
      ),
    maintainScope: (grant: SessionCredentialGrant, state: AllocationState) =>
      maintainAdoptedScopeHandle(wire.platform(), storage, db, cred, wire.owners(), grant, state),
    renew: (route: RouteRecord, state: AllocationState) =>
      renewRouteGrant(wire.platform(), storage, db, cred, wire.owners(), route, state),
    refreshMcp: (route: RouteRecord, state: AllocationState) =>
      refreshCloudAgentMcp(wire.platform(), db, cred, wire.owners(), route, state),
    runtimeProxyExpired: (grant: SessionCredentialGrant, sessionId: string, factory: boolean) =>
      routeRuntimeProxyExpired(wire.platform(), grant, sessionId, factory),
    ensureCurrent: (sessionId: string, state: AllocationState) =>
      ensureRouteCredentialsCurrent(
        wire.platform(),
        storage,
        db,
        cred,
        wire.owners(),
        sessionId,
        state
      ),
    scheduleRetry: (connectionId: string) => cred.readyRetry.schedule(connectionId),
    renewDue: (state: AllocationState) =>
      renewDueRouteGrants(wire.platform(), storage, db, cred, wire.owners(), state),
    nextRenewalAt: (routes: readonly RouteRecord[]) =>
      nextCredentialRenewalAt(
        routes,
        wire.platform().timers().credentialGrantReissueBelowMs,
        cred.renewalRetries
      ),
    readyRetryAt: (state: AllocationState) => readyRuntimeRetryAt(wire.platform(), cred, state),
    refreshReadyRuntime: (state: AllocationState) =>
      launchReadyRuntimeRefresh(wire.platform(), storage, db, cred, wire.owners(), state),
    /** The bind RPC's work, after the object is initialized. */
    bind: (input: RuntimeProxyHandleBinding) =>
      bindRuntimeCredentialProxyHandle(wire.platform(), db, wire.owners(), input),
    fence: (state: AllocationState) => runtimeProxyFenceFor(wire.platform(), wire.owners(), state),
    outboundContainerId: () => outboundContainerIdFor(wire.platform(), wire.owners()),
    containmentEnabled: () => credentialContainmentEnabled(wire.owners()),
    supportsGitSigning: (socket: WebSocket) => wrapperSupportsGitSigning(wire.owners(), socket),
    scopeBackingTokenMs: () => scopeBackingTokenMs(wire.platform()),
  };
}
