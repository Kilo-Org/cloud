import 'server-only';

import { createHash } from 'node:crypto';
import {
  SESSION_SYNC_ID_MAX_CHARS,
  sessionStatusValueSchema,
  sessionSyncTenantSchema,
} from '@kilocode/session-ingest-contracts';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import {
  createSessionTranscriptClaims,
  normalizeSessionTranscriptEnvironment,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  signSessionTranscriptToken,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { isServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { z } from 'zod';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  fetchWithinBudget,
  readJsonWithinBudget,
  untilAborted,
  withinBudget,
} from '@/lib/bounded-service-fetch';
import { SESSION_SYNC_WORKER_URL } from '@/lib/web-config.server';

/**
 * The request and response contracts shared with `services/session-sync/src/protocol.ts`.
 *
 * The Worker keeps these schemas beside its Durable Object handlers; the Web app validates the
 * same JSON surface at its thin tRPC boundary so invalid requests never reach the Worker and
 * malformed upstream answers fail closed.
 */
export const LIMITS = {
  batchBytes: 512 * 1024,
  changes: 64,
  inlineBytes: 64 * 1024,
  jsonDepth: 64,
  jsonValueNodes: 8_192,
  jsonBatchNodes: 32_768,
  jsonBatchDepth: 67,
  blobBytes: 8 * 1024 * 1024,
  idChars: SESSION_SYNC_ID_MAX_CHARS,
  pageItems: 100,
  cursorChars: 4096,
} as const;

const REMOVABLE_KINDS = [
  'message',
  'message-part',
  'inbox',
  'instruction-entry',
  'instruction-state',
  'instruction-blob',
  'asset',
] as const;

const ENTITY_KINDS = ['session', ...REMOVABLE_KINDS] as const;

const REMOVE_CAUSES = [
  'revert',
  'cancel',
  'instruction-removed',
  'consumed',
  'part-removed',
] as const;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isBoundedJson(
  value: unknown,
  depth = 0,
  budget: { nodes: number; exceeded?: boolean } = { nodes: 0 }
): value is Json {
  if (++budget.nodes > LIMITS.jsonValueNodes) {
    budget.exceeded = true;
    return false;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (depth >= LIMITS.jsonDepth) {
    budget.exceeded = true;
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isBoundedJson(item, depth + 1, budget)) return false;
    }
    return true;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const record = value as Record<string, unknown>;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (++budget.nodes > LIMITS.jsonValueNodes) {
      budget.exceeded = true;
      return false;
    }
    if (!isBoundedJson(record[key], depth + 1, budget)) return false;
  }
  return true;
}

/**
 * Lexical preflight before JSON.parse, matching the Worker's whole-batch node and depth budget.
 */
