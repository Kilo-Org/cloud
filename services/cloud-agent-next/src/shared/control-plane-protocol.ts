import { environmentSetupCommandCountSchema, setupCommandsSchema } from './setup-script.js';
import {
  agentPermissionActionSchema,
  RuntimeSkillsSchema,
  StoredRuntimeAgentsSchema,
  RuntimeBuiltinAgentsSchema,
  RuntimeModelContextLimitsSchema,
  RuntimeKiloCommandsSchema,
  RuntimeInstructionsSchema,
  RuntimeProfileLimits,
} from './runtime-profile.js';
import type {
  CloudAgentAssistantFailureReason,
  CloudAgentProviderOwnership,
  WorkspaceFailureSubtype,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { z } from 'zod';
import type { GitHubAppType } from '@kilocode/worker-utils/github-authorization';
import {
  cloudWakeupCommandSchema,
  cloudWakeupReplySchema,
  cloudWakeupStateSchema,
} from './cloud-wakeup.js';
import { webSearchProviderSchema } from './web-search-provider.js';
import { customerBillingFailureSchema } from './cloud-agent-billing.js';
import type { CloudAgentRunContainer } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { RUNTIME_HARNESSES } from './control-plane-runtime-contract.js';
import { MAX_GIT_BRANCH_LENGTH, optionalReviewBaseBranchSchema } from './git-branch.js';
import {
  branchSelectionFields,
  gitAuthorSchema,
  sessionAttachMcpServersSchema,
  worktreeDeletePayloadSchema,
  type WorktreeDeletePayload,
} from './sandbox-control-protocol.js';
import {
  sessionTerminalClosePayloadSchema,
  sessionTerminalConnectPayloadSchema,
  sessionTerminalCreatePayloadSchema,
  sessionTerminalResizePayloadSchema,
} from './sandbox-control-protocol.js';
import { sessionGitSummaryPayloadSchema, worktreeRecoverySchema } from './worktree-changes-wire.js';
import { PreviewServicesScanSchema } from './preview-services.js';
import { controlPlaneWorktreeGitFrameSchema } from './worktree-git-operations.js';
import { bitbucketReviewTargetSchema } from './bitbucket-review-target.js';
import { AssistantUnknownSubtypeSchema } from './assistant-unknown-subtype.js';
import { sandboxTerminalIdSchema, sandboxTerminalSizeSchema } from './sandbox-terminal-protocol.js';
import { cloudAgentWorktreeIdSchema, workspaceAnchorSessionIdSchema } from './kilo-session-id';

export const CONTROL_PLANE_PROTOCOL_VERSION = 3;

/** Upper bound on the live-process inventory a hello or heartbeat reports. */
export const SANDBOX_PROCESS_INVENTORY_MAX = 64;

/** One `sandbox.process.output` frame carries at most this many decoded bytes. */
export const SANDBOX_PROCESS_OUTPUT_CHUNK_BYTES = 16 * 1024;

/** One `sandbox.file.data` frame carries at most this many decoded bytes. */
export const SANDBOX_FILE_CHUNK_BYTES = 64 * 1024;

/** Largest file the workspace file API accepts in one write or returns in one read. */
export const SANDBOX_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** Canonical alias a workspace path may use for its root. */
export const WORKSPACE_ROOT_ALIAS = '/workspace';

/** Longest workspace path the sandbox file protocol accepts. */
export const SANDBOX_FILE_PATH_MAX_LENGTH = 1024;

/** Deepest workspace path or directory walk the sandbox accepts. */
export const SANDBOX_FILE_PATH_MAX_DEPTH = 64;

/** Default page size for workspace directory listings. */
export const SANDBOX_FILE_LIST_LIMIT_DEFAULT = 200;

/** Maximum page size for workspace directory listings. */
export const SANDBOX_FILE_LIST_LIMIT_MAX = 1000;

/** Entry kinds a workspace directory listing may report. */
export const SANDBOX_FILE_ENTRY_TYPES = ['file', 'directory', 'symlink', 'other'] as const;
export type SandboxFileEntryType = (typeof SANDBOX_FILE_ENTRY_TYPES)[number];

/** One entry in a workspace directory listing. */
export const sandboxFileEntrySchema = z
  .object({
    name: z.string(),
    path: z.string(),
    type: z.enum(SANDBOX_FILE_ENTRY_TYPES),
    size: z.number().nullable(),
    mtimeMs: z.number().nullable(),
  })
  .strict();
export type SandboxFileEntry = z.infer<typeof sandboxFileEntrySchema>;

/** One page of a workspace directory listing. */
export const sandboxFileListSchema = z
  .object({
    entries: z.array(sandboxFileEntrySchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type SandboxFileList = z.infer<typeof sandboxFileListSchema>;

/** True when a single path component is empty, a dot segment, or contains a separator or NUL. */
export function isForbiddenWorkspacePathComponent(component: string): boolean {
  return (
    component.length === 0 ||
    component === '.' ||
    component === '..' ||
    component.includes('/') ||
    component.includes('\0')
  );
}

export type ParsedWorkspacePath = { segments: string[]; relative: string };

export type WorkspacePathParseResult =
  | { ok: true; value: ParsedWorkspacePath }
  | { ok: false; code: 'invalid_path' | 'outside_workspace' | 'too_deep' };

/**
 * Normalizes a workspace path to segments beneath the workspace root. Shared by
 * the wrapper file service, the DO cwd placement, and tests so every boundary
 * refuses the same inputs.
 */
export function parseWorkspacePath(
  input: string,
  maxDepth = SANDBOX_FILE_PATH_MAX_DEPTH
): WorkspacePathParseResult {
  if (input.length > SANDBOX_FILE_PATH_MAX_LENGTH) return { ok: false, code: 'invalid_path' };
  if (input.includes('\0') || input.includes('\\')) return { ok: false, code: 'invalid_path' };
  let value = input;
  if (value.startsWith('/')) {
    if (value === WORKSPACE_ROOT_ALIAS || value === '/') value = '';
    else if (value.startsWith(`${WORKSPACE_ROOT_ALIAS}/`))
      value = value.slice(WORKSPACE_ROOT_ALIAS.length + 1);
    else return { ok: false, code: 'outside_workspace' };
  }
  const segments = value.split('/').filter(segment => segment !== '');
  for (const segment of segments) {
    if (isForbiddenWorkspacePathComponent(segment)) {
      return { ok: false, code: 'outside_workspace' };
    }
  }
  if (segments.length > maxDepth) return { ok: false, code: 'too_deep' };
  return { ok: true, value: { segments, relative: segments.join('/') } };
}

export const nativeBillingStopRequestSchema = z
  .object({
    allocationRef: z.string().min(1),
    billingFailure: customerBillingFailureSchema,
  })
  .strict();
export type NativeBillingStopRequest = z.infer<typeof nativeBillingStopRequestSchema>;

/**
 * Launch-environment key that carries the allocation id. The wrapper echoes it
 * as `hello.allocationId`; the Sandbox DO must read the same name (B6).
 */
export const CONTROL_PLANE_ALLOCATION_ID_ENV = 'CONTROL_PLANE_ALLOCATION_ID';
export const SANDBOX_SNAPSHOT_RESTORE_CONFIRMED_ENV = 'SANDBOX_SNAPSHOT_RESTORE_CONFIRMED';

export const CONTROL_PLANE_GIT_PLATFORMS = ['github', 'gitlab', 'bitbucket'] as const;
export type ControlPlaneGitPlatform = (typeof CONTROL_PLANE_GIT_PLATFORMS)[number];

// Locally resolvable mirror of the canonical GitHub App type contract. The
// isolated wrapper build cannot resolve `@kilocode/worker-utils` values, so only
// the type is imported here; a parity test keeps the value set aligned.
export const CONTROL_PLANE_GITHUB_APP_TYPES = [
  'standard',
  'lite',
] as const satisfies readonly GitHubAppType[];
export type ControlPlaneGitHubAppType = (typeof CONTROL_PLANE_GITHUB_APP_TYPES)[number];
export const controlPlaneGitHubAppTypeSchema = z.enum(CONTROL_PLANE_GITHUB_APP_TYPES);

/**
 * Route preparation steps. `sandbox_create`, `environment_snapshot`,
 * `sandbox_start` and `snapshot_fallback` come from the Sandbox DO's allocation
 * (provider create, the environment snapshot decision, then waiting for the
 * wrapper's `hello`, and starting from the image when a snapshot start failed);
 * the rest come from the wrapper's `session.progress`. `snapshot` is only sent
 * by wrappers that still capture.
 */
export const CONTROL_PLANE_PREPARATION_STEPS = [
  'sandbox_create',
  'environment_snapshot',
  'sandbox_start',
  'snapshot_fallback',
  'clone',
  'restore',
  'checkout',
  'setup',
  'snapshot',
  'kilo_runtime',
  'kilo_session',
  'workspace_reset',
] as const;
export type ControlPlanePreparationStep = (typeof CONTROL_PLANE_PREPARATION_STEPS)[number];

/**
 * Event name the wrapper uses inside `session.events` to signal that it sealed
 * the current run batch (spec §10 "Finalization running"). Exported so the
 * wrapper chunk and the Session DO agree on one name.
 */
export const CONTROL_PLANE_WRAPPER_FINALIZING_EVENT = 'wrapper_finalizing';

export const gitLabReviewRecoveryWarningSchema = z.enum([
  'unverified',
  'submission_rejected',
  'submission_timeout',
  'recovery_failed',
]);
export type GitLabReviewRecoveryWarning = z.infer<typeof gitLabReviewRecoveryWarningSchema>;

/**
 * The provider whose summary recovery warned. The wrapper sends it alongside a
 * recovery warning so the Sandbox DO names the countable event per provider; an
 * older wrapper omits it and keeps the GitLab event.
 */
export const reviewPublicationRecoveryProviderSchema = z.enum(['gitlab', 'bitbucket']);
export type ReviewPublicationRecoveryProvider = z.infer<
  typeof reviewPublicationRecoveryProviderSchema
>;

/**
 * What the wrapper observed of the Bitbucket review's summary write command when
 * the turn closed without a verified summary. `not_attempted` means no write
 * command matched the trusted pull request; `attempted_no_exit` means a matching
 * command ran but reported no exit status; the other two name the exit class of
 * the last matching attempt. The value is one fixed enum, so it never carries
 * command text, a path, a comment body or provider output.
 */
export const reviewPublicationSummaryWriteSchema = z.enum([
  'not_attempted',
  'attempted_no_exit',
  'attempted_exit_zero',
  'attempted_exit_nonzero',
]);
export type ReviewPublicationSummaryWrite = z.infer<typeof reviewPublicationSummaryWriteSchema>;

/**
 * The bounded error class of a Bitbucket summary write that exited nonzero. It
 * comes from the trusted provider CLI's own fixed `bb: <code>` token, a shell or
 * file marker, or an exit status of 126 or 127 (`environment_error`), never from
 * raw command output. An unrecognized token, or output with no marker and another
 * exit status, is `unknown`.
 */
export const reviewPublicationSummaryWriteErrorClassSchema = z.enum([
  'diffstat_limit',
  'comment_list_limit',
  'invalid_input',
  'summary_exists',
  'comment_not_owned',
  'head_or_state_refusal',
  'provider_status',
  'provider_unavailable',
  'environment_error',
  'unknown',
]);
export type ReviewPublicationSummaryWriteErrorClass = z.infer<
  typeof reviewPublicationSummaryWriteErrorClassSchema
>;

/**
 * Event name the wrapper uses inside `session.events` to report one GitHub
 * code-review publication decision. The Sandbox DO logs it as a countable event
 * and does not forward it, so telemetry never becomes session content.
 */
export const CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT = 'review_publication_result';

/**
 * Countable publish signal of a GitHub code review. `verified` means the publish
 * tool confirmed the summary, `error` means it returned one of its terminal
 * codes, and `absent` means neither was observed.
 */
export const CODE_REVIEW_PUBLICATION_SIGNALS = ['verified', 'error', 'absent'] as const;

/**
 * The publish tool's terminal codes. A tool error with any other text is
 * reported as `unverified`, so the event never carries raw provider text.
 */
export const CODE_REVIEW_PUBLICATION_ERROR_CODES = [
  'locked',
  'rate_limited',
  'scan_limit',
  'forbidden',
  'misconfigured',
  'rejected_body',
  'unverified',
] as const;
export type CodeReviewPublicationErrorCode = (typeof CODE_REVIEW_PUBLICATION_ERROR_CODES)[number];

/**
 * One publication decision for a GitHub code review: the signal the wrapper read
 * from the publish tool and the recovery it chose. It carries no comment body,
 * token, repository name or raw provider error text.
 */
export const codeReviewPublicationResultSchema = z
  .object({
    signal: z.enum(CODE_REVIEW_PUBLICATION_SIGNALS),
    errorCode: z.enum(CODE_REVIEW_PUBLICATION_ERROR_CODES).optional(),
    recovery: z.enum(['prompted', 'sealed']),
  })
  .strict()
  .superRefine((result, context) => {
    if ((result.signal === 'error') !== (result.errorCode !== undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'errorCode is required only for an error signal',
      });
    }
  });
export type CodeReviewPublicationResult = z.infer<typeof codeReviewPublicationResultSchema>;

/**
 * Setup-command lifecycle events the wrapper sends inside `session.events`.
 * The Session DO renders them as per-command preparation steps. `command` is
 * the 1-based command number within that event's `kind` (not a global index),
 * so a start command reported as command 1 belongs to the start list.
 */
export const CONTROL_PLANE_SETUP_EVENTS = {
  started: 'session.setup.started',
  output: 'session.setup.output',
  finished: 'session.setup.finished',
} as const;

/**
 * Which list a command came from. Build commands run only in an environment
 * build; session setup and start commands run when a session starts a workspace.
 * Optional on the wire so wrappers built before this kind existed keep working.
 */
export const CONTROL_PLANE_SETUP_COMMAND_KINDS = ['build', 'session_setup', 'start'] as const;
export type ControlPlaneSetupCommandKind = (typeof CONTROL_PLANE_SETUP_COMMAND_KINDS)[number];
const controlPlaneSetupCommandKindSchema = z.enum(CONTROL_PLANE_SETUP_COMMAND_KINDS);

/**
 * Wrapper-shared mirror of the SDK's canonical setup command labels. The
 * isolated wrapper bundle cannot resolve a workspace package, so the
 * preparation parity test holds this copy equal to the SDK contract.
 */
export const CONTROL_PLANE_SETUP_COMMAND_LABELS = {
  build: 'Build command',
  session_setup: 'Session setup command',
  start: 'Start command',
} as const satisfies Record<ControlPlaneSetupCommandKind, string>;
export const CONTROL_PLANE_SETUP_COMMAND_FALLBACK_LABEL = 'Setup command';

/** Termination reasons a failed setup command reports to the Sandbox DO. */
export const CONTROL_PLANE_COMMAND_TERMINATION_REASONS = [
  'timeout',
  'inactivity_timeout',
  'hard_timeout',
  'abort',
] as const;
export type ControlPlaneCommandTerminationReason =
  (typeof CONTROL_PLANE_COMMAND_TERMINATION_REASONS)[number];

/** Bound on the redacted command text carried by a setup event and a failure. */
export const CONTROL_PLANE_COMMAND_TEXT_MAX_LENGTH = 1_024;
/** Upper bound on one setup-output event so a chatty command cannot flood the wire. */
export const CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH = 8_192;
/** Bound on failure records and their redacted last output in `session.ready`. */
export const CONTROL_PLANE_COMMAND_FAILURES_MAX = 20;
export const CONTROL_PLANE_COMMAND_FAILURE_OUTPUT_MAX_LENGTH = 1_024;

const controlPlaneSetupCommandNumberSchema = z.number().int().min(1).max(20);
const controlPlaneSetupCommandTextSchema = z
  .string()
  .min(1)
  .max(CONTROL_PLANE_COMMAND_TEXT_MAX_LENGTH);

// Command bodies may contain inline credentials. Only these properties can be projected.
export const controlPlaneSetupEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(CONTROL_PLANE_SETUP_EVENTS.started),
    properties: z
      .object({
        command: controlPlaneSetupCommandNumberSchema,
        commandCount: controlPlaneSetupCommandNumberSchema,
        /** Optional for wrappers built before command kinds existed. */
        kind: controlPlaneSetupCommandKindSchema.optional(),
        /** Redacted by the caller with the same redactor as the output. */
        commandText: controlPlaneSetupCommandTextSchema.optional(),
      })
      .refine(value => value.command <= value.commandCount),
  }),
  z.object({
    type: z.literal(CONTROL_PLANE_SETUP_EVENTS.output),
    properties: z.object({
      command: controlPlaneSetupCommandNumberSchema,
      kind: controlPlaneSetupCommandKindSchema.optional(),
      output: z.string().min(1).max(CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH),
    }),
  }),
  z.object({
    type: z.literal(CONTROL_PLANE_SETUP_EVENTS.finished),
    properties: z.object({
      command: controlPlaneSetupCommandNumberSchema,
      kind: controlPlaneSetupCommandKindSchema.optional(),
      exitCode: z.number().int(),
      /** Present when the command was killed rather than exiting on its own. */
      terminationReason: z.enum(CONTROL_PLANE_COMMAND_TERMINATION_REASONS).optional(),
      safeError: z.string().min(1).max(4_096).optional(),
    }),
  }),
]);
export type ControlPlaneSetupEvent = z.infer<typeof controlPlaneSetupEventSchema>;

