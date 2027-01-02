import { z } from 'zod';
import {
  cloudAgentChildSessionLineageSchema,
  cloudAgentSessionIdSchema,
} from './cloud-agent-session-scope';
import { type PublishCloudAgentSessionLiveStateParams } from './cloud-agent-live-state';
import {
  cloudAgentWorktreeIdSchema,
  type CloudAgentWorktreeId,
} from './cloud-agent-worktree-scope';
import { sessionIdSchema, storedSessionIdSchema } from './kilo-session-id';
import { MESSAGE_ID_PREFIX, storedMessageIdSchema } from './message-id';
import { NATIVE_PART_ID_SUFFIX_PATTERN, NATIVE_PART_ID_TAIL_PATTERN } from './kilo2-conversation';
import { MAX_GIT_BRANCH_LENGTH } from './git-branch';
import { fullCommitShaCaseInsensitiveSchema, fullCommitShaSchema } from './git-commit';
import { MAX_GIT_URL_LENGTH } from './session-fields';
import { needsPartTextRepair } from './part-text';
import { sessionLiveSummarySchema } from './session-live-summary';
import { cloudAgentSandboxIdSchema } from './sandbox-id';
import { tokenUsageSchema } from './token-usage';
import { agentPermissionActionSchema } from './agent-permissions';
import { TOOL_EXECUTION_STATUSES } from './tool-execution-status';

export { cloudAgentSessionIdSchema, cloudAgentWorktreeIdSchema, type CloudAgentWorktreeId };

/**
 * Longest session title the rename endpoint accepts, in UTF-16 code units.
 * Shared by the RPC contract, web rename validation, and mobile rename inputs.
 */
export const SESSION_TITLE_MAX_LENGTH = 200;

export const sessionTitleSchema = z.string().trim().min(1).max(SESSION_TITLE_MAX_LENGTH);

export const statusTransitionIdSchema = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/**
 * The Session DO's projection of a Cloud Agent session into its `cli_sessions_v2` row. Kilo v2
 * has no session-ingest client, so this is also how its transcript activity, native renames,
 * session card summary and cost reach the row: `lastActivityAt` only moves forward, and
 * `rename` is present only while a native rename is undelivered. A rename rides every
 * publication from the first one that carried it, named by `rename.transitionId`, until one is
 * delivered. Ingest applies it only while the stored status transition is older than
 * `rename.transitionId`, so a late publication and a repeat after delivery cannot replace a newer
 * title. A first delivery that has not landed still can, because a user rename carries no
 * ordering signal.
 *
 * `liveSummary` and `totalCostMicrodollars` are present only for a Kilo v2 transcript; Kilo v1
 * keeps reporting both through its ingest client. Ingest writes the summary with the status
 * transition, so a late older publication cannot replace a newer summary, and moves the cost
 * forward only, as it does for a Kilo v1 report. A publication whose `transitionId` is not newer
 * than the stored one counts as stale and its summary is dropped, so every summary change must
 * carry a new `transitionId`.
 *
 * `gitBranch` is the branch the wrapper observed checked out. Ingest applies it as a normal
 * metadata change, so it also updates the worktree row and notifies the user's browser even
 * when the status itself did not change.
 *
 * The schema is strict: a receiver that predates a field rejects the whole publication, status
 * included. Deploy a new field to the receiver before any sender sends it, and do not roll the
 * receiver back past a sender that sends it.
 */
export const publishCloudAgentSessionStatusSchema = z
  .object({
    sessionId: sessionIdSchema,
    kiloUserId: z.string().min(1),
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    status: z.enum(['busy', 'retry', 'question', 'permission', 'idle', 'failed']),
    occurredAt: z.iso.datetime(),
    transitionId: statusTransitionIdSchema,
    lastActivityAt: z.iso.datetime().optional(),
    gitBranch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
    rename: z
      .object({ title: sessionTitleSchema, transitionId: statusTransitionIdSchema })
      .strict()
      .optional(),
    liveSummary: sessionLiveSummarySchema.optional(),
    totalCostMicrodollars: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type PublishCloudAgentSessionStatusParams = z.infer<
  typeof publishCloudAgentSessionStatusSchema
>;

/** The Kilo runtime that ran a turn; shared by ingest, queue reports, and telemetry. */
export const RUNTIME_HARNESSES = ['kilo', 'kilo2'] as const;
export type RuntimeHarness = (typeof RUNTIME_HARNESSES)[number];
export const runtimeHarnessSchema = z.enum(RUNTIME_HARNESSES);

export const recordCloudAgentSessionHarnessSchema = z
  .object({
    sessionId: sessionIdSchema,
    kiloUserId: z.string().min(1),
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    runtimeHarness: runtimeHarnessSchema,
  })
  .strict();
export type RecordCloudAgentSessionHarnessParams = z.infer<
  typeof recordCloudAgentSessionHarnessSchema
>;

/**
 * `cli_sessions_v2.version` of a Cloud Agent session once its runtime is known.
 * `0` means unknown: rows from before this record, native CLI rows, and Cloud
 * Agent rows that have not delivered a message to a ready sandbox yet.
 */
export const CLI_SESSION_VERSION_BY_RUNTIME_HARNESS = {
  kilo: 1,
  kilo2: 2,
} as const satisfies Record<RuntimeHarness, number>;

const cloudAgentSessionTitleTargetSchema = z.object({
  sessionId: sessionIdSchema,
  kiloUserId: z.string().min(1),
  cloudAgentSessionId: cloudAgentSessionIdSchema,
});

// Strip-mode, as the parameter objects these replace always were: an extra key
// is dropped rather than rejected, so naming the schemas changes no caller.
export const setGeneratedTitleForCloudAgentSchema = cloudAgentSessionTitleTargetSchema.extend({
  title: sessionTitleSchema,
});
export type SetGeneratedTitleForCloudAgentParams = z.infer<
  typeof setGeneratedTitleForCloudAgentSchema
>;

export const canGenerateTitleForCloudAgentSchema = cloudAgentSessionTitleTargetSchema;
export type CanGenerateTitleForCloudAgentParams = z.infer<
  typeof canGenerateTitleForCloudAgentSchema
>;

export const cloudAgentWorktreeLocationSchema = z
  .object({
    sandboxId: cloudAgentSandboxIdSchema,
    provider: z.enum(['cloudflare', 'vercel', 'cloudflare-containers', 'aws']),
  })
  .strict();
export type CloudAgentWorktreeLocation = z.infer<typeof cloudAgentWorktreeLocationSchema>;

/**
 * Registers a workspace before its first chat. The row and its initial runtime
 * location are written together so deletion can find the sandbox. A retry must
 * match the stored owner, tenant, workspace version, initial location and checkout.
 */
export const registerCloudAgentWorkspaceSchema = z
  .object({
    worktreeId: cloudAgentWorktreeIdSchema,
    kiloUserId: z.string().min(1),
    organizationId: z.uuid().optional(),
    sandboxId: cloudAgentWorktreeLocationSchema.shape.sandboxId,
    sandboxProvider: cloudAgentWorktreeLocationSchema.shape.provider,
    name: z.string().min(1).max(200).optional(),
    gitUrl: z.string().min(1).max(MAX_GIT_URL_LENGTH).optional(),
    gitBranch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
    baseBranch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
    baseSha: fullCommitShaCaseInsensitiveSchema.optional(),
    parentWorktreeId: cloudAgentWorktreeIdSchema.optional(),
  })
  .strict();
export type RegisterCloudAgentWorkspaceParams = z.input<typeof registerCloudAgentWorkspaceSchema>;

export const registerCloudAgentWorkspaceRejectionSchema = z.enum([
  'organization_access_denied',
  'workspace_identity_conflict',
  'workspace_deleting',
]);
export type RegisterCloudAgentWorkspaceRejection = z.infer<
  typeof registerCloudAgentWorkspaceRejectionSchema
>;

export type RegisterCloudAgentWorkspaceResult =
  | { status: 'ready'; created: boolean }
  | { status: 'rejected'; code: RegisterCloudAgentWorkspaceRejection };

// Persist the caller's original ID, including IDs that predate the workspace_<uuid> shape.
const persistedCloudAgentSessionIdSchema = z.string().min(1);

/**
 * One member chat of a workspace, as persisted in
 * `cloud_agent_worktrees.session_manifest`. An entry is immutable once written: a chat is
 * appended when it is created and the entry is removed only when that chat or the workspace is
 * deleted. The order is creation order, so the manifest is the complete membership list and does
 * not depend on `tab_order`, which omits newly created chats.
 */
export const worktreeSessionManifestEntrySchema = z
  .object({
    sessionId: sessionIdSchema,
    cloudAgentSessionId: persistedCloudAgentSessionIdSchema,
    createdAt: z.iso.datetime(),
  })
  .strict();
export type WorktreeSessionManifestEntry = z.infer<typeof worktreeSessionManifestEntrySchema>;

/** Keep the Session Ingest provider value stable across independent Worker deployments. */
export function cloudAgentWorktreeProvider(
  provider: CloudAgentWorktreeLocation['provider'] | 'aws-ec2'
): CloudAgentWorktreeLocation['provider'] {
  return provider === 'aws-ec2' ? 'aws' : provider;
}

/**
 * A `create_cloud` operation ledger's workspace allocation. Ledgers persist the
 * raw sandbox provider (`aws-ec2` for AWS), while runtime locations store the
 * normalized provider. One schema normalizes both readers of those ledgers so
 * they cannot drift apart.
 */
export const cloudAgentWorktreeLedgerLocationSchema = z.object({
  cloudAgentSessionId: z.string().min(1),
  sandboxId: cloudAgentWorktreeLocationSchema.shape.sandboxId,
  sandboxProvider: z
    .union([cloudAgentWorktreeLocationSchema.shape.provider, z.literal('aws-ec2')])
    .transform(cloudAgentWorktreeProvider),
});
export type CloudAgentWorktreeLedgerLocation = z.infer<
  typeof cloudAgentWorktreeLedgerLocationSchema
>;
export const WORKTREE_RUNTIME_HISTORY_UNAVAILABLE = 'worktree_runtime_history_unavailable';
export const WORKTREE_UNREGISTERED_CHILD_SESSIONS = 'worktree_unregistered_child_sessions';
export const WORKTREE_CHILD_LINEAGE_CONFLICT = 'worktree_child_lineage_conflict';
export const WORKTREE_MEMBERSHIP_CHANGED = 'worktree_membership_changed';

export const cloudAgentWorktreeDeletionManifestSchema = z
  .object({
    version: z.literal(1),
    sessions: z.array(
      z
        .object({
          sessionId: sessionIdSchema,
          cloudAgentSessionId: persistedCloudAgentSessionIdSchema.nullable(),
        })
        .strict()
    ),
    completedRuntimeLocations: z.array(cloudAgentWorktreeLocationSchema).optional(),
  })
  .strict();
export type CloudAgentWorktreeDeletionManifest = z.infer<
  typeof cloudAgentWorktreeDeletionManifestSchema
>;

export const cloudAgentWorktreeDeletionSchema = z
  .object({
    worktreeId: cloudAgentWorktreeIdSchema,
    kiloUserId: z.string().min(1),
    organizationId: z.uuid().optional(),
  })
  .strict();
export type CloudAgentWorktreeDeletionParams = z.infer<typeof cloudAgentWorktreeDeletionSchema>;

export const beginCloudAgentWorktreeDeletionSchema = cloudAgentWorktreeDeletionSchema
  .extend({
    // Begin-only precondition: the worktree must still have exactly one root
    // session and it must be this session. Descendants are allowed.
    onlyIfSoleSessionId: sessionIdSchema.optional(),
    // Set only by the server-derived scoped delete. A completed tombstone must
    // prove it belongs to this sole root before replaying success.
    requireSoleRootProof: z.boolean().optional(),
    // Controller-supplied locations must still match a current member under the journal lock.
    inspectedRuntimeLocations: z
      .array(
        z.object({
          sessionId: sessionIdSchema,
          cloudAgentSessionId: persistedCloudAgentSessionIdSchema,
          location: cloudAgentWorktreeLocationSchema,
        })
      )
      .optional(),
  })
  .strict();
export type BeginCloudAgentWorktreeDeletionParams = z.infer<
  typeof beginCloudAgentWorktreeDeletionSchema
>;

export const cloudAgentWorktreeDeletionStateSchema = z
  .object({
    completed: z.boolean(),
    manifest: cloudAgentWorktreeDeletionManifestSchema,
    runtimeLocations: z.array(cloudAgentWorktreeLocationSchema),
  })
  .strict();
export type CloudAgentWorktreeDeletionState = z.infer<typeof cloudAgentWorktreeDeletionStateSchema>;

export type CloudAgentWorktreeDeletionResult = {
  success: true;
  deletedSessionIds: string[];
};

export const retireCloudAgentWorktreeIfSoleMemberSchema = cloudAgentWorktreeDeletionSchema
  .extend({
    cloudAgentSessionId: persistedCloudAgentSessionIdSchema,
  })
  .strict();
export type RetireCloudAgentWorktreeIfSoleMemberParams = z.infer<
  typeof retireCloudAgentWorktreeIfSoleMemberSchema
>;

export const retireCloudAgentWorktreeIfSoleMemberResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('exclusive') }).strict(),
  z.object({ kind: z.literal('shared') }).strict(),
  z.object({ kind: z.literal('unresolved') }).strict(),
]);
export type RetireCloudAgentWorktreeIfSoleMemberResult = z.infer<
  typeof retireCloudAgentWorktreeIfSoleMemberResultSchema
