import { z } from 'zod';
import { FACTORY_WORKFLOW_ROUTES, V1_ROUTES, type V1RouteId } from './scopes.js';
import {
  auditQuerySchema,
  changesFileQuerySchema,
  changesCaptureSchema,
  chatInfoSchema,
  createChatResponseSchema,
  createChatSchema,
  createSandboxSchema,
  errorEnvelopeSchema,
  execResultSchema,
  execSchema,
  chatListQuerySchema,
  fileListQuerySchema,
  fileQuerySchema,
  fileReadQuerySchema,
  interactionsResponse,
  meSchema,
  optionsSchema,
  sandboxPreflightSchema,
  patchSandboxSchema,
  previewSchema,
  processCreateSchema,
  processInfoSchema,
  processOutputQuerySchema,
  processOutputSchema,
  processStartSchema,
  rejectInteractionSchema,
  repositorySchema,
  replyInteractionSchema,
  sandboxInfoSchema,
  sandboxListQuerySchema,
  sandboxListResponseSchema,
  workspaceChatListResponseSchema,
  sendMessageSchema,
  signalSchema,
  turnSchema,
  interactionSchema,
  terminalCreateSchema,
  terminalInfoSchema,
} from './schemas.js';
import {
  chatEventsQuerySchema,
  chatEventsResponseSchema,
  toolRefSchema,
  turnDigestQuerySchema,
  turnDigestSchema,
} from './chat-feed-schemas.js';
import {
  createEnvironmentBodySchema,
  createEnvironmentResponseSchema,
  createProfileBodySchema,
  createProfileResponseSchema,
  environmentBuildLogsQuerySchema,
  environmentListResponseSchema,
  environmentResponseSchema,
  profileListResponseSchema,
  profileResponseSchema,
  requestEnvironmentBuildBodySchema,
  successResponseSchema,
  updateEnvironmentBodySchema,
  updateEnvironmentResponseSchema,
  updateProfileBodySchema,
} from './config-schemas.js';
import {
  environmentBuildAcceptedSchema,
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildStatusSchema,
  environmentBuildSummarySchema,
} from '../shared/environment-build-status.js';

type Success = {
  status: number;
  schema?: z.ZodType;
  binary?: boolean;
  stream?: boolean;
  operationHeaders?: boolean;
  /** The response carries the URL of the created or accepted resource. */
  locationHeader?: boolean;
};

type Operation = {
  summary: string;
  input?: z.ZodType;
  query?: z.ZodObject;
  success?: Success;
  accepted?: true | Success;
  binaryInput?: boolean;
  idempotent?: boolean;
  /** The operation refuses a request that carries no Idempotency-Key. */
  idempotencyRequired?: boolean;
};

const OK_SANDBOX = { status: 200, schema: sandboxInfoSchema };
const CREATED_SANDBOX = { status: 201, schema: sandboxInfoSchema };

const ACCEPTED = {
  status: 202,
  schema: z.strictObject({
    operationId: z.uuid(),
    /** Only when the operation has one: the preparation a start began, or the allocation a deferred signal waits for. */
    generation: z.string().optional(),
    status: z.string(),
  }),
  operationHeaders: true,
};
const FACTORY_QUESTION_ACCEPTED = {
  status: 202,
  schema: z.strictObject({ interactionId: z.string(), status: z.literal('accepted') }),
  operationHeaders: true,
};
const factoryQuestionSettled = z.strictObject({
  interactionId: z.string(),
  status: z.literal('settled'),
});
const BINARY = { status: 200, binary: true };
const LOOSE_OBJECT_SCHEMA = z.object({}).loose();

const OPENAPI_CACHE_TTL_MS = 300_000;

type OpenApiCacheEntry = {
  document: Record<string, unknown>;
  json: string;
  expiresAt: number;
};

let openApiCache: OpenApiCacheEntry | null = null;

