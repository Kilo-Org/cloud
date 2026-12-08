import { SecretUnavailableError } from '@kilocode/secrets-client';
import { getRegistryDOStub, type InfisicalAuditCursor } from './dos/RegistryDO';
import type { Env } from './env';
import { gzipText, putImmutable, readAtMost } from './relay/archive';
import { ingestAuditEvents } from './relay/axiom';
import {
  INFISICAL_AUDIT_ARCHIVE_PREFIX,
  INFISICAL_AUDIT_DEFAULT_URL,
  INFISICAL_AUDIT_TOKEN_SECRET,
  addUtcDays,
  addUtcHours,
  createFetchBudget,
  fetchInfisicalAuditWindow,
  infisicalAuditEvent,
  infisicalDailyKey,
  infisicalExportErrorDetail,
  infisicalHourlyKey,
  infisicalJsonl,
  parseInfisicalJsonl,
  sha256Hex,
  utcDayStart,
  utcHourStart,
  type FetchBudget,
  type SanitizedInfisicalAuditLog,
} from './relay/infisical-audit';
import { secretsFor } from './secrets';

/**
 * The scheduled half of IMP-04: hourly and daily immutable R2 archives of the
 * Infisical EU organization audit log, forwarded to the `kilo-audit` dataset.
 *
 * The cron runs at `10 * * * *`. The first run persists an anchor before any
 * delivery, so a failed first export is retried instead of being skipped when
 * the wall clock advances. Each run exports the previous complete UTC hour and
 * every hour the checkpoint missed, then reconciles the two most recent closed
 * UTC days. A daily window is assembled from resumable per-hour parts, so a run
 * that exhausts its subrequest or wall-time budget resumes on the next cron
 * instead of timing out.
 *
 * The R2 key is `infisical-audit/{hourly,daily}/<window>-<sha256>.jsonl.gz` and
 * the write is create-only. The checkpoint lives in the `AUDIT_REGISTRY`
 * Durable Object and records the last Axiom-delivered digest per archive key, so
 * re-reconciling an unchanged day never re-ingests it.
 *
 * Before the read-only token is provisioned the exporter logs one
 * `infisical_audit.export_skipped` line and does nothing: deploying the cron
 * ahead of the secret is safe.
 */

/** One missed hourly run catches up in a single later run; the bound keeps a cold start cheap. */
const MAX_HOURS_PER_RUN = 24;
/** The daily object is a backstop for late-visible events; a week of catch-up is enough. */
const MAX_DAYS_PER_RUN = 7;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** R2 archive read bounds: compressed before inflating, inflated before decoding. */
const MAX_ARCHIVE_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 32 * 1024 * 1024;
/** How many delivered window digests the checkpoint keeps. */
const MAX_DIGEST_HISTORY = 200;

export type InfisicalAuditExportResult =
  | { status: 'skipped'; reason: string }
  | { status: 'ok'; hours: number; days: number; deferred: boolean }
  | { status: 'failed'; detail: string };

type WindowKind = 'hourly' | 'daily';

type WindowExport = {
  events: number;
  bytes: number;
  archive: 'written' | 'existing';
  axiom: 'ok' | 'skipped';
  key: string;
};

const AXIOM_TOKEN_SECRET = 'AUDIT_RELAY_AXIOM_TOKEN';
/** The audit relay's own per-message bound, so one window posts bounded requests. */
const AXIOM_EVENTS_PER_POST = 500;

function environmentFor(
  env: Pick<Env, 'AUDIT_ENVIRONMENT'>
): 'development' | 'staging' | 'production' {
  if (env.AUDIT_ENVIRONMENT === 'production') return 'production';
  if (env.AUDIT_ENVIRONMENT === 'staging') return 'staging';
  return 'development';
}

/** A checkpoint is a window start; a malformed stored value restarts the bounded catch-up. */
function cursorDate(value: string | null): Date | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function windowKey(kind: WindowKind, from: Date, digest: string): string {
  return kind === 'hourly' ? infisicalHourlyKey(from, digest) : infisicalDailyKey(from, digest);
}

/** The resumable per-hour parts of one daily window. */
function dailyPartPrefix(day: Date, hour: Date): string {
  return `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily-parts/${day.toISOString().slice(0, 10)}/${hour
    .toISOString()
    .slice(0, 13)}-`;
}

