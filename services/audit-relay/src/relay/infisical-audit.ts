import {
  MANAGER_LOGIN_PATH,
  MANAGER_PRODUCTION_BASE_URL,
  ManagerLoginResponseSchema,
  normalizeManagerBaseUrl,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { AuditEnvironment, OidcTokenBinding } from '../env';
import { readBoundedResponse } from './bounded-response';
import { errorName } from './error-name';
import { timedFetch } from './timed-fetch';

/**
 * The read-only Infisical EU audit-log exporter (IMP-04).
 *
 * It polls `GET /api/v1/organization/audit-logs` with an organization-scoped
 * read-only token, keeps one immutable JSONL object per UTC hour and per UTC
 * day in R2 (`infisical-audit/…`), and forwards the same sanitized events to
 * the `kilo-audit` Axiom dataset so an operator can query them beside the STS
 * and UTS audit streams.
 *
 * Sanitization is an allowlist, not a blocklist: the raw `userAgent`, the
 * actor's email, username and permission blocks, expiry fields, the source IP
 * address, and every event-metadata field outside the four secret identifiers
 * are dropped. Infisical event metadata can carry a secret value for a batch
 * event, so no arbitrary metadata field is ever archived or forwarded.
 *
 * A required field that fails validation fails the window visibly; an optional
 * field that fails is omitted on its own. No row is silently dropped.
 *
 * Immutability: the R2 object is create-only (`putImmutable`) and its key ends
 * in the SHA-256 of the JSONL body, so a retried window either reproduces the
 * same object or writes a second, content-addressed one: no object is ever
 * rewritten, and a retry cannot lose an event.
 */

export const INFISICAL_AUDIT_PATH = '/api/v1/organization/audit-logs';
export const INFISICAL_AUDIT_DEFAULT_URL = MANAGER_PRODUCTION_BASE_URL;
export const INFISICAL_AUDIT_ARCHIVE_PREFIX = 'infisical-audit/';
export const INFISICAL_AUDIT_TOKEN_SECRET = 'INFISICAL_EU_AUDIT_READ_TOKEN';

/** The API accepts up to 1000; one page is bounded by the timeout, not the count. */
export const INFISICAL_AUDIT_PAGE_LIMIT = 1000;
/** A window above this many pages in one time slice is reported, never half-exported. */
export const INFISICAL_AUDIT_MAX_PAGES = 20;
/** A slice that still hits the page cap is split down to this minimum span. */
export const INFISICAL_AUDIT_MIN_SPAN_MS = 60 * 1000;
/** Adjacent ranges overlap by this much and dedupe on `id`, so a boundary is never lost. */
export const INFISICAL_AUDIT_OVERLAP_MS = 1000;
/** One cron run's subrequest bound; the run also has a wall-time bound. */
export const INFISICAL_AUDIT_MAX_REQUESTS_PER_RUN = 200;
export const INFISICAL_AUDIT_MAX_RUN_MS = 8 * 60 * 1000;
/** The largest response body read and parsed; a larger page fails visibly. */
export const INFISICAL_AUDIT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The most a single window may read across all pages; above it the run fails visibly. */
export const INFISICAL_AUDIT_MAX_WINDOW_BYTES = 24 * 1024 * 1024;
export const INFISICAL_AUDIT_TIMEOUT_MS = 10_000;

const EVENT_CLASSES = ['management', 'authentication', 'authorization', 'data-access'] as const;

/** Per-field bounds shared by raw sanitization and archive replay validation. */
const LIMITS = {
  eventType: 128,
  actorType: 64,
  actorId: 128,
  orgId: 64,
  projectId: 128,
  projectName: 256,
  userAgentType: 64,
  environment: 64,
  secretPath: 512,
  secretKey: 256,
} as const;

const RequiredLogSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  event: z.object({
    type: z.string().min(1).max(LIMITS.eventType),
    class: z.enum(EVENT_CLASSES),
  }),
  actor: z.object({ type: z.string().min(1).max(LIMITS.actorType) }),
});

const AuditLogsResponseSchema = z.object({ auditLogs: z.array(z.unknown()) });