/** Drops the cached OpenAPI document so the next access rebuilds it. */
export function invalidateV1OpenApiCache(): void {
  openApiCache = null;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

const OPERATIONS: Readonly<Record<V1RouteId, Operation>> = {
  'GET /v1/openapi.json': {
    summary: 'The OpenAPI 3.1 description of this API',
    success: { status: 200, schema: z.object({}) },
  },
  'GET /v1/me': {
    summary: 'The authenticated caller and its capability',
    success: { status: 200, schema: meSchema },
  },
  'GET /v1/sandboxes/options': {
    summary:
      'The providers and sizes this caller may create. Each provider lists only the sizes that select a distinct allocation',
    success: { status: 200, schema: optionsSchema },
  },
  'POST /v1/sandboxes/preflight': {
    summary:
      'Check isolated read-only repository controls and placement without allocating compute',
    input: createSandboxSchema.extend({
      provider: z.literal('kilo-managed').optional(),
      repositoryPolicy: z.literal('isolated-read-only'),
      repositories: z.tuple([
        repositorySchema.required({ branch: true }).extend({ platform: z.literal('github') }),
      ]),
      environmentId: z.never().optional(),
      profileId: z.never().optional(),
    }),
    success: { status: 200, schema: sandboxPreflightSchema },
  },
  'POST /v1/sandboxes': {
    summary:
      'Create a blank, repository-backed, environment-backed or profile-backed sandbox. environmentId launches the saved environment (its repositories, branches, variables, secrets and network policy); profileId adds the saved profile on top; without either, repositories names one repository or the sandbox is blank. A size the provider does not list in options is refused with 400 unsupported_size',
    input: createSandboxSchema.extend({
      repositories: z
        .array(repositorySchema.extend({ platform: z.enum(['github', 'gitlab']) }))
        .max(100)
        .optional(),
    }),
    success: CREATED_SANDBOX,
    idempotent: true,
  },
  'GET /v1/sandboxes': {
    summary: 'List the caller-owned sandboxes',
    query: sandboxListQuerySchema,
    success: { status: 200, schema: sandboxListResponseSchema },
  },
  'GET /v1/sandboxes/:id': { summary: 'Read one sandbox', success: OK_SANDBOX },
  'PATCH /v1/sandboxes/:id': {
    summary: 'Update the sandbox label',
    input: patchSandboxSchema.pick({ label: true }).required(),
    success: OK_SANDBOX,
  },
  'DELETE /v1/sandboxes/:id': { summary: 'Delete a sandbox asynchronously', success: ACCEPTED },
  'POST /v1/sandboxes/:id/start': { summary: 'Start a stopped sandbox', success: ACCEPTED },
  'POST /v1/sandboxes/:id/stop': {
    summary:
      'Stop a running sandbox. For a workflow grant or isolated repository policy, an Idempotency-Key is required and targets only its original allocation (or confirmed absence). Read the sandbox for current state and use a new key to stop a replacement',
    success: {
      status: 200,
      schema: z.strictObject({ operationId: z.uuid(), status: z.literal('stopped') }),
    },
    accepted: true,
  },
  'GET /v1/sandboxes/:id/changes': {
    summary:
      "List the captured workspace changes: each file's path, scope and own revision, with no bytes or patches. Relist when a file read answers 409 revision_mismatch",
    success: { status: 200, schema: changesCaptureSchema },
  },
  'GET /v1/sandboxes/:id/changes/file': {
    summary:
      'Read one changed workspace file by the exact path, scope and file revision from the capture. A stale revision answers 409 revision_mismatch with the current revision',
    query: changesFileQuerySchema,
    success: BINARY,
  },
  'GET /v1/sandboxes/:id/audit': {
    summary:
      'Read the workspace audit page. The durable audit store is deferred, so this returns an empty page until it ships; an empty page is not evidence of no activity',
    query: auditQuerySchema,
  },
  'POST /v1/sandboxes/:id/previews': {
    summary: 'Mint a 60-second preview entry link',
    input: previewSchema,
    success: { status: 201, schema: z.strictObject({ url: z.url(), expiresAt: z.iso.datetime() }) },
  },
  'POST /v1/sandboxes/:id/processes': {
    summary: 'Start one durable process',
    input: processCreateSchema,
    success: { status: 201, schema: processStartSchema },
    idempotent: true,
  },
  'GET /v1/sandboxes/:id/processes': { summary: 'List the durable processes' },
  'GET /v1/sandboxes/:id/processes/:pid': {
    summary: 'Read one durable process',
    success: { status: 200, schema: processInfoSchema },
  },
  'GET /v1/sandboxes/:id/processes/:pid/output': {
    summary: 'Read process output from a sequence',
    query: processOutputQuerySchema,
    success: { status: 200, schema: processOutputSchema },
  },
  'POST /v1/sandboxes/:id/processes/:pid/signal': {
    summary: 'Signal one durable process',
    input: signalSchema,
    success: { status: 200, schema: z.strictObject({ delivered: z.literal(true) }) },
    accepted: true,
  },
  'POST /v1/sandboxes/:id/exec': {
    summary: 'Run a bounded command (JSON) or stream NDJSON with Accept: application/x-ndjson',
    input: execSchema,
    success: { status: 200, schema: execResultSchema, stream: true },
    idempotent: true,
  },
  'POST /v1/sandboxes/:id/terminals': {
    summary:
      'Open one interactive login shell on a pseudo-terminal as the workload user. The terminal outlives its connection: output written while no client is attached is kept (the newest 64 KiB) and replayed on the next connect. A terminal with no client for 10 minutes, or open for 24 hours, is closed',
    input: terminalCreateSchema,
    success: { status: 201, schema: terminalInfoSchema, locationHeader: true },
    idempotent: true,
  },
  'GET /v1/sandboxes/:id/terminals/:tid/connect': {
    summary:
      'Attach to one terminal over a WebSocket. Binary frames carry terminal bytes both ways. The client sends {"type":"resize","cols":N,"rows":N} text frames; the sandbox sends one {"type":"exit","exitCode":N|null,"signal":S|null} text frame before it closes with 1000. A newer connection replaces this one (close 4000). Close 4001 means the credential expired or was revoked: reconnect with a new one. Close 4004 means the terminal does not exist: do not reconnect. Any other close without an exit frame can reconnect',
    success: { status: 101 },
  },
  'DELETE /v1/sandboxes/:id/terminals/:tid': {
    summary: 'Hang up one terminal; an attached client gets its exit frame',
    success: { status: 200, schema: z.strictObject({ closed: z.literal(true) }) },
  },
  'GET /v1/sandboxes/:id/files': {
    summary: 'Read one workspace file',
    query: fileReadQuerySchema,
    success: BINARY,
  },
  'PUT /v1/sandboxes/:id/files': {
    summary: 'Write one workspace file, creating missing parent directories',
    query: fileQuerySchema,
    binaryInput: true,
    success: {
      status: 200,
      schema: z.strictObject({ path: z.string(), bytes: z.int().nonnegative() }),
    },
  },
  'DELETE /v1/sandboxes/:id/files': {
    summary: 'Delete one workspace path',
    query: fileReadQuerySchema,
    success: { status: 204 },
  },
  'GET /v1/sandboxes/:id/files/list': {
    summary: 'List one workspace directory',
    query: fileListQuerySchema,
    success: {
      status: 200,
      schema: z.strictObject({
        entries: z.array(
          z.strictObject({
            name: z.string(),
            path: z.string(),
            type: z.enum(['file', 'directory', 'symlink', 'other']),
            size: z.number().nullable(),
            mtimeMs: z.number().nullable(),
          })
        ),
        nextCursor: z.string().nullable(),
      }),
    },
  },
  'POST /v1/sandboxes/:id/chats': {
    summary: 'Create a chat and queue its first turn',
    input: createChatSchema,
    success: { status: 201, schema: createChatResponseSchema },
    idempotent: true,
  },
  'GET /v1/sandboxes/:id/chats': {
    summary: "List a sandbox's chats (the status is not live; read one chat for its status)",
    success: { status: 200, schema: workspaceChatListResponseSchema },
  },
  'GET /v1/chats': {
    summary: 'List the caller-owned chats (the status is not live; read one chat for its status)',
    query: chatListQuerySchema,
  },
  'GET /v1/chats/:id': {
    summary: 'Read one chat',
    success: { status: 200, schema: chatInfoSchema },
  },
  'DELETE /v1/chats/:id': {
    summary: 'Delete one chat',
    success: {
      status: 200,
      schema: z.strictObject({ deleted: z.literal(true), cleanup: z.literal('complete') }),
    },
    accepted: true,
    idempotent: true,
  },
  'POST /v1/chats/:id/messages': {
    summary: 'Queue one user turn on the existing chat. Queued delivery is not execution',
    input: sendMessageSchema,
    success: {
      status: 200,
      schema: z.strictObject({ messageId: z.string().nullable(), delivery: z.string() }),
    },
    idempotent: true,
  },
  'GET /v1/chats/:id/turns/:messageId': {
    summary: 'Read one turn with chat cost and pending interactions',
    success: { status: 200, schema: turnSchema },
  },
  'GET /v1/chats/:id/turns/:messageId/digest': {
    summary: 'Read a compact text digest of one turn; tool lines name refs to full outputs',
    query: turnDigestQuerySchema,
    success: { status: 200, schema: turnDigestSchema },
  },
  'GET /v1/chats/:id/events': {
    summary:
      'Long-poll the chat entity changes after a cursor. It never starts or wakes the sandbox.',
    query: chatEventsQuerySchema,
    success: { status: 200, schema: chatEventsResponseSchema },
  },
  'GET /v1/chats/:id/tools/:ref': {
    summary: 'Read the stored output of one tool call by its digest ref',
    success: { status: 200, schema: toolRefSchema },
  },
  'GET /v1/chats/:id/interactions': {
    summary:
      'List pending interactions. Factory workflow tokens see questions on their own chat only',
    success: { status: 200, schema: interactionsResponse },
  },
  'POST /v1/chats/:id/interactions/:iid/reply': {
    summary:
      'Answer a pending interaction. For Factory, the question is settled only after the runtime confirms the answer',
    input: replyInteractionSchema,
    success: {
      status: 200,
      schema: z.union([
        z.strictObject({ replied: z.literal(true) }),
        factoryQuestionSettled.extend({ replied: z.literal(true) }),
      ]),
    },
    accepted: FACTORY_QUESTION_ACCEPTED,
  },
  'POST /v1/chats/:id/interactions/:iid/reject': {
    summary:
      'Reject a pending interaction without stopping the chat. Factory may reject pending questions only',
    input: rejectInteractionSchema,
    success: {
      status: 200,
      schema: z.union([
        z.strictObject({ rejected: z.literal(true) }),
        factoryQuestionSettled.extend({ rejected: z.literal(true) }),
      ]),
    },
    accepted: FACTORY_QUESTION_ACCEPTED,
  },
  'POST /v1/chats/:id/interrupt': { summary: 'Interrupt the executing turn only' },
  'POST /v1/chats/:id/stop': { summary: "Cancel this chat's open messages" },
  'GET /v1/environments': {
    summary: 'List the caller-owned environments across repositories',
    success: { status: 200, schema: environmentListResponseSchema },
  },
  'POST /v1/environments': {
    summary:
      'Create a repository environment with its variables, secrets, setup commands and network secrets',
    input: createEnvironmentBodySchema,
    success: { status: 201, schema: createEnvironmentResponseSchema, locationHeader: true },
    idempotent: true,
    idempotencyRequired: true,
  },
  'GET /v1/environments/:id': {
    summary: 'Read one environment. Secret values and envelopes are never returned',
    success: { status: 200, schema: environmentResponseSchema },
  },
  'PATCH /v1/environments/:id': {
    summary:
      'Update an environment. Supplied plain variables and commands replace the saved ones; secret changes are explicit',
    input: updateEnvironmentBodySchema,
    success: { status: 200, schema: updateEnvironmentResponseSchema },
  },
  'DELETE /v1/environments/:id': {
    summary: 'Delete an environment and its stored configuration',
    success: { status: 200, schema: successResponseSchema },
  },
  'POST /v1/environments/:id/builds': {
    summary:
      'Build the environment snapshot at an expected configuration revision. Requires a ready BYOC connection or paid managed compute, the $1 balance minimum, and an Idempotency-Key. A conflict answers 409 build_in_progress, build_revision_changed or build_cleanup_pending',
    input: requestEnvironmentBuildBodySchema,
    success: { status: 202, schema: environmentBuildAcceptedSchema, locationHeader: true },
    idempotent: true,
    idempotencyRequired: true,
  },
  'GET /v1/environments/:id/builds/current': {
    summary: 'Read the current and latest build, the published snapshot and its staleness',
    success: { status: 200, schema: environmentBuildStatusSchema },
  },
  'GET /v1/environments/:id/builds/:buildId': {
    summary: 'Read one immutable build by its id. A build of another environment is not found',
    success: { status: 200, schema: environmentBuildSummarySchema },
  },
  'GET /v1/environments/:id/builds/:buildId/logs': {
    summary: 'Read a build log page. Requires environment management access',
    query: environmentBuildLogsQuerySchema,
    success: { status: 200, schema: environmentBuildLogsSchema },
  },
  'POST /v1/environments/:id/builds/:buildId/cancel': {
    summary: 'Cancel an active build. Requires environment management access',
    success: { status: 200, schema: environmentBuildCancelResultSchema },
  },
  'GET /v1/profiles': {
    summary: 'List the caller-owned agent profiles',
    success: { status: 200, schema: profileListResponseSchema },
  },
  'POST /v1/profiles': {
    summary: 'Create a profile with its variables and setup commands in one transaction',
    input: createProfileBodySchema,
    success: { status: 201, schema: createProfileResponseSchema, locationHeader: true },
    idempotent: true,
    idempotencyRequired: true,
  },
  'GET /v1/profiles/:id': {
    summary: 'Read one profile. Secret values are masked',
    success: { status: 200, schema: profileResponseSchema },
  },
  'PATCH /v1/profiles/:id': {
    summary: 'Update profile metadata',
    input: updateProfileBodySchema,
    success: { status: 200, schema: successResponseSchema },
  },
  'DELETE /v1/profiles/:id': {
    summary: 'Delete a profile that no webhook trigger uses',
    success: { status: 200, schema: successResponseSchema },
  },
};

/** The JSON Schema of one Zod schema, with every unrepresentable part kept permissive. */
function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    override: context => {
      if (context.zodSchema === z.unknown()) return { description: 'Any JSON value' };
      return undefined;
    },
  });
}

