import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { z } from 'zod';
import {
  SANDBOX_IDLE_TIMEOUT_MAX_SECONDS,
  SANDBOX_IDLE_TIMEOUT_MIN_SECONDS,
} from '../shared/sandbox-idle-timeout.js';
import {
  MAX_WORKTREE_CHANGES_FILES,
  worktreeChangesFileSchema,
  worktreeChangesRevisionSchema,
  worktreeChangesScopeSchema,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { SANDBOX_V1_SCOPE_VALUES } from '@kilocode/uts-contracts';
import {
  CloudAgentMessageResultStatusSchema,
  egressModeSchema,
  MAX_GIT_BRANCH_LENGTH,
} from '@kilocode/session-ingest-contracts';
import {
  controlPlaneAnswersSchema,
  SANDBOX_COMMAND_LIMITS,
  SANDBOX_FILE_MODE_MAX,
  SANDBOX_FILE_PATH_MAX_LENGTH,
  isForbiddenWorkspacePathComponent,
  sandboxCommandFields,
} from '../shared/control-plane-protocol.js';
import { sandboxTerminalSizeSchema } from '../shared/sandbox-terminal-protocol.js';
import {
  isolatedReadOnlyRepositorySchema,
  isolatedRepositoryPolicy,
} from '../shared/isolated-repository.js';
import { ISOLATED_REPOSITORY_MODEL } from '../kilo/isolated-repository-gateway.js';
import {
  PUBLIC_SANDBOX_PROVIDERS,
  SANDBOX_SIZES,
  STORED_SANDBOX_PROVIDERS,
} from '../sandbox-v1-catalog.js';

/** The clean public vocabulary of the `/v1` API. No internal provider or harness names leak. */
export const sandboxProviderSchema = z.enum(PUBLIC_SANDBOX_PROVIDERS);
/** A sandbox read can still report a workspace placed on the retired Vercel compute. */
const storedSandboxProviderSchema = z.enum(STORED_SANDBOX_PROVIDERS);
/** Public HTTP directory listing page cap; the internal protocol allows up to 1000. */
const PUBLIC_FILE_LIST_LIMIT_MAX = 200;
export const sandboxSizeSchema = z.enum(SANDBOX_SIZES);
export const sandboxStatusSchema = z.enum([
  'starting',
  'running',
  'stopping',
  'stopped',
  'unreachable',
  'unknown',
  'failed',
  'deleted',
]);

export const repositorySchema = z
  .strictObject({
    platform: z.enum(['github', 'gitlab', 'bitbucket']),
    fullName: z
      .string()
      .min(3)
      .max(500)
      .regex(
        /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/,
        'expected a repository path with at least owner/name'
      )
      .refine(
        value =>
          value
            .split('/')
            .filter(segment => segment !== '')
            .every(segment => !isForbiddenWorkspacePathComponent(segment)),
        'repository path segments must not be . or ..'
      ),
    branch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
  })
  .describe('One repository to clone into the workspace');

export const createSandboxSchema = z
  .strictObject({
    provider: sandboxProviderSchema.optional(),
    size: sandboxSizeSchema.optional(),
    repositoryPolicy: isolatedRepositoryPolicy.optional(),
    /**
     * Without an environment: the one repository the sandbox clones. With an
     * environment: branch overrides for repositories the environment already
     * contains; a named repository the environment lacks is refused.
     */
    repositories: z.array(repositorySchema).max(ENVIRONMENT_LIMITS.MAX_REPOSITORIES).optional(),
    environmentId: z.uuid().optional(),
    profileId: z.uuid().optional(),
    idleTimeoutSeconds: z
      .int()
      .min(SANDBOX_IDLE_TIMEOUT_MIN_SECONDS)
      .max(SANDBOX_IDLE_TIMEOUT_MAX_SECONDS)
      .optional(),
    label: z.string().min(1).max(200).optional(),
  })
  .describe('Create a blank, repository-, environment- or profile-backed sandbox');

export const isolatedReadOnlySandboxSchema = createSandboxSchema.extend({
  provider: z.literal('kilo-managed').optional(),
  repositoryPolicy: isolatedRepositoryPolicy,
  repositories: z.tuple([
    repositorySchema.required({ branch: true }).extend({
      platform: z.literal('github'),
      fullName: isolatedReadOnlyRepositorySchema,
    }),
  ]),
  environmentId: z.never().optional(),
  profileId: z.never().optional(),
});

export const sandboxPreflightSchema = z.strictObject({
  repositoryPolicy: isolatedRepositoryPolicy,
  provider: z.literal('kilo-managed'),
  organizationId: z.string(),
  repository: z.string(),
  model: z.literal(ISOLATED_REPOSITORY_MODEL),
});

export const patchSandboxSchema = z
  .strictObject({
    label: z.string().min(1).max(200).nullable().optional(),
    egressMode: egressModeSchema.optional(),
    egressAllowlist: z.array(z.string().min(1).max(512)).max(100).optional(),
  })
  .describe('Update the sandbox label');

const commandSchema = z.strictObject({
  ...sandboxCommandFields,
  timeoutSeconds: z
    .int()
    .min(1)
    .max(SANDBOX_COMMAND_LIMITS.timeoutMs / 1000)
    .optional(),
});

export const processCreateSchema = commandSchema
  .extend({ detached: z.boolean().optional() })
  .describe('Start one durable process');

export const execSchema = commandSchema.describe(
  'Run a bounded command and return its buffered result'
);

export const signalSchema = z
  .strictObject({ signal: z.enum(['TERM', 'KILL', 'INT']) })
  .describe('Deliver a signal to one process');

export const fileQuerySchema = z
  .strictObject({
    path: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH),
    /** `create` fails when the file exists; `overwrite` replaces it; `append` appends. */
    fileMode: z.enum(['create', 'overwrite', 'append']).optional(),
    mode: z
      .string()
      .regex(/^[0-7]{3,4}$/)
      .refine(
        value => Number.parseInt(value, 8) <= SANDBOX_FILE_MODE_MAX,
        'mode must be at most 0777'
      )
      .optional(),
  })
  .describe('One workspace file path');

