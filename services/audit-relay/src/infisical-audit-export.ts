import { SecretUnavailableError } from '@kilocode/secrets-client';
import { getRegistryDOStub } from './dos/RegistryDO';
import type { Env } from './env';
import { gzipText, putImmutable } from './relay/archive';
import { ingestAuditEvents } from './relay/axiom';
import {
  INFISICAL_AUDIT_ARCHIVE_PREFIX,
  INFISICAL_AUDIT_DEFAULT_URL,
  INFISICAL_AUDIT_TOKEN_SECRET,
  addUtcDays,
  addUtcHours,
  fetchInfisicalAuditWindow,
  infisicalAuditEvent,
  infisicalDailyKey,
  infisicalExportErrorDetail,
  infisicalHourlyKey,
  infisicalJsonl,
  sha256Hex,
  utcDayStart,
  utcHourStart,
} from './relay/infisical-audit';
import { secretsFor } from './secrets';

/**
 * The scheduled half of IMP-04: hourly and daily immutable R2 archives of the
 * Infisical EU organization audit log, forwarded to the `kilo-audit` dataset.
 *
 * The cron runs at `10 * * * *`. Each run exports the previous complete UTC
 * hour, plus every hour the checkpoint missed (bounded), and the previous UTC
 * day the same way. The R2 key is `infisical-audit/{hourly,daily}/<window>
 * -<sha256>.jsonl.gz` and the write is create-only, so a retry of the same
 * window writes nothing and cannot lose or rewrite an event. The checkpoint
 * lives in the `AUDIT_REGISTRY` Durable Object and advances only after both the
 * R2 write and the Axiom receipt, so a sink outage retries the window.
 *
 * Before the read-only token is provisioned the exporter logs one
 * `infisical_audit.export_skipped` line and does nothing: deploying the cron
 * ahead of the secret is safe.
 */

/** One missed hourly run catches up in a single later run; the bound keeps a cold start cheap. */
const MAX_HOURS_PER_RUN = 24;
/** The daily object is a backstop for late-visible events; a week of catch-up is enough. */
const MAX_DAYS_PER_RUN = 7;

export type InfisicalAuditExportResult =
  | { status: 'skipped'; reason: string }
  | { status: 'ok'; hours: number; days: number }
  | { status: 'failed'; detail: string };

type WindowKind = 'hourly' | 'daily';

type Window = {
  kind: WindowKind;
  /** Inclusive UTC window start. */
  from: Date;
  /** Exclusive window end; the API query stops 1 ms before it. */
  to: Date;
};

type WindowExport = {
  events: number;
  archive: 'written' | 'existing';
  axiom: 'ok' | 'skipped';
  key: string;
};

const AXIOM_TOKEN_SECRET = 'AUDIT_RELAY_AXIOM_TOKEN';
/** The audit relay's own per-message bound, so one window posts bounded requests. */
const AXIOM_EVENTS_PER_POST = 500;

function environmentFor(env: Pick<Env, 'AUDIT_ENVIRONMENT'>): 'development' | 'staging' | 'production' {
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

/**
 * Archives one window and forwards its events. R2 first: a failed Axiom post
 * leaves the immutable copy in place and the retry replays only the forward.
 */
async function exportWindow(
  env: Env,
  token: string,
  baseUrl: string,
  window: Window,
  http: typeof fetch
): Promise<WindowExport> {
  // `endDate` is compared inclusively by the API, so stop one millisecond short
  // of the next window: an event can never land in two archive objects.
  const queryEnd = new Date(window.to.getTime() - 1);
  const logs = await fetchInfisicalAuditWindow(baseUrl, token, window.from, queryEnd, http);
  const jsonl = infisicalJsonl(logs);
  const body = await gzipText(jsonl);
  const digest = await sha256Hex(new TextEncoder().encode(jsonl));
  const key = windowKey(window.kind, window.from, digest);
  const archive = await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');

  let axiom: 'ok' | 'skipped' = 'skipped';
  if (logs.length > 0) {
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
  }
  return { events: logs.length, archive, axiom, key };
}

/** Log a window outcome without its URLs or token. */
function logWindow(kind: WindowKind, from: Date, result: WindowExport): void {
  console.log(
    JSON.stringify({
      event: 'infisical_audit.window_exported',
      window: kind,
      from: from.toISOString(),
      events: result.events,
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

/**
 * One scheduled run. `now` and `http` are injected for tests; production passes
 * neither. Never throws for a missing token or a disabled flag.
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
    const reason = error instanceof SecretUnavailableError ? error.reason : 'unavailable';
    console.log(JSON.stringify({ event: 'infisical_audit.export_skipped', reason }));
    return { status: 'skipped', reason };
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

  let hours = 0;
  let days = 0;
  let failure: string | null = null;

  const storedHour = cursorDate(cursor.hourlyThrough);
  let nextHour = storedHour === null ? previousHour : addUtcHours(storedHour, 1);
  while (nextHour.getTime() <= previousHour.getTime() && hours < MAX_HOURS_PER_RUN) {
    const window: Window = { kind: 'hourly', from: nextHour, to: addUtcHours(nextHour, 1) };
    try {
      const result = await exportWindow(env, token, baseUrl, window, http);
      logWindow('hourly', nextHour, result);
      hours += 1;
      await registry.writeInfisicalAuditCursor({
        hourlyThrough: nextHour.toISOString(),
        dailyThrough: cursor.dailyThrough,
      });
      cursor.hourlyThrough = nextHour.toISOString();
      nextHour = window.to;
    } catch (error) {
      logFailure('hourly', nextHour, error);
      failure = infisicalExportErrorDetail(error);
      break;
    }
  }

  const storedDay = cursorDate(cursor.dailyThrough);
  let nextDay = storedDay === null ? yesterday : addUtcDays(storedDay, 1);
  while (
    failure === null &&
    nextDay.getTime() <= yesterday.getTime() &&
    days < MAX_DAYS_PER_RUN
  ) {
    const window: Window = { kind: 'daily', from: nextDay, to: addUtcDays(nextDay, 1) };
    try {
      const result = await exportWindow(env, token, baseUrl, window, http);
      logWindow('daily', nextDay, result);
      days += 1;
      await registry.writeInfisicalAuditCursor({
        hourlyThrough: cursor.hourlyThrough,
        dailyThrough: nextDay.toISOString(),
      });
      cursor.dailyThrough = nextDay.toISOString();
      nextDay = window.to;
    } catch (error) {
      logFailure('daily', nextDay, error);
      failure = infisicalExportErrorDetail(error);
      break;
    }
  }

  if (failure !== null) return { status: 'failed', detail: failure };
  return { status: 'ok', hours, days };
}

/** The WORM key prefixes a test or operator reads back. */
export const INFISICAL_AUDIT_EXPORT_PREFIXES = {
  hourly: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly/`,
  daily: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily/`,
} as const;