/**
 * One non-fatal session setup or start command failure. The wrapper reports
 * these on `session.ready`; they do not fail preparation. `index` is 1-based
 * within `kind`. `outputTail` is the redacted tail of what the command printed,
 * bounded so a pending agent note stays small; the full output remains in the
 * Session DO's setup events.
 */
export const controlPlaneCommandFailureSchema = z
  .object({
    kind: controlPlaneSetupCommandKindSchema,
    index: controlPlaneSetupCommandNumberSchema,
    commandText: controlPlaneSetupCommandTextSchema,
    exitCode: z.number().int(),
    terminationReason: z.enum(CONTROL_PLANE_COMMAND_TERMINATION_REASONS).optional(),
    elapsedMs: z.number().int().nonnegative(),
    outputTail: z.string().max(CONTROL_PLANE_COMMAND_FAILURE_OUTPUT_MAX_LENGTH).optional(),
  })
  .strict();
export type ControlPlaneCommandFailure = z.infer<typeof controlPlaneCommandFailureSchema>;

/**
 * Persisted in route rows and parsed strictly on read. A rollback that stops
 * writing a reason must keep its value in this list while stored rows can carry
 * it: removing a value an older Worker cannot parse makes the failed route
 * unreadable, so the session cannot retry.
 */
export const CONTROL_PLANE_FAILURE_REASON_VALUES = [
  'preparation_timeout',
  'preparation_cancelled',
  'workspace_setup_failed',
  'factory_authorization_unavailable',
  'credential_upgrade_required',
  'repository_access_failed',
  'github_repository_access_denied',
  'github_integration_mismatch',
  'github_installation_token_rejected',
  'github_ip_allow_list',
  'agent_unavailable',
  'billing_blocked',
  'billing_unavailable',
  'compute_admission_unavailable',
  'container_limit_reached',
  'account_blocked',
  'invalid_configuration',
  'network_secret_configuration_invalid',
  'sandbox_create_failed',
  'disk_recovery_pending',
  'sandbox_unreachable',
  'runtime_artifact_unauthorized',
  'runtime_artifact_invalid',
  'runtime_cli_probe_failed',
  'runtime_supervisor_missing',
  'runtime_startup_failed',
  'environment_restore_failed',
  'environment_restore_unavailable',
  'connection_lost',
  'sandbox_lost',
  'agent_restarted',
  'sandbox_out_of_memory',
  'agent_unresponsive',
  'no_progress',
  'no_outcome',
  'completion_unconfirmed',
  'completion_quiet_drain',
  'prompt_failed',
  'sandbox_stopped',
  'execution_limit',
  'provider_lifetime_exhausted',
  'provider_cleanup_required',
  'byoc_credential_missing',
  'byoc_aws_not_ready',
  'byoc_aws_forbidden',
  'byoc_aws_quota_exceeded',
  'byoc_aws_stack_outdated',
  'byoc_aws_stack_unavailable',
  'byoc_aws_proxy_unavailable',
  'byoc_aws_proxy_expired',
  'byoc_aws_connection_changed',
  'byoc_aws_scm_host_unsupported',
  'byoc_vercel_not_ready',
  'byoc_vercel_forbidden',
  'byoc_vercel_capacity',
  'byoc_vercel_snapshot_missing',
  'provider_identity_mismatch',
  'network_policy_failed',
] as const;
export type ControlPlaneFailureReason = (typeof CONTROL_PLANE_FAILURE_REASON_VALUES)[number];

export const controlPlaneFailureReasonSchema = z.enum(CONTROL_PLANE_FAILURE_REASON_VALUES);

export const controlPlanePreparationStepSchema = z.enum(CONTROL_PLANE_PREPARATION_STEPS);

/** Bound on a live progress line within a step ("Receiving objects: 45%"). */
export const CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH = 200;
const controlPlanePreparationDetailSchema = z
  .string()
  .min(1)
  .max(CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH);

export const CONTROL_PLANE_ASSISTANT_FAILURE_REASONS = [
  'insufficient_credits',
  'rate_limited',
  'model_unavailable',
  'provider_authentication',
  'provider_unavailable',
  'provider_disconnect',
  'gateway_unavailable',
  'timeout',
  'invalid_request',
  'context_limit',
  'output_limit',
  'content_filter',
  'structured_output',
  'model_catalog_unavailable',
  'chatgpt_usage_limit',
  'account_quota_exceeded',
  'organization_unavailable',
  'variant_unsupported',
  'unknown',
] as const satisfies readonly CloudAgentAssistantFailureReason[];
export type ControlPlaneAssistantFailureReason =
  (typeof CONTROL_PLANE_ASSISTANT_FAILURE_REASONS)[number];

export const CONTROL_PLANE_PROVIDER_OWNERSHIP_VALUES = [
  'managed',
  'byok',
  'unknown',
] as const satisfies readonly CloudAgentProviderOwnership[];
export type ControlPlaneProviderOwnership =
  (typeof CONTROL_PLANE_PROVIDER_OWNERSHIP_VALUES)[number];

export const CONTROL_PLANE_WORKSPACE_FAILURE_SUBTYPES = [
  'git_clone_timeout',
  'git_checkout_timeout',
  'commit_read_timeout',
  'git_authentication_failed',
  'git_ip_allow_list_blocked',
  'git_rate_limited',
  'git_network_failed',
  'git_remote_server_error',
  'git_pack_corrupt',
  'git_checkout_conflict',
  'git_branch_missing',
  'base_branch_changed',
  'base_branch_missing',
  'base_branch_stale',
  'sandbox_storage_full',
  'kilo_import_timeout',
  'kilo_import_failed',
  'setup_command_timeout',
  'setup_command_failed',
  'workspace_snapshot_start_failed',
  'environment_snapshot_required',
  'workspace_setup_unknown',
] as const satisfies readonly WorkspaceFailureSubtype[];
export type ControlPlaneWorkspaceFailureSubtype =
  (typeof CONTROL_PLANE_WORKSPACE_FAILURE_SUBTYPES)[number];

type AssertNever<_T extends never> = true;
type _AssistantFailureReasonDriftGuard = AssertNever<
  Exclude<CloudAgentAssistantFailureReason, ControlPlaneAssistantFailureReason>
>;
type _ProviderOwnershipDriftGuard = AssertNever<
  Exclude<CloudAgentProviderOwnership, ControlPlaneProviderOwnership>
>;
type _WorkspaceFailureSubtypeDriftGuard = AssertNever<
  Exclude<WorkspaceFailureSubtype, ControlPlaneWorkspaceFailureSubtype>
>;
type _GitHubAppTypeDriftGuard = AssertNever<Exclude<GitHubAppType, ControlPlaneGitHubAppType>>;

export const controlPlaneAssistantFailureReasonSchema = z.enum(
  CONTROL_PLANE_ASSISTANT_FAILURE_REASONS
);

export const controlPlaneProviderOwnershipSchema = z.enum(CONTROL_PLANE_PROVIDER_OWNERSHIP_VALUES);

export const controlPlaneWorkspaceFailureSubtypeSchema = z.enum(
  CONTROL_PLANE_WORKSPACE_FAILURE_SUBTYPES
);

// Bounded run-container facts are duplicated locally (type-only import above)
// so the standalone wrapper bundle never contains worker-utils. The drift
// guards below and control-plane-run-container.test.ts contain the drift risk.
export const CONTROL_PLANE_RUN_CONTAINER_PROVIDERS = [
  'cloudflare',
  'vercel',
  'cloudflare-containers',
  'aws',
] as const satisfies readonly CloudAgentRunContainer['provider'][];

const controlPlaneRunContainerIdentifierSchema = z.string().min(1).max(128);

export const controlPlaneRunContainerSchema = z
  .object({
    provider: z.enum(CONTROL_PLANE_RUN_CONTAINER_PROVIDERS),
    sandboxId: controlPlaneRunContainerIdentifierSchema,
    allocationId: controlPlaneRunContainerIdentifierSchema.optional(),
    instanceId: controlPlaneRunContainerIdentifierSchema.optional(),
    instanceType: controlPlaneRunContainerIdentifierSchema.optional(),
    region: controlPlaneRunContainerIdentifierSchema.optional(),
    imageRef: z.string().min(1).max(1024).optional(),
    snapshotId: controlPlaneRunContainerIdentifierSchema.optional(),
    runtimeBuildId: controlPlaneRunContainerIdentifierSchema.optional(),
    startSource: z.enum(['image', 'snapshot']).optional(),
    runtimeHarness: z.enum(RUNTIME_HARNESSES).optional(),
  })
  .strict();
export type ControlPlaneRunContainer = z.infer<typeof controlPlaneRunContainerSchema>;

type _RunContainerMissingFactDriftGuard = AssertNever<
  Exclude<CloudAgentRunContainer, ControlPlaneRunContainer>
>;
type _RunContainerExtraFactDriftGuard = AssertNever<
  Exclude<ControlPlaneRunContainer, CloudAgentRunContainer>
>;

// Kilo final-error reasons are free text from the wrapper; the closed set above
// covers only control-plane reasons.
export const controlPlaneOutcomeReasonSchema = z.string().min(1).max(4096);

export const controlPlaneRouteGitSchema = z
  .object({
    url: z.string().min(1).max(2048),
    token: z.string().min(1).max(4096).optional(),
    platform: z.enum(CONTROL_PLANE_GIT_PLATFORMS).optional(),
    author: gitAuthorSchema.optional(),
  })
  .strict();

export const controlPlaneKiloTargetsSchema = z
  .object({
    backendBaseUrl: z.string().url(),
    providerBaseUrl: z.string().url(),
    sessionIngestBaseUrl: z.string().url(),
  })
  .strict();

export const controlPlaneRouteKiloSchema = z
  .object({
    scopeId: z.string().min(1).max(256),
    token: z.string().min(1).max(4096),
    containmentEnabled: z.boolean().optional(),
    organizationId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
      .optional(),
    targets: controlPlaneKiloTargetsSchema,
  })
  .strict();

/**
 * How `session.prepare` left the workspace: cloned from scratch, already this
 * allocation's (a sibling session or a wrapper restart), or adopted from a
 * repository snapshot of another allocation.
 */
export const CONTROL_PLANE_WORKSPACE_OUTCOMES = ['cloned', 'same', 'adopted'] as const;
export type ControlPlaneWorkspaceOutcome = (typeof CONTROL_PLANE_WORKSPACE_OUTCOMES)[number];

/** One repository checkout of a V2 session workspace. */
export const controlPlaneWorkspaceRootSchema = z
  .object({
    /** The git root: `/workspace/<leaf>`. */
    directory: z.string().min(1).max(1024),
    repoFullName: z.string().min(1).max(500),
    git: z
      .object({
        url: z.string().min(1).max(2048),
        platform: z.enum(CONTROL_PLANE_GIT_PLATFORMS),
      })
      .strict(),
    ...branchSelectionFields,
  })
  .strict();
export type ControlPlaneWorkspaceRoot = z.infer<typeof controlPlaneWorkspaceRootSchema>;

/**
 * The trusted GitLab code-review publication target, projected by the Sandbox DO
 * from the session's credential repository and the issued grant. The wrapper
 * reads it to classify a direct `glab` summary post for the recovery decision;
 * it carries no credential.
 */
export const controlPlaneReviewPublicationTargetSchema = z
  .object({
    platform: z.literal('gitlab'),
    projectPath: z.string().min(1).max(500),
    mergeRequestIid: z.number().int().positive(),
  })
  .strict();
export type ControlPlaneReviewPublicationTarget = z.infer<
  typeof controlPlaneReviewPublicationTargetSchema
>;

