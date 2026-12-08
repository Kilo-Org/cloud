import type { AuditEvent } from '@kilocode/sts-contracts';
import { z } from 'zod';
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
 * actor's email, username and permission blocks, `expiresAt`/`updatedAt`, and
 * every event-metadata field outside the four secret identifiers are dropped.
 * Infisical event metadata can carry a secret value for a batch event, so no
 * arbitrary metadata field is ever archived or forwarded.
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
/** A window above this many pages is reported and retried, never half-exported. */
export const INFISICAL_AUDIT_MAX_PAGES = 20;
export const INFISICAL_AUDIT_TIMEOUT_MS = 10_000;

const EVENT_CLASSES = ['management', 'authentication', 'authorization', 'data-access'] as const;

const AuditLogSchema = z.object({
  id: z.uuid(),
  ipAddress: z.string().max(64).nullish(),
  userAgentType: z.string().max(64).nullish(),
  createdAt: z.iso.datetime(),
  orgId: z.string().max(64).nullish(),
  projectId: z.string().max(128).nullish(),
  projectName: z.string().max(256).nullish(),
  event: z.object({
    type: z.string().min(1).max(128),
    class: z.enum(EVENT_CLASSES),
    metadata: z.unknown().optional(),
  }),
  actor: z.object({
    type: z.string().min(1).max(64),
    metadata: z.unknown().optional(),
  }),
});

const AuditLogsResponseSchema = z.object({ auditLogs: z.array(z.unknown()) });

const SecretMetadataSchema = z.object({
  environment: z.string().max(64).optional(),
  secretPath: z.string().max(512).optional(),
  secretKey: z.string().max(256).optional(),
  secretVersion: z.number().int().min(0).optional(),
});

const ActorMetadataSchema = z.object({
  userId: z.string().min(1).max(128).optional(),
  identityId: z.string().min(1).max(128).optional(),
});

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
  ipAddress: string | null;
  userAgentType: string | null;
  environment: string | null;
  secretPath: string | null;
  secretKey: string | null;
  secretVersion: number | null;
};

function stringOrNull(value: string | null | undefined): string | null {
  return value === null || value === undefined || value === '' ? null : value;
}

/** One raw API entry, or null when it is not the documented shape. */
export function sanitizeInfisicalAuditLog(raw: unknown): SanitizedInfisicalAuditLog | null {
  const parsed = AuditLogSchema.safeParse(raw);
  if (!parsed.success) return null;
  const log = parsed.data;
  const secrets = SecretMetadataSchema.safeParse(log.event.metadata);
  const actor = ActorMetadataSchema.safeParse(log.actor.metadata);
  const secret = secrets.success ? secrets.data : {};
  const identity = actor.success ? actor.data : {};
  return {
    id: log.id,
    createdAt: log.createdAt,
    eventType: log.event.type,
    eventClass: log.event.class,
    actorType: log.actor.type,
    // Never the email or username: the machine id is enough to correlate.
    actorId: stringOrNull(identity.userId ?? identity.identityId),
    orgId: stringOrNull(log.orgId),
    projectId: stringOrNull(log.projectId),
    projectName: stringOrNull(log.projectName),
    ipAddress: stringOrNull(log.ipAddress),
    userAgentType: stringOrNull(log.userAgentType),
    environment: stringOrNull(secret.environment),
    secretPath: stringOrNull(secret.secretPath),
    secretKey: stringOrNull(secret.secretKey),
    secretVersion: secret.secretVersion ?? null,
  };
}

/**
 * The CloudEvents/OCSF envelope for one sanitized log. The `id` is the
 * Infisical log id, so a retried window dedupes at query time on `id`.
 */
export function infisicalAuditEvent(
  log: SanitizedInfisicalAuditLog,
  environment: 'development' | 'staging' | 'production'
): AuditEvent {
  const outcome = log.eventType.includes('failed') ? 'failure' : 'success';
  const attributes: Record<string, string | number> = {};
  const set = (key: string, value: string | null) => {
    if (value === null) return;
    attributes[key] = value.length > 512 ? value.slice(0, 512) : value;
  };
  set('eventClass', log.eventClass);
  set('actorType', log.actorType);
  set('orgId', log.orgId);
  set('projectId', log.projectId);
  set('projectName', log.projectName);
  set('ipAddress', log.ipAddress);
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
        kind: log.actorType === 'user' ? 'user' : log.actorType === 'identity' ? 'service' : 'system',
        id: log.actorId ?? log.actorType,
      },
      attributes,
    },
  };
}

/** `2026-12-08T13` for the hour's start, and the matching key part. */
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
  /** False means the last page was short: the window is complete. */
  more: boolean;
};

export class InfisicalAuditFetchError extends Error {
  readonly stage: 'request' | 'status' | 'body';

  constructor(stage: 'request' | 'status' | 'body') {
    super(`Infisical audit export failed at ${stage}`);
    this.name = 'InfisicalAuditFetchError';
    this.stage = stage;
  }
}

/**
 * One page of the organization's audit log for `[from, to]` (millisecond
 * precision). The token is sent in the `Authorization` header only and is never
 * part of a log line or an error.
 */
export async function fetchInfisicalAuditPage(
  baseUrl: string,
  token: string,
  from: Date,
  to: Date,
  offset: number,
  http: typeof fetch = fetch
): Promise<InfisicalPage> {
  const url = new URL(INFISICAL_AUDIT_PATH, baseUrl);
  url.searchParams.set('startDate', from.toISOString());
  url.searchParams.set('endDate', to.toISOString());
  url.searchParams.set('offset', String(offset));
  url.searchParams.set('limit', String(INFISICAL_AUDIT_PAGE_LIMIT));

  let payload: unknown;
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
        try {
          return (await response.json()) as unknown;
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
  for (const raw of parsed.data.auditLogs) {
    const sanitized = sanitizeInfisicalAuditLog(raw);
    if (sanitized !== null) logs.push(sanitized);
  }
  return { logs, more: parsed.data.auditLogs.length >= INFISICAL_AUDIT_PAGE_LIMIT };
}

/**
 * Every sanitized log in `[from, to]`. Throws when a window exceeds the page
 * budget: a half-exported window must not advance the checkpoint.
 */
export async function fetchInfisicalAuditWindow(
  baseUrl: string,
  token: string,
  from: Date,
  to: Date,
  http: typeof fetch = fetch
): Promise<SanitizedInfisicalAuditLog[]> {
  const logs: SanitizedInfisicalAuditLog[] = [];
  for (let page = 0; page < INFISICAL_AUDIT_MAX_PAGES; page += 1) {
    const result = await fetchInfisicalAuditPage(
      baseUrl,
      token,
      from,
      to,
      page * INFISICAL_AUDIT_PAGE_LIMIT,
      http
    );
    logs.push(...result.logs);
    if (!result.more) return logs;
  }
  throw new InfisicalAuditFetchError('body');
}

/** An error class name only; a URL or body could carry tenant data. */
export function infisicalExportErrorDetail(error: unknown): string {
  if (error instanceof InfisicalAuditFetchError) return `${error.name}:${error.stage}`;
  return errorName(error);
}