/**
 * Reads and inflates a gzip body with BOTH bounds applied while streaming: the
 * compressed bytes are capped before inflating, and the inflated bytes are
 * capped by the splice. Never an unbounded `.text()`.
 */
async function readInflatedText(
  body: ReadableStream<unknown>,
  compressedLimit: number,
  expandedLimit: number
): Promise<string | null> {
  const compressed = await readAtMost(body, compressedLimit);
  if (compressed === null) return null;
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });
  const inflated = await readAtMost(
    source.pipeThrough(new DecompressionStream('gzip')),
    expandedLimit
  );
  if (inflated === null) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(inflated);
  } catch {
    return null;
  }
}

/** Fails visibly when an existing key holds something other than this JSONL. */
async function verifyExisting(env: Env, key: string, jsonl: string): Promise<void> {
  const stored = await env.AUDIT_ARCHIVE.get(key);
  if (stored === null) throw new Error('archive_conflict:missing');
  const text = await readInflatedText(
    stored.body,
    MAX_ARCHIVE_COMPRESSED_BYTES,
    MAX_ARCHIVE_EXPANDED_BYTES
  );
  if (text !== jsonl) throw new Error('archive_conflict:content');
}

/** Archives one window and forwards its events, skipping an unchanged Axiom copy. */
async function archiveWindow(
  env: Env,
  kind: WindowKind,
  from: Date,
  logs: readonly SanitizedInfisicalAuditLog[],
  bytes: number,
  cursor: InfisicalAuditCursor,
  http: typeof fetch
): Promise<WindowExport> {
  const jsonl = infisicalJsonl(logs);
  const body = await gzipText(jsonl);
  const digest = await sha256Hex(new TextEncoder().encode(jsonl));
  const key = windowKey(kind, from, digest);
  const digestKey = `${kind}:${from.toISOString()}`;
  const archive = await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');
  if (archive === 'existing') await verifyExisting(env, key, jsonl);

  let axiom: 'ok' | 'skipped' = 'skipped';
  if (logs.length > 0) {
    if (cursor.axiomDigests[digestKey] === digest) {
      axiom = 'skipped';
    } else {
      const axiomToken = await secretsFor(env).get(AXIOM_TOKEN_SECRET);
      const events = logs.map(log => infisicalAuditEvent(log, environmentFor(env)));
      for (let start = 0; start < events.length; start += AXIOM_EVENTS_PER_POST) {
        const batch = events.slice(start, start + AXIOM_EVENTS_PER_POST);
        const ingest = await ingestAuditEvents(
          { url: env.AXIOM_URL, dataset: env.AXIOM_DATASET, token: axiomToken },
          batch,
          http
        );
        if (ingest.kind !== 'ok') {
          const detail =
            ingest.kind === 'refused' || ingest.kind === 'payload_rejected'
              ? `http_${ingest.status}`
              : ingest.detail;
          throw new Error(`axiom_${ingest.kind}:${detail}`);
        }
      }
      axiom = 'ok';
      cursor.axiomDigests[digestKey] = digest;
      const keys = Object.keys(cursor.axiomDigests);
      for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_DIGEST_HISTORY))) {
        delete cursor.axiomDigests[stale];
      }
    }
  }
  return { events: logs.length, bytes, archive, axiom, key };
}

/** The newest resumable part for one hour of a day, or null. */
async function readDailyPart(
  env: Env,
  day: Date,
  hour: Date
): Promise<SanitizedInfisicalAuditLog[] | null> {
  const listed = await env.AUDIT_ARCHIVE.list({
    prefix: dailyPartPrefix(day, hour),
    limit: 8,
  });
  const newest = listed.objects.sort(
    (left, right) => right.uploaded.getTime() - left.uploaded.getTime()
  )[0];
  if (newest === undefined) return null;
  const stored = await env.AUDIT_ARCHIVE.get(newest.key);
  if (stored === null) return null;
  const text = await readInflatedText(
    stored.body,
    MAX_ARCHIVE_COMPRESSED_BYTES,
    MAX_ARCHIVE_EXPANDED_BYTES
  );
  if (text === null) throw new Error('daily_part_corrupt');
  return parseInfisicalJsonl(text);
}