>;

export const recordCloudAgentWorktreeCleanupSchema = cloudAgentWorktreeDeletionSchema
  .extend({
    runtimeLocations: z.array(cloudAgentWorktreeLocationSchema).optional(),
    directory: z.string().min(1).max(4096).optional(),
    sessionIds: z.array(sessionIdSchema).optional(),
    completedRuntimeLocation: cloudAgentWorktreeLocationSchema.optional(),
    childSessions: z
      .array(
        cloudAgentChildSessionLineageSchema.extend({
          cloudAgentSessionId: persistedCloudAgentSessionIdSchema,
        })
      )
      .optional(),
  })
  .strict();
export type RecordCloudAgentWorktreeCleanupParams = z.infer<
  typeof recordCloudAgentWorktreeCleanupSchema
>;

export const canDestroyCloudAgentWorktreeSandboxSchema = cloudAgentWorktreeDeletionSchema
  .extend({
    location: cloudAgentWorktreeLocationSchema,
    releasedWorktreeIds: z.array(cloudAgentWorktreeIdSchema).optional(),
  })
  .strict();
export type CanDestroyCloudAgentWorktreeSandboxParams = z.infer<
  typeof canDestroyCloudAgentWorktreeSandboxSchema
>;

export const unresolvedCloudAgentSandboxOwnerSchema = z
  .object({
    worktreeId: cloudAgentWorktreeIdSchema.nullable(),
    organizationId: z.uuid().nullable(),
    allocationLocation: cloudAgentWorktreeLocationSchema.optional(),
    sessions: z
      .array(
        z
          .object({
            sessionId: sessionIdSchema.nullable(),
            // Read straight from the historical `cli_sessions_v2` column, which
            // still holds owner ids minted before the `workspace_` shape. This
            // reader reports foreign owners, so it must accept them rather than
            // fail the whole teardown answer.
            cloudAgentSessionId: z.string().min(1),
          })
          .strict()
      )
      .min(1),
  })
  .strict();
export type UnresolvedCloudAgentSandboxOwner = z.infer<
  typeof unresolvedCloudAgentSandboxOwnerSchema
>;

export const canDestroyCloudAgentWorktreeSandboxResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('exclusive') }).strict(),
  z.object({ kind: z.literal('shared') }).strict(),
  z
    .object({
      kind: z.literal('unresolved'),
      owners: z.array(unresolvedCloudAgentSandboxOwnerSchema).min(1),
    })
    .strict(),
]);
export type CanDestroyCloudAgentWorktreeSandboxResult = z.infer<
  typeof canDestroyCloudAgentWorktreeSandboxResultSchema
>;

/** The boundary name for the stored message-id rule; see `storedMessageIdSchema`. */
export const messageIdSchema = storedMessageIdSchema;

/**
 * The stem every SDK part id starts with, declared once so the schema, the
 * message-membership rule and the Durable Object's part-row reader cannot drift
 * apart.
 */
export const PART_ID_PREFIX = 'prt';

// Part ids become storage and item identities, so they refuse `/` and U+0000.
export const partIdSchema = z
  .string()
  .startsWith(PART_ID_PREFIX)
  .refine(id => !id.includes('/') && !id.includes('\u0000'), {
    message: 'part IDs must not contain / or U+0000',
  });
const sdkMetadataSchema = z.record(z.string(), z.unknown());

export const createSessionForCloudAgentSchema = z.object({
  sessionId: sessionIdSchema,
  kiloUserId: z.string().min(1),
  cloudAgentSessionId: persistedCloudAgentSessionIdSchema,
  preferWorkspaceAnchor: z.boolean().optional(),
  cloudAgentWorktreeId: cloudAgentWorktreeIdSchema.optional(),
  cloudAgentWorktreeLocation: cloudAgentWorktreeLocationSchema.optional(),
  /**
   * The workspace this worktree is stacked on. Recorded on the first
   * registration only; later sibling registrations leave it untouched.
   */
  parentWorktreeId: cloudAgentWorktreeIdSchema.optional(),
  /**
   * The branch the new working branch starts from. Omitted means the default
   * branch, or the stacked parent's branch when `parentWorktreeId` is set.
   */
  baseBranch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
  /** The exact commit the working branch starts from, resolved by the web router. */
  baseSha: fullCommitShaSchema.optional(),
  /** Must be an organization the acting user is a live member of. */
  organizationId: z.uuid().optional(),
  createdOnPlatform: z.string().min(1),
  title: z.string().optional(),
  // Compatibility: old Cloud Agent workers omit gitUrl; remove after all deployed workers send it.
  gitUrl: z.string().optional(),
  /** The workspace working branch, selected before the first registration. */
  gitBranch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
  // The profile the session was prepared with, as resolved by the caller
  // (explicit pick, effective default, or repository binding). Optional and
  // nullable so a caller that predates profile recording still creates the
  // session; that row then carries no profile.
  profileId: z.string().min(1).nullable().optional(),
  // Compatibility: old callers omit this field and create empty destination
  // storage. Remove that path only when all deployed callers require cloning.
  cloneFromKiloSessionId: sessionIdSchema.optional(),
  // Inclusive cut for a clone: keep messages with ID <= this ID (and their
  // parts) and drop the session diff. Only meaningful with cloneFromKiloSessionId.
  cloneUpToMessageId: messageIdSchema.optional(),
});
export type CreateSessionForCloudAgentParams = z.input<typeof createSessionForCloudAgentSchema>;