type SanitizeInput = {
  required: z.infer<typeof RequiredLogSchema>;
  source: Record<string, unknown>;
  eventMetadata: Record<string, unknown>;
  actorMetadata: Record<string, unknown>;
};

type SanitizedLogField = {
  /** Whether the field is forwarded as an Axiom/CloudEvents attribute. */
  axiom: boolean;
  /** Replay validation schema for one field of the sanitized archive line. */
  schema: z.ZodTypeAny;
  /** Extracts and bounds the field from a raw Infisical entry. */
  sanitize: (input: SanitizeInput) => unknown;
};

const nullableString = (max: number) => z.string().max(max).nullable();

const logField = <S extends z.ZodTypeAny>(
  axiom: boolean,
  schema: S,
  sanitize: (input: SanitizeInput) => unknown
) => ({ axiom, schema, sanitize });

/**
 * One appended JSONL line: only fields an incident responder needs. This table is the single
 * source of truth for the field set, its bounds, the sanitized type, archive replay validation,
 * and the forwarded Axiom attributes.
 */
const SANITIZED_LOG_FIELDS = {
  id: logField(false, z.uuid(), ({ required }) => required.id),
  createdAt: logField(false, z.iso.datetime(), ({ required }) => required.createdAt),
  eventType: logField(
    true,
    z.string().min(1).max(LIMITS.eventType),
    ({ required }) => required.event.type
  ),
  eventClass: logField(true, z.enum(EVENT_CLASSES), ({ required }) => required.event.class),
  actorType: logField(true, z.string().min(1).max(LIMITS.actorType), ({ required }) =>
    canonicalActorType(required.actor.type)
  ),
  actorId: logField(
    false,
    nullableString(LIMITS.actorId),
    ({ actorMetadata }) =>
      canonicalId(actorMetadata.userId, LIMITS.actorId) ??
      canonicalId(actorMetadata.identityId, LIMITS.actorId)
  ),
  orgId: logField(true, nullableString(LIMITS.orgId), ({ source }) =>
    canonicalId(source.orgId, LIMITS.orgId)
  ),
  projectId: logField(true, nullableString(LIMITS.projectId), ({ source }) =>
    canonicalId(source.projectId, LIMITS.projectId)
  ),
  projectName: logField(true, nullableString(LIMITS.projectName), ({ source }) =>
    optionalString(source.projectName, LIMITS.projectName)
  ),
  userAgentType: logField(true, nullableString(LIMITS.userAgentType), ({ source }) =>
    typeof source.userAgentType === 'string' &&
    source.userAgentType.length <= LIMITS.userAgentType &&
    /^[A-Za-z][A-Za-z0-9_-]*$/.test(source.userAgentType)
      ? source.userAgentType
      : null
  ),
  environment: logField(true, nullableString(LIMITS.environment), ({ eventMetadata }) =>
    optionalString(eventMetadata.environment, LIMITS.environment)
  ),
  secretPath: logField(true, nullableString(LIMITS.secretPath), ({ eventMetadata }) =>
    optionalString(eventMetadata.secretPath, LIMITS.secretPath)
  ),
  secretKey: logField(true, nullableString(LIMITS.secretKey), ({ eventMetadata }) =>
    optionalString(eventMetadata.secretKey, LIMITS.secretKey)
  ),
  secretVersion: logField(
    true,
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    ({ eventMetadata }) => optionalInteger(eventMetadata.secretVersion, Number.MAX_SAFE_INTEGER)
  ),
} as const satisfies Record<string, SanitizedLogField>;

type SanitizedLogFieldKey = keyof typeof SANITIZED_LOG_FIELDS;

const SANITIZED_LOG_FIELD_KEYS = Object.keys(SANITIZED_LOG_FIELDS) as SanitizedLogFieldKey[];

/** Canonical ordered field names of one sanitized JSONL archive line. */
export const INFISICAL_AUDIT_LOG_FIELDS: readonly SanitizedLogFieldKey[] = SANITIZED_LOG_FIELD_KEYS;

/** Canonical field names forwarded as Axiom/CloudEvents attributes. */
export const INFISICAL_AUDIT_ATTRIBUTE_FIELDS: readonly SanitizedLogFieldKey[] =
  SANITIZED_LOG_FIELD_KEYS.filter(key => SANITIZED_LOG_FIELDS[key].axiom);

