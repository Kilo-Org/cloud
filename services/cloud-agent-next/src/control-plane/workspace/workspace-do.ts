import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { cloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { CONTROL_PLANE_SESSION_PREFIX } from '@kilocode/session-ingest-contracts';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import {
  checkRuntimeAuthorization,
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
  renewRuntimeAuthorization,
  renewRuntimeToken,
  sealRuntimeAuthorization,
  unsealRuntimeAuthorization,
  type RuntimeAuthorizationBindingRejectionReason,
} from '@kilocode/worker-utils/runtime-authorization';
import type {
  RuntimeAuthorization,
  RuntimeTokens,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  CLOUD_AGENT_STACK_TARGET_DENIED,
  CloudAgentAuthoritySchema,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import {
  SIDEBAR_GRANT_PATH,
  SidebarGrantProofSchema,
  SidebarGrantStatusSchema,
  SidebarOperationSchema,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import { readCloudAgentNextSecret } from '../../secrets.js';
import {
  CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
  WorkspaceAuthorityRecordSchema,
  WorkspaceIdentityRecordSchema,
  assertWorkspaceAuthority,
  deriveWorkspaceRuntimeAuthorization,
  matchesWorkspaceMcpBinding,
  signWorkspaceMcpGrant,
  workspaceAuthorityFromAnchor,
  workspaceAuthorityUnavailableReason,
  workspacePrincipalSchema,
  workspaceSessionIdForScope,
  type WorkspaceAuthorityRecord,
  type WorkspaceIdentityRecord,
  type WorkspacePrincipal,
  type WorkspaceSpawnContext,
  type WorkspaceListedChildEntry,
  type WorkspaceMcpBinding,
} from '../../cloud-agent-authority.js';
import { logger } from '../../logger.js';
import {
  readSessionMetadata,
  readWorkspaceAuthoritySeed,
} from '../../sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { logRuntimeAuthorizationDiagnostic } from '../../session/runtime-authorization-diagnostics.js';
import {
  issuedRuntimeTokens,
  type DelegatedRuntimeTokens,
} from '../../session/runtime-authorization-persistence.js';
import { sessionIdFromDoName } from '../../session-identity.js';
import { sameOrganizationId } from '../../shared/organization-id.js';
import type { Env } from '../../types.js';
import { callWorkspaceUtsGrant, discardResponseBody } from '../../workspace-uts-grants.js';

const RECORD_KEY = 'authority';
const DELETED_KEY = 'deleted';
const UNADOPTABLE_UNTIL_KEY = 'unadoptable_until';
const IDENTITY_KEY = 'identity';
// A workspace whose creating chat cannot launch children is asked again only after this.
const UNADOPTABLE_RECHECK_MS = 10 * 60_000;
const CHILD_PREFIX = 'child:';
const CHILD_WORKTREE_PREFIX = 'child_worktree:';
const CHILD_WORKTREE_INDEX_READY_KEY = 'child_worktree_index_ready';
const AUTHORITY_CACHE_TTL_MS = 60_000;
export const STACK_TARGET_PROBE_CONCURRENCY = 8;

type CachedValue<T> = { value: T; expiresAt: number };

/** A session id this Worker allocated; an RPC caller never chooses one. */
function serverAllocatedSessionId(candidate: string): string {
  const parsed = cloudAgentSessionIdSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error('Cloud Agent delegation requires a server-allocated session id');
  }
  return parsed.data;
}

const verifiedLineageSchema = z
  .object({
    ownerId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    parentSessionId: cloudAgentSessionIdSchema,
  })
  .strict();
const childEntrySchema = z
  .object({
    initialMessageId: z.string().min(1).optional(),
    worktreeId: z.string().min(1).optional(),
    createdAt: z.number().int().nonnegative(),
    verifiedLineage: verifiedLineageSchema.optional(),
  })
  .strict();
const childRegistrationSchema = z
  .object({
    authority: CloudAgentAuthoritySchema.optional(),
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    initialMessageId: z.string().min(1).optional(),
    worktreeId: z.string().min(1).optional(),
  })
  .strict();
const verifiedChildSchema = z
  .object({
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    initialMessageId: z.string().min(1).optional(),
    worktreeId: z.string().min(1).optional(),
  })
  .strict();
const recordVerifiedChildrenSchema = z
  .object({
    authority: CloudAgentAuthoritySchema,
    children: z.array(verifiedChildSchema).max(50),
  })
  .strict();
const childListSchema = z
  .object({
    authority: CloudAgentAuthoritySchema.optional(),
    limit: z.number().int().min(1).max(50),
    cursor: z.uuid().optional(),
  })
  .strict();

export type WorkspaceChildPage = {
  sessions: WorkspaceListedChildEntry[];
  nextCursor?: string;
};

/**
 * `authorizationId` is null exactly when the workspace is unestablished or
 * deleted. `delegationExpiresAt` is null exactly when there is no stored
 * authorization, and lets callers bound caches of an active authority.
 */
export type WorkspaceAuthorityDescription = {
  state: 'unestablished' | 'deleted' | 'active' | 'expired' | 'revoked';
  authorizationId: string | null;
  worktreeId: string | null;
  organizationId: string | null;
  delegationExpiresAt: string | null;
};

type LiveAuthority<T> = { record: WorkspaceAuthorityRecord; value: T };

type WorkspaceLifecycleReason =
  | 'workspace_identity_established'
  | 'workspace_identity_unchanged'
  | 'workspace_identity_conflict'
  | 'workspace_identity_mismatch'
  | 'workspace_deleted'
  | 'workspace_deleted_unestablished';

export type WorkspaceEstablishment = 'established' | 'unchanged' | 'denied';

/**
 * The live renewal checks of the stored delegation, as `renewLive` passes them.
 * It carries no issuer mode: a check that signs nothing never reads it.
 */
type LiveRenewalInput = {
  authorization: RuntimeAuthorization;
  secret: string;
  connectionString: string;
  onBindingRejected: (reason: RuntimeAuthorizationBindingRejectionReason) => void;
};

function denied(): Error {
  return new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
}

function isDenied(error: unknown): boolean {
  return error instanceof Error && error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
}

/**
 * The durable owner of one workspace's Cloud Agent authority, keyed by
 * `ownerId:workspace_<uuid>`. It owns the workspace's runtime delegation and
 * revocation state, direct-child discovery hints, and the issuance of the
 * workspace MCP credential. No chat's authorization or lifecycle grants or
 * revokes this authority after the one-time adoption from the creating chat.
 */
export class CloudAgentWorkspaceDO extends DurableObject<Env> {
  private readonly ownerId: string | null;
  private readonly workspaceSessionId: string | null;
  private adopting: Promise<WorkspaceAuthorityRecord | undefined> | null = null;
  private backfillingChildWorktreeIndex: Promise<void> | null = null;
  private cachedRecord: CachedValue<WorkspaceAuthorityRecord> | null = null;
  private cachedDeleted: CachedValue<boolean> | null = null;
  private cachedChildWorktreeIndexReady: CachedValue<true> | null = null;
  private mutationEpoch = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const name = ctx.id.name ?? '';
    const workspaceSessionId = cloudAgentSessionIdSchema.safeParse(sessionIdFromDoName(name));
    const ownerId = name.slice(0, Math.max(0, name.lastIndexOf(':')));
    this.workspaceSessionId = workspaceSessionId.success ? workspaceSessionId.data : null;
    this.ownerId = workspaceSessionId.success && ownerId.length > 0 ? ownerId : null;
  }

  /** The one token a workspace read needs: the web API's, for balance and MCP pepper. */
  private readonly renewApiToken = (input: LiveRenewalInput): Promise<{ token: string }> =>
    renewRuntimeToken({
      ...input,
      destination: 'kilo-api',
      audienceMode: 'per-destination',
    });

  /** Issues the workspace MCP credential, or nothing when the workspace cannot launch. */
  async issueMcpGrant(
    binding: WorkspaceMcpBinding
  ): Promise<{ url: string; token: string; expiresAt: number } | undefined> {
    const record = await this.record();
    if (record === undefined) return undefined;
    if (!matchesWorkspaceMcpBinding(record, binding)) {
      this.diagnostic('mcp_grant', 'workspace_mismatch');
      return undefined;
    }
    const unavailable = workspaceAuthorityUnavailableReason(record, Date.now());
    if (unavailable !== undefined) {
      this.diagnostic('mcp_grant', unavailable);
      return undefined;
    }
    let live: LiveAuthority<{ token: string }>;
    try {
      live = await this.renewLive(record, this.renewApiToken);
    } catch (error) {
      if (isDenied(error)) return undefined;
      throw error;
    }
    const secret = await this.secret();
    const verified = await verifyKiloTokenForPolicy(live.value.token, secret, {
      audience: 'kilo-api',
      mode: 'required',
    });
    return signWorkspaceMcpGrant({
      record: live.record,
      pepper: verified.claims.apiTokenPepper ?? null,
      secret,
      mcpUrl: this.env.CLOUD_AGENT_MCP_URL_OVERRIDE,
      now: Date.now(),
    });
  }

  /** Checks a presented authority against the stored grant and the live owner and organization. */
  async assertAuthority(authority: unknown): Promise<void> {
    await this.liveAuthority(authority, checkRuntimeAuthorization);
  }

  /**
   * Whether this workspace's stored sidebar grant would allow a sidebar
   * operation now. A visibility hint for the scoped MCP tool list: it mints no
   * proof and writes no audit event, and it never replaces the per-operation
   * check `authorizeSidebar` runs on every call. A workspace that never
   * registered a grant answers false without calling the grant service.
   */
  async sidebarGrantStatus(authority: unknown): Promise<{ allowed: boolean }> {
    const { record } = await this.liveAuthority(authority, checkRuntimeAuthorization);
    const parent = record.sidebarParent;
    if (parent === undefined) return { allowed: false };
    const response = await callWorkspaceUtsGrant(this.env, this.ctx, SIDEBAR_GRANT_PATH, {
      action: 'status',
      parent,
    });
    try {
      assertWorkspaceAuthority(await this.requireUnchanged(record), authority);
      return SidebarGrantStatusSchema.parse(await response.json());
    } catch (error) {
      discardResponseBody(response);
      throw error;
    }
  }

  async authorizeSidebar(input: {
    authority: CloudAgentAuthority;
    operation: unknown;
    proof?: string;
  }): Promise<{ proof: string } | { verified: true }> {
    const { record } = await this.liveAuthority(input.authority, checkRuntimeAuthorization);
    const parent = record.sidebarParent;
    if (parent === undefined) {
      this.diagnostic('workspace_authority', 'sidebar_parent_missing');
      throw denied();
    }
    const operation = SidebarOperationSchema.parse(input.operation);
    if (operation.type === 'move') {
      const child = await this.readChildMetadata(input.authority, operation.childSessionId);
      if (
        operation.childSessionId === record.workspaceSessionId ||
        child?.workspace?.worktreeId !== operation.worktreeId
      ) {
        throw denied();
      }
    }
    const response = await callWorkspaceUtsGrant(
      this.env,
      this.ctx,
      SIDEBAR_GRANT_PATH,
      input.proof === undefined
        ? { action: 'derive', parent, operation }
        : { action: 'verify', parent, operation, proof: input.proof }
    );
    try {
      assertWorkspaceAuthority(await this.requireUnchanged(record), input.authority);
      if (input.proof === undefined) {
        return { proof: SidebarGrantProofSchema.parse(await response.json()).token };
      }
      discardResponseBody(response);
      return { verified: true };
    } catch (error) {
      discardResponseBody(response);
      throw error;
    }
  }

  /** Authority check for a launch, plus the workspace policy the child inherits. */
  async getSpawnContext(authority: unknown): Promise<WorkspaceSpawnContext> {
    const live = await this.liveAuthority(authority, this.renewApiToken);
    return {
      // The caller presents it only to the web API's balance check.
      token: live.value.token,
      createdOnPlatform: live.record.createdOnPlatform,
      egress: live.record.egress,
      configuration: live.record.spawnConfiguration,
      environmentSetup: live.record.environmentSetup,
    };
  }

  /** Delegates the workspace authority to one new direct child. */
  async authorizeChild(input: {
    authority: CloudAgentAuthority;
    childSessionId: string;
    stackOnWorktreeId?: string;
  }): Promise<DelegatedRuntimeTokens & { seal: string }> {
    const childSessionId = serverAllocatedSessionId(input.childSessionId);
    const record = await this.record();
    assertWorkspaceAuthority(record, input.authority);
    const delegated = await this.delegate(record, childSessionId, input.authority);
    if (input.stackOnWorktreeId !== undefined) {
      await this.checkStackTarget(input.authority, input.stackOnWorktreeId, record);
      assertWorkspaceAuthority(await this.requireUnchanged(record), input.authority);
    }
    return delegated;
  }

  async assertStackTarget(authority: CloudAgentAuthority, worktreeId: string): Promise<void> {
    const { record } = await this.liveAuthority(authority, checkRuntimeAuthorization);
    await this.checkStackTarget(authority, worktreeId, record);
  }

  private async checkStackTarget(
    authority: CloudAgentAuthority,
    worktreeId: string,
    record: WorkspaceAuthorityRecord
  ): Promise<void> {
    if (record.worktreeId === worktreeId) return;
    const anchorId = workspaceSessionIdForScope(worktreeId, '');
    let readFailure: { error: unknown } | undefined;
    if (anchorId) {
      try {
        const metadata = await this.readChildMetadata(authority, anchorId);
        if (metadata?.workspace?.worktreeId === worktreeId) return;
      } catch (error) {
        readFailure = { error };
      }
    }
    await this.ensureChildWorktreeIndex();
    const prefix = `${CHILD_WORKTREE_PREFIX}${worktreeId}:`;
    const probe = async (childId: string): Promise<{ matched: boolean; error?: unknown }> => {
      try {
        const metadata = await this.readChildMetadata(authority, childId);
        return { matched: metadata?.workspace?.worktreeId === worktreeId };
      } catch (error) {
        return { matched: false, error };
      }
    };
    const recordOutcome = (outcome: { matched: boolean; error?: unknown }): boolean => {
      if (outcome.error !== undefined) readFailure ??= { error: outcome.error };
      return outcome.matched;
    };
    const probeBatch = async (batch: string[]): Promise<boolean> => {
      const pending: {
        childId: string;
        outcome: Promise<{ matched: boolean; error?: unknown }>;
      }[] = [];
      for (const childId of batch) pending.push({ childId, outcome: probe(childId) });
      while (pending.length > 0) {
        const settled = await Promise.race(
          pending.map(entry => entry.outcome.then(outcome => ({ entry, outcome })))
        );
        pending.splice(pending.indexOf(settled.entry), 1);
        if (recordOutcome(settled.outcome)) return true;
      }
      return false;
    };
    let probeFirstAlone = true;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.ctx.storage.list<unknown>({
        prefix,
        ...(cursor === undefined ? {} : { startAfter: cursor }),
        limit: 128,
      });
      if (page.size === 0) break;
      const keys = [...page.keys()];
      const childIds = keys
        .map(key => key.slice(prefix.length))
        .filter(childId => childId.length > 0 && childId !== anchorId);
      let firstBatchIndex = 0;
      if (probeFirstAlone && childIds.length > 0) {
        probeFirstAlone = false;
        if (recordOutcome(await probe(childIds[0]))) return;
        firstBatchIndex = 1;
      }
      for (
        let index = firstBatchIndex;
        index < childIds.length;
        index += STACK_TARGET_PROBE_CONCURRENCY
      ) {
        const batch = childIds.slice(index, index + STACK_TARGET_PROBE_CONCURRENCY);
        if (await probeBatch(batch)) return;
      }
      if (page.size < 128) break;
      const lastKey = keys.at(-1);
      if (lastKey === undefined || lastKey === cursor) break;
      cursor = lastKey;
    }
    if (readFailure) throw readFailure.error;
    throw new Error(CLOUD_AGENT_STACK_TARGET_DENIED);
  }

  /**
   * Pre-existing workspaces registered children before the per-worktree index
   * existed. Backfill it once, paginated and deletion-safe, then mark it ready.
   */
  private async ensureChildWorktreeIndex(): Promise<void> {
    const now = Date.now();
    if (
      this.cachedChildWorktreeIndexReady !== null &&
      this.cachedChildWorktreeIndexReady.expiresAt > now
    ) {
      return;
    }
    const epoch = this.mutationEpoch;
    const ready = (await this.ctx.storage.get(CHILD_WORKTREE_INDEX_READY_KEY)) !== undefined;
    if (ready) {
      if (this.ctx.storage.kv.get(DELETED_KEY) !== undefined) {
        this.applyDeleted(true, Date.now());
        return;
      }
      if (this.mutationEpoch === epoch) {
        this.cachedChildWorktreeIndexReady = {
          value: true,
          expiresAt: Date.now() + AUTHORITY_CACHE_TTL_MS,
        };
      }
      return;
    }
    this.backfillingChildWorktreeIndex ??= this.backfillChildWorktreeIndex().finally(() => {
      this.backfillingChildWorktreeIndex = null;
    });
    await this.backfillingChildWorktreeIndex;
  }

  private async backfillChildWorktreeIndex(): Promise<void> {
    let cursor: string | undefined;
    for (;;) {
      if (await this.isDeleted()) return;
      const page = await this.ctx.storage.list<unknown>({
        prefix: CHILD_PREFIX,
        ...(cursor === undefined ? {} : { startAfter: cursor }),
        limit: 128,
      });
      if (page.size === 0) break;
      const entries: Record<string, unknown> = {};
      for (const [key, value] of page) {
        const entry = childEntrySchema.safeParse(value);
        if (!entry.success || entry.data.worktreeId === undefined) continue;
        const childId = key.slice(CHILD_PREFIX.length);
        entries[`${CHILD_WORKTREE_PREFIX}${entry.data.worktreeId}:${childId}`] = entry.data;
      }
      if (!this.putUnlessDeleted(entries)) return;
      if (page.size < 128) break;
      const lastKey = [...page.keys()].at(-1);
      if (lastKey === undefined || lastKey === cursor) break;
      cursor = lastKey;
    }
    if (this.putUnlessDeleted({ [CHILD_WORKTREE_INDEX_READY_KEY]: true })) {
      this.cachedChildWorktreeIndexReady = {
        value: true,
        expiresAt: Date.now() + AUTHORITY_CACHE_TTL_MS,
      };
    }
  }

  private async readChildMetadata(authority: CloudAgentAuthority, childSessionId: string) {
    const metadata = await readSessionMetadata(
      getSandboxSessionStub(this.env, authority.ownerId, childSessionId)
    );
    return metadata?.identity.sessionId === childSessionId &&
      metadata.identity.userId === authority.ownerId &&
      (metadata.identity.orgId ?? null) === authority.organizationId &&
      metadata.parentCloudAgentSessionId === authority.parentSessionId
      ? metadata
      : null;
  }

  async authorizeChildChat(input: {
    authority: CloudAgentAuthority;
    childSessionId: string;
    chatSessionId: string;
  }): Promise<DelegatedRuntimeTokens & { seal: string }> {
    const chatSessionId = serverAllocatedSessionId(input.chatSessionId);
    const record = await this.record();
    assertWorkspaceAuthority(record, input.authority);
    const delegated = await this.delegate(record, chatSessionId, input.authority);
    if (
      !(await this.readChildMetadata(input.authority, input.childSessionId))?.workspace?.worktreeId
    )
      throw denied();
    assertWorkspaceAuthority(await this.requireUnchanged(record), input.authority);
    return delegated;
  }

  /** Delegates the workspace authority to a new chat in this workspace (a callback chat). */
  async authorizeChat(input: {
    chatSessionId: string;
    expectedOrganizationId: string | null;
  }): Promise<
    DelegatedRuntimeTokens & {
      seal: string;
      worktreeId: string;
      organizationId: string | null;
    }
  > {
    const chatSessionId = serverAllocatedSessionId(input.chatSessionId);
    const record = await this.record();
    if (
      record === undefined ||
      workspaceAuthorityUnavailableReason(record, Date.now()) ||
      record.worktreeId === null ||
      !sameOrganizationId(record.organizationId, input.expectedOrganizationId)
    ) {
      throw denied();
    }
    const delegated = await this.delegate(record, chatSessionId);
    return { ...delegated, worktreeId: record.worktreeId, organizationId: record.organizationId };
  }

  async describe(): Promise<WorkspaceAuthorityDescription> {
    const absent = {
      authorizationId: null,
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: null,
    };
    const record = await this.record();
    if (record === undefined) {
      if (await this.isDeleted()) return { state: 'deleted', ...absent };
      // A workspace-first sandbox has an identity before any chat gives it
      // authority. It still reports unestablished: it may not launch children
      // or issue an MCP credential.
      const identity = await this.readIdentity();
      return {
        state: 'unestablished',
        authorizationId: null,
        worktreeId: identity?.worktreeId ?? null,
        organizationId: identity?.organizationId ?? null,
        delegationExpiresAt: null,
      };
    }
    const unavailable = workspaceAuthorityUnavailableReason(record, Date.now());
    return {
      state:
        unavailable === 'stored_authorization_revoked'
          ? 'revoked'
          : unavailable === 'delegation_expired'
            ? 'expired'
            : 'active',
      authorizationId: record.authorization.id,
      worktreeId: record.worktreeId,
      organizationId: record.organizationId,
      delegationExpiresAt: record.authorization.delegationExpiresAt,
    };
  }

  /**
   * Records the identity of a workspace created before its first chat. This
   * writes no authority record, so child launch, delegation and the MCP
   * credential stay denied until an authorized chat is adopted. A repeat with
   * the same identity succeeds; a different identity or a deleted workspace is
   * denied.
   */
  async establishFromWorkspace(input: unknown): Promise<WorkspaceEstablishment> {
    let principal: WorkspacePrincipal;
    try {
      principal = workspacePrincipalSchema.parse(input);
    } catch {
      return this.refuseEstablishment('workspace_identity_conflict');
    }
    if (
      this.ownerId === null ||
      this.workspaceSessionId === null ||
      principal.ownerId !== this.ownerId
    ) {
      return this.refuseEstablishment('workspace_identity_conflict');
    }
    let identity: WorkspaceIdentityRecord;
    try {
      identity = WorkspaceIdentityRecordSchema.parse({
        version: 1,
        workspaceSessionId: this.workspaceSessionId,
        worktreeId: principal.worktreeId,
        ownerId: principal.ownerId,
        organizationId: principal.organizationId,
        establishedAt: Date.now(),
      });
    } catch {
      return this.refuseEstablishment('workspace_identity_mismatch');
    }
    return this.readStableValues(
      [DELETED_KEY, IDENTITY_KEY, RECORD_KEY],
      ({ values, readAt: now, deleted }) => {
        if (deleted) {
          this.applyDeleted(true, now);
          return this.refuseEstablishment('workspace_identity_mismatch');
        }
        this.cachedDeleted = { value: false, expiresAt: now + AUTHORITY_CACHE_TTL_MS };
        const authority = this.parseRecord(values.get(RECORD_KEY));
        this.cacheRecord(authority, now);
        const stored = this.parseIdentity(values.get(IDENTITY_KEY));
        if (stored !== undefined) {
          if (
            stored.ownerId !== identity.ownerId ||
            stored.organizationId !== identity.organizationId ||
            stored.worktreeId !== identity.worktreeId
          ) {
            return this.refuseEstablishment('workspace_identity_conflict');
          }
          this.lifecycleDiagnostic('workspace_identity_unchanged');
          return 'unchanged';
        }
        if (
          authority !== undefined &&
          (authority.ownerId !== identity.ownerId ||
            authority.organizationId !== identity.organizationId ||
            authority.worktreeId !== identity.worktreeId)
        ) {
          return this.refuseEstablishment('workspace_identity_mismatch');
        }
        if (!this.putUnlessDeleted({ [IDENTITY_KEY]: identity })) {
          return this.refuseEstablishment('workspace_identity_mismatch');
        }
        this.lifecycleDiagnostic('workspace_identity_established');
        return 'established';
      }
    );
  }

  /**
   * Restores an expired workspace authority from a delegation the owner just
   * admitted with a user credential. A revoked or deleted workspace, a changed
   * authorization, or a delegation for another owner, organization or
   * workspace is refused, so neither a sibling chat, a sandbox restart nor a
   * stale token can restore authority the workspace lost.
   */
  async reauthorize(input: {
    expectedAuthorizationId: string;
    runtimeAuthorizationSeal: string;
  }): Promise<{ status: 'renewed' | 'not-needed' | 'denied' | 'retry' }> {
    const first = await this.readRecordAndDeleted();
    const record = first.record;
    if (record === undefined || first.deleted) return { status: 'denied' };
    let fresh: RuntimeAuthorization;
    try {
      fresh = await unsealRuntimeAuthorization(
        input.runtimeAuthorizationSeal,
        await this.secret(),
        {
          resourceKind: 'cloud-agent-next',
          resourceId: record.workspaceSessionId,
          userId: record.ownerId,
          organizationId: record.organizationId ?? undefined,
        }
      );
    } catch {
      return { status: 'denied' };
    }
    const now = Date.now();
    if (fresh.state !== 'active' || Date.parse(fresh.delegationExpiresAt) <= now) {
      return { status: 'denied' };
    }
    const second = await this.readRecordAndDeleted();
    const current = second.record;
    if (current === undefined || second.deleted) return { status: 'denied' };
    const unavailable = workspaceAuthorityUnavailableReason(current, now);
    if (unavailable === 'stored_authorization_revoked') return { status: 'denied' };
    if (unavailable === undefined) return { status: 'not-needed' };
    if (current.authorization.id !== input.expectedAuthorizationId) return { status: 'retry' };
    const next = WorkspaceAuthorityRecordSchema.parse({
      ...current,
      authorization: fresh,
      sidebarParent: undefined,
    });
    if (!this.putUnlessDeleted({ [RECORD_KEY]: next })) return { status: 'denied' };
    logger
      .withFields({ workspaceSessionId: current.workspaceSessionId })
      .info('Workspace Cloud Agent authority renewed');
    return { status: 'renewed' };
  }

  async recordChild(input: unknown): Promise<{ success: true }> {
    const child = childRegistrationSchema.parse(input);
    const record = await this.record();
    if (record === undefined) throw new Error('Cloud Agent child registry denied');
    if (child.cloudAgentSessionId === record.workspaceSessionId) {
      throw new Error('Cloud Agent child registry requires another session');
    }
    if (child.authority !== undefined) {
      assertWorkspaceAuthority(record, child.authority);
      if (
        child.authority.ownerId !== record.ownerId ||
        child.authority.parentSessionId !== record.workspaceSessionId ||
        !sameOrganizationId(child.authority.organizationId, record.organizationId)
      ) {
        throw denied();
      }
    }
    const verifiedLineage =
      child.authority !== undefined &&
      (child.initialMessageId !== undefined || child.worktreeId !== undefined)
        ? {
            ownerId: record.ownerId,
            organizationId: record.organizationId,
            parentSessionId: record.workspaceSessionId,
          }
        : undefined;
    const key = `${CHILD_PREFIX}${child.cloudAgentSessionId}`;
    const { kv } = this.ctx.storage;
    if (kv.get(DELETED_KEY) !== undefined) throw new Error('Cloud Agent child registry denied');
    const raw = kv.get(key);
    if (raw !== undefined) {
      const existing = childEntrySchema.safeParse(raw);
      // A replay never replaces canonical data; only a verified write may
      // upgrade an older unverified discovery hint.
      if (
        verifiedLineage === undefined ||
        !existing.success ||
        existing.data.verifiedLineage !== undefined
      ) {
        return { success: true };
      }
      const entry = childEntrySchema.parse({
        ...(child.initialMessageId === undefined
          ? {}
          : { initialMessageId: child.initialMessageId }),
        ...(child.worktreeId === undefined ? {} : { worktreeId: child.worktreeId }),
        createdAt: existing.data.createdAt,
        verifiedLineage,
      });
      if (existing.data.worktreeId !== undefined && existing.data.worktreeId !== entry.worktreeId) {
        kv.delete(
          `${CHILD_WORKTREE_PREFIX}${existing.data.worktreeId}:${child.cloudAgentSessionId}`
        );
      }
      if (entry.worktreeId !== undefined) {
        kv.put(`${CHILD_WORKTREE_PREFIX}${entry.worktreeId}:${child.cloudAgentSessionId}`, entry);
      }
      kv.put(key, entry);
      return { success: true };
    }
    const entry = childEntrySchema.parse({
      ...(child.initialMessageId === undefined ? {} : { initialMessageId: child.initialMessageId }),
      ...(child.worktreeId === undefined ? {} : { worktreeId: child.worktreeId }),
      createdAt: Date.now(),
      ...(verifiedLineage === undefined ? {} : { verifiedLineage }),
    });
    const recorded = this.putUnlessDeleted({
      [key]: entry,
      ...(entry.worktreeId === undefined
        ? {}
        : {
            [`${CHILD_WORKTREE_PREFIX}${entry.worktreeId}:${child.cloudAgentSessionId}`]: entry,
          }),
    });
    if (!recorded) throw new Error('Cloud Agent child registry denied');
    return { success: true };
  }

  /**
   * Persists metadata-verified lineage for children that already exist in the
   * registry. Existing entries are updated synchronously so a concurrent
   * `forgetChild` or `markDeleted` can never be undone by this write.
   */
  async recordVerifiedChildren(input: unknown): Promise<{ success: true }> {
    const { authority, children } = recordVerifiedChildrenSchema.parse(input);
    const record = await this.record();
    assertWorkspaceAuthority(record, authority);
    if (
      authority.ownerId !== record.ownerId ||
      authority.parentSessionId !== record.workspaceSessionId ||
      !sameOrganizationId(authority.organizationId, record.organizationId)
    ) {
      throw denied();
    }
    const { kv } = this.ctx.storage;
    if (kv.get(DELETED_KEY) !== undefined) throw denied();
    for (const child of children) {
      if (child.cloudAgentSessionId === record.workspaceSessionId) continue;
      const key = `${CHILD_PREFIX}${child.cloudAgentSessionId}`;
      const raw = kv.get(key);
      if (raw === undefined) continue;
      const existing = childEntrySchema.safeParse(raw);
      if (!existing.success) continue;
      const entry = childEntrySchema.parse({
        ...(child.initialMessageId === undefined
          ? {}
          : { initialMessageId: child.initialMessageId }),
        ...(child.worktreeId === undefined ? {} : { worktreeId: child.worktreeId }),
        createdAt: existing.data.createdAt,
        verifiedLineage: {
          ownerId: record.ownerId,
          organizationId: record.organizationId,
          parentSessionId: record.workspaceSessionId,
        },
      });
      if (existing.data.worktreeId !== entry.worktreeId && existing.data.worktreeId !== undefined) {
        kv.delete(
          `${CHILD_WORKTREE_PREFIX}${existing.data.worktreeId}:${child.cloudAgentSessionId}`
        );
      }
      if (entry.worktreeId !== undefined) {
        kv.put(`${CHILD_WORKTREE_PREFIX}${entry.worktreeId}:${child.cloudAgentSessionId}`, entry);
      }
      kv.put(key, entry);
    }
    return { success: true };
  }

  async forgetChild(input: unknown): Promise<{ success: true }> {
    const childSessionId = cloudAgentSessionIdSchema.parse(input);
    const key = `${CHILD_PREFIX}${childSessionId}`;
    const keys = [key];
    const entry = childEntrySchema.safeParse(await this.ctx.storage.get(key));
    if (entry.success && entry.data.worktreeId !== undefined) {
      keys.push(`${CHILD_WORKTREE_PREFIX}${entry.data.worktreeId}:${childSessionId}`);
    }
    await this.ctx.storage.delete(keys);
    return { success: true };
  }

  async listChildren(input: unknown): Promise<WorkspaceChildPage> {
    const page = childListSchema.parse(input);
    const record =
      page.authority === undefined
        ? await this.record()
        : (await this.liveAuthority(page.authority, checkRuntimeAuthorization)).record;
    if (record === undefined) throw denied();
    const entries = await this.ctx.storage.list<unknown>({
      prefix: CHILD_PREFIX,
      ...(page.cursor === undefined
        ? {}
        : { startAfter: `${CHILD_PREFIX}${CONTROL_PLANE_SESSION_PREFIX}${page.cursor}` }),
      limit: page.limit + 1,
    });
    const sessions: WorkspaceListedChildEntry[] = [];
    for (const [key, value] of entries) {
      const entry = childEntrySchema.safeParse(value);
      if (!entry.success) continue;
      const verified = entry.data.verifiedLineage;
      const lineageVerified =
        verified !== undefined &&
        verified.ownerId === record.ownerId &&
        sameOrganizationId(verified.organizationId, record.organizationId) &&
        verified.parentSessionId === record.workspaceSessionId;
      sessions.push({
        cloudAgentSessionId: key.slice(CHILD_PREFIX.length),
        ...(entry.data.initialMessageId === undefined
          ? {}
          : { initialMessageId: entry.data.initialMessageId }),
        ...(entry.data.worktreeId === undefined ? {} : { worktreeId: entry.data.worktreeId }),
        ...(lineageVerified ? { lineageVerified: true as const } : {}),
      });
    }
    const visible = sessions.slice(0, page.limit);
    const last = visible.at(-1);
    return {
      sessions: visible,
      ...(entries.size > page.limit && last !== undefined
        ? { nextCursor: last.cloudAgentSessionId.slice(CONTROL_PLANE_SESSION_PREFIX.length) }
        : {}),
    };
  }

  /**
   * Permanently ends this workspace's authority. The tombstone is written
   * first, so a crash in between leaves a denied workspace rather than one that
   * could be adopted again. Calling it repeatedly keeps the first tombstone
   * and clears any keys or registry entries a previous call left behind. A
   * workspace that never established an authority is deleted the same way.
   */
  async markDeleted(): Promise<void> {
    this.applyDeleted(true, Date.now());
    const values = await this.ctx.storage.get([DELETED_KEY, IDENTITY_KEY, RECORD_KEY]);
    const alreadyDeleted = values.get(DELETED_KEY) !== undefined;
    const hadIdentity = this.parseIdentity(values.get(IDENTITY_KEY)) !== undefined;
    const hadAuthority = this.parseRecord(values.get(RECORD_KEY)) !== undefined;
    if (!alreadyDeleted) await this.ctx.storage.put(DELETED_KEY, { deletedAt: Date.now() });
    await this.ctx.storage.delete([
      RECORD_KEY,
      UNADOPTABLE_UNTIL_KEY,
      IDENTITY_KEY,
      CHILD_WORKTREE_INDEX_READY_KEY,
    ]);
    for (const prefix of [CHILD_PREFIX, CHILD_WORKTREE_PREFIX]) {
      for (;;) {
        const batch = await this.ctx.storage.list({ prefix, limit: 128 });
        if (batch.size === 0) break;
        await this.ctx.storage.delete([...batch.keys()]);
      }
    }
    this.applyDeleted(true, Date.now());
    if (!alreadyDeleted) {
      this.lifecycleDiagnostic(
        hadIdentity || hadAuthority ? 'workspace_deleted' : 'workspace_deleted_unestablished'
      );
    }
  }

  private async liveAuthority<T>(
    authority: unknown,
    renew: (input: LiveRenewalInput) => Promise<T>
  ): Promise<LiveAuthority<T>> {
    const record = await this.record();
    assertWorkspaceAuthority(record, authority);
    const live = await this.renewLive(record, renew);
    assertWorkspaceAuthority(live.record, authority);
    return live;
  }

  /**
   * Runs the stored delegation's renewal checks, which recheck the owner,
   * organization membership, credential pepper and admitting device session in
   * the database, and signs only what `renew` asks for. A failed binding
   * persists the revocation. The record must be unchanged after the check.
   */
  private async renewLive<T>(
    record: WorkspaceAuthorityRecord,
    renew: (input: LiveRenewalInput) => Promise<T>
  ): Promise<LiveAuthority<T>> {
    let value: T;
    try {
      value = await renew({
        authorization: record.authorization,
        secret: await this.secret(),
        connectionString: this.env.HYPERDRIVE.connectionString,
        onBindingRejected: reason => this.diagnostic('binding_check', reason),
      });
    } catch (error) {
      if (error instanceof RuntimeAuthorizationRevokedError) {
        await this.revokeIfCurrent(record.authorization.id);
        throw denied();
      }
      if (error instanceof RuntimeAuthorizationExpiredError) throw denied();
      throw error;
    }
    return { record: await this.requireUnchanged(record), value };
  }

  private async delegate(
    record: WorkspaceAuthorityRecord,
    resourceId: string,
    authority?: CloudAgentAuthority
  ): Promise<DelegatedRuntimeTokens & { seal: string }> {
    const now = Date.now();
    const delegated = deriveWorkspaceRuntimeAuthorization(record, resourceId, now);
    const secret = await this.secret();
    let tokens: RuntimeTokens;
    try {
      ({ tokens } = await renewRuntimeAuthorization({
        authorization: delegated,
        secret,
        connectionString: this.env.HYPERDRIVE.connectionString,
        audienceMode: 'per-destination',
        onBindingRejected: reason => this.diagnostic('binding_check', reason),
      }));
    } catch (error) {
      if (error instanceof RuntimeAuthorizationRevokedError) {
        await this.revokeIfCurrent(record.authorization.id);
        throw denied();
      }
      if (error instanceof RuntimeAuthorizationExpiredError) throw denied();
      throw error;
    }
    const current = await this.requireUnchanged(record);
    if (authority !== undefined) assertWorkspaceAuthority(current, authority);
    return {
      ...issuedRuntimeTokens(tokens),
      seal: await sealRuntimeAuthorization(delegated, secret),
    };
  }

  private async requireUnchanged(
    record: WorkspaceAuthorityRecord
  ): Promise<WorkspaceAuthorityRecord> {
    const { record: current, deleted } = await this.readRecordAndDeleted();
    if (
      deleted ||
      current === undefined ||
      current.authorization.id !== record.authorization.id ||
      workspaceAuthorityUnavailableReason(current, Date.now()) !== undefined
    ) {
      throw denied();
    }
    return current;
  }

  private async revokeIfCurrent(authorizationId: string): Promise<void> {
    const current = await this.readRecord();
    if (current?.authorization.id !== authorizationId || current.authorization.state !== 'active') {
      return;
    }
    const revoked = WorkspaceAuthorityRecordSchema.parse({
      ...current,
      authorization: { ...current.authorization, state: 'revoked' },
    });
    if (!this.putUnlessDeleted({ [RECORD_KEY]: revoked })) return;
    this.diagnostic('workspace_authority', 'revocation_persisted');
  }

  /** The stored record, adopting it once from the chat that created the workspace. */
  private async record(): Promise<WorkspaceAuthorityRecord | undefined> {
    const now = Date.now();
    if (
      this.cachedDeleted !== null &&
      this.cachedDeleted.expiresAt > now &&
      this.cachedDeleted.value
    ) {
      return undefined;
    }
    if (this.cachedRecord !== null && this.cachedRecord.expiresAt > now) {
      return this.cachedRecord.value;
    }
    const {
      record: stored,
      unadoptableUntil,
      deleted,
    } = await this.readStableValues(
      [DELETED_KEY, RECORD_KEY, UNADOPTABLE_UNTIL_KEY],
      ({ values, readAt, deleted }) => {
        if (deleted) {
          this.applyDeleted(true, readAt);
          return { record: undefined, unadoptableUntil: undefined, deleted: true };
        }
        this.cachedDeleted = { value: false, expiresAt: readAt + AUTHORITY_CACHE_TTL_MS };
        const record = this.parseRecord(values.get(RECORD_KEY));
        this.cacheRecord(record, readAt);
        return { record, unadoptableUntil: values.get(UNADOPTABLE_UNTIL_KEY), deleted: false };
      }
    );
    if (deleted) return undefined;
    if (stored !== undefined) return stored;
    if (typeof unadoptableUntil === 'number' && unadoptableUntil > Date.now()) return undefined;
    this.adopting ??= this.adoptFromAnchor().finally(() => {
      this.adopting = null;
    });
    return this.adopting;
  }

  /**
   * Adopts the creating chat's authorization and child registry. Runs only for
   * a workspace without a record; the anchor is the canonical workspace chat,
   * never a sibling.
   */
  private async adoptFromAnchor(): Promise<WorkspaceAuthorityRecord | undefined> {
    if (this.ownerId === null || this.workspaceSessionId === null) return undefined;
    const ownerId = this.ownerId;
    const workspaceSessionId = this.workspaceSessionId;
    const seed = await readWorkspaceAuthoritySeed(
      getSandboxSessionStub(this.env, ownerId, workspaceSessionId)
    );
    const record = seed === null ? undefined : workspaceAuthorityFromAnchor(seed, Date.now());
    if (
      seed === null ||
      record === undefined ||
      record.workspaceSessionId !== workspaceSessionId ||
      record.ownerId !== ownerId
    ) {
      this.diagnostic('workspace_authority', 'workspace_unestablished');
      this.putUnlessDeleted({ [UNADOPTABLE_UNTIL_KEY]: Date.now() + UNADOPTABLE_RECHECK_MS });
      return undefined;
    }
    const { existing, identity, deleted } = await this.readStableValues(
      [DELETED_KEY, RECORD_KEY, IDENTITY_KEY],
      ({ values, readAt, deleted }) => {
        if (deleted) {
          this.applyDeleted(true, readAt);
          return { existing: undefined, identity: undefined, deleted: true };
        }
        this.cachedDeleted = { value: false, expiresAt: readAt + AUTHORITY_CACHE_TTL_MS };
        const existing = this.parseRecord(values.get(RECORD_KEY));
        this.cacheRecord(existing, readAt);
        return {
          existing,
          identity: this.parseIdentity(values.get(IDENTITY_KEY)),
          deleted: false,
        };
      }
    );
    if (deleted) return undefined;
    if (existing !== undefined) return existing;
    // A workspace-first sandbox recorded its identity before any chat. Only the
    // same owner, tenant and worktree may adopt authority, so a first chat from
    // another scope cannot take over the workspace.
    if (
      identity !== undefined &&
      (identity.ownerId !== record.ownerId ||
        identity.organizationId !== record.organizationId ||
        identity.worktreeId !== record.worktreeId)
    ) {
      this.lifecycleDiagnostic('workspace_identity_mismatch');
      this.putUnlessDeleted({ [UNADOPTABLE_UNTIL_KEY]: Date.now() + UNADOPTABLE_RECHECK_MS });
      return undefined;
    }
    const entries: Record<string, unknown> = {};
    let childCount = 0;
    for (const child of seed.children) {
      const parsed = childRegistrationSchema.safeParse(child);
      if (!parsed.success || parsed.data.cloudAgentSessionId === workspaceSessionId) continue;
      childCount += 1;
      const entry = childEntrySchema.parse({
        ...(parsed.data.initialMessageId === undefined
          ? {}
          : { initialMessageId: parsed.data.initialMessageId }),
        ...(parsed.data.worktreeId === undefined ? {} : { worktreeId: parsed.data.worktreeId }),
        createdAt: record.establishedAt,
      });
      entries[`${CHILD_PREFIX}${parsed.data.cloudAgentSessionId}`] = entry;
      if (entry.worktreeId !== undefined) {
        entries[`${CHILD_WORKTREE_PREFIX}${entry.worktreeId}:${parsed.data.cloudAgentSessionId}`] =
          entry;
      }
    }
    entries[RECORD_KEY] = record;
    entries[CHILD_WORKTREE_INDEX_READY_KEY] = true;
    if (!this.putUnlessDeleted(entries)) return undefined;
    await this.ctx.storage.delete(UNADOPTABLE_UNTIL_KEY);
    logger
      .withFields({ workspaceSessionId, children: childCount })
      .info('Workspace Cloud Agent authority adopted from its creating chat');
    return record;
  }

  private async readRecord(): Promise<WorkspaceAuthorityRecord | undefined> {
    return this.readStableValues([RECORD_KEY, DELETED_KEY], ({ values, readAt, deleted }) => {
      if (deleted) {
        this.applyDeleted(true, readAt);
        return undefined;
      }
      const record = this.parseRecord(values.get(RECORD_KEY));
      this.cacheRecord(record, readAt);
      return record;
    });
  }

  private async readRecordAndDeleted(): Promise<{
    record: WorkspaceAuthorityRecord | undefined;
    deleted: boolean;
  }> {
    return this.readStableValues([RECORD_KEY, DELETED_KEY], ({ values, readAt: now, deleted }) => {
      if (deleted) {
        this.applyDeleted(true, now);
        return { record: undefined, deleted: true };
      }
      this.cachedDeleted = { value: false, expiresAt: now + AUTHORITY_CACHE_TTL_MS };
      const record = this.parseRecord(values.get(RECORD_KEY));
      this.cacheRecord(record, now);
      return { record, deleted: false };
    });
  }

  /**
   * Reads keys together and invokes `consume` synchronously in the same
   * continuation with a snapshot that is still current, or a synchronous
   * re-read if a mutation committed while the batched read was in flight.
   * Caches must only be written from `consume`, so a concurrent invalidation
   * cannot interleave between the snapshot validation and the cache update.
   */
  private async readStableValues<T>(
    keys: readonly string[],
    consume: (snapshot: { values: Map<string, unknown>; readAt: number; deleted: boolean }) => T
  ): Promise<T> {
    const epoch = this.mutationEpoch;
    const values = await this.ctx.storage.get([...keys]);
    const readAt = Date.now();
    const markedDeleted = this.cachedDeleted?.value === true;
    const { kv } = this.ctx.storage;
    if (this.mutationEpoch === epoch) {
      const deleted =
        markedDeleted || kv.get(DELETED_KEY) !== undefined || values.get(DELETED_KEY) !== undefined;
      return consume({ values, readAt, deleted });
    }
    const current = new Map<string, unknown>();
    for (const key of keys) current.set(key, kv.get(key));
    return consume({
      values: current,
      readAt: Date.now(),
      deleted:
        markedDeleted ||
        kv.get(DELETED_KEY) !== undefined ||
        current.get(DELETED_KEY) !== undefined,
    });
  }

  private parseRecord(value: unknown): WorkspaceAuthorityRecord | undefined {
    const parsed = WorkspaceAuthorityRecordSchema.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.ownerId !== this.ownerId ||
      parsed.data.workspaceSessionId !== this.workspaceSessionId
    ) {
      return undefined;
    }
    return parsed.data;
  }

  private cacheRecord(record: WorkspaceAuthorityRecord | undefined, now: number): void {
    this.cachedRecord =
      record === undefined ? null : { value: record, expiresAt: now + AUTHORITY_CACHE_TTL_MS };
  }

  private applyDeleted(deleted: true, now: number): void {
    this.mutationEpoch += 1;
    this.cachedDeleted = { value: deleted, expiresAt: now + AUTHORITY_CACHE_TTL_MS };
    this.cachedRecord = null;
    this.cachedChildWorktreeIndexReady = null;
  }

  private async readIdentity(): Promise<WorkspaceIdentityRecord | undefined> {
    return this.parseIdentity(await this.ctx.storage.get(IDENTITY_KEY));
  }

  private parseIdentity(value: unknown): WorkspaceIdentityRecord | undefined {
    const parsed = WorkspaceIdentityRecordSchema.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.ownerId !== this.ownerId ||
      parsed.data.workspaceSessionId !== this.workspaceSessionId
    ) {
      return undefined;
    }
    return parsed.data;
  }

  private refuseEstablishment(reason: WorkspaceLifecycleReason): 'denied' {
    this.lifecycleDiagnostic(reason);
    return 'denied';
  }

  private lifecycleDiagnostic(reason: WorkspaceLifecycleReason): void {
    try {
      logger
        .withFields({ event: 'cloud_agent_workspace_lifecycle', reason })
        .info('Cloud Agent workspace lifecycle');
    } catch {
      // Logging must not change lifecycle decisions.
    }
  }

  /**
   * Writes every entry, or none once the workspace is deleted. The check and
   * the writes are one synchronous step, so a deletion running at the same time
   * either refuses them or sweeps them.
   */
  private putUnlessDeleted(entries: Record<string, unknown>): boolean {
    const { kv } = this.ctx.storage;
    const now = Date.now();
    if (kv.get(DELETED_KEY) !== undefined) {
      this.applyDeleted(true, now);
      return false;
    }
    this.mutationEpoch += 1;
    for (const [key, value] of Object.entries(entries)) kv.put(key, value);
    this.cachedDeleted = { value: false, expiresAt: now + AUTHORITY_CACHE_TTL_MS };
    if (Object.hasOwn(entries, RECORD_KEY)) {
      this.cacheRecord(this.parseRecord(entries[RECORD_KEY]), now);
    }
    return true;
  }

  private async isDeleted(): Promise<boolean> {
    const now = Date.now();
    if (this.cachedDeleted !== null && this.cachedDeleted.expiresAt > now) {
      return this.cachedDeleted.value;
    }
    return this.readStableValues([DELETED_KEY], ({ readAt, deleted }) => {
      if (deleted) {
        this.applyDeleted(true, readAt);
      } else {
        this.cachedDeleted = { value: false, expiresAt: readAt + AUTHORITY_CACHE_TTL_MS };
      }
      return deleted;
    });
  }

  private async secret(): Promise<string> {
    const secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).catch(
      () => null
    );
    if (!secret) throw new Error('Authentication unavailable');
    return secret;
  }

  private diagnostic(
    stage: Parameters<typeof logRuntimeAuthorizationDiagnostic>[1],
    reason: Parameters<typeof logRuntimeAuthorizationDiagnostic>[2]
  ): void {
    logRuntimeAuthorizationDiagnostic(this.workspaceSessionId ?? undefined, stage, reason);
  }
}