export function batchJsonWithinBudget(body: string): boolean {
  let nodes = 0;
  let depth = 0;
  let primitive = false;
  for (let index = 0; index < body.length; index++) {
    const code = body.charCodeAt(index);
    if (code === 0x22) {
      if (++nodes > LIMITS.jsonBatchNodes) return false;
      for (index++; index < body.length; index++) {
        const next = body.charCodeAt(index);
        if (next === 0x5c) index++;
        else if (next === 0x22) break;
      }
      primitive = false;
    } else if (code === 0x7b || code === 0x5b) {
      if (++nodes > LIMITS.jsonBatchNodes || ++depth > LIMITS.jsonBatchDepth) return false;
      primitive = false;
    } else if (code === 0x7d || code === 0x5d) {
      depth--;
      primitive = false;
    } else if (code === 0x2c || code === 0x3a || code <= 0x20) {
      primitive = false;
    } else if (!primitive) {
      if (++nodes > LIMITS.jsonBatchNodes) return false;
      primitive = true;
    }
  }
  return true;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

const jsonSchema = z.custom<Json>(value => isBoundedJson(value), {
  message: `Expected JSON with at most ${LIMITS.jsonDepth} levels and ${LIMITS.jsonValueNodes} nodes`,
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
  .max(LIMITS.idChars)
  .startsWith('ses')
  .refine(
    value => !hasControlCharacter(value) && value.isWellFormed(),
    'Session IDs cannot contain control characters or unpaired surrogates'
  );

const uuidSchema = z.uuid();

const entityIDSchema = z
  .string()
  .min(1)
  .max(LIMITS.idChars)
  .refine(value => !hasControlCharacter(value), 'Entity IDs cannot contain control characters');

const kindSchema = z.enum(ENTITY_KINDS);
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const positionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const revisionSchema = positionSchema;

const blobRefSchema = z.strictObject({
  hash: hashSchema,
  bytes: z.number().int().min(0).max(LIMITS.blobBytes),
});

const statusValueSchema = sessionStatusValueSchema.min(1).regex(/^[a-z][a-z0-9_-]*$/);

export const sessionStatusSchema = z.strictObject({
  value: statusValueSchema,
  version: positionSchema,
  updatedAt: z.number().int(),
});

export const registerRequestSchema = z.strictObject({
  version: z.literal(1),
  sourceID: uuidSchema,
});

export const statusRequestSchema = z.strictObject({
  version: z.literal(1),
  sourceID: uuidSchema,
  after: positionSchema,
  status: statusValueSchema,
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
      kind: z.enum(REMOVABLE_KINDS),
      id: entityIDSchema,
      cause: z.enum(REMOVE_CAUSES),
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

export const batchRequestSchema = z
  .strictObject({
    version: z.literal(1),
    sourceID: uuidSchema,
    batchID: uuidSchema,
    after: positionSchema,
    through: positionSchema,
    changes: z.array(changeSchema).max(LIMITS.changes),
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
      if (bytes <= LIMITS.inlineBytes) return;
      ctx.addIssue({
        code: 'custom',
        message: `Inline value exceeds ${LIMITS.inlineBytes} bytes; upload a blob instead`,
        path: ['changes', index, 'value'],
      });
    });
    if (total <= LIMITS.batchBytes) return;
    ctx.addIssue({
      code: 'custom',
      message: `Inline values exceed ${LIMITS.batchBytes} bytes in one batch`,
      path: ['changes'],
    });
  });

export type BatchRequest = z.infer<typeof batchRequestSchema>;

export const cursorSchema = z.strictObject({ kind: kindSchema, id: entityIDSchema });
export type Cursor = z.infer<typeof cursorSchema>;

const cursorTupleSchema = z.tuple([kindSchema, entityIDSchema]);

/** Encodes the last returned entity key as an opaque page cursor. */
export function encodeCursor(cursor: Cursor): string {
  return bytesToBase64url(new TextEncoder().encode(JSON.stringify([cursor.kind, cursor.id])));
}

export function decodeCursor(encoded: string): Cursor | undefined {
  try {
    const decoded: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(base64urlToBytes(encoded))
    );
    const parsed = cursorTupleSchema.safeParse(decoded);
    return parsed.success ? { kind: parsed.data[0], id: parsed.data[1] } : undefined;
  } catch {
    return undefined;
  }
}

export const pageQueryShape = {
  cursor: z.string().min(1).max(LIMITS.cursorChars).optional(),
  limit: z.number().int().min(1).max(LIMITS.pageItems).optional(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  maxRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
} as const;

export function pageCursorIssue(cursor: string | undefined): string | undefined {
  return cursor !== undefined && decodeCursor(cursor) === undefined
    ? 'Invalid page cursor'
    : undefined;
}

export const pageQuerySchema = z.strictObject(pageQueryShape).superRefine((query, ctx) => {
  const issue = pageCursorIssue(query.cursor);
  if (issue !== undefined) ctx.addIssue({ code: 'custom', message: issue, path: ['cursor'] });
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

export const receiptSchema = z.strictObject({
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
export type SessionState = z.infer<typeof sessionStateSchema>;

const entitySchema = z.union([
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
]);

export const pageSchema = z.strictObject({
  version: z.literal(1),
  sessionID: sessionIDSchema,
  revision: revisionSchema,
  position: positionSchema,
  entities: z.array(entitySchema),
  next: z.string().nullable(),
});
export type Page = z.infer<typeof pageSchema>;

export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const exchangeResponseSchema = z.strictObject({
  version: z.literal(1),
  token: z.string().min(1),
  expiresAt: z.iso.datetime(),
  tenant: sessionSyncTenantSchema,
  userID: z.string().min(1),
});

const errorBodySchema = z.strictObject({
  error: z.looseObject({ code: z.string(), message: z.string() }),
});

export type SessionSyncErrorKind =
  | 'unconfigured'
  | 'transport'
  | 'bad_gateway'
  | 'upstream'
  | 'invalid_input';

export class SessionSyncError extends Error {
  readonly kind: SessionSyncErrorKind;
  readonly status?: number;
  readonly upstreamCode?: string;
  readonly detail?: unknown;

  constructor(
    kind: SessionSyncErrorKind,
    message: string,
    options: { status?: number; upstreamCode?: string; detail?: unknown } = {}
  ) {
    super(message);
    this.name = 'SessionSyncError';
    this.kind = kind;
    this.status = options.status;
    this.upstreamCode = options.upstreamCode;
    this.detail = options.detail;
  }
}

export type SessionSyncCaller = {
  user: {
    id: string;
    api_token_pepper: string | null;
  };
  /** Canonical lowercase organization UUID when the call is organization-scoped. */
  organizationId?: string;
};

export type SessionSyncOperationOptions = {
  signal?: AbortSignal;
  budgetMs?: number;
};

type Budget = {
  readonly total: number;
  remaining: () => number;
};

function createBudget(budgetMs = CONTROL_PLANE_UPSTREAM_BUDGET_MS): Budget {
  const startedAt = Date.now();
  return {
    total: budgetMs,
    remaining: () => Math.max(0, budgetMs - (Date.now() - startedAt)),
  };
}

function sessionSyncBaseUrl(): string {
  if (!SESSION_SYNC_WORKER_URL) {
    throw new SessionSyncError('unconfigured', 'Session sync is not configured');
  }
  return SESSION_SYNC_WORKER_URL;
}

function sessionPath(sessionID: string, suffix = ''): string {
  return `/v1/sessions/${encodeURIComponent(sessionID)}${suffix}`;
}

function deploymentEnvironment(): string | undefined {
  return process.env.VERCEL_TARGET_ENV ?? process.env.NODE_ENV;
}

async function fetchBounded(
  url: string,
  init: RequestInit,
  budget: Budget,
  signal: AbortSignal | undefined
): Promise<Response> {
  const remaining = budget.remaining();
  if (remaining <= 0) {
    throw new SessionSyncError('transport', 'Session sync request timed out');
  }
  try {
    return await fetchWithinBudget(
      url,
      {
        ...init,
        ...(signal === undefined ? {} : { signal }),
        redirect: 'error',
        cache: 'no-store',
      },
      { budgetMs: remaining }
    );
  } catch (error) {
    if (isServiceFetchTimeoutError(error)) {
      throw new SessionSyncError('transport', 'Session sync request timed out', {
        detail: error,
      });
    }
    throw new SessionSyncError('transport', 'Session sync is unavailable', { detail: error });
  }
}

async function upstreamFailure(
  response: Response,
  budget: Budget,
  signal: AbortSignal | undefined
): Promise<SessionSyncError> {
  let raw: unknown;
  try {
    raw = await readJsonWithinBudget(response, budget.remaining(), budget.total, signal);
  } catch {
    raw = null;
  }
  const parsed = errorBodySchema.safeParse(raw);
  if (parsed.success) {
    const message = parsed.data.error.message;
    return new SessionSyncError(
      'upstream',
      message.length > 0 ? message : `Session sync returned ${response.status}`,
      { status: response.status, upstreamCode: parsed.data.error.code }
    );
  }
  return new SessionSyncError('upstream', `Session sync returned ${response.status}`, {
    status: response.status,
  });
}

async function readResponseJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  label: string,
  budget: Budget,
  signal: AbortSignal | undefined
): Promise<T> {
  let raw: unknown;
  try {
    raw = await readJsonWithinBudget(response, budget.remaining(), budget.total, signal);
  } catch (error) {
    if (isServiceFetchTimeoutError(error)) {
      throw new SessionSyncError('transport', 'Session sync request timed out', {
        detail: error,
      });
    }
    if (error instanceof SyntaxError) {
      throw new SessionSyncError('bad_gateway', `Invalid ${label} response from Session Sync`, {
        detail: error,
      });
    }
    throw new SessionSyncError('transport', 'Session sync is unavailable', { detail: error });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new SessionSyncError('bad_gateway', `Invalid ${label} response from Session Sync`, {
      detail: parsed.error,
    });
  }
  return parsed.data;
}

async function readSecret(budget: Budget): Promise<string> {
  try {
    return await withinBudget(readNextAuthSecret(), budget.remaining(), 'credential');
  } catch (error) {
    if (isServiceFetchTimeoutError(error)) {
      throw new SessionSyncError('transport', 'Session sync authorization timed out', {
        detail: error,
      });
    }
    throw new SessionSyncError('transport', 'Session sync authorization is unavailable', {
      detail: error,
    });
  }
}

async function transcriptAuthorization(
  caller: SessionSyncCaller,
  sessionID: string,
  budget: Budget
): Promise<string> {
  const secret = await readSecret(budget);
  const now = Math.floor(Date.now() / 1000);
  const claims = createSessionTranscriptClaims({
    userId: caller.user.id,
    sessionId: sessionID,
    organizationId: caller.organizationId ?? null,
    environment: deploymentEnvironment(),
    now,
  });
  try {
    const token = await signSessionTranscriptToken(claims, new TextEncoder().encode(secret));
    return `${SESSION_TRANSCRIPT_TOKEN_SCHEME} ${token}`;
  } catch (error) {
    throw new SessionSyncError('transport', 'Session sync authorization is unavailable', {
      detail: error,
    });
  }
}

type SyncGrant = {
  token: string;
  expiresAtMs: number;
};

type CachedSyncGrant = {
  promise: Promise<SyncGrant>;
  expiresAtMs?: number;
};

/**
 * Write operations arrive as frequent small requests, so exchange grants are cached per user,
 * credential pepper, and tenant and reused until shortly before expiry. Concurrent mints for one
 * key share a single exchange with its own budget and no caller signal, so one caller aborting
 * or running out of time cannot fail another; each caller waits under its own budget and signal.
 * Failed, near-expiry, and 401-rejected entries are evicted so the next call mints a fresh grant.
 */
const SYNC_GRANT_CACHE_LIMIT = 1_000;
const SYNC_GRANT_REUSE_MARGIN_MS = 30_000;

const syncGrantCache = new Map<string, CachedSyncGrant>();

/** Test seam: the cache lives for the life of an isolate. */
export function resetSessionSyncGrantCacheForTest(): void {
  syncGrantCache.clear();
}

function syncGrantCacheKey(baseUrl: string, caller: SessionSyncCaller): string {
  const environment = deploymentEnvironment() ?? '';
  const organization = caller.organizationId?.toLowerCase() ?? '';
  const pepperFingerprint =
    caller.user.api_token_pepper === null
      ? null
      : createHash('sha256').update(caller.user.api_token_pepper).digest('hex');
  return JSON.stringify([baseUrl, environment, caller.user.id, organization, pepperFingerprint]);
}

function evictCachedSyncGrant(key: string, entry: CachedSyncGrant): void {
  if (syncGrantCache.get(key) === entry) syncGrantCache.delete(key);
}

function syncGrantIsReusable(expiresAtMs: number): boolean {
  return expiresAtMs > Date.now() + SYNC_GRANT_REUSE_MARGIN_MS;
}

async function awaitSyncGrant(
  promise: Promise<SyncGrant>,
  budget: Budget,
  signal: AbortSignal | undefined
): Promise<SyncGrant> {
  const remaining = budget.remaining();
  if (remaining <= 0) {
    throw new SessionSyncError('transport', 'Session sync authorization timed out');
  }
  try {
    const bounded = withinBudget(promise, remaining, 'credential');
    return await (signal === undefined ? bounded : untilAborted(bounded, signal));
  } catch (error) {
    if (error instanceof SessionSyncError) throw error;
    if (isServiceFetchTimeoutError(error)) {
      throw new SessionSyncError('transport', 'Session sync authorization timed out', {
        detail: error,
      });
    }
    throw new SessionSyncError('transport', 'Session sync is unavailable', {
      detail: error,
    });
  }
}

async function mintSyncGrant(
  caller: SessionSyncCaller,
  baseUrl: string,
  budget: Budget
): Promise<SyncGrant> {
  const signal = undefined;
  const secret = await readSecret(budget);
  let kiloToken: string;
  try {
    const signed = await withinBudget(
      signModernKiloToken({
        userId: caller.user.id,
        pepper: caller.user.api_token_pepper,
        env: normalizeSessionTranscriptEnvironment(deploymentEnvironment()),
        audience: KILO_API_AUDIENCE,
        expiresInSeconds: 60,
        tokenPurpose: 'human-api',
        credentialExchange: true,
        secret,
      }),
      budget.remaining(),
      'credential'
    );
    kiloToken = signed.token;
  } catch (error) {
    if (isServiceFetchTimeoutError(error)) {
      throw new SessionSyncError('transport', 'Session sync authorization timed out', {
        detail: error,
      });
    }
    throw new SessionSyncError('transport', 'Session sync authorization is unavailable', {
      detail: error,
    });
  }

  const response = await fetchBounded(
    new URL('/v1/auth/exchange', baseUrl).toString(),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kiloToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        version: 1,
        ...(caller.organizationId === undefined ? {} : { organizationID: caller.organizationId }),
      }),
    },
    budget,
    signal
  );
  if (!response.ok) throw await upstreamFailure(response, budget, signal);
  const grant = await readResponseJson(
    response,
    exchangeResponseSchema,
    'sync grant',
    budget,
    signal
  );
  const expectedTenant =
    caller.organizationId === undefined
      ? { type: 'user' as const, id: caller.user.id }
      : { type: 'organization' as const, id: caller.organizationId };
  const tenantMatches =
    expectedTenant.type === 'organization'
      ? grant.tenant.type === 'organization' &&
        grant.tenant.id.toLowerCase() === expectedTenant.id.toLowerCase()
      : grant.tenant.type === 'user' && grant.tenant.id === expectedTenant.id;
  if (grant.userID !== caller.user.id || !tenantMatches) {
    throw new SessionSyncError('bad_gateway', 'Session Sync returned a grant for another tenant');
  }
  const expiresAtMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new SessionSyncError('bad_gateway', 'Session Sync returned an expired grant');
  }
  return { token: grant.token, expiresAtMs };
}

type WriteAuthorization = {
  authorization: string;
  evict: () => void;
};

async function exchangeSyncGrant(
  caller: SessionSyncCaller,
  budget: Budget,
  signal: AbortSignal | undefined
): Promise<{ token: string; evict: () => void }> {
  const baseUrl = sessionSyncBaseUrl();
  const key = syncGrantCacheKey(baseUrl, caller);
  const cached = syncGrantCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAtMs === undefined || syncGrantIsReusable(cached.expiresAtMs)) {
      const grant = await awaitSyncGrant(cached.promise, budget, signal);
      if (syncGrantIsReusable(grant.expiresAtMs)) {
        if (syncGrantCache.get(key) === cached) {
          syncGrantCache.delete(key);
          syncGrantCache.set(key, cached);
        }
        return { token: grant.token, evict: () => evictCachedSyncGrant(key, cached) };
      }
    }
    evictCachedSyncGrant(key, cached);
  }
  if (syncGrantCache.size >= SYNC_GRANT_CACHE_LIMIT) {
    for (const [entryKey, existing] of syncGrantCache) {
      if (existing.expiresAtMs !== undefined && !syncGrantIsReusable(existing.expiresAtMs)) {
        syncGrantCache.delete(entryKey);
      }
    }
    if (syncGrantCache.size >= SYNC_GRANT_CACHE_LIMIT) {
      const oldest = syncGrantCache.keys().next().value;
      if (oldest !== undefined) syncGrantCache.delete(oldest);
    }
  }
  const promise = mintSyncGrant(caller, baseUrl, createBudget());
  const entry: CachedSyncGrant = { promise };
  syncGrantCache.set(key, entry);
  void promise.then(
    grant => {
      entry.expiresAtMs = grant.expiresAtMs;
      if (!syncGrantIsReusable(grant.expiresAtMs)) evictCachedSyncGrant(key, entry);
    },
    () => {
      evictCachedSyncGrant(key, entry);
    }
  );
  const grant = await awaitSyncGrant(promise, budget, signal);
  return { token: grant.token, evict: () => evictCachedSyncGrant(key, entry) };
}

