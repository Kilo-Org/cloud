import { z } from 'zod';
import { configInput } from './config-types.js';

export const sandboxScopes = {
  read: 'cloud-agent-next:sandboxes.v1.read',
  use: 'cloud-agent-next:sandboxes.v1.use',
  config: 'cloud-agent-next:sandboxes.v1.config',
} as const;

export type SandboxV1Scope = (typeof sandboxScopes)[keyof typeof sandboxScopes];

export type ClientOptions = {
  url?: string;
  token: string | ((scope: SandboxV1Scope) => string | Promise<string>);
  /** Preferred scope for a resolver when the server accepts it. */
  scope?: SandboxV1Scope;
  organizationId?: string;
  fetch?: typeof globalThis.fetch;
  /**
   * Opens an authenticated WebSocket for terminals. The default uses the global WebSocket with
   * request headers, which Node 22+, Bun and Deno support and a browser does not.
   */
  webSocket?: (url: string, headers: Record<string, string>) => WebSocketLike;
};

/** The WebSocket surface the SDK uses. */
export type WebSocketLike = {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code: number; reason: string }) => void
  ): void;
};

export type RequestOptions = { signal?: AbortSignal; timeoutMs?: number };
export type WaitOptions = RequestOptions & { pollIntervalMs?: number };
export type WriteOptions = RequestOptions & { idempotencyKey?: string };

export type PageQuery = { limit?: number; cursor?: string };
export type FileListQuery = PageQuery & { path?: string };
export type FileWriteQuery = { fileMode?: 'create' | 'overwrite' | 'append'; mode?: string };
export type EventQuery = PageQuery & { wait?: number };
export type EventsOptions = RequestOptions & PageQuery & { follow?: boolean };
export type DigestQuery = { max?: number };
export type ChatListQuery = Pick<PageQuery, 'limit'>;
export type BuildLogQuery = { cursor?: number; limit?: number };

const requestProvider = z.enum(['aws-ec2', 'kilo-managed']);
/** Responses still name the retired `vercel` provider for sandboxes created before it retired. */
const provider = z.enum([...requestProvider.options, 'vercel']);
const size = z.enum(['small', 'medium', 'large']);
const persistence = z.enum(['durable', 'ephemeral']);
const repositoryPolicy = z.literal('isolated-read-only');
const repository = z.object({
  platform: z.enum(['github', 'gitlab']),
  fullName: z
    .string()
    .min(3)
    .max(500)
    .regex(
      /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/,
      'expected a repository path with at least owner/name'
    )
    .refine(
      value => value.split('/').every(segment => segment !== '.' && segment !== '..'),
      'repository path segments must not be . or ..'
    ),
  branch: z.string().min(1).max(256).optional(),
});
const sandboxInput = z
  .strictObject({
    provider: requestProvider.optional(),
    size: size.optional(),
    repositoryPolicy: repositoryPolicy.optional(),
    /**
     * One repository without an environment. With an environment, up to one
     * entry per repository, each a branch override for a member the environment
     * already contains.
     */
    repositories: z.array(repository).max(100).optional(),
    environmentId: z.uuid().optional(),
    profileId: z.uuid().optional(),
    idleTimeoutSeconds: z.int().min(60).max(1800).optional(),
    label: z.string().min(1).max(200).optional(),
  })
  .refine(value => value.environmentId !== undefined || (value.repositories?.length ?? 0) <= 1, {
    path: ['repositories'],
    message: 'One repository per sandbox without an environment',
  });
const sandboxPreflight = z.object({
  repositoryPolicy,
  provider: z.literal('kilo-managed'),
  organizationId: z.string(),
  repository: z.string(),
  model: z.string(),
});
const sandboxUpdate = z.strictObject({ label: z.string().min(1).max(200).nullable() });
const sandbox = z.object({
  id: z.string(),
  status: z.enum([
    'starting',
    'running',
    'stopping',
    'stopped',
    'unreachable',
    'unknown',
    'failed',
    'deleted',
  ]),
  provider: provider.nullable(),
  size: size.nullable(),
  persistence: persistence.nullable(),
  workspaceMode: z.enum(['blank', 'repository', 'environment']).nullable(),
  repositoryPolicy: repositoryPolicy.optional(),
  repositories: z.array(
    z.object({ platform: z.string(), fullName: z.string(), branch: z.string().nullable() })
  ),
  label: z.string().nullable(),
  environmentId: z.uuid().nullable(),
  profileId: z.uuid().nullable(),
  idleTimeoutSeconds: z.number().int().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  deletionState: z.enum(['active', 'deleting', 'deleted']),
  // Why the sandbox failed. The server may add codes, so any string is accepted.
  errorCode: z.string().nullable(),
});
const lifecycle = z.object({
  operationId: z.uuid(),
  generation: z.string().optional(),
  status: z.string(),
});
const previewInput = z.object({
  port: z.int().min(1024).max(65535),
  path: z
    .string()
    .max(1024)
    .regex(/^\/(?!\/)/)
    .optional(),
  label: z.string().min(1).max(63).optional(),
});
const preview = z.object({ url: z.string(), expiresAt: z.string() });
const changeScope = z.enum(['uncommitted', 'against-base-branch']);
const changes = z.object({
  revision: z.int().positive(),
  files: z.array(
    z.object({
      path: z.string(),
      scope: changeScope.optional(),
      revision: z.int().positive(),
    })
  ),
  truncated: z.boolean(),
});
const audit = z.object({
  at: z.number().int(),
  event: z.string(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});
const fileWrite = z.object({ path: z.string(), bytes: z.number().int().nonnegative() });
const fileEntry = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'directory', 'symlink', 'other']),
  size: z.number().nullable(),
  mtimeMs: z.number().nullable(),
});