/**
 * Stable clone rejection codes returned by `createSessionForCloudAgent` when
 * the destination clone cannot be created. The codes are a contract: add new
 * codes, never rename or remove an existing one.
 */
export type SessionCloneRejectionCode =
  | 'source_access_denied'
  | 'organization_access_denied'
  | 'organization_mismatch'
  | 'malformed_source_data'
  | 'missing_source_body'
  | 'source_digest_changed'
  | 'destination_conflict'
  | 'clone_setup_failed'
  | 'clone_cut_not_found'
  | 'session_retired';

/**
 * Clone acknowledgement carried by the `ready` result. `sessionId` is the
 * destination session that now owns the cloned transcript; `copiedItemCount`
 * is the number of ingest rows copied (0 for an empty source).
 */
export type SessionCloneAcknowledgement = {
  sessionId: string;
  copiedItemCount: number;
};

/**
 * Discriminated result of `createSessionForCloudAgent`. Old callers can ignore
 * the returned value; new clone callers must require the `ready`
 * acknowledgement and treat a missing acknowledgement (an old worker that
 * still returns `undefined`) as service-unavailable.
 */
export type CreateSessionForCloudAgentResult =
  | {
      status: 'ready';
      clone: SessionCloneAcknowledgement;
      cloudAgentSessionId?: string;
    }
  | { status: 'in_progress' }
  | { status: 'rejected'; code: SessionCloneRejectionCode };

export const deleteSessionForCloudAgentSchema = z.object({
  sessionId: sessionIdSchema,
  kiloUserId: z.string().min(1),
  onlyIfEmpty: z.boolean().optional(),
  // When set, the delete is a clone rollback: the destination row, clone DO
  // stage, and its R2 bodies are cleared only when the destination clone
  // matches this source. Never clears a session that belongs to another source.
  cloneSourceSessionId: sessionIdSchema.optional(),
});
export type DeleteSessionForCloudAgentParams = z.input<typeof deleteSessionForCloudAgentSchema>;

/**
 * Stable conflict returned when a destructive session delete would remove the
 * last hosted root session of an active workspace. Removing the final root is
 * only allowed through the separate whole-workspace deletion operation.
 */
export const WORKSPACE_REQUIRES_ROOT_SESSION = 'workspace_requires_root_session';
/** Stable conflict returned while a workspace is being destructively deleted. */
export const WORKSPACE_DELETING = 'workspace_deleting';
/** Stable conflict returned when a session creation with the same key is still in flight. */
export const CREATION_IN_PROGRESS_MESSAGE = 'creation_in_progress';
/** Stable conflict returned when an operation with the same key is still in flight. */
export const OPERATION_IN_PROGRESS_MESSAGE = 'operation_in_progress';
/** Stable conflict returned when an operation key is reused for different intent. */
export const OPERATION_KEY_REUSE_MISMATCH_MESSAGE = 'operation_key_reuse_mismatch';
/** Stable rejection returned when a worktree chat source cannot be cloned. */
export const WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE = 'worktree_source_not_eligible';
/** Stable rejection returned when creating a worktree chat fails. */
export const WORKTREE_CHAT_CREATION_FAILED_MESSAGE = 'worktree_chat_creation_failed';
/** Stable rejection returned when registering a worktree chat session fails. */
export const WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE = 'worktree_chat_registration_failed';
/** Stable conflict returned when a workspace cannot serve another root session. */
export const WORKSPACE_UNAVAILABLE = 'workspace_unavailable';
/** Stable conflict returned when a workspace's derived identity is inconsistent. */
export const WORKSPACE_IDENTITY_CONFLICT = 'workspace_identity_conflict';
export const PERSONAL_SESSION_TENANT_CONFLICT = 'personal_session_tenant_conflict';
/**
 * Stable retryable conflict returned when a personal session delete loses a
 * concurrent write-write race or exhausts serialization retries; the caller may
 * retry the same request.
 */
export const SESSION_DELETE_RETRY = 'session_delete_retry';

export const deleteHostedWorkspaceSessionSchema = z
  .object({
    kiloUserId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema,
    sessionId: sessionIdSchema,
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    requirePersonalSubtree: z.literal(true).optional(),
    /**
     * The workspace tenant, so the caller can still tombstone the session in Session Sync after
     * the PostgreSQL row is gone. The workspace row survives a single chat delete.
     */
    organizationId: z.uuid().optional(),
  })
  .strict();
export type DeleteHostedWorkspaceSessionParams = z.input<typeof deleteHostedWorkspaceSessionSchema>;

export type DeleteHostedWorkspaceSessionResult = {
  success: true;
  sessionId: string;
  deletedSessionIds: string[];
  /**
   * True when the committed hosted tombstone is still pending. The scheduled Session Ingest sweep
   * retries it; the caller must continue with runtime teardown and report pending cleanup.
   */
  hostedCleanupPending: boolean;
};

export const assertHostedWorkspaceSessionDeletableSchema = z
  .object({
    kiloUserId: z.string().min(1),
    sessionId: sessionIdSchema,
    cloudAgentSessionId: cloudAgentSessionIdSchema,
  })
  .strict();
export type AssertHostedWorkspaceSessionDeletableParams = z.input<
  typeof assertHostedWorkspaceSessionDeletableSchema
>;

export const managedPersonalSessionDeleteSchema =
  assertHostedWorkspaceSessionDeletableSchema.extend({
    generation: z.uuid().nullable(),
  });
export type ManagedPersonalSessionDeleteParams = z.input<typeof managedPersonalSessionDeleteSchema>;

export type AssertHostedWorkspaceSessionDeletableResult = {
  /** The workspace whose final-root invariant was checked, if any. */
  workspaceId: CloudAgentWorktreeId | null;
};

/**
 * The tenant a hosted CLI caller is bound to: an organization, or `null` for the caller's
 * personal sessions only. The tenant-scoped RPC methods take it as their first argument, so a
 * receiver without them fails the call instead of ignoring the tenant.
 */
export const hostedTenantOrganizationIdSchema = z.uuid().nullable();
export type HostedTenantOrganizationId = z.input<typeof hostedTenantOrganizationIdSchema>;

export const resolveCloudAgentRootSessionSchema = z.object({
  kiloUserId: z.string().min(1),
  kiloSessionId: sessionIdSchema,
});
export type ResolveCloudAgentRootSessionForKiloSessionParams = z.input<
  typeof resolveCloudAgentRootSessionSchema
>;
export type ResolveCloudAgentRootSessionForKiloSessionResult = {
  cloudAgentSessionId: string;
} | null;

const sdkSnapshotFileDiffBaseSchema = z.object({
  file: z.string(),
  additions: z.number(),
  deletions: z.number(),
  status: z.enum(['added', 'deleted', 'modified']).optional(),
});

const sdkTokenUsageSchema = tokenUsageSchema.extend({ total: z.number().optional() });

export const kiloSdkSessionInfoSchema = z.object({
  id: sessionIdSchema,
  slug: z.string(),
  projectID: z.string(),
  workspaceID: z.string().optional(),
  directory: z.string(),
  path: z.string().optional(),
  parentID: z.string().optional(),
  summary: z
    .object({
      additions: z.number(),
      deletions: z.number(),
      files: z.number(),
      diffs: z.array(sdkSnapshotFileDiffBaseSchema).optional(),
    })
    .optional(),
  share: z.object({ url: z.string() }).optional(),
  title: z.string(),
  agent: z.string().optional(),
  model: z
    .object({
      id: z.string(),
      providerID: z.string(),
      variant: z.string().optional(),
    })
    .optional(),
  version: z.string(),
  time: z.object({
    created: z.number(),
    updated: z.number(),
    compacting: z.number().optional(),
    archived: z.number().optional(),
  }),
  permission: z
    .array(
      z.object({
        permission: z.string(),
        pattern: z.string(),
        action: agentPermissionActionSchema,
      })
    )
    .optional(),
  revert: z
    .object({
      messageID: z.string(),
      partID: z.string().optional(),
      snapshot: z.string().optional(),
      diff: z.string().optional(),
    })
    .optional(),
});
export type KiloSdkSessionInfo = z.infer<typeof kiloSdkSessionInfoSchema>;

export const kiloSdkSessionSnapshotOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pending') }),
  z.object({
    kind: z.literal('value'),
    info: kiloSdkSessionInfoSchema,
    byteLength: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal('too_large'), maximumBytes: z.number().int().positive() }),
  z.object({ kind: z.literal('retryable_failure') }),
  z.object({ kind: z.literal('invalid_data') }),
]);
export type KiloSdkSessionSnapshotOutcome = z.infer<typeof kiloSdkSessionSnapshotOutcomeSchema>;

export type CloudAgentRootSessionSnapshot = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
  snapshot: KiloSdkSessionSnapshotOutcome;
};
export type GetCloudAgentRootSessionSnapshotParams =
  ResolveCloudAgentRootSessionForKiloSessionParams;