export const fileReadQuerySchema = z
  .strictObject({ path: z.string().min(1).max(SANDBOX_FILE_PATH_MAX_LENGTH) })
  .describe('One workspace file path');

export const fileListQuerySchema = z
  .strictObject({
    path: z.string().max(SANDBOX_FILE_PATH_MAX_LENGTH).optional(),
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(PUBLIC_FILE_LIST_LIMIT_MAX).optional(),
  })
  .describe('One directory listing page');

/**
 * One changed file at one captured revision. The path, scope and revision mirror the Durable
 * Object's own query limits, so an input it would reject is a `400` here and never a `500`.
 */
export const changesFileQuerySchema = z
  .strictObject({
    path: worktreeChangesFileSchema.shape.path,
    scope: worktreeChangesScopeSchema.optional(),
    revision: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .describe('One changed file at a captured change revision');

/** The identity of one changed file: what a file read must name to select its exact bytes. */
export const changesFileSchema = z
  .strictObject({
    path: worktreeChangesFileSchema.shape.path,
    scope: worktreeChangesScopeSchema.optional(),
    revision: worktreeChangesRevisionSchema,
  })
  .describe('One changed file and its own captured revision');

export const changesCaptureSchema = z
  .strictObject({
    revision: worktreeChangesRevisionSchema,
    files: z.array(changesFileSchema).max(MAX_WORKTREE_CHANGES_FILES),
    truncated: z.boolean(),
  })
  .describe('The workspace changes at one captured revision');

export const paginationQuerySchema = z
  .strictObject({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .describe('One page of a list');

export const sandboxListQuerySchema = paginationQuerySchema.extend({
  cursor: z.uuid().optional(),
});

/** `GET /v1/chats` returns the newest page; the route does not page, so it takes no cursor. */
export const chatListQuerySchema = paginationQuerySchema
  .omit({ cursor: true })
  .describe('The newest caller-owned chats');

export const processStartSchema = z.strictObject({
  pid: z.uuid(),
  status: z.enum(['starting', 'running']),
  replayed: z.boolean(),
});

export const terminalCreateSchema = z
  .strictObject({
    cols: sandboxTerminalSizeSchema.shape.cols,
    rows: sandboxTerminalSizeSchema.shape.rows,
    cwd: sandboxCommandFields.cwd,
  })
  .describe('Open one interactive login shell on a pseudo-terminal');

export const terminalInfoSchema = z.strictObject({
  terminalId: z.uuid(),
  /** The WebSocket path that attaches a client; it carries the same credential. */
  connectPath: z.string(),
});

export const processOutputQuerySchema = z.strictObject({
  from: z.coerce.number().int().nonnegative().default(0),
});

export const processOutputSchema = z.strictObject({
  chunks: z.array(
    z.strictObject({
      seq: z.number().int().nonnegative(),
      stream: z.enum(['stdout', 'stderr']),
      encoding: z.literal('base64'),
      data: z.string(),
    })
  ),
});

export const auditQuerySchema = z
  .strictObject({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().max(512).optional(),
  })
  .describe('One audit page');

export const previewSchema = z
  .strictObject({
    port: z.int().min(1024).max(65535),
    path: z
      .string()
      .max(1024)
      .regex(/^\/(?!\/)/, 'expected an absolute path')
      .optional(),
    label: z.string().min(1).max(63).optional(),
  })
  .describe('Open a browser preview of one listening port');

/**
 * One user turn, for a new chat or an existing one. `model` is optional here so a missing one is
 * refused as `model_required` rather than a generic schema error.
 */
const userTurnSchema = z.strictObject({
  prompt: z.string().min(1).max(200_000),
  agent: z.string().min(1).max(100).optional(),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().max(50).optional(),
  unattendedMode: z.enum(['pause', 'fail']).optional(),
});

export const createChatSchema = userTurnSchema.describe('Create a chat and queue its first turn');

export const sendMessageSchema = userTurnSchema.describe('Queue one user turn on a chat');

export const replyInteractionSchema = z
  .strictObject({
    answers: controlPlaneAnswersSchema.min(1),
  })
  .describe('Answer one pending question or permission interaction');

export const rejectInteractionSchema = z
  .strictObject({})
  .describe('Reject one pending question or permission interaction');

const nullableTime = z.iso.datetime({ offset: true }).nullable();

/**
 * Why a sandbox failed or cannot run, from the reason its Sandbox DO stored. The stored value can
 * come from a customer-hosted wrapper, so only these codes are published; any other reads as
 * `prepare_failed`.
 */
export const SANDBOX_ERROR_CODES = [
  'quota_exceeded',
  'prepare_timeout',
  'prepare_superseded',
  'sandbox_start_timeout',
  'sandbox_runtime_outdated',
  'provider_admission_failed',
  'credential_expired',
  'workspace_credential_expired',
  'workspace_setup_failed',
  'connection_changed',
  'invalid_prepare_result',
  'repository_access_denied',
  'prepare_failed',
] as const;
export type SandboxErrorCode = (typeof SANDBOX_ERROR_CODES)[number];

/** Failure reasons a new start cannot clear: the caller must change something first. */
export const FINAL_SANDBOX_ERROR_CODES: ReadonlySet<SandboxErrorCode> = new Set([
  'repository_access_denied',
]);

/** The response of an operation accepted for asynchronous processing. */
export const acceptedOperationResponseSchema = z.strictObject({
  operationId: z.uuid(),
  /** Only when the operation has one: the preparation a start began, or the allocation a deferred signal waits for. */
  generation: z.string().optional(),
  status: z.string(),
});

/** The response of stopping a sandbox that was already stopped or confirmed absent. */
export const stopSandboxResponseSchema = z.strictObject({
  operationId: z.uuid(),
  status: z.literal('stopped'),
});

/** A minted preview entry link. */
export const previewResponseSchema = z.strictObject({
  url: z.url(),
  expiresAt: z.iso.datetime(),
});

/** A signal accepted by a durable process. */
export const signalProcessResponseSchema = z.strictObject({
  delivered: z.literal(true),
});

/** A closed interactive terminal. */
export const closeTerminalResponseSchema = z.strictObject({
  closed: z.literal(true),
});

/** The written file path and byte count. */
export const writeFileResponseSchema = z.strictObject({
  path: z.string(),
  bytes: z.int().nonnegative(),
});

/** The response of deleting a chat whose cleanup completed synchronously. */
export const deleteChatResponseSchema = z.strictObject({
  deleted: z.literal(true),
  cleanup: z.literal('complete'),
});

export const sandboxInfoSchema = z
  .strictObject({
    id: z.string().min(1),
    status: sandboxStatusSchema,
    provider: storedSandboxProviderSchema.nullable(),
    size: sandboxSizeSchema.nullable(),
    persistence: z.enum(['durable', 'ephemeral']).nullable(),
    workspaceMode: z.enum(['blank', 'repository', 'environment']).nullable(),
    repositoryPolicy: isolatedRepositoryPolicy.optional(),
    repositories: z.array(
      z.strictObject({ platform: z.string(), fullName: z.string(), branch: z.string().nullable() })
    ),
    label: z.string().nullable(),
    environmentId: z.uuid().nullable(),
    profileId: z.uuid().nullable(),
    idleTimeoutSeconds: z.int().nullable(),
    createdAt: nullableTime,
    updatedAt: nullableTime,
    deletionState: z.enum(['active', 'deleting', 'deleted']),
    errorCode: z.enum(SANDBOX_ERROR_CODES).nullable(),
  })
  .describe('The public sandbox record');

export const sandboxListResponseSchema = z.strictObject({
  items: z.array(sandboxInfoSchema),
  nextCursor: z.uuid().nullable(),
});

export const processInfoSchema = z
  .strictObject({
    pid: z.string().min(1),
    status: z.enum(['starting', 'running', 'exited', 'lost']),
    exitCode: z.int().nullable(),
    signal: z.string().nullable(),
    startedAt: z.int().nullable(),
    endedAt: z.int().nullable(),
  })
  .describe('One durable process');

export const execResultSchema = z
  .strictObject({
    pid: z.string().min(1),
    exitCode: z.int().nullable(),
    signal: z.string().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    outputGaps: z.array(z.strictObject({ fromSeq: z.int(), toSeq: z.int(), reason: z.string() })),
  })
  .describe('The buffered result of one command');

export const chatInfoSchema = z
  .strictObject({
    id: z.string().min(1),
    sandboxId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    status: z.enum(['idle', 'running', 'needs_input', 'failed']),
    createdAt: nullableTime,
  })
  .describe('The public chat record');

export const workspaceChatListResponseSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      id: z.string(),
      kiloSessionId: z.string(),
      status: z.literal('idle'),
    })
  ),
});

