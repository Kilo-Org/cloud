import type { AuditEvent } from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { OidcTokenBinding } from '../env';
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
export const INFISICAL_AUDIT_DEFAULT_URL = 'https://eu.infisical.com';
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

const RequiredLogSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  event: z.object({
    type: z.string().min(1).max(128),
    class: z.enum(EVENT_CLASSES),
  }),
  actor: z.object({
    type: z.string().min(1).max(64),
  }),
});

const AuditLogsResponseSchema = z.object({ auditLogs: z.array(z.unknown()) });

/** One appended JSONL line: only fields an incident responder needs. */
export type SanitizedInfisicalAuditLog = {
  id: string;
  createdAt: string;
  eventType: string;
  eventClass: (typeof EVENT_CLASSES)[number];
  actorType: string;
  actorId: string | null;
  orgId: string | null;
  projectId: string | null;
  projectName: string | null;
  userAgentType: string | null;
  environment: string | null;
  secretPath: string | null;
  secretKey: string | null;
  secretVersion: number | null;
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
  const log = required.data;
  const source = recordOf(raw);
  const event = recordOf(source.event);
  const eventMetadata = recordOf(event.metadata);
  const actorMetadata = recordOf(recordOf(source.actor).metadata);
  return {
    ok: true,
    log: {
      id: log.id,
      createdAt: log.createdAt,
      eventType: log.event.type,
      eventClass: log.event.class,
      actorType: canonicalActorType(log.actor.type),
      // Never the email or username: the machine id is enough to correlate.
      actorId: canonicalId(actorMetadata.userId, 128) ?? canonicalId(actorMetadata.identityId, 128),
      orgId: canonicalId(source.orgId, 64),
      projectId: canonicalId(source.projectId, 128),
      projectName: optionalString(source.projectName, 256),
      userAgentType:
        typeof source.userAgentType === 'string' &&
        /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(source.userAgentType)
          ? source.userAgentType
          : null,
      environment: optionalString(eventMetadata.environment, 64),
      secretPath: optionalString(eventMetadata.secretPath, 512),
      secretKey: optionalString(eventMetadata.secretKey, 256),
      secretVersion: optionalInteger(eventMetadata.secretVersion, Number.MAX_SAFE_INTEGER),
    },
  };
}

/**
 * The CloudEvents/OCSF envelope for one sanitized log. The `id` is the
 * Infisical log id, so a retried window dedupes at query time on `id`.
 */