async function writeAuthorization(
  caller: SessionSyncCaller,
  budget: Budget,
  signal: AbortSignal | undefined
): Promise<WriteAuthorization> {
  const { token, evict } = await exchangeSyncGrant(caller, budget, signal);
  return { authorization: `Bearer ${token}`, evict };
}

type SessionSyncRequest = {
  method: 'GET' | 'PUT' | 'DELETE' | 'POST';
  path: string;
  sessionID: string;
  auth: 'transcript' | 'write';
  label: string;
  body?: string;
  signal?: AbortSignal;
  budget: Budget;
};

async function requestSessionSync<T>(
  caller: SessionSyncCaller,
  request: SessionSyncRequest,
  schema: z.ZodType<T>
): Promise<T> {
  const baseUrl = sessionSyncBaseUrl();
  let authorization: string;
  let evictGrant: (() => void) | undefined;
  if (request.auth === 'transcript') {
    authorization = await transcriptAuthorization(caller, request.sessionID, request.budget);
  } else {
    const writeAuth = await writeAuthorization(caller, request.budget, request.signal);
    authorization = writeAuth.authorization;
    evictGrant = writeAuth.evict;
  }
  const headers: Record<string, string> = { Authorization: authorization };
  if (request.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetchBounded(
    new URL(request.path, baseUrl).toString(),
    {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: request.body }),
    },
    request.budget,
    request.signal
  );
  if (!response.ok) {
    if (response.status === 401) evictGrant?.();
    throw await upstreamFailure(response, request.budget, request.signal);
  }
  return readResponseJson(response, schema, request.label, request.budget, request.signal);
}