export const createChatResponseSchema = z.strictObject({
  chat: chatInfoSchema,
  initialTurn: z.strictObject({ messageId: z.string().nullable() }),
});

/** The response of queueing one user turn on an existing chat. */
export const sendMessageResponseSchema = z.strictObject({
  messageId: z.string().nullable(),
  delivery: z.string(),
});

/** A Factory question that was accepted for settlement; the runtime confirms it later. */
export const factoryQuestionAcceptedSchema = z.strictObject({
  interactionId: z.string(),
  status: z.literal('accepted'),
});

const factoryQuestionSettledSchema = z.strictObject({
  interactionId: z.string(),
  status: z.literal('settled'),
});

/** The response of replying to a pending interaction, including a settled Factory question. */
export const replyInteractionResponseSchema = z.union([
  z.strictObject({ replied: z.literal(true) }),
  factoryQuestionSettledSchema.extend({ replied: z.literal(true) }),
]);

/** The response of rejecting a pending interaction, including a settled Factory question. */
export const rejectInteractionResponseSchema = z.union([
  z.strictObject({ rejected: z.literal(true) }),
  factoryQuestionSettledSchema.extend({ rejected: z.literal(true) }),
]);

export const turnSchema = z
  .strictObject({
    messageId: z.string().min(1),
    status: CloudAgentMessageResultStatusSchema,
    createdAt: z.int(),
    terminalAt: z.int().nullable(),
    failure: z.strictObject({ stage: z.string(), code: z.string() }).nullable(),
    assistant: z.strictObject({ messageId: z.string(), text: z.string().nullable() }).nullable(),
    chatTotalCostMicrodollars: z.int().nullable(),
    pendingInteractionsCount: z.int(),
  })
  .describe('One turn and its chat-level context');