/**
 * Workspace fields materialized once per shared runtime, split into the
 * environment fields and the runtime profile fields the wrapper applies.
 * This canonical partition drives both strict schemas and every projection.
 */
export const WORKSPACE_ENV_FIELDS = [
  'env',
  'secretEnvKeys',
  'setupCommands',
  'startCommands',
  'environmentSetupCommandCount',
] as const;

export const RUNTIME_PROFILE_FIELDS = [
  'runtimeSkills',
  'runtimeInstructions',
  'runtimeAgents',
  'builtinAgents',
  'modelContextLimits',
  'webSearchDisabled',
  'webSearchProvider',
  'kiloCommands',
] as const;

export const WORKSPACE_CONFIG_FIELDS = [
  'mcp',
  ...WORKSPACE_ENV_FIELDS,
  ...RUNTIME_PROFILE_FIELDS,
] as const;

type WorkspaceConfigField = (typeof WORKSPACE_CONFIG_FIELDS)[number];
type WorkspaceConfigFieldMask = { [K in WorkspaceConfigField]: true };

const workspaceConfigFieldMask = Object.fromEntries(
  WORKSPACE_CONFIG_FIELDS.map(field => [field, true])
) as WorkspaceConfigFieldMask;

const routeSpecObjectSchema = z
  .object({
    sessionId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    directory: z.string().min(1).max(1024),
    createdOnPlatform: z.string().max(256).optional(),
    githubReviewTarget: z
      .object({
        repo: z.string().min(1).max(256),
        pullRequestNumber: z.number().int().positive(),
        appType: controlPlaneGitHubAppTypeSchema,
        botUserId: z.string().min(1).max(256),
      })
      .strict()
      .optional(),
    /**
     * The trusted GitLab code-review publication target. Only a GitLab
     * code-review session carries it; the wrapper uses it to classify a direct
     * `glab` summary post. GitHub behavior never depends on it.
     */
    reviewPublicationTarget: controlPlaneReviewPublicationTargetSchema.optional(),
    permission: z
      .record(
        z.string().min(1).max(256),
        z.union([
          agentPermissionActionSchema,
          z.record(z.string().min(1).max(1024), agentPermissionActionSchema),
        ])
      )
      .optional(),
    ...branchSelectionFields,
    /** Target branch to fetch alongside the synthetic review ref, not a stacked workspace base. */
    reviewBaseBranch: optionalReviewBaseBranchSchema,
    /** Exact head commit recorded for a synthetic review checkout. */
    expectedHeadSha: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .optional(),
    worktreeRecovery: worktreeRecoverySchema.optional(),
    freshAllocation: z.literal(true).optional(),
    cloudWakeup: z.enum(['stay-awake', 'snapshot']).optional(),
    /**
     * Best-effort snapshot of the canonical Session DO wakeup state for the
     * wrapper to reconcile its local pending ID. `null` means canonical state
     * has no wakeup; omitted means the wrapper cannot receive or read it.
     * Frame-only, never stored in a route spec.
     */
    cloudWakeupState: cloudWakeupStateSchema.nullable().optional(),
    workspaceSnapshot: z
      .object({
        sourceAllocationId: z.string().min(1).max(256),
        workspaceId: cloudAgentWorktreeIdSchema,
        directory: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH),
      })
      .strict()
      .optional(),
    /**
     * Server-only continuation marker. When set, the wrapper does not restore
     * ingest transcript files over the workspace: the pushed branch already
     * carries the source state. It is projected from session metadata.
     */
    continuation: z.literal(true).optional(),
    git: controlPlaneRouteGitSchema.optional(),
    /**
     * Explicit git roots and their branches. `directory` is the cwd. Without
     * `roots`, the wrapper clones `git` at `directory`. Each root's credential
     * alias comes from the grant by host.
     */
    roots: z.array(controlPlaneWorkspaceRootSchema).min(1).max(100).optional(),
    kilo: controlPlaneRouteKiloSchema.optional(),
    env: z.record(z.string().max(256), z.string().max(10000)).optional(),
    /**
     * Materialized (plaintext) MCP servers for `KILO_CONFIG_CONTENT.mcp`. Only
     * the Sandbox DO adds this to the `session.prepare` frame; it is never stored
     * in a route spec or the Session DO registration. The durable metadata keeps
     * only the encrypted envelopes.
     */
    mcp: sessionAttachMcpServersSchema.optional(),
    setupCommands: setupCommandsSchema.optional(),
    /**
     * The environment's workspace start commands. The wrapper runs them on a
     * fresh or environment snapshot start, never on a workspace snapshot
     * restore. A failure is reported and preparation continues.
     */
    startCommands: setupCommandsSchema.optional(),
    /**
     * How many leading `setupCommands` are the repository environment's build
     * commands. They run only in an environment build, so the wrapper skips them
     * on every start; the rest are the session's own setup commands.
     */
    environmentSetupCommandCount: environmentSetupCommandCountSchema.optional(),
    runtimeSkills: RuntimeSkillsSchema.optional(),
    runtimeInstructions: RuntimeInstructionsSchema.optional(),
    // Route specs are server-composed and stored: narrowing a profile agent
    // against a session command guard can produce a permission map larger than
    // the user-profile write bounds, so reads use the tolerant stored shape.
    runtimeAgents: StoredRuntimeAgentsSchema,
    builtinAgents: RuntimeBuiltinAgentsSchema.optional(),
    modelContextLimits: RuntimeModelContextLimitsSchema.optional(),
    webSearchDisabled: z.literal(true).optional(),
    webSearchProvider: webSearchProviderSchema.optional(),
    kiloCommands: RuntimeKiloCommandsSchema.optional(),
    /**
     * Preserves the runtime key and HOME of existing allocations. The Sandbox
     * omits it only after negotiating worktree sharing for a new allocation.
     */
    runtimeIsolation: z.enum(['per-session']).optional(),
    attemptId: z.string().min(1).max(128),
    /**
     * Only the Sandbox DO adds this to the `session.prepare` frame, like `mcp`: the
     * wrapper may save the workspace as a repository snapshot after setup. It is
     * never stored in a route spec.
     */
    capture: z.literal(true).optional(),
    /**
     * Only the Sandbox DO adds this to the `session.prepare` frame, like `mcp`:
     * the names of the profile secrets it decrypted into `env`, so the wrapper's
     * output redactor remembers their values. Names only; it is never stored in a
     * route spec, and the values stay in `env`.
     */
    secretEnvKeys: z.array(z.string().min(1).max(128)).max(50).optional(),
  })
  .strict();

// The wrapper empties and clones into a root, so a root must lie inside the cwd.
function checkRootsInsideDirectory(
  spec: { directory: string; roots?: readonly { directory: string }[] },
  context: z.RefinementCtx
): void {
  const outside = spec.roots?.findIndex(
    root => root.directory !== spec.directory && !root.directory.startsWith(`${spec.directory}/`)
  );
  if (outside !== undefined && outside >= 0) {
    context.addIssue({
      code: 'custom',
      path: ['roots', outside, 'directory'],
      message: 'workspace root must be the route directory or inside it',
    });
  }
}

export const controlPlaneRouteSpecSchema =
  routeSpecObjectSchema.superRefine(checkRootsInsideDirectory);

/** Fields that one shared runtime applies once, from its first live attachment. */
export const workspaceConfigSchema = routeSpecObjectSchema.pick(workspaceConfigFieldMask).strict();
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;

export const attachmentSpecSchema = routeSpecObjectSchema
  .omit(workspaceConfigFieldMask)
  .strict()
  .superRefine(checkRootsInsideDirectory);
export type AttachmentSpec = z.infer<typeof attachmentSpecSchema>;

/**
 * Route spec accepted at the registration boundary. `secretEnvKeys` is
 * frame-only, so a registration that carries it is rejected here rather than
 * being stored and then failing every later `session.prepare`.
 */
export const controlPlaneRegistrationRouteSpecSchema = controlPlaneRouteSpecSchema.superRefine(
  (spec, context) => {
    if (spec.workspaceSnapshot !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['workspaceSnapshot'],
        message: 'session snapshot provenance is frame-only',
      });
    }
    if (spec.secretEnvKeys !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['secretEnvKeys'],
        message: 'registration spec must not carry secret env key names',
      });
    }
    if (spec.cloudWakeupState !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['cloudWakeupState'],
        message: 'canonical wakeup state is frame-only',
      });
    }
  }
);

/**
 * DO-only credential source (plan "Clarification (2026-09-27, B3 credentials)").
 * The Session DO has the session metadata; the Sandbox DO does not. `prepare`
 * carries this minimal issue-time snapshot privately so the Sandbox DO can mint
 * and re-issue the route's Git and Kilo credential grant. It must never be
 * serialized into a wrapper frame.
 */
// Mirrored locally (type-only worker-utils imports above) so the standalone
// wrapper bundle never resolves a workspace package at runtime.
// hosted-workspace-github-repositories.parity.test.ts holds the two equal.
const hostedGitHubRepositoryFullNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/, 'Invalid repository format')
  .refine(
    value => value.split('/').every(segment => segment !== '.' && segment !== '..'),
    'Repository path segments must not be . or ..'
  );

export const hostedGitHubRepositoryIdentitySchema = z
  .object({
    id: z.int().positive(),
    fullName: hostedGitHubRepositoryFullNameSchema,
  })
  .strict();

export const controlPlaneCredentialRepositorySchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('github'),
      repo: z.string().min(1),
      pullRequestNumber: z.number().int().positive().optional(),
      token: z.string().min(1).optional(),
      githubIntegrationId: z.string().uuid().optional(),
      githubRepositoryId: z.number().int().positive().safe().optional(),
      hostedRepositoryId: hostedGitHubRepositoryIdentitySchema.shape.id.optional(),
      githubAccessPurpose: z.enum(['workflow', 'agent']).optional(),
      allowUserAuthorization: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('gitlab'),
      url: z.string().min(1),
      token: z.string().min(1).optional(),
      gitlabTokenManaged: z.boolean().optional(),
      /** GitLab merge request IID the review must publish its summary to. */
      mergeRequestIid: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bitbucket'),
      url: z.string().min(1),
      workspaceUuid: z.string().uuid(),
      repositoryUuid: z.string().uuid(),
      bitbucketIntegrationId: z.string().uuid().optional(),
      reviewTarget: bitbucketReviewTargetSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('git'),
      url: z.string().min(1),
      token: z.string().min(1).optional(),
      platform: z.enum(['github', 'gitlab']).optional(),
    })
    .strict(),
]);

export const controlPlaneCredentialSourceSchema = z
  .object({
    userId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    kiloToken: z
      .string()
      .min(1)
      .max(64 * 1024)
      .optional(),
    runtimeCredentialKind: z.enum(['uts-inference', 'bot-runtime']).optional(),
    orgId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
      .optional(),
    createdOnPlatform: z.string().max(100).optional(),
    /** Worker-owned origin; client platform claims do not select runtime harnesses. */
    billingOrigin: z.string().max(100).optional(),
    allowSubagentSessions: z.boolean().optional(),
    repository: controlPlaneCredentialRepositorySchema.optional(),
    additionalHostedGitHubRepositories: z
      .array(hostedGitHubRepositoryIdentitySchema)
      .min(1)
      .max(5)
      .optional(),
    /**
     * Worker-encrypted `profile.mcpServers` snapshot. Persisted only inside this
     * DO-private source; the Sandbox DO re-validates it and decrypts it only when
     * building a `session.prepare` frame. Opaque here so the shared schema (and
     * the wrapper bundle) never imports the worker persistence schema.
     */
    mcpServers: z.record(z.string().min(1).max(100), z.unknown()).optional(),
    /**
     * Worker-encrypted `profile.encryptedSecrets` snapshot. Same contract as
     * `mcpServers`: persisted only inside this DO-private source, re-validated and
     * decrypted by the Sandbox DO only when building a `session.prepare` frame,
     * and never serialized into a wrapper frame or a route spec. Opaque here so
     * the shared schema never imports the worker persistence schema. Secret names
     * may be up to 128 characters (`EncryptedSecretsSchema`).
     */
    encryptedSecrets: z.record(z.string().min(1).max(128), z.unknown()).optional(),
    networkSecrets: z.record(z.string().min(1).max(128), z.unknown()).optional(),
    /** Credential scope (worktree id); defaults to the route's session id. */
    scopeId: z.string().min(1).max(256).optional(),
    workspaceId: cloudAgentWorktreeIdSchema.optional(),
  })
  .strict()
  .refine(
    source =>
      (source.kiloToken === undefined) === (source.runtimeCredentialKind === 'uts-inference'),
    {
      message: 'Exactly one runtime credential source is required',
    }
  );

/**
 * Session DO -> Sandbox DO `prepare` input (spec §10). The DO-only credential
 * source is required: without it the Sandbox DO cannot issue a grant and the
 * route fails closed. The wrapper spec must not carry `git.token` or `kilo`;
 * both are supplied by the issued grant (B3 review 2, N3).
 */
export const controlPlanePrepareInputSchema = z
  .object({
    spec: controlPlaneRouteSpecSchema,
    credentials: controlPlaneCredentialSourceSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.spec.workspaceSnapshot !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'workspaceSnapshot'],
        message: 'session snapshot provenance is frame-only',
      });
    }
    if (value.spec.git?.token !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'git', 'token'],
        message: 'prepare spec must not carry a git token',
      });
    }
    if (value.spec.kilo !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'kilo'],
        message: 'prepare spec must not carry kilo credential material',
      });
    }
    if (value.spec.mcp !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'mcp'],
        message: 'prepare spec must not carry materialized MCP servers',
      });
    }
    if (value.spec.capture !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'capture'],
        message: 'prepare spec must not carry a snapshot capture request',
      });
    }
    if (value.spec.secretEnvKeys !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'secretEnvKeys'],
        message: 'prepare spec must not carry secret env key names',
      });
    }
    if (value.spec.cloudWakeupState !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['spec', 'cloudWakeupState'],
        message: 'canonical wakeup state is frame-only',
      });
    }
  });

export type ControlPlaneCredentialRepository = z.infer<
  typeof controlPlaneCredentialRepositorySchema
>;
export type ControlPlaneCredentialSource = z.infer<typeof controlPlaneCredentialSourceSchema>;
export type ControlPlanePrepareInput = z.infer<typeof controlPlanePrepareInputSchema>;

export const controlPlaneScmForwardAdmissionSchema = z
  .object({
    oidcToken: z.string().min(1).max(8192),
    target: z
      .object({
        url: z
          .string()
          .url()
          .max(16 * 1024),
        method: z
          .string()
          .regex(/^[A-Z]+$/)
          .max(32),
      })
      .strict(),
    authorization: z
      .object({
        authorization: z.string().max(8192).optional(),
        privateToken: z.string().max(8192).optional(),
      })
      .strict(),
  })
  .strict();