export type SanitizedInfisicalAuditLog = {
  [K in SanitizedLogFieldKey]: z.infer<(typeof SANITIZED_LOG_FIELDS)[K]['schema']>;
};

/** An optional string field, bounded; anything else becomes null. */
function optionalString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

/**
 * A canonical opaque identifier: no email, whitespace, or free text. Anything else is omitted,
 * so an unexpected PII-bearing alias never crosses into the archive or Axiom.
 */
function canonicalId(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes('@')) return null;
  return value;
}

const CANONICAL_ACTOR_TYPES: Record<string, true> = {
  user: true,
  identity: true,
  service: true,
  system: true,
  machine: true,
};

/** A supported agent/actor type verbatim, else the neutral `system` with no retained id. */
function canonicalActorType(value: string): string {
  return Object.hasOwn(CANONICAL_ACTOR_TYPES, value) ? value : 'system';
}

function optionalInteger(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
    ? value
    : null;
}

const EMPTY_RECORD: Record<string, unknown> = Object.freeze({});

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : EMPTY_RECORD;
}

export type SanitizeResult =
  | { ok: true; log: SanitizedInfisicalAuditLog }
  | { ok: false; reason: 'required_field' };

/**
 * One raw API entry. A required field that fails is reported (`required_field`),
 * never dropped silently. Every optional field is bounded and omitted on its own.
 * The source IP address is deliberately not archived.
 */
export function sanitizeInfisicalAuditLog(raw: unknown): SanitizeResult {
  const required = RequiredLogSchema.safeParse(raw);
  if (!required.success) return { ok: false, reason: 'required_field' };
  const source = recordOf(raw);
  const input: SanitizeInput = {
    required: required.data,
    source,
    eventMetadata: recordOf(recordOf(source.event).metadata),
    actorMetadata: recordOf(recordOf(source.actor).metadata),
  };
  const log = {} as Record<SanitizedLogFieldKey, unknown>;
  for (const key of SANITIZED_LOG_FIELD_KEYS) {
    log[key] = SANITIZED_LOG_FIELDS[key].sanitize(input);
  }
  return { ok: true, log: log as SanitizedInfisicalAuditLog };
}

/**
 * The CloudEvents/OCSF envelope for one sanitized log. The `id` is the
 * Infisical log id, so a retried window dedupes at query time on `id`.
 */
export function infisicalAuditEvent(
  log: SanitizedInfisicalAuditLog,
  environment: AuditEnvironment
): AuditEvent {
  const outcome = log.eventType.includes('failed') ? 'failure' : 'success';
  const attributes: Record<string, string | number> = {};
  for (const key of INFISICAL_AUDIT_ATTRIBUTE_FIELDS) {
    const value = log[key];
    if (value === null) continue;
    attributes[key] = typeof value === 'number' ? value : value.slice(0, 512);
  }
  return {
    specversion: '1.0',
    id: log.id,
    source: `kilo:infisical-audit:${environment}`,
    type: 'ai.kilo.infisical.audit_log',
    time: log.createdAt,
    datacontenttype: 'application/json',
    data: {
      classUid: 6003,
      activityId: 99,
      outcome,
      actor: {
        kind:
          log.actorType === 'user' ? 'user' : log.actorType === 'identity' ? 'service' : 'system',
        id: log.actorId ?? log.actorType,
      },
      attributes,
    },
  };
}

/** `infisical-audit/hourly/2026-12-08T13-<digest>.jsonl.gz`. */
export function infisicalHourlyKey(hourStart: Date, digest: string): string {
  return `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly/${hourStart.toISOString().slice(0, 13)}-${digest}.jsonl.gz`;
}

export function infisicalDailyKey(dayStart: Date, digest: string): string {
  return `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily/${dayStart.toISOString().slice(0, 10)}-${digest}.jsonl.gz`;
}

export function utcHourStart(date: Date): Date {
  const copy = new Date(date.getTime());
  copy.setUTCMinutes(0, 0, 0);
  return copy;
}

export function utcDayStart(date: Date): Date {
  const copy = new Date(date.getTime());
  copy.setUTCHours(0, 0, 0, 0);
  return copy;
}