const binaryContent = { schema: { type: 'string', format: 'binary' } };

function successResponse(
  success: Success,
  schemaOf: (schema: z.ZodType) => Record<string, unknown>
) {
  const content: Record<string, unknown> = {};
  if (success.schema !== undefined)
    content['application/json'] = { schema: schemaOf(success.schema) };
  if (success.binary) content['application/octet-stream'] = binaryContent;
  if (success.stream) {
    content['application/x-ndjson'] = {
      schema: {
        type: 'string',
        description:
          'One JSON frame per line. Frames describe start, output, gap, heartbeat, or exit. The exit frame may report an error.',
      },
    };
  }
  return {
    description: success.status === 202 ? 'Accepted for processing' : 'Success',
    ...(Object.keys(content).length === 0 ? {} : { content }),
    ...(success.operationHeaders || success.locationHeader
      ? {
          headers: {
            ...(success.locationHeader || success.operationHeaders
              ? { Location: { schema: { type: 'string' } } }
              : {}),
            ...(success.operationHeaders ? { 'Retry-After': { schema: { type: 'integer' } } } : {}),
          },
        }
      : {}),
  };
}

/**
 * The OpenAPI 3.1 document uses the registered routes and derives request schemas
 * from the supported inputs in the handlers' validation schemas.
 */