export type GetCloudAgentRootSessionSnapshotResult = CloudAgentRootSessionSnapshot | null;

export const MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE = 100;

/**
 * Default page size for the generic `getSessionMessages` endpoint. Mobile
 * clients walk history one bounded page at a time without specifying a limit
 * most of the time; this default is applied at every layer (contract, HTTP,
 * tRPC) BEFORE the request reaches the DO so the bounded reader never falls
 * back to the legacy unbounded scan.
 */
export const DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE = 50;

const cloudAgentRootSessionsCursorTimestampSchema = z
  .string()
  .min(20)
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00(?::?00)?)$/)
  .refine(value => Number.isFinite(new Date(value).getTime()));

export const cloudAgentRootSessionsCursorSchema = z
  .object({
    version: z.literal(1),
    updatedAt: cloudAgentRootSessionsCursorTimestampSchema,
    sessionId: sessionIdSchema,
  })
  .strict();
export type CloudAgentRootSessionsCursor = z.infer<typeof cloudAgentRootSessionsCursorSchema>;

/** Carries a JSON text as the unpadded base64url an opaque cursor puts on the wire. */
function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Reads the JSON text back out of an unpadded base64url value. Callers keep the
 * pre-validation that fits their cursor — length, charset, and any canonical
 * re-encode check — and choose whether invalid UTF-8 is fatal.
 */
function decodeBase64Url(value: string, options: { fatalUtf8: boolean }): string {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const paddingLength = (4 - (base64.length % 4)) % 4;
  const binary = atob(base64 + '='.repeat(paddingLength));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: options.fatalUtf8, ignoreBOM: false }).decode(bytes);
}

const OPAQUE_CURSOR_WIRE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * One codec for every opaque cursor whose wire form is a canonical unpadded
 * base64url JSON payload: the same charset and length guard, a fatal UTF-8
 * decode, and a canonical re-encode comparison. `label` is the whole error
 * message, so each cursor family keeps its own text.
 */
function opaqueCursorCodec<S extends z.ZodType>(
  schema: S,
  label: string
): {
  encode(value: z.input<S>): string;
  decode(cursor: string): z.output<S>;
  validate(cursor: string): boolean;
} {
  function decode(cursor: string): z.output<S> {
    if (!OPAQUE_CURSOR_WIRE_PATTERN.test(cursor)) {
      throw new Error(label);
    }
    const parsed = schema.parse(JSON.parse(decodeBase64Url(cursor, { fatalUtf8: true })));
    if (encodeBase64Url(JSON.stringify(parsed)) !== cursor) {
      throw new Error(label);
    }
    return parsed;
  }
  return {
    encode: value => encodeBase64Url(JSON.stringify(schema.parse(value))),
    decode,
    validate: cursor => {
      try {
        decode(cursor);
        return true;
      } catch {
        return false;
      }
    },
  };
}

const rootSessionsCursorCodec = opaqueCursorCodec(
  cloudAgentRootSessionsCursorSchema,
  'Invalid Cloud Agent root sessions cursor'
);

export function encodeCloudAgentRootSessionsCursor(
  cursor: Omit<CloudAgentRootSessionsCursor, 'version'>
): string {
  return rootSessionsCursorCodec.encode({ version: 1, ...cursor });
}

export function decodeCloudAgentRootSessionsCursor(cursor: string): CloudAgentRootSessionsCursor {
  return rootSessionsCursorCodec.decode(cursor);
}

export function validateCloudAgentRootSessionsCursor(cursor: string): boolean {
  return rootSessionsCursorCodec.validate(cursor);
}

export const cloudAgentWorkspacesCursorSchema = z
  .object({
    version: z.literal(1),
    updatedAt: cloudAgentRootSessionsCursorTimestampSchema,
    workspaceId: cloudAgentWorktreeIdSchema,
  })
  .strict();
export type CloudAgentWorkspacesCursor = z.infer<typeof cloudAgentWorkspacesCursorSchema>;

const workspacesCursorCodec = opaqueCursorCodec(
  cloudAgentWorkspacesCursorSchema,
  'Invalid Cloud Agent workspaces cursor'
);

export function encodeCloudAgentWorkspacesCursor(
  cursor: Omit<CloudAgentWorkspacesCursor, 'version'>
): string {
  return workspacesCursorCodec.encode({ version: 1, ...cursor });
}

export function decodeCloudAgentWorkspacesCursor(cursor: string): CloudAgentWorkspacesCursor {
  return workspacesCursorCodec.decode(cursor);
}

export function validateCloudAgentWorkspacesCursor(cursor: string): boolean {
  return workspacesCursorCodec.validate(cursor);
}

type OpaqueCursorValidator = (cursor: string) => boolean;

/** Adds `<field> is not a valid <label>` when a present cursor does not validate. */
function refineCursor(
  cursor: string | undefined,
  field: string,
  label: string,
  validate: OpaqueCursorValidator,
  ctx: z.RefinementCtx
): void {
  if (cursor === undefined || validate(cursor)) return;
  ctx.addIssue({ code: 'custom', path: [field], message: `${field} is not a valid ${label}` });
}

export const listCloudAgentRootSessionsSchema = z
  .object({
    kiloUserId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema.optional(),
    limit: z.number().int().min(1).max(100).optional().default(100),
    cursor: z.string().min(1).max(256).optional(),
    start: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  })
  .strict()
  .superRefine((params, ctx) =>
    refineCursor(
      params.cursor,
      'cursor',
      'Cloud Agent root sessions cursor',
      validateCloudAgentRootSessionsCursor,
      ctx
    )
  );
export type ListCloudAgentRootSessionsParams = z.input<typeof listCloudAgentRootSessionsSchema>;
export type CloudAgentRootSessionSummary = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
  workspaceId: CloudAgentWorktreeId | null;
  userId: string;
  organizationId: string | null;
  title: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  profileId: string | null;
  createdOnPlatform: string;
  created: number;
  updated: number;
};
export type CloudAgentRootSessionsPage = {
  items: CloudAgentRootSessionSummary[];
  nextCursor: string | null;
};

export const listCloudAgentWorkspacesSchema = z
  .object({
    kiloUserId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema.optional(),
    limit: z.number().int().min(1).max(50).optional().default(50),
    sessionLimit: z.number().int().min(1).max(100).optional().default(10),
    cursor: z.string().min(1).max(256).optional(),
    repositoryUrl: z.string().min(1).max(2048).optional(),
  })
  .strict()
  .superRefine((params, ctx) =>
    refineCursor(
      params.cursor,
      'cursor',
      'Cloud Agent workspaces cursor',
      validateCloudAgentWorkspacesCursor,
      ctx
    )
  );
export type ListCloudAgentWorkspacesParams = z.input<typeof listCloudAgentWorkspacesSchema>;

export const getCloudAgentWorkspaceSchema = z
  .object({
    kiloUserId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema,
    sessionLimit: z.number().int().min(1).max(100).optional().default(100),
    sessionCursor: z.string().min(1).max(256).optional(),
  })
  .strict()
  .superRefine((params, ctx) =>
    refineCursor(
      params.sessionCursor,
      'sessionCursor',
      'Cloud Agent root sessions cursor',
      validateCloudAgentRootSessionsCursor,
      ctx
    )
  );
export type GetCloudAgentWorkspaceParams = z.input<typeof getCloudAgentWorkspaceSchema>;

export type CloudAgentWorkspaceSummary = {
  workspaceId: CloudAgentWorktreeId;
  userId: string;
  organizationId: string | null;
  name: string | null;
  repositoryProvider: 'github' | 'gitlab' | 'bitbucket' | 'git' | null;
  gitUrl: string | null;
  gitBranch: string | null;
  profileId: string | null;
  deletionState: 'active' | 'deleting' | 'deleted';
  created: number;
  updated: number;
  lastActivity: number;
  sandboxV1?: true;
  sessions: CloudAgentRootSessionSummary[];
  nextSessionCursor: string | null;
};

export type CloudAgentWorkspacesPage = {
  items: CloudAgentWorkspaceSummary[];
  nextCursor: string | null;
};

export type GetCloudAgentWorkspaceResult = CloudAgentWorkspaceSummary | null;

export const getCloudAgentWorkspaceStatusSchema = z
  .object({
    kiloUserId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema,
    authorizedWorkspace: z
      .object({
        userId: z.string().min(1),
        organizationId: z.string().nullable(),
        deletionState: z.enum(['active', 'deleting', 'deleted']),
      })
      .strict()
      .optional(),
  })
  .strict();
export type GetCloudAgentWorkspaceStatusParams = z.input<typeof getCloudAgentWorkspaceStatusSchema>;

/**
 * Passive, workspace-keyed lifecycle projection. Every value is read from
 * stored catalog/journal rows or the non-idle stored turn status of a hosted
 * root session; computing it allocates no compute, prepares no runtime and
 * opens no billing interval.
 */
