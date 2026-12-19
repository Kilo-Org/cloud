import { z } from 'zod';
import {
  buildMessageId,
  MESSAGE_ID_RANDOM_LENGTH,
} from '../../../packages/session-ingest-contracts/src/message-id';
import {
  cloudAgentAuthorityInputSchema,
  cloudAgentAuthorityProcedureKind,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';
import {
  assertInputMatchesSchema,
  callCatalogEndpoint,
  fetchCatalogCall,
  MAX_RESULT_BYTES,
} from './call';
import {
  JsonRpcFailure,
  ProtocolAuthorityFailure,
  UnknownToolFailure,
  type Catalog,
  type ForwardedAuth,
} from './types';
import type { TraceContext } from './trace';

const childOperations = [
  {
    name: 'get_session_messages',
    procedure: 'getSessionMessagesPage',
    description:
      'Read a child transcript. Results are capped at 16 KiB; use a small limit, toolDisplay: "preview", and the returned cursor for older messages.',
  },
  {
    name: 'get_tool_part_detail',
    procedure: 'getSessionToolPartDetail',
    description: 'Read one tool call from the child transcript. Results are capped at 16 KiB.',
  },
  {
    name: 'get_pending_questions',
    procedure: 'getPendingInteractions',
    description: 'List the questions this child is waiting on.',
  },
  {
    name: 'answer_question',
    procedure: 'answerQuestion',
    description:
      'Answer a pending child question. Supply an array of selected answers for each question, in order.',
  },
  {
    name: 'reject_question',
    procedure: 'rejectQuestion',
    description: 'Dismiss a pending child question without answering it.',
  },
  {
    name: 'list_child_artifacts',
    procedure: 'listWorkspaceArtifacts',
    description: 'List files in the child workspace’s artifact store, shared by its chats.',
  },
  {
    name: 'get_child_artifact_url',
    procedure: 'getWorkspaceArtifactDownloadUrl',
    description:
      'Get a five-minute download URL for a child artifact. Download it from your sandbox.',
  },
  {
    name: 'cancel_queued_message',
    procedure: 'cancelQueuedMessage',
    description:
      'Cancel a queued message by its submitted ID. An active or already settled message returns dropped: false.',
  },
  {
    name: 'create_child_chat',
    procedure: 'createWorktreeChat',
    description:
      'Create a manageable child chat in an existing child workspace. It starts no turn; use send_message.',
  },
  {
    name: 'sync_child_branch',
    procedure: 'syncWorktreeBranch',
    description:
      'Sync the child branch with its remote. If worktree_operation_outcome_unknown occurs, check the branch before retrying.',
  },
  {
    name: 'restack_child_branch',
    procedure: 'restackWorktreeBranch',
    description:
      'Rebase and push the child branch onto its server-resolved base. Do not retry worktree_operation_outcome_unknown without checking the branch.',
  },
  {
    name: 'list_branches',
    procedure: 'listRepositoryBranches',
    description: 'List branches of a repository in the current account scope.',
  },
  {
    name: 'create_attachment_upload',
    procedure: 'getAttachmentUploadUrl',
    description:
      'Reserve a file and get a signed URL. PUT the bytes with the same content type and length, then pass the returned attachments to spawn_session or send_message.',
  },
  {
    name: 'release_pending_uploads',
    procedure: 'releasePendingUploads',
    description: 'Release abandoned pending uploads by their returned object keys.',
  },
  {
    name: 'list_environments',
    procedure: 'cloudEnvironments.list',
    description:
      'List environments for one repository. Use a returned ID as requestedEnvironment.id.',
  },
  {
    name: 'spawn_session',
    procedure: 'prepareSession',
    description:
      'Create and start an independent child workspace from exactly one repository source or stack target. Supply a self-contained task with constraints, verification, and Git instructions.',
  },
  {
    name: 'list_child_sessions',
    procedure: 'listChildSessions',
    description:
      'Recover child session, worktree, and initial message IDs. Use nextCursor to read another page.',
  },
  {
    name: 'get_session',
    procedure: 'getSession',
    description: 'Inspect a child session and its current work without waiting.',
  },
  {
    name: 'get_message_result',
    procedure: 'getMessageResult',
    description:
      'Read one message outcome and any retained result. Use the initialMessageId or the submitted follow-up ID.',
  },
  {
    name: 'send_message',
    procedure: 'sendMessage',
    description:
      'Send a follow-up prompt. Generate its ID with generate_message_id before submission.',
  },
  {
    name: 'interrupt_session',
    procedure: 'interruptSession',
    description: 'Stop work in a child session without deleting the session or workspace.',
  },
  {
    name: 'list_folders',
    procedure: 'workspaceFolders.list',
    description:
      'List existing folders in this account scope. This does not list folder membership.',
  },
  {
    name: 'assign_workspace_to_folder',
    procedure: 'workspaceFolders.moveWorktree',
    description:
      'Assign a child workspace and its chats to an existing folder, or use folderId: null to unfile it.',
  },
] as const;

const searchModelsArgs = z
  .object({
    query: z
      .string()
      .max(200)
      .optional()
      .describe(
        'Model name, provider, partial name, or exact ID, e.g. "Claude Opus" or "gpt5". Omit to browse, with preferred models first.'
      ),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .strict();

const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  supportsVision: z.boolean(),
  isPreferred: z.boolean(),
  variants: z.array(z.string()),
  alias_target: z.string().optional(),
});

const generateMessageIdArgs = z.object({}).strict();

export const CHILD_SESSION_TOOL_NAMES = [
  'search_models',
  'generate_message_id',
  'list_repositories',
  ...childOperations.map(tool => tool.name),
];

export const CHILD_SESSION_INSTRUCTIONS =
  'This connection belongs to the workspace and manages only its direct children. Each child can manage its own children. Keep the original operationKey and messageId for retries of the same submission. If a mutation outcome is unknown, check recorded state before retrying. Prefer callbacks over polling. Acceptance is not completion.';

const fieldDescriptions: Record<string, string> = {
  githubRepo: 'GitHub repository in owner/repository form.',
  gitlabProject: 'GitLab project path, including its namespace and any subgroups.',
  operationKey: 'Use a fresh UUID for each new create request.',
  autoCommit:
    'Request automatic commit and push for this message only. To forbid publication, say so in the prompt; false does not restrict Git tools.',
  requestedEnvironment:
    'Include repositories only to select branches for additional repositories in the environment.',
  stackOnWorktreeId: 'Use your own or a direct child’s worktree ID after its branch is pushed.',
  callbackTarget:
    'Use {"url":"workspace:<session-id>"} with the cloud-agent-context ID to notify this chat. If the parent has a worktree, workspace:new-chat sends results to a new chat; set launchingSessionId to route questions here.',
  sessionId: 'The workspace_* child session ID, not kiloSessionId.',
  messageUuid: 'Use one new UUID as the upload group for all files attached to the same prompt.',
  attachmentId: 'Use a different UUID for each file.',
};

type ChildOperation = (typeof childOperations)[number];

const childOperationByName: ReadonlyMap<string, ChildOperation> = new Map(
  childOperations.map(operation => [operation.name, operation])
);

const CHILD_SESSION_TOOL_SCHEMA_CACHE_MAX_ENTRIES = 128;
const CHILD_SESSION_TOOL_SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedChildSessionToolSchema = {
  inputSchema: Record<string, unknown>;
  expiresAt: number;
};

const childSessionToolSchemaCache = new Map<string, CachedChildSessionToolSchema>();

export function clearChildSessionToolSchemaCache(): void {
  childSessionToolSchemaCache.clear();
}

function childOperationPath(authority: CloudAgentAuthority, operation: ChildOperation): string {
  const prefix =
    authority.organizationId === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
  return operation.procedure === 'cloudEnvironments.list' ||
    operation.procedure.startsWith('workspaceFolders.')
    ? operation.procedure
    : `${prefix}.${operation.procedure}`;
}

function buildChildOperationInputSchema(
  authority: CloudAgentAuthority,
  operation: ChildOperation
): Record<string, unknown> {
  const path = childOperationPath(authority, operation);
  const schema = cloudAgentAuthorityInputSchema(authority, path);
  const properties = { ...(schema.properties as Record<string, Record<string, unknown>>) };
  delete properties.organizationId;
  delete properties.autoInitiate;
  delete properties.baseBranch;
  delete properties.upstreamSha;
  if (operation.procedure !== 'prepareSession') delete properties.stackOnWorktreeId;
  if (authority.organizationId === null) delete properties.bitbucketRepo;
  delete properties.verificationOf;
  for (const [key, property] of Object.entries(properties)) {
    properties[key] = {
      ...property,
      description: fieldDescriptions[key] ?? property.description,
    };
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        key => key !== 'organizationId' && key !== 'autoInitiate' && key !== 'verificationOf'
      )
    : [];
  if (operation.procedure === 'prepareSession') required.push('operationKey');
  return { ...schema, properties, required };
}

function childOperationInputSchema(
  authority: CloudAgentAuthority,
  operation: ChildOperation
): Record<string, unknown> {
  const key = `${authority.organizationId === null ? 'personal' : 'org'}\u0000${
    authority.environmentSetup ? 'environment-setup' : 'default'
  }\u0000${operation.name}`;
  const now = Date.now();
  const cached = childSessionToolSchemaCache.get(key);
  if (cached && cached.expiresAt > now) return cached.inputSchema;
  if (cached) childSessionToolSchemaCache.delete(key);
  const inputSchema = buildChildOperationInputSchema(authority, operation);
  if (childSessionToolSchemaCache.size >= CHILD_SESSION_TOOL_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldestKey = childSessionToolSchemaCache.keys().next().value;
    if (oldestKey !== undefined) childSessionToolSchemaCache.delete(oldestKey);
  }
  childSessionToolSchemaCache.set(key, {
    inputSchema,
    expiresAt: now + CHILD_SESSION_TOOL_SCHEMA_CACHE_TTL_MS,
  });
  return inputSchema;
}

function childOperationTool(authority: CloudAgentAuthority, operation: ChildOperation) {
  const path = childOperationPath(authority, operation);
  const readOnly = cloudAgentAuthorityProcedureKind(path) === 'query';
  return {
    name: operation.name,
    description: operation.description,
    inputSchema: childOperationInputSchema(authority, operation),
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: [
        'interruptSession',
        'cancelQueuedMessage',
        'restackWorktreeBranch',
        'syncWorktreeBranch',
      ].includes(operation.procedure),
      idempotentHint: readOnly,
      openWorldHint: true,
    },
  };
}