export const interactionSchema = z
  .strictObject({
    id: z.string().min(1),
    kind: z.enum(['question', 'permission']),
    createdAt: z.int().nullable(),
    payload: z.unknown(),
  })
  .describe('One pending interaction');

export const interactionsResponse = z
  .strictObject({ items: z.array(interactionSchema) })
  .describe('The pending interactions of one chat');

export const errorEnvelopeSchema = z
  .strictObject({
    error: z.strictObject({
      kind: z.string(),
      code: z.string(),
      message: z.string(),
      retryable: z.boolean(),
      details: z.record(z.string(), z.unknown()).nullable(),
    }),
  })
  .describe('The uniform error envelope');

export const meSchema = z
  .strictObject({
    userId: z.string(),
    organizationId: z.string().nullable(),
    scope: z.enum(SANDBOX_V1_SCOPE_VALUES),
    sandboxApiEnabled: z.boolean(),
  })
  .describe('The authenticated caller');

export const optionsSchema = z
  .strictObject({
    providers: z.array(
      z.strictObject({
        provider: sandboxProviderSchema,
        persistence: z.enum(['durable', 'ephemeral']),
        sizes: z.array(sandboxSizeSchema),
      })
    ),
    defaultProvider: sandboxProviderSchema.nullable(),
    idleTimeoutSeconds: z.strictObject({ min: z.int(), max: z.int(), default: z.int() }),
  })
  .describe('What this caller may create');

export type SandboxInfo = z.infer<typeof sandboxInfoSchema>;
export type AcceptedOperationResponse = z.infer<typeof acceptedOperationResponseSchema>;
export type StopSandboxResponse = z.infer<typeof stopSandboxResponseSchema>;
export type PreviewResponse = z.infer<typeof previewResponseSchema>;
export type SignalProcessResponse = z.infer<typeof signalProcessResponseSchema>;
export type CloseTerminalResponse = z.infer<typeof closeTerminalResponseSchema>;
export type WriteFileResponse = z.infer<typeof writeFileResponseSchema>;
export type DeleteChatResponse = z.infer<typeof deleteChatResponseSchema>;
export type ProcessInfo = z.infer<typeof processInfoSchema>;
export type ChatInfo = z.infer<typeof chatInfoSchema>;
export type SendMessageResponse = z.infer<typeof sendMessageResponseSchema>;
export type FactoryQuestionAccepted = z.infer<typeof factoryQuestionAcceptedSchema>;
export type ReplyInteractionResponse = z.infer<typeof replyInteractionResponseSchema>;
export type RejectInteractionResponse = z.infer<typeof rejectInteractionResponseSchema>;