export function addUtcHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

export function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/** The canonical body: one JSON object per line, sorted by id, trailing newline only when non-empty. */
export function infisicalJsonl(logs: readonly SanitizedInfisicalAuditLog[]): string {
  const seen = new Map<string, SanitizedInfisicalAuditLog>();
  for (const log of logs) if (!seen.has(log.id)) seen.set(log.id, log);
  const ordered = [...seen.values()].sort((left, right) => left.id.localeCompare(right.id));
  if (ordered.length === 0) return '';
  return `${ordered.map(log => JSON.stringify(log)).join('\n')}\n`;
}

/** Lower-case hex SHA-256, the key's content address. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export type InfisicalPage = {
  logs: SanitizedInfisicalAuditLog[];
  /** Bytes read for this page, counted against the window budget. */
  bytes: number;
  /** False means the last page was short: the range is complete. */
  more: boolean;
};

export type InfisicalWindow = {
  logs: SanitizedInfisicalAuditLog[];
  /** The canonical sorted JSONL body of `logs`, assembled once from the retained lines. */
  jsonl: string;
  bytes: number;
};

/**
 * `rejected`: Axiom refused the events themselves (400, 413 or 422), so a retry of the same part
 * can never succeed.
 */
export class InfisicalAuditFetchError extends Error {
  readonly stage:
    | 'request'
    | 'status'
    | 'body'
    | 'validation'
    | 'size'
    | 'split'
    | 'budget'
    | 'rejected';

  constructor(stage: InfisicalAuditFetchError['stage']) {
    super(`Infisical audit export failed at ${stage}`);
    this.name = 'InfisicalAuditFetchError';
    this.stage = stage;
  }
}

/** Cumulative window byte-budget exhaustion: a `size` failure that cannot be fixed by splitting. */
class WindowByteBudgetError extends InfisicalAuditFetchError {
  constructor() {
    super('size');
  }
}

/** One cron run's remaining subrequests and wall-clock deadline. */
export type FetchBudget = {
  requests: number;
  deadline: number;
};

export function createFetchBudget(
  requests = INFISICAL_AUDIT_MAX_REQUESTS_PER_RUN,
  runMs = INFISICAL_AUDIT_MAX_RUN_MS
): FetchBudget {
  return { requests, deadline: Date.now() + runMs };
}

function spendRequest(budget: FetchBudget): void {
  if (budget.requests <= 0 || Date.now() >= budget.deadline) {
    throw new InfisicalAuditFetchError('budget');
  }
  budget.requests -= 1;
}

/**
 * Reads a response body up to `limit` bytes. A declared or observed body above
 * the bound is refused before `JSON.parse` can allocate on it.
 */
async function readBoundedBody(response: Response, limit: number): Promise<Uint8Array> {
  const result = await readBoundedResponse(response, limit);
  if (result.ok) return result.bytes;
  if (result.reason === 'failed') throw result.error;
  // An oversized (but well-formed) page is split by time; malformed bytes are body errors.
  if (result.reason === 'too_large') throw new InfisicalAuditFetchError('size');
  throw new InfisicalAuditFetchError('body');
}

/**
 * One page of the organization's audit log for `[from, to]` (exclusive end).
 * The token is sent in the `Authorization` header only and is never part of a
 * log line or an error.
 */
