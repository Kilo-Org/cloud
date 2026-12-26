import 'server-only';
import {
  SESSION_SYNC_ID_MAX_CHARS,
  sessionStatusValueSchema,
  sessionSyncTenantSchema,
} from '@kilocode/session-ingest-contracts';
import { TRPCError } from '@trpc/server';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import * as z from 'zod';
import { SESSION_SYNC_WORKER_URL } from '@/lib/web-config.server';

/** Request and response bounds mirrored from services/session-sync/src/protocol.ts. */
export const SESSION_SYNC_LIMITS = {
  /** Bytes of one batch request body. */
  batchBytes: 512 * 1024,
  /** Bytes of one registration request body. */
  controlBytes: 4 * 1024,
  /** Changes in one batch. */
  changes: 64,
  /** UTF-8 bytes of one serialized inline value. */
  inlineBytes: 64 * 1024,
  /** Nesting depth of one inline value. */
  jsonDepth: 64,
  /** JSON values plus object keys in one inline value. */
  jsonValueNodes: 8_192,
  /** JSON values plus object keys in the complete batch, including its envelope. */
  jsonBatchNodes: 32_768,
  /** Batch object, changes array, and change object above an inline value. */
  jsonBatchDepth: 67,
  /** Characters of an entity ID or principal ID. */
  idChars: SESSION_SYNC_ID_MAX_CHARS,
  /** Default and maximum entities in one page. */
  pageDefault: 50,
  pageItems: 100,
  /** Characters of an encoded page cursor. */
  cursorChars: 4096,
} as const;

export const SESSION_SYNC_REMOVABLE_KINDS = [
  'message',
  'message-part',
  'inbox',
  'instruction-entry',
  'instruction-state',
  'instruction-blob',
  'asset',
] as const;

export const SESSION_SYNC_ENTITY_KINDS = ['session', ...SESSION_SYNC_REMOVABLE_KINDS] as const;
export const SESSION_SYNC_REMOVE_CAUSES = [
  'revert',
  'cancel',
  'instruction-removed',
  'consumed',
  'part-removed',
] as const;

export type SessionSyncJson =
  | null
  | boolean
  | number
  | string
  | SessionSyncJson[]
  | { [key: string]: SessionSyncJson };