export type ControlPlaneScmForwardAdmission = z.infer<typeof controlPlaneScmForwardAdmissionSchema>;
export type ControlPlaneScmForwardAdmissionResult =
  | {
      ok: true;
      authority:
        | {
            type: 'unmanaged';
            /** Set when the AWS public-download exception admitted the request, not a grant. */
            exception?: 'public-scm-download';
          }
        | {
            type: 'managed';
            provider: ControlPlaneGitPlatform;
            capability: string;
            outboundContainerId: string;
          };
    }
  | { ok: false; status: 401 | 403 | 503; code: string; retryAfter?: number };

export const controlPlanePromptTurnSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('prompt'),
      prompt: z.string(),
      parts: z
        .array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('text'), text: z.string() }).strict(),
            z
              .object({
                type: z.literal('file'),
                mime: z.string().min(1),
                url: z.string().min(1),
                filename: z.string().min(1).optional(),
              })
              .strict(),
          ])
        )
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('command'),
      command: z.string().min(1).max(256),
      arguments: z.string(),
    })
    .strict(),
]);

const controlPlanePromptAgentSchema = z
  .object({
    mode: z.string().min(1).max(64),
    model: z.string().min(1).max(256).regex(/\S/),
    variant: z
      .string()
      .min(1)
      .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_VARIANT_LENGTH)
      .optional(),
  })
  .strict();