export async function fetchInfisicalAuditPage(
  baseUrl: string,
  token: string,
  from: Date,
  to: Date,
  offset: number,
  http: typeof fetch = fetch,
  budget: FetchBudget = createFetchBudget(),
  limit: number = INFISICAL_AUDIT_PAGE_LIMIT,
  signal?: AbortSignal
): Promise<InfisicalPage> {
  if (signal?.aborted) throw new InfisicalAuditFetchError('request');
  spendRequest(budget);
  const url = new URL(INFISICAL_AUDIT_PATH, baseUrl);
  url.searchParams.set('startDate', from.toISOString());
  url.searchParams.set('endDate', to.toISOString());
  url.searchParams.set('offset', String(offset));
  url.searchParams.set('limit', String(limit));

  let payload: unknown;
  let bytes = 0;
  try {
    payload = await timedFetch(
      http,
      url.toString(),
      { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal },
      INFISICAL_AUDIT_TIMEOUT_MS,
      'Infisical audit export',
      async response => {
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new InfisicalAuditFetchError('status');
        }
        const body = await readBoundedBody(response, INFISICAL_AUDIT_MAX_RESPONSE_BYTES);
        bytes = body.byteLength;
        try {
          return JSON.parse(
            new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body)
          ) as unknown;
        } catch {
          throw new InfisicalAuditFetchError('body');
        }
      }
    );
  } catch (error) {
    if (error instanceof InfisicalAuditFetchError) throw error;
    throw new InfisicalAuditFetchError('request');
  }

  const parsed = AuditLogsResponseSchema.safeParse(payload);
  if (!parsed.success) throw new InfisicalAuditFetchError('body');
  const logs: SanitizedInfisicalAuditLog[] = [];
  let pageOrgId: string | null = null;
  for (const raw of parsed.data.auditLogs) {
    const sanitized = sanitizeInfisicalAuditLog(raw);
    if (!sanitized.ok) throw new InfisicalAuditFetchError('validation');
    const log = sanitized.log;
    // The returned interval must match the requested one (the query end already carries the
    // intentional overlap): a mismatched upstream page is incomplete, never certified.
    const createdMs = Date.parse(log.createdAt);
    if (!Number.isFinite(createdMs) || createdMs < from.getTime() || createdMs > to.getTime()) {
      throw new InfisicalAuditFetchError('validation');
    }
    if (log.orgId !== null) {
      if (pageOrgId !== null && pageOrgId !== log.orgId) {
        throw new InfisicalAuditFetchError('validation');
      }
      pageOrgId = log.orgId;
    }
    logs.push(log);
  }
  return { logs, bytes, more: parsed.data.auditLogs.length >= limit };
}

type SerializedLog = { log: SanitizedInfisicalAuditLog; line: string };
type RangeResult = { entries: SerializedLog[]; bytes: number };

/** The UTF-8 byte length of `text`, exactly as `TextEncoder` would encode it, without allocating. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      // A non-BMP pair was handled above; a lone low surrogate encodes as U+FFFD (3 bytes).
      bytes += 3;
    }
  }
  return bytes;
}

/** The most events one floor range may page through, whatever the page limit in force. */
const INFISICAL_AUDIT_MAX_RANGE_EVENTS = INFISICAL_AUDIT_MAX_PAGES * INFISICAL_AUDIT_PAGE_LIMIT;

/** Independent range fetches in flight at once; a split releases its permit before recursing. */
const INFISICAL_AUDIT_MAX_CONCURRENT_RANGES = 4;

type RangeWaiter = { resolve: () => void; reject: (error: unknown) => void };

/** Per-window shared budget state, cancellation, and retained/reserved-byte accounting. */
type WindowFetchContext = {
  /** Committed bytes plus bytes reserved by in-flight attempts, never above the window cap. */
  retained: { bytes: number };
  controller: AbortController;
  signal: AbortSignal;
  failed: boolean;
  failure: unknown;
  activeRanges: number;
  rangeWaiters: RangeWaiter[];
};

function createWindowFetchContext(): WindowFetchContext {
  const controller = new AbortController();
  return {
    retained: { bytes: 0 },
    controller,
    signal: controller.signal,
    failed: false,
    failure: null,
    activeRanges: 0,
    rangeWaiters: [],
  };
}

/** Records the first failure, aborts in-flight work, and rejects queued range waiters. */
function failWindow(context: WindowFetchContext, error: unknown): unknown {
  if (!context.failed) {
    context.failed = true;
    context.failure = error;
    context.controller.abort(error);
    const waiters = context.rangeWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }
  return context.failure;
}

async function acquireRangePermit(context: WindowFetchContext): Promise<void> {
  if (context.failed) throw context.failure;
  if (context.activeRanges < INFISICAL_AUDIT_MAX_CONCURRENT_RANGES) {
    context.activeRanges += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    context.rangeWaiters.push({ resolve, reject });
  });
}

function releaseRangePermit(context: WindowFetchContext): void {
  if (!context.failed) {
    const next = context.rangeWaiters.shift();
    if (next !== undefined) {
      next.resolve();
      return;
    }
  }
  context.activeRanges -= 1;
}