export function getSessionState(
  caller: SessionSyncCaller,
  sessionID: string,
  options?: SessionSyncOperationOptions
): Promise<SessionState> {
  return requestSessionSync(
    caller,
    {
      method: 'GET',
      path: sessionPath(sessionID),
      sessionID,
      auth: 'transcript',
      label: 'session state',
      signal: options?.signal,
      budget: createBudget(options?.budgetMs),
    },
    sessionStateSchema
  );
}

export function registerSession(
  caller: SessionSyncCaller,
  sessionID: string,
  request: z.infer<typeof registerRequestSchema>,
  options?: SessionSyncOperationOptions
): Promise<SessionState> {
  return requestSessionSync(
    caller,
    {
      method: 'PUT',
      path: sessionPath(sessionID),
      sessionID,
      auth: 'write',
      label: 'session registration',
      body: JSON.stringify(request),
      signal: options?.signal,
      budget: createBudget(options?.budgetMs),
    },
    sessionStateSchema
  );
}

export function deleteSession(
  caller: SessionSyncCaller,
  sessionID: string,
  options?: SessionSyncOperationOptions
): Promise<SessionState> {
  return requestSessionSync(
    caller,
    {
      method: 'DELETE',
      path: sessionPath(sessionID),
      sessionID,
      auth: 'write',
      label: 'session deletion',
      signal: options?.signal,
      budget: createBudget(options?.budgetMs),
    },
    sessionStateSchema
  );
}