const command = z.object({
  argv: z.array(z.string().min(1).max(8192)).min(1).max(256),
  cwd: z.string().min(1).max(1024).optional(),
  env: z.record(z.string().max(256), z.string().max(8192)).optional(),
  stdin: z
    .string()
    .max(64 * 1024)
    .optional(),
  timeoutSeconds: z.number().int().min(1).max(86400).optional(),
});
const processInput = command.extend({ detached: z.boolean().optional() });
const processStart = z.object({
  pid: z.uuid(),
  status: z.enum(['starting', 'running']),
  replayed: z.boolean(),
});
const process = z.object({
  pid: z.string().min(1),
  status: z.enum(['starting', 'running', 'exited', 'lost']),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  startedAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
});
const processSignal = z.enum(['TERM', 'KILL', 'INT']);
const processChunk = z.object({
  seq: z.number().int().nonnegative(),
  stream: z.enum(['stdout', 'stderr']),
  encoding: z.literal('base64'),
  data: z.string(),
});
const outputGap = z.object({
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
  reason: z.string(),
});
const exit = z.object({
  type: z.literal('exit'),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable().optional(),
  timedOut: z.boolean().optional(),
  startFailed: z.boolean().optional(),
  error: z.string().optional(),
});
export const execFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), pid: z.string().min(1) }),
  processChunk.extend({ type: z.literal('output') }),
  outputGap.extend({ type: z.literal('gap') }),
  z.object({ type: z.literal('heartbeat') }),
  exit,
]);
const execResult = z.object({
  pid: z.string(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean().nullable(),
  truncated: z.boolean(),
  outputGaps: z.array(outputGap),
});

const messageOptions = z.object({
  agent: z.string().min(1).max(100).optional(),
  model: z.string().min(1).max(200),
  effort: z.string().max(50).optional(),
  unattendedMode: z.enum(['pause', 'fail']).optional(),
});
const message = messageOptions.extend({ prompt: z.string().min(1).max(200_000) });
const chat = z.object({
  id: z.string(),
  sandboxId: z.string(),
  kiloSessionId: z.string(),
  status: z.enum(['idle', 'running', 'needs_input', 'failed']),
  createdAt: z.string().nullable(),
});
const workspaceChat = chat
  .pick({ id: true, kiloSessionId: true })
  .extend({ status: z.literal('idle') });
const initialTurn = z.object({ messageId: z.string().nullable() });
const sentTurn = initialTurn.extend({ delivery: z.string() });
const turn = z.object({
  messageId: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'interrupted']),
  createdAt: z.number().int(),
  terminalAt: z.number().int().nullable(),
  failure: z.object({ stage: z.string(), code: z.string() }).nullable(),
  assistant: z.object({ messageId: z.string(), text: z.string().nullable() }).nullable(),
  chatTotalCostMicrodollars: z.number().int().nullable(),
  pendingInteractionsCount: z.number().int().nonnegative(),
});
const digest = z.object({ messageId: z.string(), text: z.string(), truncated: z.boolean() });
const tool = z.object({
  content: z.string(),
  truncated: z.boolean(),
  totalBytes: z.int().nonnegative(),
  unavailableReason: z.enum(['running', 'not_stored']).optional(),
});
const chatEvent = z.object({
  entityId: z.string().nullable(),
  type: z.string(),
  timestamp: z.string(),
  data: z.unknown(),
});
const events = z.object({
  items: z.array(chatEvent),
  cursor: z.string(),
  cursorExpired: z.literal(true).optional(),
  hasMore: z.boolean(),
  chatStatus: z.enum(['idle', 'running', 'needs_input']),
});
const interactionReply = z.object({
  answers: z
    .array(z.array(z.string().max(10_000)))
    .min(1)
    .max(50),
});
const interaction = z.object({
  id: z.string(),
  kind: z.enum(['question', 'permission']),
  createdAt: z.number().int().nullable(),
  payload: z.unknown(),
});