export function childSessionTools(authority: CloudAgentAuthority) {
  return [
    {
      name: 'list_repositories',
      description: 'List repositories available from a connected provider in this account scope.',
      inputSchema: z.toJSONSchema(repositoryListArgs(authority), { io: 'input' }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    {
      name: 'search_models',
      description:
        'Find model IDs and supported variants. Copy the exact ID into model and pass any variant separately; do not invent IDs or variants.',
      inputSchema: z.toJSONSchema(searchModelsArgs, { io: 'input' }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    {
      name: 'generate_message_id',
      description: 'Generate a message ID for one new follow-up. This does not send work.',
      inputSchema: z.toJSONSchema(generateMessageIdArgs, { io: 'input' }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ...childOperations.map(operation => childOperationTool(authority, operation)),
  ];
}

/** The tools whose procedure needs a live workspace sidebar grant. */
const SIDEBAR_TOOL_NAMES: ReadonlySet<string> = new Set(
  childOperations
    .filter(tool => tool.procedure.startsWith('workspaceFolders.'))
    .map(tool => tool.name)
);

/**
 * The scoped tools a connection advertises. The folder tools need a live
 * sidebar grant: without one the sidebar surface refuses every call, so
 * advertising them only steers the agent into a guaranteed refusal. The list is
 * advisory — `runChildSessionTool` still routes both names, and the server
 * still refuses a call the grant no longer covers.
 */
export function childSessionToolsForList(
  authority: CloudAgentAuthority,
  folderToolsVisible: boolean
) {
  const tools = childSessionTools(authority);
  return folderToolsVisible ? tools : tools.filter(tool => !SIDEBAR_TOOL_NAMES.has(tool.name));
}

/**
 * How long the scoped tool list waits for the live sidebar grant status. A
 * stalled read must not hold the whole MCP request: when the budget passes, the
 * list answers with every other tool and omits only the two folder tools.
 */
export const WORKSPACE_FOLDER_STATUS_TIMEOUT_MS = 2_500;

/** The one stable event a failed grant-status read emits. */
const WORKSPACE_FOLDER_STATUS_EVENT = 'kilo_mcp_workspace_folder_status_unavailable';

const WORKSPACE_FOLDER_STATUS_CACHE_MAX_ENTRIES = 256;
const WORKSPACE_FOLDER_STATUS_CACHE_TTL_MS = 30 * 1000;

type CachedWorkspaceFolderStatus = {
  allowed: boolean;
  expiresAt: number;
};

const workspaceFolderStatusCache = new Map<string, CachedWorkspaceFolderStatus>();

function workspaceFolderStatusCacheKey(options: {
  auth: ForwardedAuth;
  webBaseUrl: string;
}): string | null {
  const authority = options.auth.cloudAgentAuthority;
  if (!authority) return null;
  return JSON.stringify([
    options.webBaseUrl,
    options.auth.kiloUserId,
    options.auth.organizationId ?? null,
    authority.ownerId,
    authority.parentSessionId,
    authority.organizationId,
    authority.authorizationId,
  ]);
}

export function invalidateWorkspaceFolderStatusCache(options: {
  auth: ForwardedAuth;
  webBaseUrl: string;
}): void {
  const key = workspaceFolderStatusCacheKey(options);
  if (key !== null) workspaceFolderStatusCache.delete(key);
}

export function clearWorkspaceFolderStatusCache(): void {
  workspaceFolderStatusCache.clear();
}

function isFolderAuthorizationFailure(error: unknown): boolean {
  if (!(error instanceof JsonRpcFailure)) return false;
  const data = error.data;
  return (
    data?.['httpStatus'] === 401 ||
    data?.['httpStatus'] === 403 ||
    data?.['trpcCode'] === 'UNAUTHORIZED' ||
    data?.['trpcCode'] === 'FORBIDDEN'
  );
}

class WorkspaceFolderStatusTimeout extends Error {
  override name = 'WorkspaceFolderStatusTimeout';
}

/**
 * The class of a failed status read. Only this class is logged; no upstream
 * message, response body, token or credential is.
 */
function workspaceFolderStatusReason(
  error: unknown
): 'timeout' | 'network' | 'http_status' | 'invalid_response' {
  if (error instanceof WorkspaceFolderStatusTimeout) return 'timeout';
  if (error instanceof JsonRpcFailure) {
    if (typeof error.data?.['httpStatus'] === 'number') return 'http_status';
    if (error.data?.['retryable'] === true) return 'network';
  }
  return 'invalid_response';
}

/**
 * Whether this scoped connection may advertise the folder tools, from the live
 * sidebar grant status. The read goes through the same apps/web hop as the
 * folder tools, mints no proof and is bounded: a stalled read hides only the
 * folder tools. Any failure hides them too — the call path keeps the
 * server-side denial, so a hidden tool is only a lost hint, never a lost
 * permission.
 */
export async function workspaceFolderToolsVisible(options: {
  auth: ForwardedAuth;
  catalog: Catalog;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const authority = options.auth.cloudAgentAuthority;
  if (!authority) return false;
  const cacheKey = workspaceFolderStatusCacheKey(options);
  const now = Date.now();
  if (cacheKey !== null) {
    const cached = workspaceFolderStatusCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      workspaceFolderStatusCache.delete(cacheKey);
      workspaceFolderStatusCache.set(cacheKey, cached);
      return cached.allowed;
    }
    if (cached) workspaceFolderStatusCache.delete(cacheKey);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WORKSPACE_FOLDER_STATUS_TIMEOUT_MS);
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(new WorkspaceFolderStatusTimeout('Sidebar grant status read timed out')),
      { once: true }
    );
  });
  try {
    const result = await Promise.race([
      callCatalogEndpoint({
        ...options,
        path: 'workspaceFolders.grantStatus',
        input: { organizationId: authority.organizationId },
        signal: controller.signal,
      }),
      deadline,
    ]);
    const allowed = z.strictObject({ allowed: z.boolean() }).parse(JSON.parse(result.text)).allowed;
    if (cacheKey !== null) {
      const expiresAt = Math.min(
        Date.now() + WORKSPACE_FOLDER_STATUS_CACHE_TTL_MS,
        authority.expiresAt * 1000
      );
      if (expiresAt > Date.now()) {
        if (
          !workspaceFolderStatusCache.has(cacheKey) &&
          workspaceFolderStatusCache.size >= WORKSPACE_FOLDER_STATUS_CACHE_MAX_ENTRIES
        ) {
          const oldestKey = workspaceFolderStatusCache.keys().next().value;
          if (oldestKey !== undefined) workspaceFolderStatusCache.delete(oldestKey);
        }
        workspaceFolderStatusCache.delete(cacheKey);
        workspaceFolderStatusCache.set(cacheKey, { allowed, expiresAt });
      }
    }
    return allowed;
  } catch (error) {
    if (cacheKey !== null) workspaceFolderStatusCache.delete(cacheKey);
    console.warn(
      JSON.stringify({
        event: WORKSPACE_FOLDER_STATUS_EVENT,
        reason: workspaceFolderStatusReason(error),
      })
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const MODEL_CATALOG_CACHE_MAX_ENTRIES = 64;
const MODEL_CATALOG_CACHE_TTL_MS = 60 * 1000;

type ModelCatalogEntry = z.infer<typeof modelSchema>;

type CachedModelCatalog = {
  models: ModelCatalogEntry[];
  expiresAt: number;
};

const modelCatalogCache = new Map<string, CachedModelCatalog>();

function modelCatalogCacheKey(options: { auth: ForwardedAuth; webBaseUrl: string }): string | null {
  const authority = options.auth.cloudAgentAuthority;
  if (!authority) return null;
  return JSON.stringify([
    options.webBaseUrl,
    options.auth.kiloUserId,
    options.auth.organizationId ?? null,
    authority.ownerId,
    authority.organizationId,
    authority.authorizationId,
  ]);
}

export function invalidateModelCatalogCache(options: {
  auth: ForwardedAuth;
  webBaseUrl: string;
}): void {
  const key = modelCatalogCacheKey(options);
  if (key !== null) modelCatalogCache.delete(key);
}

export function clearModelCatalogCache(): void {
  modelCatalogCache.clear();
}

const repositoryListProcedures = {
  github: 'listGitHubRepositories',
  gitlab: 'listGitLabRepositories',
  bitbucket: 'listBitbucketRepositories',
} as const;

function repositoryListArgs(authority: CloudAgentAuthority) {
  return z
    .object({
      platform:
        authority.organizationId === null
          ? z.enum(['github', 'gitlab'])
          : z.enum(['github', 'gitlab', 'bitbucket']),
      forceRefresh: z.boolean().optional(),
    })
    .strict();
}

export async function runChildSessionTool(options: {
  name: string;
  args: Record<string, unknown>;
  auth: ForwardedAuth;
  catalog: Catalog;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  trace?: TraceContext;
}): Promise<{ text: string; truncated: boolean }> {
  const { name, args, auth, catalog } = options;
  const authority = auth.cloudAgentAuthority;
  if (!authority || !CHILD_SESSION_TOOL_NAMES.includes(name)) {
    throw new UnknownToolFailure(
      `Unknown tool "${name}". Available tools: ${CHILD_SESSION_TOOL_NAMES.join(', ')}.`
    );
  }
  if (
    authority.ownerId !== auth.kiloUserId ||
    authority.organizationId !== (auth.organizationId ?? null) ||
    authority.expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    throw new ProtocolAuthorityFailure('Cloud Agent authority does not permit this request');
  }
  if (name === 'generate_message_id') {
    if (!generateMessageIdArgs.safeParse(args).success) {
      throw new JsonRpcFailure(-32602, 'Invalid generate_message_id arguments: pass an empty {}.');
    }
    const messageId = buildMessageId(
      Date.now(),
      crypto.getRandomValues(new Uint8Array(MESSAGE_ID_RANDOM_LENGTH))
    );
    return { text: JSON.stringify({ messageId }), truncated: false };
  }
  if (name === 'list_repositories') {
    const parsed = repositoryListArgs(authority).safeParse(args);
    if (!parsed.success)
      throw new JsonRpcFailure(
        -32602,
        'Choose a repository provider available in this account scope.'
      );
    const prefix =
      authority.organizationId === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
    return callCatalogEndpoint({
      ...options,
      path: `${prefix}.${repositoryListProcedures[parsed.data.platform]}`,
      input: {
        forceRefresh: parsed.data.forceRefresh ?? false,
        ...(authority.organizationId === null ? {} : { organizationId: authority.organizationId }),
      },
    });
  }
  if (name === 'search_models') {
    const parsedArgs = searchModelsArgs.safeParse(args);
    if (!parsedArgs.success)
      throw new JsonRpcFailure(
        -32602,
        'Invalid search_models arguments: use an optional query and a limit from 1 to 20.'
      );
    const row = catalog['models.list'];
    if (!row || row.kind !== 'query' || row.admin || row.debug) {
      throw new JsonRpcFailure(-32000, 'Model discovery is unavailable in the Kilo catalog.');
    }
    const cacheKey = modelCatalogCacheKey(options);
    const now = Date.now();
    let catalogModels: ModelCatalogEntry[] | undefined;
    if (cacheKey !== null) {
      const cached = modelCatalogCache.get(cacheKey);
      if (cached) {
        if (cached.expiresAt > now) {
          modelCatalogCache.delete(cacheKey);
          modelCatalogCache.set(cacheKey, cached);
          catalogModels = cached.models.slice();
        } else {
          modelCatalogCache.delete(cacheKey);
        }
      }
    }
    if (!catalogModels) {
      const data = await fetchCatalogCall({ ...options, row, input: undefined });
      const parsedModels = z.array(modelSchema).safeParse(data);
      if (!parsedModels.success)
        throw new JsonRpcFailure(-32000, 'The Kilo API returned an invalid model catalog.');
      catalogModels = parsedModels.data;
      if (cacheKey !== null) {
        const expiresAt = Math.min(now + MODEL_CATALOG_CACHE_TTL_MS, authority.expiresAt * 1000);
        if (expiresAt > now) {
          if (
            !modelCatalogCache.has(cacheKey) &&
            modelCatalogCache.size >= MODEL_CATALOG_CACHE_MAX_ENTRIES
          ) {
            const oldestKey = modelCatalogCache.keys().next().value;
            if (oldestKey !== undefined) modelCatalogCache.delete(oldestKey);
          }
          modelCatalogCache.delete(cacheKey);
          modelCatalogCache.set(cacheKey, { models: catalogModels, expiresAt });
        }
      }
    }
    const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
    const query = parsedArgs.data.query?.trim().toLowerCase() ?? '';
    const tokens = query.split(/\s+/).map(normalize).filter(Boolean);
    const rank = (model: ModelCatalogEntry) =>
      model.id.toLowerCase() === query
        ? 0
        : model.name.toLowerCase() === query
          ? 1
          : normalize(model.id) === normalize(query)
            ? 2
            : 3;
    const matches = catalogModels
      .filter(model =>
        tokens.every(token => normalize(`${model.id} ${model.name}`).includes(token))
      )
      .sort(
        (a, b) =>
          rank(a) - rank(b) ||
          Number(b.isPreferred) - Number(a.isPreferred) ||
          a.id.localeCompare(b.id)
      );
    const models = matches.slice(0, parsedArgs.data.limit);
    let text = JSON.stringify({ models, hasMore: matches.length > models.length });
    while (new TextEncoder().encode(text).byteLength > MAX_RESULT_BYTES && models.length > 0) {
      models.pop();
      text = JSON.stringify({ models, hasMore: true });
    }
    return { text, truncated: models.length < Math.min(matches.length, parsedArgs.data.limit) };
  }
  const operation = childOperationByName.get(name);
  if (!operation) throw new JsonRpcFailure(-32602, 'Unknown child session tool.');
  const folderOperation = operation.procedure.startsWith('workspaceFolders.');
  const path = childOperationPath(authority, operation);
  const row = catalog[path];
  if (!row)
    throw new JsonRpcFailure(-32000, 'Child session operation is unavailable in the Kilo catalog.');
  const inputSchema = childOperationInputSchema(authority, operation);
  assertInputMatchesSchema({ ...row, inputSchema }, name, args);
  let result: { text: string; truncated: boolean };
  try {
    result = await callCatalogEndpoint({
      ...options,
      path,
      input: {
        ...args,
        ...(operation.procedure === 'getSessionMessagesPage'
          ? { limit: args.limit ?? 5, toolDisplay: args.toolDisplay ?? 'preview' }
          : {}),
        ...(operation.procedure === 'prepareSession' ? { autoInitiate: true } : {}),
        ...(authority.organizationId === null && !folderOperation
          ? {}
          : { organizationId: authority.organizationId }),
      },
    });
  } catch (error) {
    if (folderOperation && isFolderAuthorizationFailure(error)) {
      invalidateWorkspaceFolderStatusCache(options);
    }
    throw error;
  }
  if (operation.procedure !== 'getAttachmentUploadUrl') return result;
  const upload = z
    .object({ signedUrl: z.url(), key: z.string(), expiresAt: z.string() })
    .parse(JSON.parse(result.text));
  const file = upload.key.split('/').at(-1);
  return {
    text: JSON.stringify({ ...upload, attachments: { path: args.messageUuid, files: [file] } }),
    truncated: false,
  };
}