/** Writes one resumable part create-only; an identical existing part is verified. */
async function writeDailyPart(
  env: Env,
  day: Date,
  hour: Date,
  logs: readonly SanitizedInfisicalAuditLog[]
): Promise<void> {
  const jsonl = infisicalJsonl(logs);
  const body = await gzipText(jsonl);
  const digest = await sha256Hex(new TextEncoder().encode(jsonl));
  const key = `${dailyPartPrefix(day, hour)}${digest}.jsonl.gz`;
  const stored = await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');
  if (stored === 'existing') await verifyExisting(env, key, jsonl);
}

/** Log a window outcome without its URLs or token. */
function logWindow(kind: WindowKind, from: Date, result: WindowExport): void {
  console.log(
    JSON.stringify({
      event: 'infisical_audit.window_exported',
      window: kind,
      from: from.toISOString(),
      events: result.events,
      bytes: result.bytes,
      archive: result.archive,
      axiom: result.axiom,
    })
  );
}

function logFailure(kind: WindowKind, from: Date, error: unknown): void {
  console.error(
    JSON.stringify({
      event: 'infisical_audit.export_failed',
      window: kind,
      from: from.toISOString(),
      error: infisicalExportErrorDetail(error),
    })
  );
}

function isDeferred(error: unknown): boolean {
  return infisicalExportErrorDetail(error) === 'InfisicalAuditFetchError:budget';
}

/** Persists the checkpoint after every window, so a crash resumes at the next one. */
async function saveCursor(env: Env, cursor: InfisicalAuditCursor): Promise<void> {
  await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
}

/**
 * One scheduled run. `now` and `http` are injected for tests; production passes
 * neither. A missing token or a disabled flag returns `skipped`; an STS failure
 * throws; a budget exhaustion defers the remaining windows to the next cron.
 */