export type CloudAgentWorkspaceStatus = {
  workspaceId: CloudAgentWorktreeId;
  userId: string;
  organizationId: string | null;
  deletionState: 'active' | 'deleting' | 'deleted';
  /**
   * The sandbox whose Durable Object owns this workspace's compute, or null
   * before the workspace is placed. Set for a workspace with no chat, whose
   * status cannot be read through a Session DO.
   */
  sandboxId: string | null;
  /** Hosted root or descendant sessions whose stored turn status is not idle. */
  activeSessionCount: number;
  deletion: {
    started: boolean;
    completed: boolean;
    startedAt: number | null;
    phase: 'not_started' | 'runtime_cleanup' | 'finalizing' | 'completed';
    /** Sessions the journal manifest will remove, including descendants. */
    sessionCount: number;
    runtimeLocationCount: number;
    completedRuntimeLocationCount: number;
    remainingRuntimeLocationCount: number;
    /** Populated only by a completed tombstone. */
    deletedSessionIds: string[];
  };
};
export type GetCloudAgentWorkspaceStatusResult = CloudAgentWorkspaceStatus | null;

export const sdkApiErrorSchema = z.object({
  name: z.literal('APIError'),
  data: z.object({
    message: z.string(),
    statusCode: z.number().optional(),
    isRetryable: z.boolean(),
    responseHeaders: z.record(z.string(), z.string()).optional(),
    responseBody: z.string().optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  }),
});
export type KiloSdkApiError = z.infer<typeof sdkApiErrorSchema>;

const knownSdkAssistantErrorSchema = z.discriminatedUnion('name', [
  z.object({
    name: z.literal('ProviderAuthError'),
    data: z.object({ providerID: z.string(), message: z.string() }),
  }),
  z.object({
    name: z.literal('UnknownError'),
    data: z.object({ message: z.string(), originalName: z.string().optional() }),
  }),
  z.object({ name: z.literal('MessageOutputLengthError'), data: sdkMetadataSchema }),
  z.object({ name: z.literal('MessageAbortedError'), data: z.object({ message: z.string() }) }),
  z.object({
    name: z.literal('StructuredOutputError'),
    data: z.object({ message: z.string(), retries: z.number() }),
  }),
  z.object({
    name: z.literal('ContextOverflowError'),
    data: z.object({ message: z.string(), responseBody: z.string().optional() }),
  }),
  z.object({ name: z.literal('ContentFilterError'), data: z.object({ message: z.string() }) }),
  sdkApiErrorSchema,
]);

const KNOWN_SDK_ASSISTANT_ERROR_NAMES: ReadonlySet<string> = new Set(
  knownSdkAssistantErrorSchema.options.map(option => option.shape.name.value)
);

function normalizeUnrecognizedSdkAssistantError(value: unknown): unknown {
  if (!isRecord(value) || typeof value['name'] !== 'string' || value['name'] === '') {
    return value;
  }
  const name = value['name'];
  if (KNOWN_SDK_ASSISTANT_ERROR_NAMES.has(name)) return value;
  const data = isRecord(value['data']) ? value['data'] : {};
  const message = typeof data['message'] === 'string' ? data['message'] : name;
  return { name: 'UnknownError', data: { message, originalName: name } };
}

export const sdkAssistantErrorSchema = z.preprocess(
  normalizeUnrecognizedSdkAssistantError,
  knownSdkAssistantErrorSchema
);
export type KiloSdkAssistantError = z.infer<typeof sdkAssistantErrorSchema>;

export const sdkSnapshotFileDiffSchema = sdkSnapshotFileDiffBaseSchema
  .extend({ patch: z.string() })
  .strict();
const historicalSnapshotFileDiffSchema = sdkSnapshotFileDiffBaseSchema
  .extend({
    before: z.string(),
    after: z.string(),
  })
  .strict();
export const persistedSnapshotFileDiffsSchema = z
  .array(z.union([sdkSnapshotFileDiffSchema, historicalSnapshotFileDiffSchema]))
  .transform(diffs => diffs.filter(diff => 'patch' in diff));

/**
 * One file of the cumulative session diff, as clients read it. Unknown keys
 * are stripped (not rejected) so a newer Kilo field cannot fail the read, and
 * an unknown status degrades to "no status" instead of an invalid file.
 */
export const sessionDiffFileSchema = sdkSnapshotFileDiffBaseSchema.extend({
  patch: z.string(),
  status: sdkSnapshotFileDiffBaseSchema.shape.status.catch(undefined),
});
export type SessionDiffFile = z.infer<typeof sessionDiffFileSchema>;

/** Byte bound for one read of the stored `session_diff` item. */
export const MAX_SESSION_DIFF_READ_BYTES = 8 * 1024 * 1024;

export const sessionDiffReadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('value'), files: z.array(sessionDiffFileSchema) }),
  z.object({
    kind: z.literal('too_large'),
    maximumBytes: z.number().int().positive(),
  }),
  z.object({ kind: z.literal('retryable_failure') }),
  z.object({ kind: z.literal('invalid_data') }),
]);
export type SessionDiffRead = z.infer<typeof sessionDiffReadSchema>;

export const sessionDiffResponseSchema = z.object({
  success: z.literal(true),
  // The web client historically accepted responses without the session id;
  // keep the shared schema parseable for that shape. Mobile still requires the
  // id to match the requested session.
  kiloSessionId: z.string().optional(),
  diff: sessionDiffReadSchema,
});
export type SessionDiffResponse = z.infer<typeof sessionDiffResponseSchema>;

const kiloSdkUserMessageBaseShape = {
  id: messageIdSchema,
  // The stored message's own session id, as the store addressed the session when
  // it was written. A session created before the canonical shape was issued
  // keeps its own id, so the stored transcript must still parse under it.
  sessionID: storedSessionIdSchema,
  role: z.literal('user'),
  time: z.object({ created: z.number() }),
  /**
   * Kilo extension: marks a client-materialised row not yet confirmed by the
   * server (the optimistic send-time insert and the `cloud.message.queued`
   * synthesize). Declared so a round-trip through this contract preserves the
   * flag instead of stripping it.
   */
  synthetic: z.boolean().optional(),
  format: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('text') }),
      z.object({
        type: z.literal('json_schema'),
        schema: sdkMetadataSchema,
        retryCount: z.number().optional(),
      }),
    ])
    .optional(),
  agent: z.string(),
  model: z.object({
    providerID: z.string(),
    modelID: z.string(),
    variant: z.string().optional(),
  }),
  system: z.string().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  editorContext: z
    .object({
      visibleFiles: z.array(z.string()).optional(),
      openTabs: z.array(z.string()).optional(),
      activeFile: z.string().optional(),
      shell: z.string().optional(),
    })
    .optional(),
};
const sdkUserMessageSummaryBaseShape = {
  title: z.string().optional(),
  body: z.string().optional(),
};
export const kiloSdkUserMessageSchema = z.object({
  ...kiloSdkUserMessageBaseShape,
  summary: z
    .object({
      ...sdkUserMessageSummaryBaseShape,
      diffs: z.array(sdkSnapshotFileDiffSchema),
    })
    .optional(),
});
export type KiloSdkUserMessage = z.infer<typeof kiloSdkUserMessageSchema>;

export const kiloSdkAssistantMessageSchema = z.object({
  id: messageIdSchema,
  /** Same stored-session rule as the user message above. */
  sessionID: storedSessionIdSchema,
  role: z.literal('assistant'),
  time: z.object({ created: z.number(), completed: z.number().optional() }),
  error: sdkAssistantErrorSchema.optional(),
  // The v2 display projection uses an empty parent for unparented system messages.
  parentID: z.union([messageIdSchema, z.literal('')]),
  modelID: z.string(),
  providerID: z.string(),
  mode: z.string(),
  agent: z.string(),
  path: z.object({ cwd: z.string(), root: z.string() }),
  summary: z.boolean().optional(),
  cost: z.number(),
  tokens: sdkTokenUsageSchema,
  structured: z.unknown().optional(),
  variant: z.string().optional(),
  finish: z.string().optional(),
});
export type KiloSdkAssistantMessage = z.infer<typeof kiloSdkAssistantMessageSchema>;

export const kiloSdkMessageSchema = z.discriminatedUnion('role', [
  kiloSdkUserMessageSchema,
  kiloSdkAssistantMessageSchema,
]);
export type KiloSdkMessageInfo = z.infer<typeof kiloSdkMessageSchema>;

/** A native v2 display part id: a stored message id plus the display suffix. */
export const nativePartIdSchema = storedMessageIdSchema
  .startsWith(MESSAGE_ID_PREFIX)
  .regex(NATIVE_PART_ID_TAIL_PATTERN);

/**
 * The two id families a stored part can carry: the SDK's own `prt` id, and the
 * native display id that the v2 projection retains from history and live replay.
 */
export const sdkPartIdSchema = z.union([partIdSchema, nativePartIdSchema]);

const sdkPartBaseShape = {
  id: sdkPartIdSchema,
  /** Same stored-session rule as the stored messages. */
  sessionID: storedSessionIdSchema,
  messageID: messageIdSchema,
};
const sdkPartBaseSchema = z.object(sdkPartBaseShape);
export type KiloSdkPartBase = z.infer<typeof sdkPartBaseSchema>;

export function sdkPartIdMatchesMessage(part: Pick<KiloSdkPartBase, 'id' | 'messageID'>): boolean {
  if (part.id.startsWith(PART_ID_PREFIX)) return true;
  const prefix = `${part.messageID}_`;
  return (
    part.messageID.startsWith(MESSAGE_ID_PREFIX) &&
    part.id.startsWith(prefix) &&
    NATIVE_PART_ID_SUFFIX_PATTERN.test(part.id.slice(prefix.length))
  );
}