const me = z.object({
  userId: z.string(),
  organizationId: z.string().nullable(),
  scope: z.enum([sandboxScopes.read, sandboxScopes.use, sandboxScopes.config]),
  sandboxApiEnabled: z.boolean(),
});
const options = z.object({
  providers: z.array(z.object({ provider, persistence, sizes: z.array(size) })),
  defaultProvider: provider.nullable(),
  idleTimeoutSeconds: z.object({ min: z.number(), max: z.number(), default: z.number() }),
});
export const errorEnvelope = z.object({
  error: z.object({
    kind: z.string(),
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    details: z.record(z.string(), z.unknown()).nullable(),
  }),
});

const action = z.record(z.string(), z.unknown());
const page = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable().optional() });

// Response validators are kept here with the input DTOs so the final schema sync stays local.
export const wire = {
  me,
  options,
  sandbox,
  sandboxPreflight,
  sandboxPage: z.object({ items: z.array(sandbox), nextCursor: z.uuid().nullable() }),
  lifecycle,
  preview,
  changes,
  audit: page(audit),
  fileWrite,
  fileList: z.object({ entries: z.array(fileEntry), nextCursor: z.string().nullable() }),
  processStart,
  process,
  processList: z.object({ items: z.array(process) }),
  processOutput: z.object({ chunks: z.array(processChunk) }),
  signal: z.union([z.object({ delivered: z.literal(true) }), lifecycle]),
  chat,
  chats: z.object({ items: z.array(workspaceChat) }),
  workspaceChats: z.object({ items: z.array(workspaceChat) }),
  chatCreated: z.object({ chat, initialTurn }),
  chatDeleted: z.union([
    z.object({ deleted: z.literal(true), cleanup: z.literal('complete') }),
    lifecycle,
  ]),
  sentTurn,
  turn,
  digest,
  tool,
  events,
  interactions: z.object({ items: z.array(interaction) }),
  action,
};
export const input = {
  sandbox: sandboxInput,
  sandboxUpdate,
  preview: previewInput,
  command,
  process: processInput,
  processSignal: z.object({ signal: processSignal }),
  message,
  interactionReply,
  ...configInput,
};

export type Me = z.infer<typeof me>;
export type SandboxOptions = z.infer<typeof options>;
export type SandboxInfo = z.infer<typeof sandbox>;
export type CreateSandboxInput = z.input<typeof sandboxInput>;
export type SandboxPreflightInput = Omit<
  CreateSandboxInput,
  'repositoryPolicy' | 'provider' | 'repositories' | 'profileId' | 'environmentId'
> & {
  repositoryPolicy: 'isolated-read-only';
  provider?: 'kilo-managed';
  repositories: [{ platform: 'github'; fullName: string; branch: string }];
};
export type UpdateSandboxInput = z.input<typeof sandboxUpdate>;
export type ChangeScope = z.infer<typeof changeScope>;
export type PreviewInput = Omit<z.input<typeof previewInput>, 'port'>;
export type CommandOptions = Omit<z.input<typeof command>, 'argv'>;
export type ExecOptions = CommandOptions &
  WriteOptions &
  WaitOptions & {
    onOutput?: (stream: 'stdout' | 'stderr', text: string) => void | Promise<void>;
  };
export type SpawnOptions = CommandOptions & WriteOptions & { detached?: boolean };
export type ProcessExit = z.infer<typeof exit>;
export type ProcessChunk = z.infer<typeof processChunk>;
export type ProcessInfo = z.infer<typeof process>;
export type ProcessInput = z.input<typeof processInput>;
export type ProcessSignal = z.infer<typeof processSignal>;
export type ExecResult = z.infer<typeof execResult>;
export type OutputGap = z.infer<typeof outputGap>;
export type ChatInfo = z.infer<typeof chat>;
export type ChatEvent = z.infer<typeof chatEvent>;
export type Turn = z.infer<typeof turn>;
export type CreateChatInput = z.input<typeof message>;
export type MessageOptions = z.input<typeof messageOptions>;
export type InteractionReply = z.input<typeof interactionReply>;
export type EnvironmentInput = z.input<typeof configInput.environment>;
export type EnvironmentUpdate = z.input<typeof configInput.environmentUpdate>;
export type ProfileInput = z.input<typeof configInput.profile>;
export type ProfileUpdate = z.input<typeof configInput.profileUpdate>;
export type BuildInput = z.input<typeof configInput.build>;