async function withRangePermit<T>(context: WindowFetchContext, run: () => Promise<T>): Promise<T> {
  await acquireRangePermit(context);
  try {
    if (context.failed) throw context.failure;
    return await run();
  } finally {
    releaseRangePermit(context);
  }
}

/**
 * One bounded range. Above the minimum span it is a single page: a range that needs a second
 * page is shrunk by time, so a concurrent append can never make an offset walk skip an event,
 * and a range still full signals `split`. At the minimum span there is nothing smaller to split
 * into, so the range pages by offset (bounded by an event cap, so the page cap scales with the
 * limit in force). A page whose raw body exceeds the 4 MiB read bound retries the walk at half
 * the page limit; only a single event over the bound (limit 1 still too large) is a permanent
 * `size`. A single short page needs no walk and no stability re-read. A multi-page walk
 * verifies itself: any cross-page duplicate id (an append shifted the offsets), or a re-read
 * of offset 0 whose ids or `more` flag moved, means the window moved under the walk; a window
 * that moves twice defers (`budget`) instead of dropping its tail.
 */
async function fetchRange(
  baseUrl: string,
  token: string,
  fromMs: number,
  queryEndMs: number,
  http: typeof fetch,
  budget: FetchBudget,
  pageByOffset: boolean,
  context: WindowFetchContext
): Promise<RangeResult> {
  const retained = context.retained;
  let attemptBytes = 0;
  let budgetExceeded = false;
  /**
   * Reserves one unique row against the shared window total as it is charged, so in-flight
   * attempts count toward the cap and their combined bytes cannot overshoot it.
   */
  const charge = (log: SanitizedInfisicalAuditLog): SerializedLog => {
    const line = JSON.stringify(log);
    const cost = utf8ByteLength(line) + 1;
    if (retained.bytes + cost > INFISICAL_AUDIT_MAX_WINDOW_BYTES) {
      budgetExceeded = true;
      throw new WindowByteBudgetError();
    }
    retained.bytes += cost;
    attemptBytes += cost;
    return { log, line };
  };
  /** Releases the current attempt's own reserved bytes; committed bytes are never restored. */
  const releaseAttempt = (): void => {
    retained.bytes -= attemptBytes;
    attemptBytes = 0;
  };
  /** Commits a successful attempt's already-reserved bytes into the shared window total. */
  const finish = (entries: SerializedLog[]): RangeResult => {
    const bytes = attemptBytes;
    attemptBytes = 0;
    return { entries, bytes };
  };
  const pageAt = (offset: number, limit?: number) => {
    if (context.signal.aborted) {
      throw context.failure ?? new InfisicalAuditFetchError('request');
    }
    return fetchInfisicalAuditPage(
      baseUrl,
      token,
      new Date(fromMs),
      new Date(queryEndMs),
      offset,
      http,
      budget,
      limit,
      context.signal
    );
  };
  if (!pageByOffset) {
    attemptBytes = 0;
    budgetExceeded = false;
    try {
      const result = await pageAt(0);
      if (result.more) throw new InfisicalAuditFetchError('split');
      const entries = result.logs.map(log => charge(log));
      return finish(entries);
    } catch (error) {
      releaseAttempt();
      throw error;
    }
  }
  let limit: number = INFISICAL_AUDIT_PAGE_LIMIT;
  let unstableAttempts = 0;
  while (unstableAttempts < 2) {
    attemptBytes = 0;
    budgetExceeded = false;
    const byId = new Map<string, SerializedLog>();
    let firstPageIds: string[] = [];
    let firstPageMore = false;
    let duplicated = false;
    let pages = 0;
    let capReached = false;
    let offset = 0;
    try {
      const maxPages = Math.floor(INFISICAL_AUDIT_MAX_RANGE_EVENTS / limit) + 1;
      for (let page = 0; page < maxPages; page++) {
        const result = await pageAt(offset, limit);
        pages = page + 1;
        if (page === 0) {
          firstPageIds = result.logs.map(log => log.id);
          firstPageMore = result.more;
        }
        for (const log of result.logs) {
          if (byId.has(log.id)) duplicated = true;
          else {
            byId.set(log.id, charge(log));
          }
        }
        if (duplicated) break;
        if (offset + result.logs.length > INFISICAL_AUDIT_MAX_RANGE_EVENTS) {
          capReached = true;
          throw new InfisicalAuditFetchError('size');
        }
        if (!result.more) break;
        offset += limit;
      }
      // One short page: the range is complete as read; no offset walk happened to verify.
      if (pages === 1 && !firstPageMore && !duplicated) {
        return finish([...byId.values()]);
      }
      const again = await pageAt(0, limit);
      const againIds = again.logs.map(log => log.id);
      const stable =
        !duplicated &&
        again.more === firstPageMore &&
        againIds.length === firstPageIds.length &&
        againIds.every((id, index) => id === firstPageIds[index]);
      if (stable) {
        return finish([...byId.values()]);
      }
      unstableAttempts++;
    } catch (error) {
      releaseAttempt();
      // A raw page over the read bound: retry the whole walk at half the page limit. Only
      // a single event over the bound (limit already 1) is permanently unexportable. A page
      // cap `size` is about count, not bytes: halving cannot help it (the event cap scales).
      const oversizedPage =
        !budgetExceeded &&
        !capReached &&
        !(error instanceof WindowByteBudgetError) &&
        error instanceof InfisicalAuditFetchError &&
        error.stage === 'size' &&
        limit > 1;
      if (!oversizedPage) throw error;
      limit = Math.max(1, Math.floor(limit / 2));
      continue;
    }
    // The read was unstable and will be retried, so its reserved bytes are released.
    releaseAttempt();
  }
  throw new InfisicalAuditFetchError('budget');
}