/**
 * The identity a part is PERSISTED under: `id` + `messageID`, with no
 * `sessionID`. The ingest seam accepts a part on exactly those two fields
 * (`services/session-ingest/src/types/session-sync.ts`), the storage item id is
 * `messageID/id` (`services/session-ingest/src/util/compaction.ts`), and the
 * Durable Object's own part reader validates this same schema
 * (`services/session-ingest/src/dos/kilo-sdk-materialization.ts`,
 * `readPartIdentity`). A stored part that omits `sessionID` is therefore
 * well-formed persisted data whose body this contract's union may still not
 * understand.
 */
export const persistedSdkPartIdentitySchema = z
  .object({
    id: sdkPartIdSchema,
    messageID: sdkPartBaseShape.messageID,
  })
  .refine(sdkPartIdMatchesMessage, {
    message: 'Native display part ID must belong to its message',
    path: ['id'],
  });

const sdkFilePartObjectSchema = z.object({
  ...sdkPartBaseShape,
  type: z.literal('file'),
  mime: z.string(),
  filename: z.string().optional(),
  url: z.string(),
  source: z
    .discriminatedUnion('type', [
      z.object({
        type: z.literal('file'),
        text: z.object({ value: z.string(), start: z.number(), end: z.number() }),
        path: z.string(),
      }),
      z.object({
        type: z.literal('symbol'),
        text: z.object({ value: z.string(), start: z.number(), end: z.number() }),
        path: z.string(),
        range: z.object({
          start: z.object({ line: z.number(), character: z.number() }),
          end: z.object({ line: z.number(), character: z.number() }),
        }),
        name: z.string(),
        kind: z.number(),
      }),
      z.object({
        type: z.literal('resource'),
        text: z.object({ value: z.string(), start: z.number(), end: z.number() }),
        clientName: z.string(),
        uri: z.string(),
      }),
    ])
    .optional(),
});
export const sdkFilePartSchema = sdkFilePartObjectSchema.refine(sdkPartIdMatchesMessage, {
  message: 'Native display part ID must belong to its message',
  path: ['id'],
});
export type KiloSdkFilePart = z.infer<typeof sdkFilePartSchema>;

const [TOOL_STATUS_PENDING, TOOL_STATUS_RUNNING, TOOL_STATUS_COMPLETED, TOOL_STATUS_ERROR] =
  TOOL_EXECUTION_STATUSES;

export const sdkToolStateSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal(TOOL_STATUS_PENDING), input: sdkMetadataSchema, raw: z.string() }),
  z.object({
    status: z.literal(TOOL_STATUS_RUNNING),
    input: sdkMetadataSchema,
    title: z.string().optional(),
    metadata: sdkMetadataSchema.optional(),
    time: z.object({ start: z.number() }),
  }),
  z.object({
    status: z.literal(TOOL_STATUS_COMPLETED),
    input: sdkMetadataSchema,
    output: z.string(),
    title: z.string(),
    metadata: sdkMetadataSchema,
    time: z.object({ start: z.number(), end: z.number(), compacted: z.number().optional() }),
    attachments: z.array(sdkFilePartSchema).optional(),
  }),
  z.object({
    status: z.literal(TOOL_STATUS_ERROR),
    input: sdkMetadataSchema,
    error: z.string(),
    metadata: sdkMetadataSchema.optional(),
    time: z.object({ start: z.number(), end: z.number() }),
  }),
]);
export type KiloSdkToolState = z.infer<typeof sdkToolStateSchema>;

const sdkPartVariantsSchema = z.discriminatedUnion('type', [
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('text'),
    text: z.string(),
    synthetic: z.boolean().optional(),
    ignored: z.boolean().optional(),
    time: z.object({ start: z.number(), end: z.number().optional() }).optional(),
    metadata: sdkMetadataSchema.optional(),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('subtask'),
    prompt: z.string(),
    description: z.string(),
    agent: z.string(),
    model: z.object({ providerID: z.string(), modelID: z.string() }).optional(),
    command: z.string().optional(),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('reasoning'),
    text: z.string(),
    metadata: sdkMetadataSchema.optional(),
    time: z.object({ start: z.number(), end: z.number().optional() }),
  }),
  sdkFilePartSchema,
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('tool'),
    callID: z.string(),
    tool: z.string(),
    state: sdkToolStateSchema,
    metadata: sdkMetadataSchema.optional(),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('step-start'),
    snapshot: z.string().optional(),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('step-finish'),
    reason: z.string(),
    snapshot: z.string().optional(),
    cost: z.number(),
    tokens: sdkTokenUsageSchema,
    model: z.object({ providerID: z.string(), modelID: z.string() }).optional(),
  }),
  z.object({ ...sdkPartBaseShape, type: z.literal('snapshot'), snapshot: z.string() }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('patch'),
    hash: z.string(),
    files: z.array(z.string()),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('agent'),
    name: z.string(),
    source: z.object({ value: z.string(), start: z.number(), end: z.number() }).optional(),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('retry'),
    attempt: z.number(),
    error: sdkApiErrorSchema,
    time: z.object({ created: z.number() }),
  }),
  z.object({
    ...sdkPartBaseShape,
    type: z.literal('compaction'),
    auto: z.boolean(),
    overflow: z.boolean().optional(),
    tail_start_id: messageIdSchema.optional(),
  }),
]);
export const kiloSdkPartSchema = sdkPartVariantsSchema.refine(sdkPartIdMatchesMessage, {
  message: 'Native display part ID must belong to its message',
  path: ['id'],
});
export type KiloSdkPart = z.infer<typeof kiloSdkPartSchema>;

export const kiloSdkStoredMessageSchema = z.object({
  info: kiloSdkMessageSchema,
  parts: z.array(kiloSdkPartSchema),
});
export type KiloSdkStoredMessage = z.infer<typeof kiloSdkStoredMessageSchema>;

export const kiloSdkMessageHistoryPageSchema = z.object({
  messages: z.array(kiloSdkStoredMessageSchema),
  nextCursor: z.string().nullable(),
  omittedItemCount: z.number().int().nonnegative().default(0),
});
export type KiloSdkMessageHistoryPage = z.infer<typeof kiloSdkMessageHistoryPageSchema>;

const KILO_SDK_HISTORY_FAILURE_PHASES = ['message_scan', 'page_parts'] as const;

export const kiloSdkHistoryTooLargeSchema = z.object({
  kind: z.literal('too_large'),
  maximumBytes: z.number().int().positive(),
  phase: z.enum(KILO_SDK_HISTORY_FAILURE_PHASES),
});
export type KiloSdkHistoryTooLarge = z.infer<typeof kiloSdkHistoryTooLargeSchema>;

export const kiloSdkHistoryRetryableFailureSchema = z.object({
  kind: z.literal('retryable_failure'),
  phase: z.enum(KILO_SDK_HISTORY_FAILURE_PHASES),
});
export type KiloSdkHistoryRetryableFailure = z.infer<typeof kiloSdkHistoryRetryableFailureSchema>;

export const kiloSdkInvalidDataSchema = z.object({ kind: z.literal('invalid_data') });
export type KiloSdkInvalidData = z.infer<typeof kiloSdkInvalidDataSchema>;