function isBoundedJson(
  value: unknown,
  depth = 0,
  budget: { nodes: number; exceeded?: boolean } = { nodes: 0 }
): value is SessionSyncJson {
  if (++budget.nodes > SESSION_SYNC_LIMITS.jsonValueNodes) {
    budget.exceeded = true;
    return false;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (depth >= SESSION_SYNC_LIMITS.jsonDepth) {
    budget.exceeded = true;
    return false;
  }
  if (Array.isArray(value)) {
    return value.every(item => isBoundedJson(item, depth + 1, budget));
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const record = value as Record<string, unknown>;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (++budget.nodes > SESSION_SYNC_LIMITS.jsonValueNodes) {
      budget.exceeded = true;
      return false;
    }
    if (!isBoundedJson(record[key], depth + 1, budget)) return false;
  }
  return true;
}

/** Lexical preflight before JSON.parse so deep or sprawling batches cannot allocate unbounded. */
export function batchJsonWithinBudget(body: string): boolean {
  let nodes = 0;
  let depth = 0;
  let primitive = false;
  for (let index = 0; index < body.length; index++) {
    const code = body.charCodeAt(index);
    if (code === 0x22) {
      if (++nodes > SESSION_SYNC_LIMITS.jsonBatchNodes) return false;
      for (index++; index < body.length; index++) {
        const next = body.charCodeAt(index);
        if (next === 0x5c) index++;
        else if (next === 0x22) break;
      }
      primitive = false;
    } else if (code === 0x7b || code === 0x5b) {
      const exceeded =
        ++nodes > SESSION_SYNC_LIMITS.jsonBatchNodes ||
        ++depth > SESSION_SYNC_LIMITS.jsonBatchDepth;
      if (exceeded) return false;
      primitive = false;
    } else if (code === 0x7d || code === 0x5d) {
      depth--;
      primitive = false;
    } else if (code === 0x2c || code === 0x3a || code <= 0x20) {
      primitive = false;
    } else if (!primitive) {
      if (++nodes > SESSION_SYNC_LIMITS.jsonBatchNodes) return false;
      primitive = true;
    }
  }
  return true;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export const jsonSchema = z.custom<SessionSyncJson>(value => isBoundedJson(value), {
  message: `Expected JSON with at most ${SESSION_SYNC_LIMITS.jsonDepth} levels and ${SESSION_SYNC_LIMITS.jsonValueNodes} nodes`,
});

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export const sessionIDSchema = z
  .string()
  .min(3)
  .max(SESSION_SYNC_LIMITS.idChars)
  .startsWith('ses')
  .refine(
    value => value.isWellFormed() && !hasControlCharacter(value),
    'Session IDs must be well-formed Unicode without control characters'
  );

const uuidSchema = z.uuid();
const entityIDSchema = z
  .string()
  .min(1)
  .max(SESSION_SYNC_LIMITS.idChars)
  .refine(value => !hasControlCharacter(value), 'Entity IDs cannot contain control characters');
const kindSchema = z.enum(SESSION_SYNC_ENTITY_KINDS);
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const positionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const revisionSchema = positionSchema;

export const blobRefSchema = z.strictObject({
  hash: hashSchema,
  bytes: z
    .number()
    .int()
    .min(0)
    .max(8 * 1024 * 1024),
});

const changeSchema = z
  .union([
    z.strictObject({
      op: z.literal('put'),
      kind: kindSchema,
      id: entityIDSchema,
      value: jsonSchema,
    }),
    z.strictObject({
      op: z.literal('put'),
      kind: kindSchema,
      id: entityIDSchema,
      blob: blobRefSchema,
    }),
    z.strictObject({
      op: z.literal('remove'),
      kind: z.enum(SESSION_SYNC_REMOVABLE_KINDS),
      id: entityIDSchema,
      cause: z.enum(SESSION_SYNC_REMOVE_CAUSES),
    }),
  ])
  .refine(
    change =>
      change.op !== 'remove' ||
      change.cause !== 'part-removed' ||
      change.kind === 'message-part' ||
      change.kind === 'asset',
    { message: '`part-removed` only removes message-part or asset entities' }
  );

export const registerRequestSchema = z.strictObject({
  version: z.literal(1),
  sourceID: uuidSchema,
});

export const sessionStatusSchema = z.strictObject({
  value: sessionStatusValueSchema.min(1).regex(/^[a-z][a-z0-9_-]*$/),
  version: positionSchema,
  updatedAt: z.number().int(),
});

export const statusRequestSchema = z.strictObject({
  version: z.literal(1),
  sourceID: uuidSchema,
  after: positionSchema,
  status: sessionStatusSchema.shape.value,
});

export const batchRequestSchema = z
  .strictObject({
    version: z.literal(1),
    sourceID: uuidSchema,
    batchID: uuidSchema,
    after: positionSchema,
    through: positionSchema,
    changes: z.array(changeSchema).max(SESSION_SYNC_LIMITS.changes),
  })
  .refine(batch => batch.through > batch.after, {
    message: '`through` must be greater than `after`',
    path: ['through'],
  })
  .superRefine((batch, ctx) => {
    let total = 0;
    batch.changes.forEach((change, index) => {
      if (!('value' in change)) return;
      const bytes = utf8Bytes(JSON.stringify(change.value));
      total += bytes;
      if (bytes <= SESSION_SYNC_LIMITS.inlineBytes) return;
      ctx.addIssue({
        code: 'custom',
        message: `Inline value exceeds ${SESSION_SYNC_LIMITS.inlineBytes} bytes; upload a blob instead`,
        path: ['changes', index, 'value'],
      });
    });
    if (total <= SESSION_SYNC_LIMITS.batchBytes) return;
    ctx.addIssue({
      code: 'custom',
      message: `Inline values exceed ${SESSION_SYNC_LIMITS.batchBytes} bytes in one batch`,
      path: ['changes'],
    });
  });

export const pageQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(SESSION_SYNC_LIMITS.cursorChars).optional(),
  limit: z.coerce.number().int().min(1).max(SESSION_SYNC_LIMITS.pageItems).optional(),
  revision: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

const receiptSchema = z.strictObject({
  version: z.literal(1),
  sessionID: sessionIDSchema,
  batchID: uuidSchema,
  after: positionSchema,
  through: positionSchema,
  revision: revisionSchema,
  changes: z.number().int().min(0),
  digest: hashSchema,
  committedAt: z.number().int(),
});

const liveStateSchema = z.strictObject({
  version: z.literal(1),
  sessionID: sessionIDSchema,
  tenant: sessionSyncTenantSchema,
  deleted: z.literal(false),
  creatorID: z.string(),
  sourceID: uuidSchema.nullable(),
  position: positionSchema,
  revision: revisionSchema,
  batches: z.number().int().min(0),
  lastReceipt: receiptSchema.nullable(),
  usage: z.strictObject({
    entities: z.number().int().min(0),
    inlineBytes: z.number().int().min(0),
    blobBytes: z.number().int().min(0),
  }),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  status: sessionStatusSchema.nullable().optional(),
});

const deletedStateSchema = z.strictObject({
  version: z.literal(1),
  sessionID: sessionIDSchema,
  tenant: sessionSyncTenantSchema,
  deleted: z.literal(true),
  deletedAt: z.number().int(),
});

export const sessionStateSchema = z.discriminatedUnion('deleted', [
  liveStateSchema,
  deletedStateSchema,
]);

export const pageSchema = z.strictObject({
  version: z.literal(1),
  sessionID: sessionIDSchema,
  revision: revisionSchema,
  position: positionSchema,
  entities: z.array(
    z.union([
      z.strictObject({
        kind: kindSchema,
        id: entityIDSchema,
        revision: revisionSchema,
        value: jsonSchema,
      }),
      z.strictObject({
        kind: kindSchema,
        id: entityIDSchema,
        revision: revisionSchema,
        blob: blobRefSchema,
      }),
    ])
  ),
  next: z.string().nullable(),
});

export type SessionSyncSessionState = z.infer<typeof sessionStateSchema>;
export type SessionSyncPage = z.infer<typeof pageSchema>;
export type SessionSyncReceipt = z.infer<typeof receiptSchema>;
export type SessionSyncStatus = z.infer<typeof sessionStatusSchema>;
export type SessionSyncRegisterRequest = z.infer<typeof registerRequestSchema>;
export type SessionSyncStatusRequest = z.infer<typeof statusRequestSchema>;
export type SessionSyncPageQuery = z.infer<typeof pageQuerySchema>;

const errorBodySchema = z.strictObject({
  error: z.looseObject({
    code: z.string(),
    message: z.string(),
    retryAt: z.number().optional(),
    details: z.looseObject({ retryAt: z.number().optional() }).optional(),
  }),
});

export const sessionSyncGrantSchema = z.strictObject({
  version: z.literal(1),
  token: z.string().min(1),
  expiresAt: z.iso.datetime(),
  tenant: sessionSyncTenantSchema,
  userID: z.string().min(1),
});

export type SessionSyncGrant = z.infer<typeof sessionSyncGrantSchema>;

const ERROR_CODE_TRPC_CODES: Readonly<Record<string, TRPCError['code']>> = {
  invalid_request: 'BAD_REQUEST',
  blob_hash_mismatch: 'BAD_REQUEST',
  creator_mismatch: 'FORBIDDEN',
  organization_access_denied: 'FORBIDDEN',
  not_found: 'NOT_FOUND',
  session_not_found: 'NOT_FOUND',
  blob_not_found: 'NOT_FOUND',
  source_conflict: 'CONFLICT',
  epoch_conflict: 'CONFLICT',
  producer_fenced: 'CONFLICT',
  session_type_conflict: 'CONFLICT',
  batch_conflict: 'CONFLICT',
  batch_superseded: 'CONFLICT',
  position_conflict: 'CONFLICT',
  blob_missing: 'CONFLICT',
  revision_changed: 'CONFLICT',
  upload_timeout: 'TIMEOUT',
  request_timeout: 'TIMEOUT',
  upload_in_progress: 'CONFLICT',
  session_deleted: 'PRECONDITION_FAILED',
  length_required: 'BAD_REQUEST',
  request_too_large: 'PAYLOAD_TOO_LARGE',
  json_budget_exceeded: 'PAYLOAD_TOO_LARGE',
  storage_budget_exceeded: 'PAYLOAD_TOO_LARGE',
  tenant_budget_exceeded: 'PAYLOAD_TOO_LARGE',
  rate_limited: 'TOO_MANY_REQUESTS',
  tenant_unavailable: 'SERVICE_UNAVAILABLE',
  service_overloaded: 'SERVICE_UNAVAILABLE',
  internal_error: 'INTERNAL_SERVER_ERROR',
};

const STATUS_TRPC_CODES: Readonly<Record<number, TRPCError['code']>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  408: 'TIMEOUT',
  409: 'CONFLICT',
  410: 'PRECONDITION_FAILED',
  411: 'BAD_REQUEST',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'TOO_MANY_REQUESTS',
  500: 'INTERNAL_SERVER_ERROR',
  502: 'SERVICE_UNAVAILABLE',
  503: 'SERVICE_UNAVAILABLE',
  504: 'TIMEOUT',
};

const REQUEST_TIMEOUT_MS = 30_000;
/** Normal pages stay near 2 MiB; allow envelope headroom without unbounded buffering. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 2000;

export type SessionSyncCaller = { authorization: string };

export type SessionSyncClientOptions = {
  workerUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function retryAtIso(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isSafeInteger(value)) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function retryAfterCause(response: Response, retryAt: unknown): RetryAfterError | undefined {
  const header = response.headers.get('retry-after');
  let seconds: number | undefined;
  if (header !== null) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) seconds = parsed;
    }
  }
  const retryAtValue = typeof retryAt === 'number' ? retryAt : undefined;
  const retryAtTime = retryAtIso(retryAtValue);
  if (seconds === undefined && retryAtTime === undefined) return undefined;
  return new RetryAfterError(seconds, retryAtTime);
}

function upstreamError(response: Response, text: string): TRPCError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const body = errorBodySchema.safeParse(parsed);
  const code = body.success ? body.data.error.code : undefined;
  const message = (
    body.success && body.data.error.message.length > 0
      ? body.data.error.message
      : `Session sync request failed (${response.status})`
  ).slice(0, MAX_ERROR_MESSAGE_CHARS);
  const trpcCode =
    (code !== undefined && Object.hasOwn(ERROR_CODE_TRPC_CODES, code)
      ? ERROR_CODE_TRPC_CODES[code]
      : undefined) ??
    STATUS_TRPC_CODES[response.status] ??
    'INTERNAL_SERVER_ERROR';
  const retryableStatus = response.status === 429 || response.status === 503;
  const retryAt = body.success
    ? (body.data.error.retryAt ?? body.data.error.details?.retryAt)
    : undefined;
  const cause = retryableStatus ? retryAfterCause(response, retryAt) : undefined;
  return new TRPCError({
    code: trpcCode,
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function isTimeoutError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

function transportError(error: unknown, signal: AbortSignal): TRPCError {
  if (signal.aborted || isTimeoutError(error)) {
    return new TRPCError({ code: 'TIMEOUT', message: 'Session sync request timed out' });
  }
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Session sync is unavailable',
    cause: error,
  });
}

function authenticateCaller(caller: SessionSyncCaller): string {
  const authorization = caller.authorization.trim();
  if (extractBearerToken(authorization) === null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  return authorization;
}

type BoundedResponseText =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'aborted' | 'failed' };

async function readResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<BoundedResponseText> {
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    if (response.body !== null) await response.body.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (response.body === null) return { ok: true, text: '' };
  const result = await readBoundedBody(response.body, maxBytes, { signal });
  if (!result.ok) {
    if (result.reason === 'too_large') return { ok: false, reason: 'too_large' };
    if (result.reason === 'aborted' || result.reason === 'timeout') {
      return { ok: false, reason: 'aborted' };
    }
    return { ok: false, reason: 'failed' };
  }
  return { ok: true, text: new TextDecoder().decode(result.bytes) };
}

async function requestSessionSync<T>(
  request: {
    method: 'GET' | 'PUT' | 'POST' | 'DELETE';
    path: string;
    caller: SessionSyncCaller;
    body?: string;
  },
  responseSchema: z.ZodType<T>,
  options: SessionSyncClientOptions = {}
): Promise<T> {
  const authorization = authenticateCaller(request.caller);
  const endpoint = parseInternalServiceEndpoint(
    options.workerUrl ?? SESSION_SYNC_WORKER_URL,
    request.path
  );
  if (endpoint === null || endpoint.username !== '' || endpoint.password !== '') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Session sync is not configured',
    });
  }

  const headers: Record<string, string> = { authorization };
  if (request.body !== undefined) headers['content-type'] = 'application/json';

  const signal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(endpoint, {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    throw transportError(error, signal);
  }

  if (!response.ok) {
    const errorText = await readResponseText(response, MAX_ERROR_RESPONSE_BYTES, signal);
    if (!errorText.ok) {
      if (errorText.reason === 'too_large') throw upstreamError(response, '');
      throw transportError(new Error('Session sync error response could not be read'), signal);
    }
    throw upstreamError(response, errorText.text);
  }

  const successText = await readResponseText(response, MAX_RESPONSE_BYTES, signal);
  if (!successText.ok) {
    if (successText.reason === 'too_large') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Session sync returned an invalid response',
      });
    }
    throw transportError(new Error('Session sync response could not be read'), signal);
  }

  let value: unknown;
  try {
    value = JSON.parse(successText.text);
  } catch {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Session sync returned an invalid response',
    });
  }
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Session sync returned an invalid response',
    });
  }
  return parsed.data;
}

function sessionPath(sessionId: string, suffix = ''): string {
  const parsed = sessionIDSchema.safeParse(sessionId);
  if (!parsed.success) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid session ID' });
  }
  return `/v1/sessions/${encodeURIComponent(parsed.data)}${suffix}`;
}

/** Validate the exact batch body the same way the Worker's durable object does. */
export function parseBatchRequestBody(body: string): void {
  if (utf8Bytes(body) > SESSION_SYNC_LIMITS.batchBytes) {
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: `The batch body exceeds ${SESSION_SYNC_LIMITS.batchBytes} bytes`,
    });
  }
  if (!batchJsonWithinBudget(body)) {
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'The batch exceeds the JSON depth or node budget',
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'The batch body is not valid JSON' });
  }
  if (value !== null && typeof value === 'object' && 'changes' in value) {
    const changes = (value as { changes?: unknown }).changes;
    if (Array.isArray(changes)) {
      for (const change of changes) {
        const budget = { nodes: 0, exceeded: false };
        if (
          change !== null &&
          typeof change === 'object' &&
          'value' in change &&
          !isBoundedJson((change as { value: unknown }).value, 0, budget) &&
          budget.exceeded
        ) {
          throw new TRPCError({
            code: 'PAYLOAD_TOO_LARGE',
            message: 'An inline value exceeds the JSON depth or node budget',
          });
        }
      }
    }
  }
  const parsed = batchRequestSchema.safeParse(value);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: z.prettifyError(parsed.error).slice(0, 2000),
    });
  }
}