const controlPlanePromptPayloadBaseSchema = z
  .object({
    messageId: z.string().min(1).max(128),
    unattendedMode: z.enum(['pause', 'fail']).optional(),
    wakeup: z
      .object({ instruction: z.string().nullable(), firing: z.literal(true).optional() })
      .strict()
      .optional(),
    /** Server-owned context injected as a synthetic prompt part. */
    context: z.string().max(2000).optional(),
    attachments: z
      .array(
        z
          .object({
            filename: z.string().min(1),
            mime: z.string().min(1),
            signedUrl: z.string().min(1),
            localPath: z.string().min(1),
          })
          .strict()
      )
      .optional(),
    finalization: z
      .object({
        autoCommit: z.boolean().optional(),
        condenseOnComplete: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const controlPlanePromptPayloadSchema = z.union([
  controlPlanePromptPayloadBaseSchema.extend({
    turn: controlPlanePromptTurnSchema.options[0],
    agent: controlPlanePromptAgentSchema,
  }),
  controlPlanePromptPayloadBaseSchema.extend({
    turn: controlPlanePromptTurnSchema.options[1],
    agent: controlPlanePromptAgentSchema.partial({ model: true }),
  }),
]);

/**
 * `stopEpoch` is present when the Sandbox refused a stale prepare because a
 * workspace Stop happened after that work was created. The Session DO records
 * it and settles the work instead of reviving the sandbox.
 */
const controlPlaneRouteUnknownSchema = z
  .object({
    state: z.literal('unknown'),
    stopEpoch: z.number().int().positive().optional(),
    stopAt: z.number().int().nonnegative().optional(),
  })
  .strict();
const controlPlaneRoutePreparingSchema = z
  .object({
    state: z.literal('preparing'),
    attemptId: z.string().min(1).max(128),
    step: controlPlanePreparationStepSchema.optional(),
    detail: controlPlanePreparationDetailSchema.optional(),
    snapshotCapturedAt: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
    container: controlPlaneRunContainerSchema.optional(),
  })
  .strict();
const controlPlaneRouteReadySchema = z
  .object({
    state: z.literal('ready'),
    attemptId: z.string().min(1).max(128),
    container: controlPlaneRunContainerSchema.optional(),
  })
  .strict();
const controlPlaneRouteReconnectingSchema = z
  .object({
    state: z.literal('reconnecting'),
    attemptId: z.string().min(1).max(128),
    container: controlPlaneRunContainerSchema.optional(),
  })
  .strict();
const controlPlaneRouteFailedSchema = z
  .object({
    state: z.literal('failed'),
    attemptId: z.string().min(1).max(128),
    reason: controlPlaneFailureReasonSchema,
    billingFailure: customerBillingFailureSchema.optional().catch(undefined),
    subtype: controlPlaneWorkspaceFailureSubtypeSchema.optional().catch(undefined),
    container: controlPlaneRunContainerSchema.optional(),
  })
  .strict();
const controlPlaneRouteLostSchema = z
  .object({
    state: z.literal('lost'),
    attemptId: z.string().min(1).max(128),
    reason: controlPlaneFailureReasonSchema,
    billingFailure: customerBillingFailureSchema.optional().catch(undefined),
    container: controlPlaneRunContainerSchema.optional(),
  })
  .strict();

export const controlPlaneRouteViewSchema = z.discriminatedUnion('state', [
  controlPlaneRouteUnknownSchema,
  controlPlaneRoutePreparingSchema,
  controlPlaneRouteReadySchema,
  controlPlaneRouteReconnectingSchema,
  controlPlaneRouteFailedSchema,
]);

export const controlPlaneRouteUpdateSchema = z.discriminatedUnion('state', [
  controlPlaneRouteUnknownSchema,
  controlPlaneRoutePreparingSchema,
  controlPlaneRouteReadySchema,
  controlPlaneRouteReconnectingSchema,
  controlPlaneRouteFailedSchema,
  controlPlaneRouteLostSchema,
]);

export const controlPlaneRouteNotificationSchema = z.union([
  controlPlaneRouteUpdateSchema,
  z.strictObject({ state: z.literal('workspace-preparation-settled') }),
]);

export const controlPlaneEventSchema = z
  .object({
    type: z.string().min(1).max(256),
    properties: z.record(z.string(), z.unknown()),
    timestamp: z.string().min(1).optional(),
  })
  .strict();

/**
 * The most events one wrapper frame carries and one Sandbox DO batch merges: the Session DO runs a
 * storage transaction per event. The wrapper sends one event per frame. An event's size needs no
 * bound here: the frame bytes are capped, and persistence slims or drops an oversized event.
 */
export const CONTROL_PLANE_MAX_BATCH_EVENTS = 1_000;

export const controlPlaneEventsNotificationSchema = z
  .object({
    // Above the merge bound, so a batch that an older Sandbox DO merged still arrives.
    events: z
      .array(controlPlaneEventSchema)
      .min(1)
      .max(CONTROL_PLANE_MAX_BATCH_EVENTS * 5),
    delivery: z
      .object({ id: z.uuid(), expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
      .strict()
      .optional(),
  })
  .strict();

export const controlPlaneOutcomeSchema = z
  .object({
    sessionId: z.string().min(1),
    status: z.enum(['completed', 'failed', 'cancelled']),
    reason: controlPlaneOutcomeReasonSchema.optional(),
    assistantReason: controlPlaneAssistantFailureReasonSchema.optional(),
    providerOwnership: controlPlaneProviderOwnershipSchema.optional(),
    gateResult: z.enum(['pass', 'fail']).optional(),
    lastMessageId: z.string().min(1).max(128),
  })
  .strict()
  .superRefine((outcome, context) => {
    if (outcome.status !== 'completed' && outcome.gateResult !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['gateResult'],
        message: 'Only completed results can include gateResult',
      });
  });

/**
 * The wrapper's outcome frame adds the bounded native subtype and the branch
 * the agent is on when the turn settles. The Sandbox DO never puts those in the
 * first `onOutcome` argument: it passes the merge-base outcome first and this
 * diagnostic as the optional second argument, so a Session DO from the merge
 * base reads only the first argument and settles.
 */
export const controlPlaneWrapperOutcomeSchema = controlPlaneOutcomeSchema.safeExtend({
  assistantUnknownSubtype: AssistantUnknownSubtypeSchema.optional(),
  /**
   * The branch the agent is on when the turn settles. The Session DO keeps it
   * as the workspace's observed branch; it never changes the requested
   * upstream branch that gates auto-commit on main/master.
   */
  branch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
  /** The repository whose branch was observed; absent for a legacy single root. */
  branchRepoFullName: z.string().min(1).max(500).optional(),
});
export type ControlPlaneWrapperOutcome = z.infer<typeof controlPlaneWrapperOutcomeSchema>;

/**
 * The optional second `onOutcome` argument. Missing or invalid data is ignored.
 * Every field is optional so a sender that carries only a branch, or only the
 * native subtype, still reaches a receiver that understands that field.
 */
export const controlPlaneOutcomeDiagnosticSchema = z
  .object({
    assistantUnknownSubtype: AssistantUnknownSubtypeSchema.optional(),
    branch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
    branchRepoFullName: z.string().min(1).max(500).optional(),
  })
  .strict();
export type ControlPlaneOutcomeDiagnostic = z.infer<typeof controlPlaneOutcomeDiagnosticSchema>;

export const controlPlaneDeliverPayloadSchema = z
  .object({
    sessionId: z.string().min(1),
    messages: z.array(controlPlanePromptPayloadSchema).min(1),
    allocationId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const controlPlaneDeliverResultSchema = z.enum([
  'sent',
  'not_ready',
  'compute_not_entitled',
  'compute_admission_unavailable',
  'factory_authorization_denied',
  'factory_authorization_unavailable',
]);

export const controlPlaneSessionRefPayloadSchema = z
  .object({ sessionId: z.string().min(1) })
  .strict();

export const controlPlaneReleasePayloadSchema = controlPlaneSessionRefPayloadSchema.extend({
  reason: z.literal('standalone_session_deleted').optional(),
});

/**
 * Workspace Stop during environment preparation. One sandbox serves one
 * workspace, so the Sandbox DO retires every route on it. `requestedAt` is when
 * the Session DO accepted Stop; a preparation for work created before it is
 * stale, while a message created after it is new intent.
 */
export const controlPlaneCancelWorkspacePayloadSchema = z
  .object({
    sessionId: z.string().min(1),
    requestedAt: z.number().int().nonnegative(),
  })
  .strict();

/** Sandbox DO -> Session DO: the whole workspace stopped during preparation. */
export const controlPlaneWorkspaceStoppedPayloadSchema = z
  .object({
    requestedAt: z.number().int().nonnegative(),
    stopEpoch: z.number().int().positive(),
    /** The route attempt this Stop retired; fence only that attempt. */
    attemptId: z.string().min(1).max(128),
  })
  .strict();

/** The durable workspace Stop, returned so a delayed retry stays idempotent. */
export const controlPlaneCancelWorkspaceResultSchema = z
  .object({
    stopEpoch: z.number().int().positive(),
    stopAt: z.number().int().nonnegative(),
  })
  .strict();

/** The answers to one question request: per question, the chosen option labels or typed text. */
export const controlPlaneAnswersSchema = z.array(z.array(z.string().max(10_000)).max(64)).max(50);

export const controlPlaneAnswerReplySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('answer'),
      questionId: z.string().min(1).max(256),
      answers: controlPlaneAnswersSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('reject'),
      questionId: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      action: z.literal('permission'),
      permissionId: z.string().min(1).max(256),
      response: z.enum(['always', 'once', 'reject']),
      message: z.string().max(1024).optional(),
    })
    .strict(),
]);

export const controlPlaneAnswerPayloadSchema = z
  .object({
    sessionId: z.string().min(1),
    reply: controlPlaneAnswerReplySchema,
    factory: z
      .strictObject({
        grantId: z.uuid(),
        attemptId: z.string().min(1),
        allocationId: z.string().min(1),
      })
      .optional(),
  })
  .strict();

/**
 * The continuation turn a settled answer becomes. It carries exactly what
 * `answerMessageIntent` produces — the reply text, the last turn's agent and
 * its finalization — and nothing else, so a caller cannot add a server-owned
 * field such as `context`, an attachment, or a synthetic part that the
 * preflight never saw.
 */
export const controlPlaneContinuationIntentSchema = controlPlanePromptPayloadBaseSchema
  .pick({ messageId: true, finalization: true })
  .extend({
    turn: z
      .object({
        type: z.literal('prompt'),
        prompt: z.string(),
      })
      .strict(),
    agent: controlPlanePromptAgentSchema,
  })
  .strict();

/**
 * A settled answer is not admitted by the answer call. The answer returns the
 * continuation intent, the Worker runs the same balance and model preflight a
 * prompt runs, then this payload admits exactly that intent for exactly the
 * interaction it resolves.
 */
export const controlPlaneAdmitAnswerPayloadSchema = z
  .object({
    sessionId: z.string().min(1),
    reply: controlPlaneAnswerReplySchema,
    intent: controlPlaneContinuationIntentSchema,
  })
  .strict();

/**
 * The result of admitting a preflighted settled answer. `sent` admitted the
 * continuation, `not_connected` is terminal for this reply, and `queue-full`
 * keeps it pending until capacity returns. `retry` means the interaction the
 * reply names is still pending, so the same reply can be admitted after the
 * session settles again; only the preflighted turn no longer matches the
 * session's current state.
 */
export const controlPlaneContinuationAdmissionResultSchema = z.enum([
  'sent',
  'not_connected',
  'queue-full',
  'retry',
]);

export const controlPlaneDispatchResultSchema = z.union([
  z.literal('sent'),
  z.literal('not_connected'),
  z
    .object({
      result: z.literal('continuation'),
      /** The new turn the settled answer would become, not yet admitted. */
      intent: controlPlaneContinuationIntentSchema,
    })
    .strict(),
  /**
   * A settled answer the session cannot queue reports capacity instead of
   * building a continuation.
   */
  z.object({ result: z.literal('queue-full') }).strict(),
]);

/**
 * The result of an answer. It adds `retry` to the dispatch result: the
 * interaction the reply names still waits, but the live sandbox route could not
 * take the reply, so the same reply is admissible once the route is available
 * again. Callers must keep the interaction and offer a retry. `invalid` means
 * the reply itself carries nothing to send (an empty question selection), so
 * the interaction still waits and the same reply can be replaced by a real
 * answer; it is not the terminal result. `not_found` means the session has no
 * metadata, so the caller can report a missing session without reading it first.
 */
export const controlPlaneAnswerResultSchema = z.union([
  controlPlaneDispatchResultSchema,
  z.literal('retry'),
  z.literal('invalid'),
  z.literal('not_found'),
]);

export const controlPlaneStatusResultSchema = z
  .object({
    sessionId: z.string().min(1),
    view: controlPlaneRouteViewSchema,
    /** Authoritative workspace phase: preparation is shared by every chat. */
    workspacePreparing: z.boolean(),
    /** Newest durable workspace Stop, so a dropped notification reconciles. */
    workspaceStopEpoch: z.number().int().nonnegative(),
    workspaceStopAt: z.number().int().nonnegative(),
  })
  .strict();

/**
 * The Git credential of one host that a V2 environment adds to the launch
 * repository's host. The wrapper writes one record for each host: the alias is
 * the same for every repository of a host, and the proxy tells repositories
 * apart by the request path.
 */
export const controlPlaneGitHostCredentialSchema = z
  .object({
    url: z.string().min(1).max(2048),
    token: z.string().min(1).max(4096),
    platform: z.enum(CONTROL_PLANE_GIT_PLATFORMS),
  })
  .strict();

/**
 * Personal commit signing for the workspace runtime. It is projected only to a
 * wrapper that advertised `supportsGitSigning`, and only when every live route
 * and every managed repository root in the sandbox agreed on this identity.
 */
export const controlPlaneGitSigningSchema = z
  .object({
    publicKey: z.string().min(1).max(1024),
    email: z.string().min(1).max(320),
    signUrl: z.string().url().max(2048),
  })
  .strict();
export type ControlPlaneGitSigning = z.infer<typeof controlPlaneGitSigningSchema>;

/** The production Cloud Agent MCP endpoint. */
export const CLOUD_AGENT_MCP_URL = 'https://mcp.kiloapps.io/mcp';

/**
 * The production MCP endpoint, or a development endpoint the sandbox can reach: a local one for
 * Docker, or the dev quick tunnel (`dev/local/scripts/start-public-tunnels.ts`) for remote VMs.
 */
export const controlPlaneCloudAgentMcpUrlSchema = z.union([
  z.literal(CLOUD_AGENT_MCP_URL),
  z
    .string()
    .regex(/^http:\/\/(?:localhost|127\.0\.0\.1|host\.docker\.internal)(?::\d{1,5})?\/mcp$/),
  z.string().regex(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/mcp$/),
]);

export const controlPlaneSessionCredentialsPayloadSchema = z
  .object({
    sessionId: z.string().min(1),
    git: z
      .object({
        token: z.string().min(1).max(4096),
        platform: z.enum(CONTROL_PLANE_GIT_PLATFORMS).optional(),
        signing: controlPlaneGitSigningSchema.optional(),
      })
      .strict()
      .optional(),
    /**
     * The credential of each host a V2 environment uses besides the launch
     * repository's host, which `git` serves.
     */
    gitCredentials: z.array(controlPlaneGitHostCredentialSchema).min(1).optional(),
    kilo: z.object({ token: z.string().min(1).max(4096) }).strict(),
    cloudAgentMcp: z
      .object({
        url: controlPlaneCloudAgentMcpUrlSchema,
        token: z.string().min(1).max(65536),
        expiresAt: z.number().int().positive(),
      })
      .strict()
      .optional(),
    // Spec §6: when the route runs behind the runtime credential proxy, the
    // Worker-facade handle and facade targets travel here, not in the route
    // spec. The wrapper prefers these over the spec's alias and targets.
    proxy: z
      .object({
        handle: z.string().min(1).max(4096),
        targets: controlPlaneKiloTargetsSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * One process the wrapper reports in its authoritative inventory. The Sandbox
 * DO reconciles its SQLite `sandbox_processes` rows from this list after every
 * reconnect, so eviction never invents or forgets a live process.
 */
export const SANDBOX_PROCESS_STATUSES = ['running', 'exited'] as const;
export type SandboxProcessStatus = (typeof SANDBOX_PROCESS_STATUSES)[number];

export const sandboxProcessInventoryEntrySchema = z
  .object({
    processId: z.string().min(1).max(128),
    status: z.enum(SANDBOX_PROCESS_STATUSES),
  })
  .strict();
export type SandboxProcessInventoryEntry = z.infer<typeof sandboxProcessInventoryEntrySchema>;

const sandboxProcessInventorySchema = z
  .array(sandboxProcessInventoryEntrySchema)
  .max(SANDBOX_PROCESS_INVENTORY_MAX);

const controlPlaneHelloFrameSchema = z
  .object({
    type: z.literal('hello'),
    wrapperId: z.string().min(1).max(128),
    allocationId: z.string().min(1).max(128),
    protocolVersion: z.literal(CONTROL_PLANE_PROTOCOL_VERSION),
    heartbeatAck: z.literal(true).optional(),
    workspaceSnapshots: z.literal(true).optional(),
    snapshotRestoreConfirmed: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper runs the workspace-first `sandbox.prepare`
     * and the `sandbox.process.*` / `sandbox.file.*` frames. A workspace that
     * needs this capability refuses a wrapper that does not advertise it
     * (`sandbox_runtime_outdated`) instead of silently running a partial runtime.
     */
    sandboxV1: z.literal(true).optional(),
    /** Authoritative live-process inventory, sent once after the handshake. */
    processes: sandboxProcessInventorySchema.optional(),
    /**
     * Retired capability from wrappers built before workspace snapshots. The
     * schema is strict, so it stays accepted until those wrappers retire; the
     * Worker ignores it and treats the wrapper as not snapshot-capable.
     */
    sessionSnapshots: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper redacts a value by each named secret key
     * from `session.prepare`, not only names matching the `SECRET_NAME` heuristic.
     * A secret-bearing prepare is not sent to a wrapper that did not advertise it.
     */
    redactsNamedSecrets: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper reports the bounded native subtype of an
     * unattributed assistant failure in `session.outcome`. The Worker echoes it
     * in `welcome` only when the wrapper advertised it, so a Worker that predates
     * the field never receives it and a rollback keeps settling the turn.
     */
    assistantOutcomeSubtype: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper sends the git classifier's closed
     * evidence in `session.failed` for an unmatched clone or checkout refusal.
     * The Worker echoes it in `welcome` only when the wrapper advertised it, so
     * a Worker that predates the field never receives it and a rollback still
     * reads the failure instead of timing out.
     */
    gitFailureEvidence: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper understands the automatic-git fields:
     * the route `branchMode: 'default'` and `requestedBranch`, and the outcome
     * `branch` / `branchRepoFullName`. The Worker sends and echoes those only
     * when the wrapper advertised it, so an older wrapper never rejects a
     * strict frame. `autoBranch` is not a wire field: the Worker derives the
     * route mode from it.
     */
    autoGit: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper installs skills.sh `{name, source}`
     * references during setup. A prepare containing a source reference is not
     * sent to a wrapper that did not advertise it.
     */
    installsSkillsSh: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper runs `startCommands` when it starts a
     * workspace and reports failures non-fatally.
     */
    startCommands: z.literal(true).optional(),
    worktreeGit: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper renews short-lived sandbox transfer
     * grants over this connection with `transfer.grant`. A wrapper that did not
     * advertise it keeps the launch-time grant.
     */
    transferGrants: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper opens the preview tunnel when it gets a
     * `preview.tunnel` frame. A wrapper without it has no preview.
     */
    previewTunnel: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper builds the pinned personal commit-signing
     * Git environment. A wrapper without it never receives `git.signing`.
     */
    supportsGitSigning: z.literal(true).optional(),
    /**
     * Optional capability: the wrapper runs sandbox v1 interactive terminals. A
     * wrapper without it never receives `sandbox.terminal.*`. The wrapper sends
     * no terminal frame of its own, so the Worker does not echo it.
     */
    sandboxTerminals: z.literal(true).optional(),
  })
  .strict();

const controlPlaneWelcomeFrameSchema = z
  .object({
    type: z.literal('welcome'),
    protocolVersion: z.literal(CONTROL_PLANE_PROTOCOL_VERSION),
    heartbeatAck: z.literal(true).optional(),
    workspaceSnapshots: z.literal(true).optional(),
    /** The Worker advertises the sandbox-v1 runtime; the wrapper sends its frames only then. */
    sandboxV1: z.literal(true).optional(),
    /**
     * Echo of the wrapper's `assistantOutcomeSubtype` capability. The wrapper
     * sends the subtype only after this echo, so an older Worker never reads a
     * field its strict outcome schema rejects.
     */
    assistantOutcomeSubtype: z.literal(true).optional(),
    /**
     * Echo of the wrapper's `gitFailureEvidence` capability. The wrapper sends
     * the evidence only after this echo, so an older Worker never reads a field
     * its strict failure schema rejects.
     */
    gitFailureEvidence: z.literal(true).optional(),
    /**
     * Echo of the wrapper's `autoGit` capability. The wrapper sends the
     * automatic-git fields and the outcome branch only after this echo, so an
     * older Worker never reads a field its strict schemas reject.
     */
    autoGit: z.literal(true).optional(),
  })
  .strict();

const controlPlaneShutdownFrameSchema = z
  .object({
    type: z.literal('shutdown'),
    reason: z.string().min(1).max(256).optional(),
  })
  .strict();

const controlPlaneHeartbeatFrameSchema = z
  .object({
    type: z.literal('heartbeat'),
    workspaceBusy: z.boolean().optional(),
    active: z.boolean(),
    degraded: z.boolean(),
    /**
     * Live-process inventory. Present only on a connection that negotiated
     * `sandboxV1`; the DO reconciles SQLite from it on every heartbeat.
     */
    processes: sandboxProcessInventorySchema.optional(),
  })
  .strict();

const controlPlaneSessionPrepareFrameSchema = z
  .object({
    type: z.literal('session.prepare'),
    spec: controlPlaneRouteSpecSchema,
    credentials: controlPlaneSessionCredentialsPayloadSchema.optional(),
  })
  .strict();

/** The wrapper applies `workspace` only when no live route holds the runtime key. */
const controlPlaneSessionAttachFrameSchema = z
  .object({
    type: z.literal('session.attach'),
    spec: attachmentSpecSchema,
    workspace: workspaceConfigSchema,
    credentials: controlPlaneSessionCredentialsPayloadSchema.optional(),
  })
  .strict();

const controlPlaneSessionProgressFrameSchema = z
  .object({
    type: z.literal('session.progress'),
    sessionId: z.string().min(1),
    step: controlPlanePreparationStepSchema,
    detail: controlPlanePreparationDetailSchema.optional(),
  })
  .strict();

/**
 * Fresh synthetic review checkout diagnostics: how much the review tree holds
 * and where its checkout time went. Never paths, refs, URLs or object IDs.
 */
export const CONTROL_PLANE_CHECKOUT_PHASES = [
  'receiving_objects',
  'resolving_deltas',
  'updating_files',
  'checking_out_files',
  'compressing_objects',
] as const;
export type ControlPlaneCheckoutPhase = (typeof CONTROL_PLANE_CHECKOUT_PHASES)[number];

export const CONTROL_PLANE_REVIEW_CHECKOUT_FALLBACK_OUTCOMES = [
  'used',
  'verification_failed',
] as const;
export type ControlPlaneReviewCheckoutFallbackOutcome =
  (typeof CONTROL_PLANE_REVIEW_CHECKOUT_FALLBACK_OUTCOMES)[number];

export const controlPlaneReviewCheckoutDiagnosticsSchema = z
  .object({
    /** Tree entries counted by `ls-tree`; absent when the probe timed out. */
    treeEntryCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    /** Root `.gitattributes` only; nested attribute files are not inspected. */
    rootLfsRule: z.enum(['declared', 'not_declared', 'unknown']),
    cloneMs: z.number().int().nonnegative().max(86_400_000).optional(),
    cloneScope: z.enum(['review_base', 'default_branch', 'all']).optional(),
    reviewRefFetchMs: z.number().int().nonnegative().max(86_400_000),
    checkoutMs: z.number().int().nonnegative().max(86_400_000),
    reviewTimeoutPhase: z.enum(['clone', 'review_ref_fetch', 'checkout']).optional(),
    reviewTimeoutSource: z.enum(['command', 'shared_budget']).optional(),
    checkoutPhase: z.enum(CONTROL_PLANE_CHECKOUT_PHASES).optional(),
    /** Present only when the stored expected head commit fallback was selected or failed verification. */
    expectedHeadFallback: z.enum(CONTROL_PLANE_REVIEW_CHECKOUT_FALLBACK_OUTCOMES).optional(),
  })
  .strict();
export type ControlPlaneReviewCheckoutDiagnostics = z.infer<
  typeof controlPlaneReviewCheckoutDiagnosticsSchema
>;

const controlPlaneSessionReadyFrameSchema = z
  .object({
    type: z.literal('session.ready'),
    sessionId: z.string().min(1),
    workspace: z.enum(CONTROL_PLANE_WORKSPACE_OUTCOMES).optional().catch(undefined),
    /**
     * Fresh synthetic review checkout diagnostics. Present only when the route
     * checked out a synthetic review ref after a blobless clone.
     */
    reviewCheckout: controlPlaneReviewCheckoutDiagnosticsSchema.optional().catch(undefined),
    /**
     * Non-fatal session setup/start failures. Present only on a start that ran
     * commands; a workspace snapshot restore runs none and reports none.
     */
    commandFailures: z
      .array(controlPlaneCommandFailureSchema)
      .max(CONTROL_PLANE_COMMAND_FAILURES_MAX)
      .optional(),
  })
  .strict();

const restoreDurationSchema = z.number().int().nonnegative().max(86_400_000);
const controlPlaneSessionRestoreFrameSchema = z
  .object({
    type: z.literal('session.restore_attempt'),
    sessionId: z.string().min(1).max(128),
    attempt: z.number().int().min(1).max(2),
    durationMs: restoreDurationSchema,
    downloadMs: restoreDurationSchema.optional(),
    importMs: restoreDurationSchema.optional(),
    diffsMs: restoreDurationSchema.optional(),
    outcome: z.enum(['restored', 'partial', 'fallback', 'failed', 'cancelled']),
    reason: z
      .enum(['download', 'import', 'diffs', 'not_found', 'empty', 'restore_error'])
      .optional(),
    willRetry: z.boolean(),
  })
  .strict();

/**
 * Wrapper to Sandbox DO: the workspace is prepared and holds no credential, so the
 * DO may snapshot the container. `commit` is diagnostic only.
 */
const controlPlaneWorkspaceCaptureFrameSchema = z
  .object({
    type: z.literal('workspace.capture'),
    sessionId: z.string().min(1),
    commit: z.string().min(1).max(64).optional(),
  })
  .strict();

/** Sandbox DO to wrapper: the capture finished; `ok` is false when nothing was saved. */
const controlPlaneWorkspaceCapturedFrameSchema = z
  .object({
    type: z.literal('workspace.captured'),
    sessionId: z.string().min(1),
    ok: z.boolean(),
  })
  .strict();

/**
 * Upper bound on the remote-tracking branch count a missing requested branch
 * reports. The count classifies the clone's advertisement; it is not a metric.
 */
export const CONTROL_PLANE_REMOTE_BRANCH_REF_COUNT_MAX = 100_000;

/** Route class only: a token was injected into the URL (`managed`) or the plain URL was used. */
export const CONTROL_PLANE_GIT_FAILURE_ROUTES = ['managed', 'direct', 'unknown'] as const;
/** How the git process ended, so a timeout kind is readable without free text. */
export const CONTROL_PLANE_GIT_FAILURE_TERMINATIONS = [
  'timeout',
  'inactivity_timeout',
  'hard_timeout',
  'abort',
  'completed',
  'nonzero_exit',
] as const;
/** The classifier branches that are not a workspace failure subtype. */
export const CONTROL_PLANE_GIT_FAILURE_BRANCHES = [
  'timeout',
  'checkout_conflict',
  'unmatched',
] as const;
/** Bounded text class of an unmatched clone or checkout refusal. */
export const CONTROL_PLANE_GIT_FAILURE_CLASSES = [
  'repository_not_found',
  'tls_or_handshake',
  'transport',
  'local_worktree',
  'other',
] as const;
export type ControlPlaneGitFailureClass = (typeof CONTROL_PLANE_GIT_FAILURE_CLASSES)[number];

/**
 * The wrapper git classifier's closed decision for a failure frame. Every value
 * is an enum or the remote HTTP status, so no repository, URL, token or free
 * text can travel here. The matcher is a pattern subtype or one of the three
 * non-pattern branches.
 */
export const controlPlaneGitFailureSchema = z
  .object({
    matcher: z.union([
      z.enum(CONTROL_PLANE_GIT_FAILURE_BRANCHES),
      controlPlaneWorkspaceFailureSubtypeSchema,
    ]),
    operation: z.enum(['clone', 'checkout']),
    route: z.enum(CONTROL_PLANE_GIT_FAILURE_ROUTES),
    termination: z.enum(CONTROL_PLANE_GIT_FAILURE_TERMINATIONS),
    /** Parsed from "The requested URL returned error: NNN". */
    httpStatus: z.number().int().min(100).max(599).optional(),
    /** Bounded text class of the unmatched output; absent from older wrappers. */
    errorClass: z.enum(CONTROL_PLANE_GIT_FAILURE_CLASSES).optional(),
  })
  .strict();
export type ControlPlaneGitFailure = z.infer<typeof controlPlaneGitFailureSchema>;

const controlPlaneSessionFailedFrameSchema = z
  .object({
    type: z.literal('session.failed'),
    sessionId: z.string().min(1),
    reason: controlPlaneFailureReasonSchema,
    step: controlPlanePreparationStepSchema.optional(),
    subtype: controlPlaneWorkspaceFailureSubtypeSchema.optional().catch(undefined),
    /**
     * Fresh synthetic review clone/fetch/checkout timeout (including the shared
     * budget) or expected head commit verification failure. Unstarted phases
     * have zero duration.
     */
    reviewCheckout: controlPlaneReviewCheckoutDiagnosticsSchema.optional().catch(undefined),
    /**
     * How many `refs/remotes/origin/*` branches the fresh clone had, present only
     * when a requested branch was absent from it. A count separates a deleted or
     * renamed branch from an incomplete advertisement; no ref names, URLs or
     * paths travel with it.
     */
    remoteBranchRefCount: z
      .number()
      .int()
      .nonnegative()
      .max(CONTROL_PLANE_REMOTE_BRANCH_REF_COUNT_MAX)
      .optional()
      .catch(undefined),
    /**
     * The git classifier's closed evidence for an unmatched clone or checkout
     * refusal. Absent for a matched subtype and from wrappers that do not send it.
     */
    gitFailure: controlPlaneGitFailureSchema.optional().catch(undefined),
  })
  .strict();

const controlPlaneSessionCredentialsFrameSchema =
  controlPlaneSessionCredentialsPayloadSchema.extend({
    type: z.literal('session.credentials'),
  });

const controlPlaneSessionPromptFrameSchema = z
  .object({
    type: z.literal('session.prompt'),
    sessionId: z.string().min(1),
    payload: controlPlanePromptPayloadSchema,
  })
  .strict();

const controlPlaneSessionAbortFrameSchema = z
  .object({
    type: z.literal('session.abort'),
    sessionId: z.string().min(1),
  })
  .strict();

const controlPlaneSessionAnswerFrameSchema = z
  .object({
    type: z.literal('session.answer'),
    sessionId: z.string().min(1),
    reply: controlPlaneAnswerReplySchema,
    factory: z.literal(true).optional(),
  })
  .strict();

const controlPlaneSessionReleaseFrameSchema = z
  .object({
    type: z.literal('session.release'),
    sessionId: z.string().min(1),
  })
  .strict();

const controlPlaneSessionEventsFrameSchema = z
  .object({
    type: z.literal('session.events'),
    sessionId: z.string().min(1),
    events: z.array(controlPlaneEventSchema).min(1).max(CONTROL_PLANE_MAX_BATCH_EVENTS),
  })
  .strict();

const controlPlaneSessionOutcomeFrameSchema = controlPlaneWrapperOutcomeSchema.safeExtend({
  type: z.literal('session.outcome'),
});

const controlPlaneEventsDroppedFrameSchema = z
  .object({
    type: z.literal('events_dropped'),
    dropped: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

/**
 * Shared result error for a control request (worktree changes). The wire shape
 * replaces the legacy `ResponseFrame.error`; a request carries a `requestId`
 * and the wrapper answers with one result frame (spec §10).
 */
export const controlPlaneRequestErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().max(4096),
    retryable: z.boolean(),
  })
  .strict();

/** Route identity a control request runs against (spec §3). */
export const controlPlaneControlSessionSchema = z
  .object({
    sessionId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    directory: z.string().min(1).max(1024),
  })
  .strict();

/**
 * The RPC result of a worktree-change request (spec §10): the wrapper's result
 * frame, surfaced by the Sandbox DO to the Session DO. It is a discriminated
 * union: an `ok` result always carries a `result` and a failure always carries
 * its error, so no caller invents a fallback error.
 */
export const controlPlaneControlResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ ok: z.literal(false), error: controlPlaneRequestErrorSchema }).strict(),
]);

/**
 * Bound on one Session DO -> Sandbox DO -> wrapper request round trip. Bounds
 * only the wrapper's reply, not provider work; not a spec timer.
 */
export const CONTROL_PLANE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Bound on one worktree.git (Sync/Restack) request: 120s fetch + 120s rebase +
 * 120s push, plus overhead. These operations force-push with a lease, so a
 * timeout is ambiguous and must not be retried blind.
 */
export const CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS = 450_000;

/** Worktree-change request (snapshot = full files, summary = summary only). */
export const controlPlaneWorktreeCaptureInputSchema = z
  .object({
    operation: z.enum(['snapshot', 'summary']),
    session: controlPlaneControlSessionSchema,
    payload: sessionGitSummaryPayloadSchema,
  })
  .strict();

const controlPlaneWorktreeSnapshotFrameSchema = z
  .object({
    type: z.literal('worktree.snapshot'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    payload: sessionGitSummaryPayloadSchema,
  })
  .strict();

const controlPlaneWorktreeSummaryFrameSchema = z
  .object({
    type: z.literal('worktree.summary'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    payload: sessionGitSummaryPayloadSchema,
  })
  .strict();

const controlPlaneWorktreeResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('worktree.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal('worktree.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

/**
 * Worktree-deletion payload (R2, spec §6 "Billing, credentials and deletion").
 * Both deletion requests answer with the shared `worktree.result` frame.
 */
const controlPlaneWorktreePrepareDeletionFrameSchema = z
  .object({
    type: z.literal('worktree.prepareDeletion'),
    requestId: z.string().min(1).max(128),
    payload: worktreeDeletePayloadSchema,
  })
  .strict();

const controlPlaneWorktreeDeleteFrameSchema = z
  .object({
    type: z.literal('worktree.delete'),
    requestId: z.string().min(1).max(128),
    payload: worktreeDeletePayloadSchema,
  })
  .strict();

/**
 * Session DO -> Sandbox DO terminal request (spec §10). The Sandbox DO forwards
 * exactly one request frame and returns the wrapper's `terminal.result`. The
 * payload/result shapes are the shared terminal data contracts; the wire is the
 * new request/result frame pair, replacing the legacy `ResponseFrame`.
 */
export const controlPlaneTerminalInputSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('create'),
      session: controlPlaneControlSessionSchema,
      payload: sessionTerminalCreatePayloadSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal('resize'),
      session: controlPlaneControlSessionSchema,
      payload: sessionTerminalResizePayloadSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal('close'),
      session: controlPlaneControlSessionSchema,
      payload: sessionTerminalClosePayloadSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal('connect'),
      session: controlPlaneControlSessionSchema,
      payload: sessionTerminalConnectPayloadSchema,
    })
    .strict(),
]);

const controlPlaneTerminalCreateFrameSchema = z
  .object({
    type: z.literal('terminal.create'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    payload: sessionTerminalCreatePayloadSchema,
  })
  .strict();

const controlPlaneTerminalResizeFrameSchema = z
  .object({
    type: z.literal('terminal.resize'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    payload: sessionTerminalResizePayloadSchema,
  })
  .strict();

const controlPlaneTerminalCloseFrameSchema = z
  .object({
    type: z.literal('terminal.close'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    payload: sessionTerminalClosePayloadSchema,
  })
  .strict();

const controlPlaneTerminalConnectFrameSchema = z
  .object({
    type: z.literal('terminal.connect'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    payload: sessionTerminalConnectPayloadSchema,
  })
  .strict();

const controlPlaneTerminalResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('terminal.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

/**
 * Upper bound on one native Kilo response crossing the wrapper socket. The
 * facade applies the same budget to the public JSON it returns, so a large
 * transcript or diff is reported as `too_large` instead of being truncated.
 */
export const CONTROL_PLANE_KILO_RESULT_MAX_BYTES = 8 * 1024 * 1024;

/** Bound on one message window read for a live native session. */
export const CONTROL_PLANE_KILO_MESSAGE_LIMIT = 32;

/**
 * Allowlisted native Kilo read a control request may perform inside the live
 * wrapper. This is a named-operation list, never a URL, shell or generic HTTP
 * envelope, so hosted live routing cannot become a sandbox tunnel.
 */
export const controlPlaneNativeOperationSchema = z.discriminatedUnion('name', [
  z.object({ name: z.literal('session.get') }).strict(),
  z
    .object({
      name: z.literal('session.messages'),
      limit: z.number().int().positive().max(100).optional(),
    })
    .strict(),
  z.object({ name: z.literal('session.status') }).strict(),
  z.object({ name: z.literal('session.todo') }).strict(),
  z.object({ name: z.literal('session.background') }).strict(),
  z.object({ name: z.literal('session.board') }).strict(),
  z
    .object({
      name: z.literal('session.diff'),
      baseRef: sessionGitSummaryPayloadSchema.shape.baseRef,
    })
    .strict(),
  z.object({ name: z.literal('question.list') }).strict(),
  z.object({ name: z.literal('permission.list') }).strict(),
]);

/** Session DO -> Sandbox DO native read request (spec §10). */
export const controlPlaneKiloRequestInputSchema = z
  .object({
    session: controlPlaneControlSessionSchema,
    operation: controlPlaneNativeOperationSchema,
  })
  .strict();

const controlPlaneKiloRequestFrameSchema = z
  .object({
    type: z.literal('kilo.request'),
    requestId: z.string().min(1).max(128),
    session: controlPlaneControlSessionSchema,
    operation: controlPlaneNativeOperationSchema,
  })
  .strict();

const controlPlaneKiloResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('kilo.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal('kilo.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

/**
 * Sandbox DO -> wrapper: list the listening services inside the sandbox. The
 * wrapper answers with `preview.result`; the request never names a path, port or
 * command, so discovery cannot become a sandbox tunnel.
 */
const controlPlanePreviewListFrameSchema = z
  .object({
    type: z.literal('preview.list'),
    requestId: z.string().min(1).max(128),
  })
  .strict();

const controlPlaneTransferGrantFrameSchema = z
  .object({
    type: z.literal('transfer.grant'),
    requestId: z.string().min(1).max(128),
  })
  .strict();

const controlPlaneTransferGrantResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('transfer.grant.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      grant: z.string().min(1).max(4096),
      expiresAt: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      type: z.literal('transfer.grant.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

/**
 * Sandbox DO -> wrapper: open the preview tunnel now. The frame carries no
 * address or secret; the wrapper derives the tunnel URL from its control URL
 * and authenticates with its launch credential.
 */
const controlPlanePreviewTunnelFrameSchema = z
  .object({ type: z.literal('preview.tunnel') })
  .strict();

const controlPlanePreviewResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('preview.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      result: PreviewServicesScanSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('preview.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

/**
 * Wrapper -> Sandbox DO: one page of a native v2 session's Cloud history, so the
 * wrapper restores a lost native database from the Session DO over this socket.
 * The Sandbox DO answers with `history.result` on the same socket.
 */
const controlPlaneHistoryPageFrameSchema = z
  .object({
    type: z.literal('history.page'),
    requestId: z.string().min(1).max(128),
    sessionId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    cursor: z.string().min(1).max(2048).optional(),
    /** Hosted route authorizing a history-only read of a sibling workspace chat. */
    workspaceSessionId: z.string().min(1).optional(),
  })
  .strict();

export const WORKSPACE_HISTORY_PRELOAD_LIMIT = 5;
export const workspaceHistorySessionsSchema = z
  .array(z.object({ sessionId: z.string().min(1), kiloSessionId: z.string().min(1) }).strict())
  .max(WORKSPACE_HISTORY_PRELOAD_LIMIT);
export type WorkspaceHistorySession = z.infer<typeof workspaceHistorySessionsSchema>[number];

/** Wrapper -> Sandbox DO: recent root chats in the hosted route's workspace. */
const controlPlaneHistoryRecentFrameSchema = z
  .object({
    type: z.literal('history.recent'),
    requestId: z.string().min(1).max(128),
    sessionId: z.string().min(1),
  })
  .strict();

const controlPlaneHistoryResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('history.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      page: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal('history.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

/**
 * Workspace-first preparation. The Sandbox DO sends this for a `sandbox_v1`
 * workspace that has no chat route yet; the wrapper restores, clones or creates
 * the workspace, runs setup, and stamps it. It starts no model runtime, because
 * no chat holds inference authority until one attaches.
 */
export const SANDBOX_WORKSPACE_MODES = ['blank', 'repository', 'environment'] as const;
export type SandboxWorkspaceMode = (typeof SANDBOX_WORKSPACE_MODES)[number];

export const sandboxPrepareSpecSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    /** Session identity reserved for the workspace's first chat. */
    sessionId: workspaceAnchorSessionIdSchema,
    directory: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH),
    /** Canonical root alias for relative paths and the default process cwd. */
    rootAlias: z.literal(WORKSPACE_ROOT_ALIAS),
    mode: z.enum(SANDBOX_WORKSPACE_MODES),
    specRevision: z.number().int().nonnegative(),
    attemptId: z.string().min(1).max(128),
    environmentSetupCommandCount: environmentSetupCommandCountSchema.optional(),
    git: controlPlaneRouteGitSchema.optional(),
    ...branchSelectionFields,
    roots: z.array(controlPlaneWorkspaceRootSchema).min(1).max(100).optional(),
    /** A verified root that may still need preparation. */
    retainedAllocationId: z.string().min(1).max(256).optional(),
    workspaceSnapshot: z
      .object({
        sourceAllocationId: z.string().min(1).max(256),
        workspaceId: cloudAgentWorktreeIdSchema,
        directory: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH),
      })
      .strict()
      .optional(),
    env: z.record(z.string().max(256), z.string().max(10000)).optional(),
    setupCommands: setupCommandsSchema.optional(),
    startCommands: setupCommandsSchema.optional(),
  })
  .strict()
  .superRefine(checkRootsInsideDirectory)
  .refine(spec => spec.workspaceSnapshot === undefined || spec.retainedAllocationId === undefined, {
    path: ['retainedAllocationId'],
    message: 'preparation must use one disk source',
  })
  .refine(
    spec =>
      spec.roots?.every(root =>
        root.directory
          .split('/')
          .filter(segment => segment !== '')
          .every(segment => !isForbiddenWorkspacePathComponent(segment))
      ) ?? true,
    { path: ['roots'], message: 'workspace root must be normalized' }
  );
export type SandboxPrepareSpec = z.infer<typeof sandboxPrepareSpecSchema>;

export const sandboxPrepareOutcomeSchema = z.enum(['cloned', 'same', 'adopted', 'blank']);
export type SandboxPrepareOutcome = z.infer<typeof sandboxPrepareOutcomeSchema>;

/** The wire result of one `sandbox.prepare`. Internal fields stay in the wrapper. */
export const sandboxPrepareResultSchema = z
  .object({
    outcome: sandboxPrepareOutcomeSchema,
    setupExecuted: z.boolean(),
    commandFailures: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SandboxPrepareResult = z.infer<typeof sandboxPrepareResultSchema>;

/**
 * Git and network-secret material for one workspace preparation. A sandbox
 * preparation never carries model inference authority: there is no `kilo` token
 * until a chat attaches.
 */
export const sandboxPrepareCredentialsSchema = z
  .object({
    sessionId: workspaceAnchorSessionIdSchema,
    git: z
      .object({
        token: z.string().min(1).max(4096),
        platform: z.enum(CONTROL_PLANE_GIT_PLATFORMS).optional(),
      })
      .strict()
      .optional(),
    gitCredentials: z.array(controlPlaneGitHostCredentialSchema).min(1).optional(),
    /**
     * Encrypted network-secret envelopes for this workspace's egress. The DO
     * stores the minted grant snapshot and never a plaintext value.
     */
    networkSecrets: z
      .record(z.string().min(1).max(128), z.unknown())
      .refine(secrets => Object.keys(secrets).length <= 100, {
        message: 'At most 100 network secrets are allowed',
      })
      .optional(),
    /** The caller's bound for this grant; the DO caps it at credentialGrantMs. */
    expiresAt: z.number().int().positive().optional(),
  })
  .strict();
export type SandboxPrepareCredentials = z.infer<typeof sandboxPrepareCredentialsSchema>;

const controlPlaneSandboxPrepareFrameSchema = z
  .object({
    type: z.literal('sandbox.prepare'),
    requestId: z.string().min(1).max(128),
    spec: sandboxPrepareSpecSchema,
    credentials: sandboxPrepareCredentialsSchema.optional(),
  })
  .strict();

export const SANDBOX_PROCESS_SIGNALS = ['TERM', 'KILL', 'INT'] as const;
export type SandboxProcessSignal = (typeof SANDBOX_PROCESS_SIGNALS)[number];

const sandboxBase64Schema = z
  .string()
  .max(24 * 1024)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

/** The workspace-level diff, for a sandbox that has no chat route. */
const controlPlaneSandboxChangesFrameSchema = z
  .object({
    type: z.literal('sandbox.changes'),
    requestId: z.string().min(1).max(128),
  })
  .strict();

/** The one command contract the HTTP schemas and the wrapper frame share. */
export const SANDBOX_COMMAND_LIMITS = {
  argvEntries: 256,
  argvChars: 8192,
  envKeyChars: 256,
  envValueChars: 8192,
  stdinChars: 64 * 1024,
  cwdChars: SANDBOX_FILE_PATH_MAX_LENGTH,
  timeoutMs: 86_400_000,
} as const;

/** The highest permission bits a published workspace file may carry. */
export const SANDBOX_FILE_MODE_MAX = 0o777;

/** The command fields the HTTP schema and the wrapper frame both accept. */
export const sandboxCommandFields = {
  argv: z
    .array(z.string().min(1).max(SANDBOX_COMMAND_LIMITS.argvChars))
    .min(1)
    .max(SANDBOX_COMMAND_LIMITS.argvEntries),
  cwd: z.string().min(1).max(SANDBOX_COMMAND_LIMITS.cwdChars).optional(),
  env: z
    .record(
      z.string().max(SANDBOX_COMMAND_LIMITS.envKeyChars),
      z.string().max(SANDBOX_COMMAND_LIMITS.envValueChars)
    )
    .optional(),
  stdin: z.string().max(SANDBOX_COMMAND_LIMITS.stdinChars).optional(),
} as const;

const controlPlaneSandboxProcessStartFrameSchema = z
  .object({
    type: z.literal('sandbox.process.start'),
    requestId: z.string().min(1).max(128),
    processId: z.string().min(1).max(128),
    ...sandboxCommandFields,
    /** Zero means no timeout; the DO enforces its own detached-process cap. */
    timeoutMs: z.number().int().nonnegative().max(SANDBOX_COMMAND_LIMITS.timeoutMs),
    detached: z.literal(true).optional(),
  })
  .strict();

/** Starts one PTY shell; idempotent for a live terminal with the same ID. */
const controlPlaneSandboxTerminalCreateFrameSchema = z
  .object({
    type: z.literal('sandbox.terminal.create'),
    requestId: z.string().min(1).max(128),
    terminalId: sandboxTerminalIdSchema,
    ...sandboxTerminalSizeSchema.shape,
    cwd: sandboxCommandFields.cwd,
    env: sandboxCommandFields.env,
  })
  .strict();

/**
 * Asks the wrapper to dial back to the Worker with a single-use capability. The
 * wrapper answers after the dial-back socket is open, so the DO can pair it.
 */
const controlPlaneSandboxTerminalConnectFrameSchema = z
  .object({
    type: z.literal('sandbox.terminal.connect'),
    requestId: z.string().min(1).max(128),
    terminalId: sandboxTerminalIdSchema,
    capability: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const controlPlaneSandboxTerminalCloseFrameSchema = z
  .object({
    type: z.literal('sandbox.terminal.close'),
    requestId: z.string().min(1).max(128),
    terminalId: sandboxTerminalIdSchema,
  })
  .strict();

/**
 * Hangs up every terminal, as a stop does before it captures the disk: each attached client gets
 * the exit message. The wrapper answers once every shell has exited.
 */
const controlPlaneSandboxTerminalCloseAllFrameSchema = z
  .object({
    type: z.literal('sandbox.terminal.close_all'),
    requestId: z.string().min(1).max(128),
  })
  .strict();

const controlPlaneSandboxProcessSignalFrameSchema = z
  .object({
    type: z.literal('sandbox.process.signal'),
    requestId: z.string().min(1).max(128),
    processId: z.string().min(1).max(128),
    signal: z.enum(SANDBOX_PROCESS_SIGNALS),
  })
  .strict();

/** Byte credit the DO grants a process ring; the wrapper never exceeds it. */
const controlPlaneSandboxProcessCreditFrameSchema = z
  .object({
    type: z.literal('sandbox.process.credit'),
    processId: z.string().min(1).max(128),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(4 * 1024 * 1024),
  })
  .strict();

/** Replays a process ring from a sequence, for a consumer that reconnected. */
const controlPlaneSandboxProcessOutputReadFrameSchema = z
  .object({
    type: z.literal('sandbox.process.output.read'),
    requestId: z.string().min(1).max(128),
    processId: z.string().min(1).max(128),
    fromSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(1024 * 1024),
  })
  .strict();

const controlPlaneSandboxProcessOutputFrameSchema = z
  .object({
    type: z.literal('sandbox.process.output'),
    processId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    stream: z.enum(['stdout', 'stderr']),
    data: sandboxBase64Schema,
  })
  .strict();

export const sandboxOutputGapSchema = z
  .object({
    fromSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    toSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    reason: z.literal('ring_trim'),
  })
  .strict();
export type SandboxOutputGap = z.infer<typeof sandboxOutputGapSchema>;

const controlPlaneSandboxProcessExitFrameSchema = z
  .object({
    type: z.literal('sandbox.process.exit'),
    processId: z.string().min(1).max(128),
    exitCode: z.number().int().min(-1).max(255).optional(),
    signal: z.string().min(1).max(32).optional(),
    timedOut: z.boolean().optional(),
    error: z.string().min(1).max(1024).optional(),
    /** Ring bytes dropped under pressure; the output is incomplete by this much. */
    droppedBytes: z.number().int().nonnegative().optional(),
    /** Bytes left in the ring because the peer granted no credit. */
    withheldBytes: z.number().int().nonnegative().optional(),
    outputGaps: z.array(sandboxOutputGapSchema).max(16).optional(),
  })
  .strict();

/**
 * One workspace file operation. `read` streams `sandbox.file.data` frames before
 * its result; every other operation answers with the result alone.
 */
export const SANDBOX_FILE_OPERATIONS = ['read', 'list', 'remove', 'mkdir', 'rename'] as const;
export type SandboxFileOperation = (typeof SANDBOX_FILE_OPERATIONS)[number];

const controlPlaneSandboxFileOperationFrameSchema = z
  .object({
    type: z.literal('sandbox.file.op'),
    requestId: z.string().min(1).max(128),
    op: z.enum(SANDBOX_FILE_OPERATIONS),
    path: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH),
    /** Destination of `rename`. */
    to: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH).optional(),
    /** `list` pagination: opaque entry offset and page size. */
    cursor: z.string().max(1024).optional(),
    limit: z.number().int().min(1).max(SANDBOX_FILE_LIST_LIMIT_MAX).optional(),
  })
  .strict();

const controlPlaneSandboxFileWriteBeginFrameSchema = z
  .object({
    type: z.literal('sandbox.file.write.begin'),
    requestId: z.string().min(1).max(128),
    path: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH),
    size: z.number().int().nonnegative().max(SANDBOX_FILE_MAX_BYTES),
    fileMode: z.enum(['create', 'append']).optional(),
    mode: z.number().int().min(0).max(SANDBOX_FILE_MODE_MAX).optional(),
  })
  .strict();

const controlPlaneSandboxFileWriteChunkFrameSchema = z
  .object({
    type: z.literal('sandbox.file.write.chunk'),
    requestId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    data: z
      .string()
      .max(96 * 1024)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();

const controlPlaneSandboxFileWriteEndFrameSchema = z
  .object({
    type: z.literal('sandbox.file.write.end'),
    requestId: z.string().min(1).max(128),
  })
  .strict();

const controlPlaneSandboxFileDataFrameSchema = z
  .object({
    type: z.literal('sandbox.file.data'),
    requestId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    data: z
      .string()
      .max(96 * 1024)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();

/**
 * The one result frame for every `sandbox.*` request. `isCorrelatedResultFrame`
 * in the Sandbox DO settles a pending request from it off the serial queue.
 */
const controlPlaneSandboxResultFrameSchema = z.discriminatedUnion('ok', [
  z
    .object({
      type: z.literal('sandbox.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal('sandbox.result'),
      requestId: z.string().min(1).max(128),
      ok: z.literal(false),
      error: controlPlaneRequestErrorSchema,
    })
    .strict(),
]);

export const controlPlaneWrapperFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('wakeup.request'),
      requestId: z.uuid(),
      sessionId: z.string().min(1),
      kiloSessionId: z.string().min(1),
      command: cloudWakeupCommandSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('wakeup.result'),
      requestId: z.uuid(),
      result: cloudWakeupReplySchema,
    })
    .strict(),
  z
    .object({ type: z.literal('wakeup.end'), sessionId: z.string().min(1), id: z.string().min(1) })
    .strict(),
  controlPlaneHelloFrameSchema,
  controlPlaneWelcomeFrameSchema,
  controlPlaneShutdownFrameSchema,
  controlPlaneHeartbeatFrameSchema,
  z.object({ type: z.literal('heartbeat_ack') }).strict(),
  controlPlaneSessionPrepareFrameSchema,
  controlPlaneSessionAttachFrameSchema,
  controlPlaneSessionProgressFrameSchema,
  controlPlaneSessionRestoreFrameSchema,
  controlPlaneSessionReadyFrameSchema,
  controlPlaneWorkspaceCaptureFrameSchema,
  controlPlaneWorkspaceCapturedFrameSchema,
  controlPlaneSessionFailedFrameSchema,
  controlPlaneSessionCredentialsFrameSchema,
  controlPlaneSessionPromptFrameSchema,
  controlPlaneSessionAbortFrameSchema,
  controlPlaneSessionAnswerFrameSchema,
  controlPlaneSessionReleaseFrameSchema,
  controlPlaneSessionEventsFrameSchema,
  controlPlaneSessionOutcomeFrameSchema,
  controlPlaneEventsDroppedFrameSchema,
  controlPlaneWorktreeSnapshotFrameSchema,
  controlPlaneWorktreeSummaryFrameSchema,
  controlPlaneWorktreeGitFrameSchema,
  controlPlaneWorktreePrepareDeletionFrameSchema,
  controlPlaneWorktreeDeleteFrameSchema,
  controlPlaneWorktreeResultFrameSchema,
  controlPlaneTerminalCreateFrameSchema,
  controlPlaneTerminalResizeFrameSchema,
  controlPlaneTerminalCloseFrameSchema,
  controlPlaneTerminalConnectFrameSchema,
  controlPlaneTerminalResultFrameSchema,
  controlPlaneKiloRequestFrameSchema,
  controlPlaneKiloResultFrameSchema,
  controlPlanePreviewListFrameSchema,
  controlPlanePreviewResultFrameSchema,
  controlPlaneTransferGrantFrameSchema,
  controlPlaneTransferGrantResultFrameSchema,
  controlPlanePreviewTunnelFrameSchema,
  controlPlaneHistoryPageFrameSchema,
  controlPlaneHistoryRecentFrameSchema,
  controlPlaneHistoryResultFrameSchema,
  controlPlaneSandboxPrepareFrameSchema,
  controlPlaneSandboxChangesFrameSchema,
  controlPlaneSandboxProcessStartFrameSchema,
  controlPlaneSandboxProcessSignalFrameSchema,
  controlPlaneSandboxProcessOutputReadFrameSchema,
  controlPlaneSandboxProcessCreditFrameSchema,
  controlPlaneSandboxProcessOutputFrameSchema,
  controlPlaneSandboxProcessExitFrameSchema,
  controlPlaneSandboxFileOperationFrameSchema,
  controlPlaneSandboxFileWriteBeginFrameSchema,
  controlPlaneSandboxFileWriteChunkFrameSchema,
  controlPlaneSandboxFileWriteEndFrameSchema,
  controlPlaneSandboxFileDataFrameSchema,
  controlPlaneSandboxTerminalCreateFrameSchema,
  controlPlaneSandboxTerminalConnectFrameSchema,
  controlPlaneSandboxTerminalCloseFrameSchema,
  controlPlaneSandboxTerminalCloseAllFrameSchema,
  controlPlaneSandboxResultFrameSchema,
]);

export type ControlPlaneRouteGit = z.infer<typeof controlPlaneRouteGitSchema>;
export type ControlPlaneRouteKilo = z.infer<typeof controlPlaneRouteKiloSchema>;
export type ControlPlaneRouteSpec = z.infer<typeof controlPlaneRouteSpecSchema>;
export type ControlPlanePromptTurn = z.infer<typeof controlPlanePromptTurnSchema>;
export type ControlPlanePromptPayload = z.infer<typeof controlPlanePromptPayloadSchema>;
export type ControlPlaneRouteView = z.infer<typeof controlPlaneRouteViewSchema>;
export type ControlPlaneRouteUpdate = z.infer<typeof controlPlaneRouteUpdateSchema>;
export type ControlPlaneRouteNotification = z.infer<typeof controlPlaneRouteNotificationSchema>;
export type ControlPlaneEvent = z.infer<typeof controlPlaneEventSchema>;
export type ControlPlaneEventsNotification = z.infer<typeof controlPlaneEventsNotificationSchema>;
export type ControlPlaneOutcome = z.infer<typeof controlPlaneOutcomeSchema>;
export type ControlPlaneDeliverPayload = z.infer<typeof controlPlaneDeliverPayloadSchema>;
export type ControlPlaneDeliverResult = z.infer<typeof controlPlaneDeliverResultSchema>;
export type ControlPlaneSessionRefPayload = z.infer<typeof controlPlaneSessionRefPayloadSchema>;
export type ControlPlaneReleasePayload = z.infer<typeof controlPlaneReleasePayloadSchema>;
export type ControlPlaneAnswerReply = z.infer<typeof controlPlaneAnswerReplySchema>;
export type ControlPlaneAnswerPayload = z.infer<typeof controlPlaneAnswerPayloadSchema>;
export type ControlPlaneContinuationIntent = z.infer<typeof controlPlaneContinuationIntentSchema>;
export type ControlPlaneAdmitAnswerPayload = z.infer<typeof controlPlaneAdmitAnswerPayloadSchema>;
export type ControlPlaneContinuationAdmissionResult = z.infer<
  typeof controlPlaneContinuationAdmissionResultSchema
>;
export type ControlPlaneDispatchResult = z.infer<typeof controlPlaneDispatchResultSchema>;
export type ControlPlaneAnswerResult = z.infer<typeof controlPlaneAnswerResultSchema>;
export type ControlPlaneStatusResult = z.infer<typeof controlPlaneStatusResultSchema>;
export type ControlPlaneSessionCredentialsPayload = z.infer<
  typeof controlPlaneSessionCredentialsPayloadSchema
>;
export type ControlPlaneHelloFrame = z.infer<typeof controlPlaneHelloFrameSchema>;
export type ControlPlaneWelcomeFrame = z.infer<typeof controlPlaneWelcomeFrameSchema>;
export type ControlPlaneShutdownFrame = z.infer<typeof controlPlaneShutdownFrameSchema>;
export type ControlPlaneHeartbeatFrame = z.infer<typeof controlPlaneHeartbeatFrameSchema>;
export type ControlPlaneSessionPrepareFrame = z.infer<typeof controlPlaneSessionPrepareFrameSchema>;
export type ControlPlaneSessionAttachFrame = z.infer<typeof controlPlaneSessionAttachFrameSchema>;
export type ControlPlaneSessionProgressFrame = z.infer<
  typeof controlPlaneSessionProgressFrameSchema
>;
export type ControlPlaneSessionReadyFrame = z.infer<typeof controlPlaneSessionReadyFrameSchema>;
export type ControlPlaneWorkspaceCaptureFrame = z.infer<
  typeof controlPlaneWorkspaceCaptureFrameSchema
>;
export type ControlPlaneWorkspaceCapturedFrame = z.infer<
  typeof controlPlaneWorkspaceCapturedFrameSchema
>;
export type ControlPlaneSessionFailedFrame = z.infer<typeof controlPlaneSessionFailedFrameSchema>;
export type ControlPlaneSessionCredentialsFrame = z.infer<
  typeof controlPlaneSessionCredentialsFrameSchema
>;
export type ControlPlaneSessionPromptFrame = z.infer<typeof controlPlaneSessionPromptFrameSchema>;
export type ControlPlaneSessionAbortFrame = z.infer<typeof controlPlaneSessionAbortFrameSchema>;
export type ControlPlaneCancelWorkspacePayload = z.infer<
  typeof controlPlaneCancelWorkspacePayloadSchema
>;
export type ControlPlaneWorkspaceStoppedPayload = z.infer<
  typeof controlPlaneWorkspaceStoppedPayloadSchema
>;
export type ControlPlaneCancelWorkspaceResult = z.infer<
  typeof controlPlaneCancelWorkspaceResultSchema
>;
export type ControlPlaneSessionAnswerFrame = z.infer<typeof controlPlaneSessionAnswerFrameSchema>;
export type ControlPlaneSessionReleaseFrame = z.infer<typeof controlPlaneSessionReleaseFrameSchema>;
export type ControlPlaneSessionEventsFrame = z.infer<typeof controlPlaneSessionEventsFrameSchema>;
export type ControlPlaneSessionOutcomeFrame = z.infer<typeof controlPlaneSessionOutcomeFrameSchema>;
export type ControlPlaneEventsDroppedFrame = z.infer<typeof controlPlaneEventsDroppedFrameSchema>;
export type ControlPlaneRequestError = z.infer<typeof controlPlaneRequestErrorSchema>;
export type ControlPlaneControlSession = z.infer<typeof controlPlaneControlSessionSchema>;
export type ControlPlaneControlResult = z.infer<typeof controlPlaneControlResultSchema>;
export type ControlPlaneWorktreeCaptureInput = z.infer<
  typeof controlPlaneWorktreeCaptureInputSchema
>;
export type ControlPlaneWorktreeSnapshotFrame = z.infer<
  typeof controlPlaneWorktreeSnapshotFrameSchema
>;
export type ControlPlaneWorktreeSummaryFrame = z.infer<
  typeof controlPlaneWorktreeSummaryFrameSchema
>;
export type ControlPlaneWorktreeGitFrame = z.infer<typeof controlPlaneWorktreeGitFrameSchema>;
export type ControlPlaneWorktreeResultFrame = z.infer<typeof controlPlaneWorktreeResultFrameSchema>;
export type ControlPlaneWorktreeDeletionPayload = WorktreeDeletePayload;
export type ControlPlaneWorktreePrepareDeletionFrame = z.infer<
  typeof controlPlaneWorktreePrepareDeletionFrameSchema
>;
export type ControlPlaneWorktreeDeleteFrame = z.infer<typeof controlPlaneWorktreeDeleteFrameSchema>;
export type ControlPlaneWorktreeDeletionRequestFrame =
  | ControlPlaneWorktreePrepareDeletionFrame
  | ControlPlaneWorktreeDeleteFrame;
export type ControlPlaneWorktreeRequestFrame =
  | ControlPlaneWorktreeSnapshotFrame
  | ControlPlaneWorktreeSummaryFrame;
export type ControlPlaneTerminalInput = z.infer<typeof controlPlaneTerminalInputSchema>;
export type ControlPlaneTerminalCreateFrame = z.infer<typeof controlPlaneTerminalCreateFrameSchema>;
export type ControlPlaneTerminalResizeFrame = z.infer<typeof controlPlaneTerminalResizeFrameSchema>;
export type ControlPlaneTerminalCloseFrame = z.infer<typeof controlPlaneTerminalCloseFrameSchema>;
export type ControlPlaneTerminalConnectFrame = z.infer<
  typeof controlPlaneTerminalConnectFrameSchema
>;
export type ControlPlaneTerminalResultFrame = z.infer<typeof controlPlaneTerminalResultFrameSchema>;
export type ControlPlaneTerminalRequestFrame =
  | ControlPlaneTerminalCreateFrame
  | ControlPlaneTerminalResizeFrame
  | ControlPlaneTerminalCloseFrame
  | ControlPlaneTerminalConnectFrame;
export type ControlPlaneNativeOperation = z.infer<typeof controlPlaneNativeOperationSchema>;
export type ControlPlaneKiloRequestInput = z.infer<typeof controlPlaneKiloRequestInputSchema>;
export type ControlPlaneKiloRequestFrame = z.infer<typeof controlPlaneKiloRequestFrameSchema>;
export type ControlPlaneKiloResultFrame = z.infer<typeof controlPlaneKiloResultFrameSchema>;
export type ControlPlanePreviewListFrame = z.infer<typeof controlPlanePreviewListFrameSchema>;
export type ControlPlanePreviewTunnelFrame = z.infer<typeof controlPlanePreviewTunnelFrameSchema>;
export type ControlPlanePreviewResultFrame = z.infer<typeof controlPlanePreviewResultFrameSchema>;
export type ControlPlaneTransferGrantFrame = z.infer<typeof controlPlaneTransferGrantFrameSchema>;
export type ControlPlaneTransferGrantResultFrame = z.infer<
  typeof controlPlaneTransferGrantResultFrameSchema
>;
export type ControlPlaneHistoryPageFrame = z.infer<typeof controlPlaneHistoryPageFrameSchema>;
export type ControlPlaneHistoryRecentFrame = z.infer<typeof controlPlaneHistoryRecentFrameSchema>;
export type ControlPlaneHistoryResultFrame = z.infer<typeof controlPlaneHistoryResultFrameSchema>;
export type ControlPlaneSandboxPrepareFrame = z.infer<typeof controlPlaneSandboxPrepareFrameSchema>;
export type ControlPlaneSandboxChangesFrame = z.infer<typeof controlPlaneSandboxChangesFrameSchema>;
export type ControlPlaneSandboxProcessStartFrame = z.infer<
  typeof controlPlaneSandboxProcessStartFrameSchema
>;
export type ControlPlaneSandboxProcessSignalFrame = z.infer<
  typeof controlPlaneSandboxProcessSignalFrameSchema
>;
export type ControlPlaneSandboxProcessOutputReadFrame = z.infer<
  typeof controlPlaneSandboxProcessOutputReadFrameSchema
>;
export type ControlPlaneSandboxProcessCreditFrame = z.infer<
  typeof controlPlaneSandboxProcessCreditFrameSchema
>;
export type ControlPlaneSandboxProcessOutputFrame = z.infer<
  typeof controlPlaneSandboxProcessOutputFrameSchema
>;
export type ControlPlaneSandboxProcessExitFrame = z.infer<
  typeof controlPlaneSandboxProcessExitFrameSchema
>;
export type ControlPlaneSandboxFileOperationFrame = z.infer<
  typeof controlPlaneSandboxFileOperationFrameSchema
>;
export type ControlPlaneSandboxFileWriteBeginFrame = z.infer<
  typeof controlPlaneSandboxFileWriteBeginFrameSchema
>;
export type ControlPlaneSandboxFileWriteChunkFrame = z.infer<
  typeof controlPlaneSandboxFileWriteChunkFrameSchema
>;
export type ControlPlaneSandboxFileWriteEndFrame = z.infer<
  typeof controlPlaneSandboxFileWriteEndFrameSchema
>;
export type ControlPlaneSandboxFileDataFrame = z.infer<
  typeof controlPlaneSandboxFileDataFrameSchema
>;
export type ControlPlaneSandboxTerminalCreateFrame = z.infer<
  typeof controlPlaneSandboxTerminalCreateFrameSchema
>;
export type ControlPlaneSandboxTerminalConnectFrame = z.infer<
  typeof controlPlaneSandboxTerminalConnectFrameSchema
>;
export type ControlPlaneSandboxTerminalCloseFrame = z.infer<
  typeof controlPlaneSandboxTerminalCloseFrameSchema
>;
export type ControlPlaneSandboxTerminalCloseAllFrame = z.infer<
  typeof controlPlaneSandboxTerminalCloseAllFrameSchema
>;
export type ControlPlaneSandboxResultFrame = z.infer<typeof controlPlaneSandboxResultFrameSchema>;
export type ControlPlaneSandboxRequestFrame =
  | ControlPlaneSandboxTerminalCreateFrame
  | ControlPlaneSandboxTerminalConnectFrame
  | ControlPlaneSandboxTerminalCloseFrame
  | ControlPlaneSandboxTerminalCloseAllFrame
  | ControlPlaneSandboxPrepareFrame
  | ControlPlaneSandboxChangesFrame
  | ControlPlaneSandboxProcessStartFrame
  | ControlPlaneSandboxProcessSignalFrame
  | ControlPlaneSandboxProcessOutputReadFrame
  | ControlPlaneSandboxFileOperationFrame
  | ControlPlaneSandboxFileWriteBeginFrame
  | ControlPlaneSandboxFileWriteEndFrame;
export type ControlPlaneWrapperFrame = z.infer<typeof controlPlaneWrapperFrameSchema>;