export const kiloSdkMessageHistorySchema = z.union([
  kiloSdkMessageHistoryPageSchema,
  kiloSdkHistoryTooLargeSchema,
  kiloSdkHistoryRetryableFailureSchema,
  kiloSdkInvalidDataSchema,
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePersistedSnapshotFileDiffs(value: unknown): unknown {
  const parsed = persistedSnapshotFileDiffsSchema.safeParse(value);
  return parsed.success ? parsed.data : value;
}

type NormalizedPersistedStoredMessage = {
  message: unknown;
  omittedItemCount: number;
};

/**
 * Fill absent or non-string text on a persisted text or reasoning part so the
 * part renders nothing downstream instead of poisoning the page: a single such
 * part fails the strict `kiloSdkPartSchema`, so the WHOLE history page degrades
 * to `invalid_data` and the agent chat transcript never renders.
 *
 * Returns `null` when the part needs no fix; otherwise a copy with `text: ''`.
 * The rule itself is declared once in `needsPartTextRepair` (`./part-text`),
 * shared with the SDK's wire normalizer.
 */
function normalizePersistedMissingPartText(
  part: Record<string, unknown>
): Record<string, unknown> | null {
  return needsPartTextRepair(part) ? { ...part, text: '' } : null;
}

function normalizePersistedKiloSdkParts(value: unknown): {
  parts: unknown;
  omittedItemCount: number;
} {
  if (!Array.isArray(value)) {
    return { parts: value, omittedItemCount: 0 };
  }
  const parts: unknown[] = [];
  let omittedItemCount = 0;
  for (const part of value as unknown[]) {
    // Normalize the known wire omissions first so a part that only needs the
    // text fix (KILO-APP-99) still renders.
    const textNormalized = isRecord(part) ? normalizePersistedMissingPartText(part) : null;
    const candidate = textNormalized ?? part;
    if (kiloSdkPartSchema.safeParse(candidate).success) {
      parts.push(candidate);
      continue;
    }
    // A part whose PERSISTED identity is well-formed but whose body this client
    // cannot parse (an unknown `type`, a field shape this contract does not
    // understand yet, or the `sessionID` this union declares but persistence
    // does not) must not degrade the whole page to `invalid_data`. The session
    // keeps receiving parts from whichever client drives it, so one such part
    // would freeze the transcript on an older message while the separately
    // projected session cost kept updating. Drop and count it instead, so the
    // rest of the transcript still renders. A part with a malformed persisted
    // identity stays untouched: that is corrupt data the caller must not
    // silently paper over.
    if (isRecord(candidate) && persistedSdkPartIdentitySchema.safeParse(candidate).success) {
      omittedItemCount += 1;
      continue;
    }
    parts.push(part);
  }
  return { parts, omittedItemCount };
}

/**
 * Repair the three user-message `summary` shapes so one message cannot degrade
 * the WHOLE history page to `invalid_data` and leave the transcript blank:
 *
 * - no `summary`, or a `summary` that is not a record: returned unchanged.
 *   That is invalid data the caller must not silently paper over.
 * - a record `summary` that carries `diffs`: only the diff list is normalized,
 *   as before.
 * - a record `summary` without `diffs`: returned as a copy with `diffs: []`.
 *   `kiloSdkUserMessageSchema` requires `diffs` whenever `summary` is present,
 *   and a compaction summary is persisted without one, so the strict page
 *   would reject every message of the page. The SDK's wire normalizer
 *   (`cloudMessageInfoSchema`) fills the same field for the same reason.
 */
function normalizePersistedKiloSdkStoredMessage(value: unknown): NormalizedPersistedStoredMessage {
  if (!isRecord(value)) {
    return { message: value, omittedItemCount: 0 };
  }
  const normalizedParts = normalizePersistedKiloSdkParts(value['parts']);
  const message = { ...value, parts: normalizedParts.parts };
  if (!isRecord(value['info']) || value['info']['role'] !== 'user') {
    return { message, omittedItemCount: normalizedParts.omittedItemCount };
  }
  const summary = value['info']['summary'];
  if (!isRecord(summary)) {
    return { message, omittedItemCount: normalizedParts.omittedItemCount };
  }
  return {
    message: {
      ...message,
      info: {
        ...value['info'],
        summary: {
          ...summary,
          diffs: 'diffs' in summary ? normalizePersistedSnapshotFileDiffs(summary['diffs']) : [],
        },
      },
    },
    omittedItemCount: normalizedParts.omittedItemCount,
  };
}

function normalizePersistedKiloSdkMessageHistory(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value['messages'])) {
    return value;
  }
  const normalizedMessages = value['messages'].map(normalizePersistedKiloSdkStoredMessage);
  const additionalOmittedItemCount = normalizedMessages.reduce(
    (count, message) => count + message.omittedItemCount,
    0
  );
  const suppliedOmittedItemCount = z
    .number()
    .int()
    .nonnegative()
    .safeParse(value['omittedItemCount']);
  let mergedOmittedItemCount: unknown;
  if (additionalOmittedItemCount === 0) {
    // Nothing was dropped, so the property keeps whatever the caller supplied.
    mergedOmittedItemCount = undefined;
  } else if (suppliedOmittedItemCount.success) {
    mergedOmittedItemCount = suppliedOmittedItemCount.data + additionalOmittedItemCount;
  } else if (value['omittedItemCount'] === undefined) {
    mergedOmittedItemCount = additionalOmittedItemCount;
  } else {
    // Keep an invalid supplied value so the history schema still rejects it.
    mergedOmittedItemCount = value['omittedItemCount'];
  }
  return {
    ...value,
    messages: normalizedMessages.map(message => message.message),
    ...(mergedOmittedItemCount === undefined ? {} : { omittedItemCount: mergedOmittedItemCount }),
  };
}

export const persistedKiloSdkMessageHistorySchema = z.preprocess(
  normalizePersistedKiloSdkMessageHistory,
  kiloSdkMessageHistorySchema
);
export type KiloSdkMessageHistory = z.infer<typeof kiloSdkMessageHistorySchema>;

/**
 * Longest message identity, in the bytes its JSON serialization contributes to
 * an encoded cursor, that the cursor may carry. Escapes count: a `"` in the id
 * is two bytes once serialized. The wire length below is derived from this.
 */
export const MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES = 64;

const SAFE_JSON_ASCII_STRING = /^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/;

/**
 * UTF-8 byte length of `JSON.stringify(value).slice(1, -1)`: the JSON-escaped
 * string content without its surrounding quotes.
 */
export function jsonEscapedStringUtf8ByteLength(value: string): number {
  if (SAFE_JSON_ASCII_STRING.test(value)) return value.length;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * True when a message identity fits the cursor id length. Ingest uses the same
 * rule so every stored identity can be encoded back into a cursor.
 */
export function fitsKiloSdkMessagesCursorId(id: string): boolean {
  return jsonEscapedStringUtf8ByteLength(id) <= MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES;
}

/**
 * Worst-case JSON envelope of a valid cursor: the empty id plus the longest
 * decimal a non-negative finite double serializes to (`1.7976931348623157e+308`).
 */
const MAX_KILO_SDK_MESSAGES_CURSOR_ENVELOPE_BYTES = '{"id":"","time":1.7976931348623157e+308}'
  .length;

/**
 * Longest encoded cursor a valid cursor can produce, counting base64 padding.
 * Request schemas cap the wire value at this length and the decoder rejects
 * anything longer before it allocates or parses the decoded payload.
 */
export const MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH =
  4 *
  Math.ceil(
    (MAX_KILO_SDK_MESSAGES_CURSOR_ENVELOPE_BYTES + MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES) / 3
  );

/** Base64 and base64url alphabets, plus the optional trailing padding. */
const KILO_SDK_MESSAGES_CURSOR_WIRE_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/;

export const kiloSdkMessagesCursorSchema = z
  .object({
    id: messageIdSchema.refine(fitsKiloSdkMessagesCursorId, {
      message: 'message cursor ids must fit the cursor id byte limit',
    }),
    time: z.number().nonnegative(),
  })
  .strict();
export type KiloSdkMessagesCursor = z.infer<typeof kiloSdkMessagesCursorSchema>;

export function encodeKiloSdkMessagesCursor(cursor: KiloSdkMessagesCursor): string {
  return encodeBase64Url(JSON.stringify(kiloSdkMessagesCursorSchema.parse(cursor)));
}

/**
 * Encodes a cursor when it satisfies the contract, and returns `null` when it
 * does not. History reads use this so a stored identity outside the contract
 * ends the page instead of failing it.
 */
export function tryEncodeKiloSdkMessagesCursor(cursor: KiloSdkMessagesCursor): string | null {
  const parsed = kiloSdkMessagesCursorSchema.safeParse(cursor);
  return parsed.success ? encodeBase64Url(JSON.stringify(parsed.data)) : null;
}

export function decodeKiloSdkMessagesCursor(cursor: string): KiloSdkMessagesCursor {
  if (
    cursor.length > MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH ||
    !KILO_SDK_MESSAGES_CURSOR_WIRE_PATTERN.test(cursor)
  ) {
    throw new Error('message cursor is not valid');
  }
  return kiloSdkMessagesCursorSchema.parse(
    JSON.parse(decodeBase64Url(cursor, { fatalUtf8: false }))
  );
}

export function validateKiloSdkMessagesCursor(cursor: string): boolean {
  try {
    decodeKiloSdkMessagesCursor(cursor);
    return true;
  } catch {
    return false;
  }
}

/** Optional opaque continuation cursor, capped so an oversized value never reaches the decoder. */
const optionalMessageCursorField = z
  .string()
  .min(1)
  .max(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH)
  .optional();

/** Bounded positive page size with the shared default, for schemas that always bound the read. */
const boundedMessageHistoryLimitField = z
  .number()
  .int()
  .positive()
  .max(MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE)
  .default(DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE);

/** Adds `<field> is not a valid message cursor` when a present cursor does not decode. */
function refineMessageCursor(
  cursor: string | undefined,
  field: 'before' | 'cursor',
  ctx: z.RefinementCtx
): void {
  refineCursor(cursor, field, 'message cursor', validateKiloSdkMessagesCursor, ctx);
}

export const getCloudAgentRootSessionMessagesSchema = resolveCloudAgentRootSessionSchema
  .extend({
    limit: z.number().int().nonnegative().max(MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE).optional(),
    before: optionalMessageCursorField,
  })
  .superRefine((params, ctx) => {
    if (params.before !== undefined && (params.limit === undefined || params.limit === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['before'],
        message: 'before requires a positive limit',
      });
      return;
    }
    refineMessageCursor(params.before, 'before', ctx);
  });
export type GetCloudAgentRootSessionMessagesParams = z.input<
  typeof getCloudAgentRootSessionMessagesSchema
>;
export type CloudAgentRootSessionMessages = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
  history: KiloSdkMessageHistory | null;
};
export type GetCloudAgentRootSessionMessagesResult = CloudAgentRootSessionMessages | null;