export function v1OpenApiDocument(): Record<string, unknown> {
  return openApiEntry().document;
}

/** The cached serialized OpenAPI document, ready to serve without re-serializing. */
export function v1OpenApiJson(): string {
  return openApiEntry().json;
}

function openApiEntry(): OpenApiCacheEntry {
  const now = Date.now();
  if (openApiCache !== null && now < openApiCache.expiresAt) return openApiCache;
  const document = deepFreeze(buildV1OpenApiDocument());
  openApiCache = {
    document,
    json: JSON.stringify(document),
    expiresAt: now + OPENAPI_CACHE_TTL_MS,
  };
  return openApiCache;
}

function buildV1OpenApiDocument(): Record<string, unknown> {
  const schemas = new Map<z.ZodType, Record<string, unknown>>();
  const schemaOf = (schema: z.ZodType): Record<string, unknown> => {
    let converted = schemas.get(schema);
    if (converted === undefined) {
      converted = jsonSchema(schema);
      schemas.set(schema, converted);
    }
    return converted;
  };
  const paths: Record<string, Record<string, unknown>> = {};
  const interactiveSecurity = [{ utsAccessToken: [] }, { utsPersonalAccessToken: [] }];
  for (const route of V1_ROUTES) {
    const operation = OPERATIONS[route.id];
    const factory = FACTORY_WORKFLOW_ROUTES.has(route.id);
    const factoryMutation =
      factory && route.method !== 'GET' && route.id !== 'POST /v1/sandboxes/preflight';
    const path = route.path.replace(/:([^/]+)/g, '{$1}');
    const parameters: Array<Record<string, unknown>> = [];
    for (const segment of route.path.split('/')) {
      if (!segment.startsWith(':')) continue;
      parameters.push({
        name: segment.slice(1),
        in: 'path',
        required: true,
        schema: { type: 'string' },
      });
    }
    const document: Record<string, unknown> = {
      operationId: route.id.replace(/[^A-Za-z0-9]+/g, '_'),
      summary: operation.summary,
      responses: {
        [String(operation.success?.status ?? 200)]: successResponse(
          operation.success ?? {
            status: 200,
            schema: LOOSE_OBJECT_SCHEMA,
          },
          schemaOf
        ),
        ...(operation.accepted
          ? {
              202: successResponse(
                operation.accepted === true ? ACCEPTED : operation.accepted,
                schemaOf
              ),
            }
          : {}),
        default: {
          description: 'Failure',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
    };
    if (operation.input !== undefined) {
      document.requestBody = {
        required: true,
        content: { 'application/json': { schema: schemaOf(operation.input) } },
      };
    }
    if (operation.binaryInput) {
      document.requestBody = {
        required: false,
        content: { 'application/octet-stream': binaryContent },
      };
    }
    if (route.id === 'GET /v1/openapi.json') document.security = [];
    else {
      if (factory) document.security = [...interactiveSecurity, { utsFactoryWorkflowToken: [] }];
      parameters.push({
        name: 'X-Kilocode-OrganizationId',
        in: 'header',
        required: false,
        description: factory
          ? 'Selects the organization for an organization-scoped request. Required for Factory workflow tokens.'
          : 'Selects the organization for an organization-scoped request.',
        schema: { type: 'string', format: 'uuid' },
      });
    }
    if (operation.query !== undefined) {
      const query = schemaOf(operation.query) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      for (const [name, schema] of Object.entries(query.properties ?? {})) {
        parameters.push({
          name,
          in: 'query',
          required: query.required?.includes(name) ?? false,
          schema,
        });
      }
    }
    if (operation.idempotent === true || factoryMutation) {
      parameters.push({
        name: 'Idempotency-Key',
        in: 'header',
        required: operation.idempotencyRequired === true,
        description: factoryMutation
          ? 'Required for Factory workflow tokens. Use a stable key of 1 to 255 printable ASCII characters and retry with the same method, target, and body.' +
            (operation.idempotent ? ' Standard interactive requests replay for 24 hours.' : '')
          : route.id === 'DELETE /v1/chats/:id'
            ? 'Recommended for resumable chat deletion. Replays one answer for 24 hours. Use 1 to 255 printable ASCII characters.'
            : 'Replays one answer for 24 hours; 1 to 255 printable ASCII characters.',
        schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[ -~]+$' },
      });
    }
    if (parameters.length > 0) document.parameters = parameters;
    paths[path] = { ...(paths[path] ?? {}), [route.method.toLowerCase()]: document };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Kilo Sandbox API',
      version: '1.0.0',
      description:
        'Blank, repository-backed, environment-backed and profile-backed sandboxes, durable processes, workspace files, previews, changes and chats.',
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        utsAccessToken: {
          type: 'http',
          scheme: 'bearer',
          description: 'A UTS access token for a sandboxes.v1.* scope.',
        },
        utsPersonalAccessToken: {
          type: 'http',
          scheme: 'bearer',
          description: 'A UTS personal access token for one sandboxes.v1.* scope.',
        },
        utsFactoryWorkflowToken: {
          type: 'http',
          scheme: 'bearer',
          description: 'A development-only UTS Factory workflow token for sandboxes.v1.use.',
        },
      },
      schemas: {
        Sandbox: schemaOf(sandboxInfoSchema),
        Process: schemaOf(processInfoSchema),
        ExecResult: schemaOf(execResultSchema),
        Chat: schemaOf(chatInfoSchema),
        Turn: schemaOf(turnSchema),
        Interaction: schemaOf(interactionSchema),
        Error: schemaOf(errorEnvelopeSchema),
      },
    },
    security: interactiveSecurity,
    paths,
  };
}