export async function runInfisicalAuditExport(
  env: Env,
  now: Date = new Date(),
  http: typeof fetch = fetch
): Promise<InfisicalAuditExportResult> {
  if (env.INFISICAL_AUDIT_EXPORT_ENABLED === 'false') {
    return { status: 'skipped', reason: 'disabled' };
  }

  let token: string;
  try {
    token = await secretsFor(env).get(INFISICAL_AUDIT_TOKEN_SECRET);
  } catch (error) {
    // Only an unprovisioned name is a normal pre-provisioning state. A policy
    // mismatch, an STS outage or a denied bundle fails the scheduled run so it
    // is visible and retried instead of silently exporting nothing forever.
    if (error instanceof SecretUnavailableError && error.reason === 'missing') {
      console.log(JSON.stringify({ event: 'infisical_audit.export_skipped', reason: 'missing' }));
      return { status: 'skipped', reason: 'missing' };
    }
    throw error;
  }
  if (token.trim() === '') {
    console.log(JSON.stringify({ event: 'infisical_audit.export_skipped', reason: 'empty' }));
    return { status: 'skipped', reason: 'empty' };
  }

  const registry = getRegistryDOStub(env);
  const cursor = await registry.readInfisicalAuditCursor();
  const baseUrl = env.INFISICAL_AUDIT_URL ?? INFISICAL_AUDIT_DEFAULT_URL;
  const previousHour = addUtcHours(utcHourStart(now), -1);
  const yesterday = addUtcDays(utcDayStart(now), -1);
  const budget: FetchBudget = createFetchBudget();

  let hours = 0;
  let days = 0;
  let deferred = false;
  let failure: string | null = null;

  // Persist the first anchor before any delivery, so a failed first export is
  // retried at the same window instead of being skipped as the clock advances.
  if (cursor.hourlyAnchor === null) {
    cursor.hourlyAnchor = previousHour.toISOString();
    await saveCursor(env, cursor);
  }
  const storedHour = cursorDate(cursor.hourlyThrough);
  const hourlyAnchor = cursorDate(cursor.hourlyAnchor) ?? previousHour;
  let nextHour = storedHour === null ? hourlyAnchor : addUtcHours(storedHour, 1);
  while (nextHour.getTime() <= previousHour.getTime() && hours < MAX_HOURS_PER_RUN) {
    const windowEnd = addUtcHours(nextHour, 1);
    try {
      const fetched = await fetchInfisicalAuditWindow(
        baseUrl,
        token,
        nextHour,
        windowEnd,
        http,
        budget
      );
      const result = await archiveWindow(
        env,
        'hourly',
        nextHour,
        fetched.logs,
        fetched.bytes,
        cursor,
        http
      );
      logWindow('hourly', nextHour, result);
      hours += 1;
      cursor.hourlyThrough = nextHour.toISOString();
      await saveCursor(env, cursor);
      nextHour = windowEnd;
    } catch (error) {
      logFailure('hourly', nextHour, error);
      if (isDeferred(error)) {
        deferred = true;
        break;
      }
      // Keep going: the daily reconciliation is independent and must not be
      // blocked by one bad hourly window.
      failure = infisicalExportErrorDetail(error);
      break;
    }
  }

  const reconcileFrom = addUtcDays(yesterday, -1);
  if (cursor.dailyAnchor === null) {
    cursor.dailyAnchor = reconcileFrom.toISOString();
    await saveCursor(env, cursor);
  }
  const storedDay = cursorDate(cursor.dailyThrough);
  const dailyAnchor = cursorDate(cursor.dailyAnchor) ?? reconcileFrom;
  // Catch up every missed day, then always re-reconcile the two most recent
  // closed days, so a late-visible event is archived even after the day moved on.
  let nextDay =
    storedDay === null
      ? dailyAnchor
      : storedDay.getTime() < reconcileFrom.getTime()
        ? addUtcDays(storedDay, 1)
        : reconcileFrom;
  while (!deferred && nextDay.getTime() <= yesterday.getTime() && days < MAX_DAYS_PER_RUN) {
    const dayEnd = addUtcDays(nextDay, 1);
    try {
      const collected: SanitizedInfisicalAuditLog[] = [];
      let wholeDayFetched = false;
      let bytes = 0;
      const resumeAt =
        cursor.dailyProgress?.day === nextDay.toISOString()
          ? new Date(cursor.dailyProgress.nextHour)
          : nextDay;

      // A normal day is one whole-day query; only a page-cap or budget hit falls
      // back to the resumable per-hour parts.
      if (cursor.dailyProgress?.day !== nextDay.toISOString()) {
        try {
          const whole = await fetchInfisicalAuditWindow(
            baseUrl,
            token,
            nextDay,
            dayEnd,
            http,
            budget
          );
          collected.push(...whole.logs);
          bytes = whole.bytes;
          wholeDayFetched = true;
        } catch (error) {
          if (!isDeferred(error)) throw error;
          // The whole-day query exhausted the run budget. Mark the day so the
          // next cron resumes in per-hour parts instead of repeating the attempt.
          cursor.dailyProgress = {
            day: nextDay.toISOString(),
            nextHour: nextDay.toISOString(),
          };
          await saveCursor(env, cursor);
        }
      }

      for (let at = nextDay.getTime(); !wholeDayFetched && at < dayEnd.getTime(); at += HOUR_MS) {
        const hour = new Date(at);
        const reused =
          hour.getTime() < resumeAt.getTime() ? await readDailyPart(env, nextDay, hour) : null;
        let hourLogs = reused;
        if (hourLogs === null) {
          const fetched = await fetchInfisicalAuditWindow(
            baseUrl,
            token,
            hour,
            addUtcHours(hour, 1),
            http,
            budget
          );
          hourLogs = fetched.logs;
          bytes += fetched.bytes;
          await writeDailyPart(env, nextDay, hour, hourLogs);
        }
        collected.push(...hourLogs);
        cursor.dailyProgress = {
          day: nextDay.toISOString(),
          nextHour: addUtcHours(hour, 1).toISOString(),
        };
        await saveCursor(env, cursor);
      }
      const result = await archiveWindow(env, 'daily', nextDay, collected, bytes, cursor, http);
      logWindow('daily', nextDay, result);
      days += 1;
      cursor.dailyThrough = nextDay.toISOString();
      cursor.dailyProgress = null;
      await saveCursor(env, cursor);
      nextDay = dayEnd;
    } catch (error) {
      logFailure('daily', nextDay, error);
      if (isDeferred(error)) {
        deferred = true;
        break;
      }
      failure = failure ?? infisicalExportErrorDetail(error);
      break;
    }
  }

  if (failure !== null) return { status: 'failed', detail: failure };
  return { status: 'ok', hours, days, deferred };
}

/** The WORM key prefixes a test or operator reads back. */
export const INFISICAL_AUDIT_EXPORT_PREFIXES = {
  hourly: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly/`,
  daily: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily/`,
  dailyParts: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily-parts/`,
} as const;