/**
 * Generic authorized paginated history request used by `cliSessionsV2` for any
 * Kilo session (root cloud-agent, child, or remote CLI) the user owns and
 * still has organization access to. Reuses the opaque cursor codec and the
 * bounded DO reader of `getCloudAgentRootSessionMessages`; the two request
 * schemas differ in their `limit` bounds and in the `kiloSessionId` shape, as
 * the paragraphs below state.
 *
 * `limit` is bounded by `MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE` and must be
 * a positive integer; the schema applies `DEFAULT_KILO_SDK_MESSAGE_PAGE_SIZE`
 * (50) when omitted so the request is always bounded before reaching the DO.
 * Unlike the legacy `getCloudAgentRootSessionMessagesSchema`, this generic
 * endpoint is always bounded, so `limit: 0` is rejected at the schema level.
 *
 * `kiloSessionId` takes `storedSessionIdSchema`, not `sessionIdSchema`: the
 * store still addresses sessions created before the canonical id shape was
 * issued, and their transcript must stay readable. The access check below owns
 * authorization, not the id shape.
 */
export const getSessionMessagesSchema = z
  .object({
    kiloUserId: z.string().min(1),
    kiloSessionId: storedSessionIdSchema,
    limit: boundedMessageHistoryLimitField,
    before: optionalMessageCursorField,
  })
  .superRefine((params, ctx) => refineMessageCursor(params.before, 'before', ctx));
export type GetSessionMessagesParams = z.input<typeof getSessionMessagesSchema>;
export type AuthorizedSessionMessages = {
  kiloSessionId: string;
  history: KiloSdkMessageHistory | null;
};
export type GetSessionMessagesResult = AuthorizedSessionMessages | null;

/**
 * Upper bound for `getSessionMessagesPage`'s optional server-side wait for
 * persisted content, in milliseconds. Shared by the wire schema and the web
 * router's bounded wait so the two cannot drift apart.
 */
export const GET_SESSION_MESSAGES_PAGE_MAX_WAIT_MS = 8_000;

/**
 * tRPC wire input for `cliSessionsV2.getSessionMessagesPage`, the paginated
 * access-checked history call the mobile client and the web app both make
 * against the web router (which forwards the page read to this contract's
 * worker RPC). Sharing the schema keeps tRPC-level validation identical to
 * the worker's own bounded reader.
 *
 * `cursor` is the opaque continuation cursor validated by
 * `validateKiloSdkMessagesCursor`; a caller receives one from a previous page
 * and passes it back to walk older history.
 *
 * `session_id` takes `storedSessionIdSchema`, the same rule the worker reader
 * applies. The boundary accepts exactly the ids the reader addresses: bounded,
 * URL-safe, and including ids minted before the canonical `ses_…` shape. The
 * ownership and organization check owns authorization, not the id shape.
 *
 * `waitForContentMs` opts into a bounded server-side wait when the initial
 * page is empty and carries no watermark; omitted or `0` keeps the immediate
 * single-shot read every existing caller gets.
 */
export const getSessionMessagesPageInputSchema = z
  .object({
    session_id: storedSessionIdSchema,
    limit: boundedMessageHistoryLimitField,
    cursor: optionalMessageCursorField,
    waitForContentMs: z.number().int().min(0).max(GET_SESSION_MESSAGES_PAGE_MAX_WAIT_MS).optional(),
  })
  .superRefine((params, ctx) => refineMessageCursor(params.cursor, 'cursor', ctx));

export type SessionIngestRpcMethods = {
  publishCloudAgentSessionStatus: (
    params: PublishCloudAgentSessionStatusParams,
    auth?: string
  ) => Promise<void>;
  publishCloudAgentSessionLiveState: (
    params: PublishCloudAgentSessionLiveStateParams,
    auth?: string
  ) => Promise<void>;
  recordCloudAgentSessionHarness: (
    params: RecordCloudAgentSessionHarnessParams,
    auth?: string
  ) => Promise<boolean>;
  beginCloudAgentWorktreeDeletion: (
    params: BeginCloudAgentWorktreeDeletionParams,
    auth?: string
  ) => Promise<CloudAgentWorktreeDeletionState>;
  inspectCloudAgentWorktreeDeletion: (
    params: BeginCloudAgentWorktreeDeletionParams,
    auth?: string
  ) => Promise<CloudAgentWorktreeDeletionState>;
  retireCloudAgentWorktreeIfSoleMember: (
    params: RetireCloudAgentWorktreeIfSoleMemberParams,
    auth?: string
  ) => Promise<RetireCloudAgentWorktreeIfSoleMemberResult>;
  recordCloudAgentWorktreeCleanup: (
    params: RecordCloudAgentWorktreeCleanupParams,
    auth?: string
  ) => Promise<CloudAgentWorktreeDeletionState>;
  completeCloudAgentWorktreeDeletion: (
    params: CloudAgentWorktreeDeletionParams,
    auth?: string
  ) => Promise<CloudAgentWorktreeDeletionResult>;
  deleteCloudAgentWorktreeContent: (
    params: CloudAgentWorktreeDeletionParams,
    auth?: string
  ) => Promise<CloudAgentWorktreeDeletionResult>;
  canDestroyCloudAgentWorktreeSandbox: (
    params: CanDestroyCloudAgentWorktreeSandboxParams,
    auth?: string
  ) => Promise<CanDestroyCloudAgentWorktreeSandboxResult>;
  createSessionForCloudAgent: (
    params: CreateSessionForCloudAgentParams,
    auth?: string
  ) => Promise<CreateSessionForCloudAgentResult>;
  registerCloudAgentWorkspace: (
    params: RegisterCloudAgentWorkspaceParams,
    auth?: string
  ) => Promise<RegisterCloudAgentWorkspaceResult>;
  setGeneratedTitleForCloudAgent: (
    params: SetGeneratedTitleForCloudAgentParams,
    auth?: string
  ) => Promise<{ applied: boolean }>;
  canGenerateTitleForCloudAgent: (
    params: CanGenerateTitleForCloudAgentParams,
    auth?: string
  ) => Promise<boolean>;
  deleteSessionForCloudAgent: (
    params: DeleteSessionForCloudAgentParams,
    auth?: string
  ) => Promise<void>;
  deleteHostedWorkspaceSession: (
    params: DeleteHostedWorkspaceSessionParams,
    auth?: string
  ) => Promise<DeleteHostedWorkspaceSessionResult>;
  assertHostedWorkspaceSessionDeletable: (
    params: AssertHostedWorkspaceSessionDeletableParams,
    auth?: string
  ) => Promise<AssertHostedWorkspaceSessionDeletableResult>;
  prepareManagedPersonalSessionDelete: (
    params: ManagedPersonalSessionDeleteParams,
    auth?: string
  ) => Promise<Pick<ManagedPersonalSessionDeleteParams, 'generation'>>;
  confirmManagedPersonalSessionTeardown: (
    params: ManagedPersonalSessionDeleteParams,
    auth?: string
  ) => Promise<void>;
  eraseManagedPersonalSession: (
    params: AssertHostedWorkspaceSessionDeletableParams,
    auth?: string
  ) => Promise<void>;
  resolveCloudAgentRootSessionForKiloSession: (
    params: ResolveCloudAgentRootSessionForKiloSessionParams,
    auth?: string
  ) => Promise<ResolveCloudAgentRootSessionForKiloSessionResult>;
  getCloudAgentRootSessionSnapshot: (
    params: GetCloudAgentRootSessionSnapshotParams,
    auth?: string
  ) => Promise<GetCloudAgentRootSessionSnapshotResult>;
  listCloudAgentRootSessions: (
    params: ListCloudAgentRootSessionsParams,
    auth?: string
  ) => Promise<CloudAgentRootSessionsPage>;
  listCloudAgentWorkspaces: (
    params: ListCloudAgentWorkspacesParams,
    auth?: string
  ) => Promise<CloudAgentWorkspacesPage>;
  getCloudAgentWorkspace: (
    params: GetCloudAgentWorkspaceParams,
    auth?: string
  ) => Promise<GetCloudAgentWorkspaceResult>;
  resolveTenantCloudAgentRootSession: (
    organizationId: HostedTenantOrganizationId,
    params: ResolveCloudAgentRootSessionForKiloSessionParams,
    auth?: string
  ) => Promise<ResolveCloudAgentRootSessionForKiloSessionResult>;
  listTenantCloudAgentRootSessions: (
    organizationId: HostedTenantOrganizationId,
    params: ListCloudAgentRootSessionsParams,
    auth?: string
  ) => Promise<CloudAgentRootSessionsPage>;
  listTenantCloudAgentWorkspaces: (
    organizationId: HostedTenantOrganizationId,
    params: ListCloudAgentWorkspacesParams,
    auth?: string
  ) => Promise<CloudAgentWorkspacesPage>;
  getTenantCloudAgentWorkspace: (
    organizationId: HostedTenantOrganizationId,
    params: GetCloudAgentWorkspaceParams,
    auth?: string
  ) => Promise<GetCloudAgentWorkspaceResult>;
  getCloudAgentWorkspaceStatus: (
    params: GetCloudAgentWorkspaceStatusParams,
    auth?: string
  ) => Promise<GetCloudAgentWorkspaceStatusResult>;
  getCloudAgentRootSessionMessages: (
    params: GetCloudAgentRootSessionMessagesParams,
    auth?: string
  ) => Promise<GetCloudAgentRootSessionMessagesResult>;
  getSessionMessages: (
    params: GetSessionMessagesParams,
    auth?: string
  ) => Promise<GetSessionMessagesResult>;
};