export async function exchangeSessionSyncGrant(
  credential: string,
  organizationId: string | undefined,
  options?: SessionSyncClientOptions
): Promise<SessionSyncGrant> {
  return requestSessionSync(
    {
      method: 'POST',
      path: '/v1/auth/exchange',
      caller: { authorization: ['Bearer', credential].join(' ') },
      body: JSON.stringify({
        version: 1,
        ...(organizationId === undefined ? {} : { organizationID: organizationId }),
      }),
    },
    sessionSyncGrantSchema,
    options
  );
}

export async function getSessionState(
  sessionId: string,
  caller: SessionSyncCaller,
  options?: SessionSyncClientOptions
): Promise<SessionSyncSessionState> {
  return requestSessionSync(
    { method: 'GET', path: sessionPath(sessionId), caller },
    sessionStateSchema,
    options
  );
}

export async function registerSession(
  sessionId: string,
  request: SessionSyncRegisterRequest,
  caller: SessionSyncCaller,
  options?: SessionSyncClientOptions
): Promise<SessionSyncSessionState> {
  return requestSessionSync(
    { method: 'PUT', path: sessionPath(sessionId), caller, body: JSON.stringify(request) },
    sessionStateSchema,
    options
  );
}

export async function deleteSession(
  sessionId: string,
  caller: SessionSyncCaller,
  options?: SessionSyncClientOptions
): Promise<SessionSyncSessionState> {
  return requestSessionSync(
    { method: 'DELETE', path: sessionPath(sessionId), caller },
    sessionStateSchema,
    options
  );
}