async function fetchAdaptive(
  baseUrl: string,
  token: string,
  fromMs: number,
  toMs: number,
  windowEndMs: number,
  http: typeof fetch,
  budget: FetchBudget,
  context: WindowFetchContext
): Promise<RangeResult> {
  const queryEndMs = Math.min(toMs + INFISICAL_AUDIT_OVERLAP_MS, windowEndMs);
  const spanMs = toMs - fromMs;
  try {
    return await withRangePermit(context, () =>
      fetchRange(
        baseUrl,
        token,
        fromMs,
        queryEndMs,
        http,
        budget,
        spanMs <= INFISICAL_AUDIT_MIN_SPAN_MS,
        context
      )
    );
  } catch (error) {
    if (context.failed) throw failWindow(context, error);
    const stage = error instanceof InfisicalAuditFetchError ? error.stage : null;
    const splittable =
      !(error instanceof WindowByteBudgetError) && (stage === 'split' || stage === 'size');
    if (!splittable) throw failWindow(context, error);
    if (spanMs <= INFISICAL_AUDIT_MIN_SPAN_MS) {
      throw failWindow(context, new InfisicalAuditFetchError('size'));
    }
    const mid = fromMs + Math.floor((toMs - fromMs) / 2);
    const settled = await Promise.allSettled([
      fetchAdaptive(baseUrl, token, fromMs, mid, windowEndMs, http, budget, context),
      fetchAdaptive(baseUrl, token, mid, toMs, windowEndMs, http, budget, context),
    ]);
    const [left, right] = settled;
    if (left.status === 'rejected') throw failWindow(context, left.reason);
    if (right.status === 'rejected') throw failWindow(context, right.reason);
    return {
      entries: [...left.value.entries, ...right.value.entries],
      bytes: left.value.bytes + right.value.bytes,
    };
  }
}

/**
 * Every sanitized log in `[from, to]`. The whole window is queried first; only a
 * range that hits the page cap is split in half (down to one minute), and the
 * 1-second overlap plus an `id` dedupe keeps a boundary unstable event. The run
 * budget bounds subrequests and wall time, so a dense window defers instead of
 * exhausting the cron.
 */