export async function applySessionBatch(
  caller: SessionSyncCaller,
  sessionID: string,
  batch: BatchRequest,
  options?: SessionSyncOperationOptions
): Promise<z.infer<typeof receiptSchema>> {
  const body = JSON.stringify(batch);
  if (!batchJsonWithinBudget(body)) {
    throw new SessionSyncError('upstream', 'The batch exceeds the JSON depth or node budget', {
      status: 413,
      upstreamCode: 'json_budget_exceeded',
    });
  }
  if (utf8Bytes(body) > LIMITS.batchBytes) {
    throw new SessionSyncError('upstream', `The body exceeds ${LIMITS.batchBytes} bytes`, {
      status: 413,
      upstreamCode: 'request_too_large',
    });
  }
  return requestSessionSync(
    caller,
    {
      method: 'POST',
      path: sessionPath(sessionID, '/batches'),
      sessionID,
      auth: 'write',
      label: 'batch receipt',
      body,
      signal: options?.signal,
      budget: createBudget(options?.budgetMs),
    },
    receiptSchema
  );
}

export function setSessionStatus(
  caller: SessionSyncCaller,
  sessionID: string,
  request: z.infer<typeof statusRequestSchema>,
  options?: SessionSyncOperationOptions
): Promise<SessionStatus> {
  return requestSessionSync(
    caller,
    {
      method: 'PUT',
      path: sessionPath(sessionID, '/status'),
      sessionID,
      auth: 'write',
      label: 'session status',
      body: JSON.stringify(request),
      signal: options?.signal,
      budget: createBudget(options?.budgetMs),
    },
    sessionStatusSchema
  );
}

export function getSessionEntities(
  caller: SessionSyncCaller,
  sessionID: string,
  query: PageQuery,
  options?: SessionSyncOperationOptions
): Promise<Page> {
  const params = new URLSearchParams();
  if (query.cursor !== undefined) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.revision !== undefined) params.set('revision', String(query.revision));
  if (query.maxRevision !== undefined) params.set('maxRevision', String(query.maxRevision));
  const search = params.toString();
  return requestSessionSync(
    caller,
    {
      method: 'GET',
      path: `${sessionPath(sessionID, '/entities')}${search.length > 0 ? `?${search}` : ''}`,
      sessionID,
      auth: 'transcript',
      label: 'session entities',
      signal: options?.signal,
      budget: createBudget(options?.budgetMs),
    },
    pageSchema
  );
}
