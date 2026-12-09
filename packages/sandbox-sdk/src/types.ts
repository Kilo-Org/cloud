import { z } from 'zod';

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

const provider = z.enum(['aws-ec2', 'vercel', 'kilo-managed']);
const size = z.enum(['small', 'medium', 'large']);
const persistence = z.enum(['durable', 'ephemeral']);
const repository = z.object({
  platform: z.enum(['github', 'gitlab', 'bitbucket']),
  fullName: z.string(),
  branch: z.string().optional(),
});
const sandboxInput = z.object({
  provider: provider.optional(),
  size: size.optional(),
  repositories: z.array(repository).optional(),
  environmentId: z.string().optional(),
  profileId: z.string().optional(),
  idleTimeoutSeconds: z.number().int().optional(),
  label: z.string().optional(),
});
const sandboxUpdate = z.object({ label: z.string().nullable().optional() });
const startInput = z.object({ freshDisk: z.boolean().optional() });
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
  provider,
  size: size.nullable(),
  persistence,
  workspaceMode: z.enum(['blank', 'repository', 'environment']),
  repositories: z.array(
    z.object({ platform: z.string(), fullName: z.string(), branch: z.string().nullable() })
  ),
  label: z.string().nullable(),
  idleTimeoutSeconds: z.number().int().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  deletionState: z.enum(['active', 'deleting', 'deleted']),
});
const lifecycle = z.object({
  operationId: z.string(),
  retryAfterSeconds: z.number().nonnegative(),
  generation: z.string(),
  status: z.string(),
});
const previewInput = z.object({
  port: z.number().int(),
  path: z.string().optional(),
  label: z.string().optional(),
});
const preview = z.object({ url: z.string(), expiresAt: z.string() });
const changes = z.object({
  revision: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.string(),
      additions: z.number().int().nullable(),
      deletions: z.number().int().nullable(),
    })
  ),
  truncated: z.boolean(),
  diff: z.string().optional(),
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
  size: z.number().int().nullable(),
  mtimeMs: z.number().int().nullable(),
});

const command = z.object({
  argv: z.array(z.string()).min(1),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  stdin: z.string().optional(),
  timeoutSeconds: z.number().int().min(1).max(86400).optional(),
});
const processInput = command.extend({ detached: z.boolean().optional() });
const processStart = z.object({
  pid: z.string().min(1),
  status: z.enum(['starting', 'running']),
  replayed: z.boolean().optional(),
  generation: z.string().optional(),
});
const process = z.object({
  pid: z.string().min(1),
  status: z.enum(['starting', 'running', 'exited', 'lost']),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  startedAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
  timedOut: z.boolean().optional(),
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
  timedOut: z.boolean(),
  truncated: z.boolean(),
  outputGaps: z.array(outputGap),
});

const messageOptions = z.object({
  agent: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  unattendedMode: z.enum(['pause', 'fail']).optional(),
});
const message = messageOptions.extend({ prompt: z.string().min(1) });
const chat = z.object({
  id: z.string(),
  sandboxId: z.string(),
  kiloSessionId: z.string(),
  status: z.enum(['idle', 'running', 'needs_input', 'failed']),
  createdAt: z.string().nullable(),
});
const chatListEntry = chat.partial({ sandboxId: true, createdAt: true });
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
  pullRequest: z.object({ url: z.string() }).optional(),
});
const digest = z.object({ text: z.string(), truncated: z.boolean().optional() });
const tool = z.object({
  content: z.string().nullable(),
  truncated: z.boolean(),
  totalBytes: z.number().int().optional(),
  unavailableReason: z.string().optional(),
});
const chatEvent = z.record(z.string(), z.unknown());
const events = z.object({
  items: z.array(chatEvent),
  cursor: z.string(),
  cursorExpired: z.boolean().optional(),
  hasMore: z.boolean(),
  chatStatus: z.enum(['idle', 'running', 'needs_input']),
});
const interactionReply = z.object({ answers: z.array(z.array(z.string())).min(1) });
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
    details: z.record(z.string(), z.unknown()).nullish(),
  }),
});

// The config routes are provisional until their public OpenAPI schemas land.
const environmentInput = z.looseObject({
  name: z.string(),
  repositories: z.array(repository).optional(),
  plainVars: z.record(z.string(), z.string()).optional(),
  commands: z.array(z.string()).optional(),
  startCommands: z.array(z.string()).optional(),
});
const profileInput = z.looseObject({
  name: z.string(),
  description: z.string().nullable().optional(),
});
const environment = z.looseObject({
  id: z.string(),
  name: z.string(),
  configurationRevision: z.number().int().optional(),
});
const profile = z.looseObject({ id: z.string(), name: z.string() });
const build = z.looseObject({ buildId: z.string(), status: z.string().optional() });
const buildRequest = z.object({ expectedRevision: z.number().int().nonnegative() });
const buildLog = z.record(z.string(), z.unknown());
const action = z.record(z.string(), z.unknown());
const page = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable().optional() });

// Response validators are kept here with the input DTOs so the final schema sync stays local.
export const wire = {
  me,
  options,
  sandbox,
  sandboxPage: page(sandbox),
  lifecycle,
  preview,
  changes,
  audit: page(audit),
  fileWrite,
  fileList: z.object({ entries: z.array(fileEntry), nextCursor: z.string().nullable() }),
  processStart,
  process,
  processList: page(process),
  processOutput: z.object({ chunks: z.array(processChunk) }),
  signal: z.union([z.object({ delivered: z.literal(true) }), lifecycle]),
  chat,
  chats: page(chatListEntry),
  chatCreated: z.object({ chat, initialTurn: initialTurn.optional() }),
  sentTurn,
  turn,
  digest,
  tool,
  events,
  interactions: page(interaction),
  action,
  environment,
  environments: page(environment),
  profile,
  profiles: page(profile),
  build,
  currentBuild: build.nullable(),
  buildLogs: page(buildLog),
};
export const input = {
  sandbox: sandboxInput,
  sandboxUpdate,
  start: startInput,
  preview: previewInput,
  command,
  process: processInput,
  processSignal: z.object({ signal: processSignal }),
  message,
  interactionReply,
  environment: environmentInput,
  environmentUpdate: environmentInput.partial(),
  profile: profileInput,
  profileUpdate: profileInput.partial(),
  build: buildRequest,
};

export type Me = z.infer<typeof me>;
export type SandboxOptions = z.infer<typeof options>;
export type SandboxInfo = z.infer<typeof sandbox>;
export type CreateSandboxInput = z.input<typeof sandboxInput>;
export type UpdateSandboxInput = z.input<typeof sandboxUpdate>;
export type StartSandboxInput = z.input<typeof startInput>;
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
export type EnvironmentInput = z.input<typeof environmentInput>;
export type EnvironmentUpdate = Partial<EnvironmentInput>;
export type ProfileInput = z.input<typeof profileInput>;
export type ProfileUpdate = Partial<ProfileInput>;
export type BuildInput = z.input<typeof buildRequest>;