export async function fetchInfisicalAuditWindow(
  baseUrl: string,
  token: string,
  from: Date,
  to: Date,
  http: typeof fetch = fetch,
  budget: FetchBudget = createFetchBudget()
): Promise<InfisicalWindow> {
  const context = createWindowFetchContext();
  let fetched: RangeResult;
  try {
    fetched = await fetchAdaptive(
      baseUrl,
      token,
      from.getTime(),
      to.getTime(),
      to.getTime(),
      http,
      budget,
      context
    );
  } catch (error) {
    if (context.failed) throw context.failure;
    throw error;
  }
  const byId = new Map<string, SerializedLog>();
  for (const entry of fetched.entries) {
    if (!byId.has(entry.log.id)) byId.set(entry.log.id, entry);
  }
  const entries = [...byId.values()].sort((left, right) => left.log.id.localeCompare(right.log.id));
  const jsonl = entries.length === 0 ? '' : `${entries.map(entry => entry.line).join('\n')}\n`;
  return { logs: entries.map(entry => entry.log), jsonl, bytes: context.retained.bytes };
}

const SanitizedLogSchema = z.object(
  Object.fromEntries(SANITIZED_LOG_FIELD_KEYS.map(key => [key, SANITIZED_LOG_FIELDS[key].schema]))
) as unknown as z.ZodType<SanitizedInfisicalAuditLog>;

/**
 * Parses one of our own JSONL archives; a bad line, or a second row with an id already read,
 * fails the window visibly.
 */
export function parseInfisicalJsonl(text: string): SanitizedInfisicalAuditLog[] {
  const logs: SanitizedInfisicalAuditLog[] = [];
  const ids = new Set<string>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch {
      throw new InfisicalAuditFetchError('validation');
    }
    const parsed = SanitizedLogSchema.safeParse(raw);
    if (!parsed.success || ids.has(parsed.data.id)) {
      throw new InfisicalAuditFetchError('validation');
    }
    ids.add(parsed.data.id);
    logs.push(parsed.data);
  }
  return logs;
}

/** An error class name only; a URL or body could carry tenant data. */
export function infisicalExportErrorDetail(error: unknown): string {
  if (error instanceof InfisicalAuditFetchError) return `${error.name}:${error.stage}`;
  if (error instanceof InfisicalAuditAuthError) return error.detail;
  return errorName(error);
}

export const INFISICAL_JWT_AUTH_LOGIN_PATH = MANAGER_LOGIN_PATH;
const INFISICAL_JWT_AUTH_MAX_RESPONSE_BYTES = 64 * 1024;

/** `detail` is a fixed code; it never carries a JWT, an access token, or a response body. */
export class InfisicalAuditAuthError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(`Infisical OIDC login failed: ${detail}`);
    this.name = 'InfisicalAuditAuthError';
    this.detail = detail;
  }
}

/** Exchanges the Worker's OIDC token for a short-lived Infisical access token (JWT Auth). */
export async function exchangeInfisicalOidcToken(
  baseUrl: string,
  identityId: string,
  oidc: OidcTokenBinding,
  http: typeof fetch
): Promise<string> {
  let jwt: string;
  try {
    jwt = await oidc.getToken();
  } catch {
    throw new InfisicalAuditAuthError('oidc_get_token_failed');
  }
  if (jwt.trim() === '') throw new InfisicalAuditAuthError('oidc_token_empty');

  const url = `${normalizeManagerBaseUrl(baseUrl)}${INFISICAL_JWT_AUTH_LOGIN_PATH}`;
  try {
    return await timedFetch(
      http,
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ identityId, jwt }),
      },
      INFISICAL_AUDIT_TIMEOUT_MS,
      'Infisical OIDC login',
      async response => {
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new InfisicalAuditAuthError(`oidc_login_http_${response.status}`);
        }
        let payload: unknown;
        try {
          const bytes = await readBoundedBody(response, INFISICAL_JWT_AUTH_MAX_RESPONSE_BYTES);
          payload = JSON.parse(
            new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
          );
        } catch {
          throw new InfisicalAuditAuthError('oidc_login_invalid_response');
        }
        const parsed = ManagerLoginResponseSchema.safeParse(payload);
        if (!parsed.success) throw new InfisicalAuditAuthError('oidc_login_invalid_response');
        return parsed.data.accessToken;
      }
    );
  } catch (error) {
    if (error instanceof InfisicalAuditAuthError) throw error;
    throw new InfisicalAuditAuthError('oidc_login_fetch_failed');
  }
}