export function infisicalAuditEvent(
  log: SanitizedInfisicalAuditLog,
  environment: 'development' | 'production'
): AuditEvent {
  const outcome = log.eventType.includes('failed') ? 'failure' : 'success';
  const attributes: Record<string, string | number> = {};
  const set = (key: string, value: string | null) => {
    if (value === null) return;
    attributes[key] = value.length > 512 ? value.slice(0, 512) : value;
  };
  set('eventType', log.eventType);
  set('eventClass', log.eventClass);
  set('actorType', log.actorType);
  set('orgId', log.orgId);
  set('projectId', log.projectId);
  set('projectName', log.projectName);
  set('userAgentType', log.userAgentType);
  set('environment', log.environment);
  set('secretPath', log.secretPath);
  set('secretKey', log.secretKey);
  if (log.secretVersion !== null) attributes.secretVersion = log.secretVersion;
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
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) {
    await response.body?.cancel().catch(() => undefined);
    // An oversized (but well-formed) page is split by time; malformed bytes are body errors.
    throw new InfisicalAuditFetchError('size');
  }
  if (response.body === null) return new Uint8Array();
  // The platform types the body as `ReadableStream<unknown>`; the reader yields
  // `unknown` and each chunk is checked before use.
  const stream: ReadableStream<unknown> = response.body;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        await reader.cancel();
        throw new InfisicalAuditFetchError('body');
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new InfisicalAuditFetchError('size');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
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
  limit: number = INFISICAL_AUDIT_PAGE_LIMIT
): Promise<InfisicalPage> {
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
      { method: 'GET', headers: { authorization: `Bearer ${token}` } },
      INFISICAL_AUDIT_TIMEOUT_MS,
      'Infisical audit export',
      async response => {
        if (!response.ok) {
          await response.body?.cancel();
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
  retained: { bytes: number }
): Promise<RangeResult> {
  const rangeStartBytes = retained.bytes;
  let budgetExceeded = false;
  /** Charges one unique row against the remaining window budget and retains its JSONL line. */
  const charge = (log: SanitizedInfisicalAuditLog): SerializedLog => {
    const line = JSON.stringify(log);
    const cost = utf8ByteLength(line) + 1;
    if (retained.bytes + cost > INFISICAL_AUDIT_MAX_WINDOW_BYTES) {
      retained.bytes = rangeStartBytes;
      budgetExceeded = true;
      throw new InfisicalAuditFetchError('size');
    }
    retained.bytes += cost;
    return { log, line };
  };
  const pageAt = (offset: number, limit?: number) =>
    fetchInfisicalAuditPage(
      baseUrl,
      token,
      new Date(fromMs),
      new Date(queryEndMs),
      offset,
      http,
      budget,
      limit
    );
  if (!pageByOffset) {
    const result = await pageAt(0);
    if (result.more) throw new InfisicalAuditFetchError('split');
    const entries = result.logs.map(log => charge(log));
    return { entries, bytes: retained.bytes - rangeStartBytes };
  }
  let limit: number = INFISICAL_AUDIT_PAGE_LIMIT;
  let unstableAttempts = 0;
  while (unstableAttempts < 2) {
    retained.bytes = rangeStartBytes;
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
        const entries = [...byId.values()];
        return { entries, bytes: retained.bytes - rangeStartBytes };
      }
      const again = await pageAt(0, limit);
      const againIds = again.logs.map(log => log.id);
      const stable =
        !duplicated &&
        again.more === firstPageMore &&
        againIds.length === firstPageIds.length &&
        againIds.every((id, index) => id === firstPageIds[index]);
      if (stable) {
        const entries = [...byId.values()];
        return { entries, bytes: retained.bytes - rangeStartBytes };
      }
      unstableAttempts++;
    } catch (error) {
      // A raw page over the read bound: retry the whole walk at half the page limit. Only
      // a single event over the bound (limit already 1) is permanently unexportable. A page
      // cap `size` is about count, not bytes: halving cannot help it (the event cap scales).
      const oversizedPage =
        !budgetExceeded &&
        !capReached &&
        error instanceof InfisicalAuditFetchError &&
        error.stage === 'size' &&
        limit > 1;
      if (!oversizedPage) {
        retained.bytes = rangeStartBytes;
        throw error;
      }
      retained.bytes = rangeStartBytes;
      limit = Math.max(1, Math.floor(limit / 2));
    }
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
  retained: { bytes: number }
): Promise<RangeResult> {
  const queryEndMs = Math.min(toMs + INFISICAL_AUDIT_OVERLAP_MS, windowEndMs);
  const spanMs = toMs - fromMs;
  try {
    const result = await fetchRange(
      baseUrl,
      token,
      fromMs,
      queryEndMs,
      http,
      budget,
      spanMs <= INFISICAL_AUDIT_MIN_SPAN_MS,
      retained
    );
    // `fetchRange` charged each unique row against the remaining budget before retaining it;
    // a discarded parent probe charged nothing, so the retained total is already exact.
    return result;
  } catch (error) {
    const stage = error instanceof InfisicalAuditFetchError ? error.stage : null;
    const splittable = stage === 'split' || stage === 'size';
    if (!splittable) throw error;
    if (spanMs <= INFISICAL_AUDIT_MIN_SPAN_MS) {
      throw new InfisicalAuditFetchError('size');
    }
    const mid = fromMs + Math.floor((toMs - fromMs) / 2);
    const left = await fetchAdaptive(
      baseUrl,
      token,
      fromMs,
      mid,
      windowEndMs,
      http,
      budget,
      retained
    );
    const right = await fetchAdaptive(
      baseUrl,
      token,
      mid,
      toMs,
      windowEndMs,
      http,
      budget,
      retained
    );
    return { entries: [...left.entries, ...right.entries], bytes: left.bytes + right.bytes };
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
  const retained = { bytes: 0 };
  const fetched = await fetchAdaptive(
    baseUrl,
    token,
    from.getTime(),
    to.getTime(),
    to.getTime(),
    http,
    budget,
    retained
  );
  const byId = new Map<string, SerializedLog>();
  for (const entry of fetched.entries) {
    if (!byId.has(entry.log.id)) byId.set(entry.log.id, entry);
  }
  const entries = [...byId.values()].sort((left, right) => left.log.id.localeCompare(right.log.id));
  const jsonl = entries.length === 0 ? '' : `${entries.map(entry => entry.line).join('\n')}\n`;
  return { logs: entries.map(entry => entry.log), jsonl, bytes: retained.bytes };
}

const SanitizedLogSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  eventType: z.string().min(1).max(128),
  eventClass: z.enum(EVENT_CLASSES),
  actorType: z.string().min(1).max(64),
  actorId: z.string().max(128).nullable(),
  orgId: z.string().max(64).nullable(),
  projectId: z.string().max(128).nullable(),
  projectName: z.string().max(256).nullable(),
  userAgentType: z.string().max(64).nullable(),
  environment: z.string().max(64).nullable(),
  secretPath: z.string().max(512).nullable(),
  secretKey: z.string().max(256).nullable(),
  secretVersion: z.number().int().min(0).nullable(),
});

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

export const INFISICAL_JWT_AUTH_LOGIN_PATH = '/api/v1/auth/jwt-auth/login';
const INFISICAL_JWT_AUTH_MAX_RESPONSE_BYTES = 64 * 1024;
const JwtAuthLoginResponseSchema = z.object({ accessToken: z.string().min(1) });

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

  const url = `${baseUrl.replace(/\/+$/, '')}${INFISICAL_JWT_AUTH_LOGIN_PATH}`;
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
          payload = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new InfisicalAuditAuthError('oidc_login_invalid_response');
        }
        const parsed = JwtAuthLoginResponseSchema.safeParse(payload);
        if (!parsed.success) throw new InfisicalAuditAuthError('oidc_login_invalid_response');
        return parsed.data.accessToken;
      }
    );
  } catch (error) {
    if (error instanceof InfisicalAuditAuthError) throw error;
    throw new InfisicalAuditAuthError('oidc_login_fetch_failed');
  }
}