export async function applySessionBatch(
  sessionId: string,
  body: string,
  caller: SessionSyncCaller,
  options?: SessionSyncClientOptions
): Promise<SessionSyncReceipt> {
  parseBatchRequestBody(body);
  return requestSessionSync(
    { method: 'POST', path: sessionPath(sessionId, '/batches'), caller, body },
    receiptSchema,
    options
  );
}

export async function setSessionStatus(
  sessionId: string,
  request: SessionSyncStatusRequest,
  caller: SessionSyncCaller,
  options?: SessionSyncClientOptions
): Promise<SessionSyncStatus> {
  return requestSessionSync(
    {
      method: 'PUT',
      path: sessionPath(sessionId, '/status'),
      caller,
      body: JSON.stringify(request),
    },
    sessionStatusSchema,
    options
  );
}

export async function getSessionEntities(
  sessionId: string,
  query: SessionSyncPageQuery,
  caller: SessionSyncCaller,
  options?: SessionSyncClientOptions
): Promise<SessionSyncPage> {
  const params = new URLSearchParams();
  if (query.cursor !== undefined) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.revision !== undefined) params.set('revision', String(query.revision));
  const suffix = `/entities${params.size === 0 ? '' : `?${params.toString()}`}`;
  return requestSessionSync(
    { method: 'GET', path: sessionPath(sessionId, suffix), caller },
    pageSchema,
    options
  );
}
