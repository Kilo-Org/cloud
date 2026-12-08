import { SecretUnavailableError } from '@kilocode/secrets-client';
import { z } from 'zod';
import {
  getRegistryDOStub,
  type DailyGap,
  type DailyProgress,
  type FailedHour,
  type InfisicalAuditCursor,
} from './dos/RegistryDO';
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
  infisicalExportErrorDetail,
  infisicalHourlyKey,
  infisicalJsonl,
  parseInfisicalJsonl,
  sha256Hex,
  utcDayStart,
  utcHourStart,
  InfisicalAuditFetchError,
  type FetchBudget,
  type SanitizedInfisicalAuditLog,
} from './relay/infisical-audit';
import { secretsFor } from './secrets';

/**
 * The scheduled half of IMP-04: immutable hourly archives of the Infisical EU
 * organization audit log, a per-day manifest over resumable hourly parts, and a
 * forward to the `kilo-audit` dataset.
 *
 * The cron runs at `10 * * * *`. The first run persists an anchor before any
 * delivery, so a failed first export is retried instead of skipped when the
 * clock advances. A daily window is one manifest plus 24 exact hourly part
 * objects; a run never holds more than one hour of events in memory, and the
 * checkpoint stores each part's exact R2 key and digest so a resume never
 * guesses from a listing.
 *
 * The checkpoint lives in the `AUDIT_REGISTRY` Durable Object and records the
 * Axiom digest per part, so re-reconciling an unchanged part never re-ingests
 * it. A shared subrequest/wall-time budget stops the run cleanly (a defers is
 * retried on the next cron), and every R2, Axiom and checkpoint operation is
 * inside that deadline.
 *
 * Before the read-only token is provisioned the exporter logs one
 * `infisical_audit.export_skipped` line and does nothing.
 */

const MAX_HOURS_PER_RUN = 24;
const MAX_DAYS_PER_RUN = 7;
/** R2 archive read bounds: compressed before inflating, inflated before decoding. */
const MAX_ARCHIVE_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_DIGEST_HISTORY = 200;
/** The oldest hourly window may defer twice; the third attempt fails visibly. */
const MAX_HOURLY_DEFERRALS = 2;
/** Each gap stream stops scanning rather than evicting an unresolved gap. */
const MAX_GAPS = 200;

export type InfisicalAuditExportResult =
  | { status: 'skipped'; reason: string }
  | { status: 'ok'; hours: number; days: number; deferred: boolean }
  | { status: 'incomplete'; hours: number; days: number; gaps: number }
  | { status: 'failed'; detail: string };

type PartEntry = { key: string; digest: string; events: number; posted: boolean };

/** An archive-cap failure after a successful fetch, carrying the observed rows. */
class ObservedGapError extends Error {
  readonly observedEvents: number;
  readonly sampleEventIds: string[];
  constructor(observedEvents: number, sampleEventIds: string[] = []) {
    super('observed_gap');
    this.name = 'ObservedGapError';
    this.observedEvents = observedEvents;
    this.sampleEventIds = sampleEventIds;
  }
}

type WindowExport = {
  events: number;
  eventIds: string[];
  bytes: number;
  archive: 'written' | 'existing';
  axiom: 'ok' | 'skipped';
  key: string;
};

const AXIOM_TOKEN_SECRET = 'AUDIT_RELAY_AXIOM_TOKEN';
const AXIOM_EVENTS_PER_POST = 500;

function environmentFor(
  env: Pick<Env, 'AUDIT_ENVIRONMENT'>
): 'development' | 'staging' | 'production' {
  if (env.AUDIT_ENVIRONMENT === 'production') return 'production';
  if (env.AUDIT_ENVIRONMENT === 'staging') return 'staging';
  return 'development';
}

function cursorDate(value: string | null): Date | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function dayKey(day: Date): string {
  return day.toISOString().slice(0, 10);
}

function dailyDir(day: Date): string {
  return `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily/${dayKey(day)}/`;
}

function dailyPartKey(day: Date, hour: string, digest: string): string {
  return `${dailyDir(day)}hour-${hour}-${digest}.jsonl.gz`;
}

function manifestKey(day: Date, digest: string): string {
  return `${dailyDir(day)}manifest-${digest}.json`;
}

function hourLabel(hour: Date): string {
  return hour.toISOString().slice(11, 13);
}

function assertDeadline(budget: FetchBudget): void {
  if (Date.now() >= budget.deadline) throw new InfisicalAuditFetchError('budget');
}

/** Reads and inflates a gzip body with both bounds applied while streaming. */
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

/** Fails visibly when an existing key holds something other than this body. */
async function verifyExisting(
  env: Env,
  key: string,
  expected: string,
  kind: 'gzip' | 'json'
): Promise<void> {
  const stored = await env.AUDIT_ARCHIVE.get(key);
  if (stored === null) throw new Error('archive_conflict:missing');
  if (kind === 'json') {
    const text = await readAtMost(stored.body, MAX_ARCHIVE_EXPANDED_BYTES);
    if (text === null) throw new Error('archive_conflict:size');
    if (new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(text) !== expected) {
      throw new Error('archive_conflict:content');
    }
    return;
  }
  const text = await readInflatedText(
    stored.body,
    MAX_ARCHIVE_COMPRESSED_BYTES,
    MAX_ARCHIVE_EXPANDED_BYTES
  );
  if (text !== expected) throw new Error('archive_conflict:content');
}

/** The canonical JSONL digest used for every archive key and replay check. */
async function digestOf(logs: readonly SanitizedInfisicalAuditLog[]): Promise<string> {
  return sha256Hex(new TextEncoder().encode(infisicalJsonl(logs)));
}

/** Saves one immutable gzip JSONL object and verifies an existing copy. */
async function putJsonl(
  env: Env,
  key: string,
  jsonl: string,
  budget: FetchBudget
): Promise<'written' | 'existing'> {
  assertDeadline(budget);
  const jsonlBytes = new TextEncoder().encode(jsonl);
  if (jsonlBytes.byteLength > MAX_ARCHIVE_EXPANDED_BYTES) {
    throw new InfisicalAuditFetchError('size');
  }
  const body = await gzipText(jsonl);
  if (body.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new InfisicalAuditFetchError('size');
  }
  const stored = await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');
  if (stored === 'existing') await verifyExisting(env, key, jsonl, 'gzip');
  return stored;
}

/** Posts one part's events, skipping a part whose digest was already delivered. */
async function postAxiom(
  env: Env,
  key: string,
  digest: string,
  logs: readonly SanitizedInfisicalAuditLog[],
  cursor: InfisicalAuditCursor,
  http: typeof fetch,
  budget: FetchBudget
): Promise<'ok' | 'skipped'> {
  if (logs.length === 0) return 'skipped';
  if (cursor.axiomDigests[key] === digest) return 'skipped';
  const axiomToken = await secretsFor(env).get(AXIOM_TOKEN_SECRET);
  const events = logs.map(log => infisicalAuditEvent(log, environmentFor(env)));
  for (let start = 0; start < events.length; start += AXIOM_EVENTS_PER_POST) {
    assertDeadline(budget);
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
  cursor.axiomDigests[key] = digest;
  const keys = Object.keys(cursor.axiomDigests);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_DIGEST_HISTORY))) {
    delete cursor.axiomDigests[stale];
  }
  return 'ok';
}

/** Reads one accepted part by its exact key. */
async function readArchivedPart(
  env: Env,
  key: string,
  budget: FetchBudget
): Promise<SanitizedInfisicalAuditLog[]> {
  assertDeadline(budget);
  const stored = await env.AUDIT_ARCHIVE.get(key);
  if (stored === null) throw new Error('daily_part_missing');
  const text = await readInflatedText(
    stored.body,
    MAX_ARCHIVE_COMPRESSED_BYTES,
    MAX_ARCHIVE_EXPANDED_BYTES
  );
  if (text === null) throw new Error('daily_part_corrupt');
  return parseInfisicalJsonl(text);
}

/**
 * One exact hourly part of a day. A recorded part is reused from its exact key;
 * otherwise the hour is fetched, archived, forwarded, and its key/digest is
 * checkpointed before the next hour. Peak memory is one hour, never one day.
 */
async function ensureDailyPart(
  env: Env,
  token: string,
  baseUrl: string,
  day: Date,
  hour: Date,
  cursor: InfisicalAuditCursor,
  progress: DailyProgress,
  http: typeof fetch,
  budget: FetchBudget
): Promise<void> {
  const label = hourLabel(hour);
  const hourIso = hour.toISOString();
  const recorded = progress.hours[label];
  assertDeadline(budget);
  if (recorded !== undefined) {
    if (!recorded.posted) {
      const logs = await readArchivedPart(env, recorded.key, budget);
      if ((await digestOf(logs)) !== recorded.digest) {
        throw new Error('daily_part_digest_mismatch');
      }
      await postAxiom(env, recorded.key, recorded.digest, logs, cursor, http, budget);
      recorded.posted = true;
      await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
    }
    return;
  }
  const priorGap = progress.gaps.find(gap => gap.hourStart === hourIso);
  if (priorGap?.unrecoverable === true) return;
  const fetched = await fetchInfisicalAuditWindow(
    baseUrl,
    token,
    hour,
    addUtcHours(hour, 1),
    http,
    budget
  );
  if (
    priorGap !== undefined &&
    !gapRecovered(
      priorGap,
      fetched.logs.map(log => log.id)
    )
  ) {
    priorGap.unrecoverable = true;
    logGapUnrecoverable('daily', hourIso, fetched.logs.length, priorGap.minObservedEvents);
    await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
    return;
  }
  const jsonl = infisicalJsonl(fetched.logs);
  const digest = await sha256Hex(new TextEncoder().encode(jsonl));
  const key = dailyPartKey(day, label, digest);
  try {
    await putJsonl(env, key, jsonl, budget);
  } catch (error) {
    if (isPermanentWindowFailure(error)) {
      throw new ObservedGapError(
        fetched.logs.length,
        fetched.logs.slice(0, 32).map(log => log.id)
      );
    }
    throw error;
  }
  progress.hours[label] = {
    key,
    digest,
    events: fetched.logs.length,
    posted: fetched.logs.length === 0,
  };
  progress.gaps = progress.gaps.filter(gap => gap.hourStart !== hourIso);
  await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
  await postAxiom(env, key, digest, fetched.logs, cursor, http, budget);
  progress.hours[label].posted = true;
  await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
}

/** Finishes one day: writes its manifest from the exact part checkpoint and clears progress. */
async function finishDay(
  env: Env,
  day: Date,
  cursor: InfisicalAuditCursor,
  budget: FetchBudget,
  slot: 'dailyProgress' | 'dailyRepair'
): Promise<{
  key: string;
  digest: string;
  events: number;
  parts: number;
  gaps: number;
  capacityReached: boolean;
}> {
  const progress = cursor[slot];
  const dayIso = day.toISOString();
  if (progress === null || progress.day !== dayIso) {
    throw new Error('daily_progress_missing');
  }
  const hours = Object.entries(progress.hours)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([hour, entry]) => ({ hour, key: entry.key, digest: entry.digest, events: entry.events }));
  const failedByHour = new Map<string, FailedHour>();
  for (const gap of progress.gaps) failedByHour.set(gap.hourStart, gap);
  const gaps: FailedHour[] = [...failedByHour.values()].sort((left, right) =>
    left.hourStart.localeCompare(right.hourStart)
  );
  if (hours.length + gaps.length !== 24) throw new Error('daily_progress_incomplete');
  const events = hours.reduce((total, hour) => total + hour.events, 0);
  const manifest = JSON.stringify({ day: dayKey(day), hours, gaps }, null, 0);
  const digest = await sha256Hex(new TextEncoder().encode(manifest));
  const key = manifestKey(day, digest);
  assertDeadline(budget);
  const stored = await putImmutable(
    env.AUDIT_ARCHIVE,
    key,
    new TextEncoder().encode(manifest),
    'application/json'
  );
  if (stored === 'existing') await verifyExisting(env, key, manifest, 'json');
  let capacityReached = false;
  if (gaps.length > 0) {
    const existing = cursor.dailyGaps.findIndex(gap => gap.day === dayIso);
    const entry: DailyGap = {
      day: dayIso,
      manifestKey: key,
      manifestDigest: digest,
      failedHours: gaps,
    };
    if (existing >= 0) {
      const priorAttempt = cursor.dailyGaps[existing]?.lastAttemptAt;
      if (priorAttempt !== undefined) entry.lastAttemptAt = priorAttempt;
      cursor.dailyGaps[existing] = entry;
    } else if (cursor.dailyGaps.length >= MAX_GAPS) {
      capacityReached = true;
      console.error(
        JSON.stringify({ event: 'infisical_audit.gap_capacity_reached', window: 'daily' })
      );
    } else cursor.dailyGaps.push(entry);
  } else {
    cursor.dailyGaps = cursor.dailyGaps.filter(gap => gap.day !== dayIso);
    const sameDayRepair = cursor.dailyRepair;
    if (
      slot === 'dailyProgress' &&
      sameDayRepair?.day === dayIso &&
      Object.values(sameDayRepair.hours).every(part => part.posted)
    ) {
      cursor.dailyRepair = null;
    }
  }
  if (!capacityReached) {
    cursor.dailyScannedThrough = maxIso(cursor.dailyScannedThrough, dayIso);
    cursor.dailyThrough = coalesceThrough(
      cursor.dailyAnchor,
      cursor.dailyThrough,
      cursor.dailyScannedThrough,
      cursor.dailyGaps.map(gap => gap.day),
      stepDay
    );
    cursor[slot] = null;
  }
  await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
  return { key, digest, events, parts: hours.length, gaps: gaps.length, capacityReached };
}

const StoredManifestSchema = z.object({
  day: z.string(),
  hours: z.array(
    z.object({
      hour: z.string(),
      key: z.string(),
      digest: z.string(),
      events: z.number().int().nonnegative(),
    })
  ),
  gaps: z
    .array(
      z.union([
        z.string(),
        z.object({
          hourStart: z.string(),
          minObservedEvents: z.number().int().positive(),
          unrecoverable: z.boolean().optional(),
          sampleEventIds: z.array(z.string()).optional(),
          lastAttemptAt: z.number().optional(),
        }),
      ])
    )
    .optional(),
});

async function seedRepairFromManifest(
  env: Env,
  gap: DailyGap,
  budget: FetchBudget
): Promise<DailyProgress | null> {
  assertDeadline(budget);
  if (gap.manifestKey === '' || gap.manifestDigest === '') return null;
  const stored = await env.AUDIT_ARCHIVE.get(gap.manifestKey);
  if (stored === null) return null;
  const bytes = await readAtMost(stored.body, MAX_ARCHIVE_EXPANDED_BYTES);
  if (bytes === null) return null;
  if ((await sha256Hex(bytes)) !== gap.manifestDigest) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  const manifest = StoredManifestSchema.safeParse(parsed);
  if (!manifest.success) return null;
  if (manifest.data.day !== gap.day.slice(0, 10)) return null;
  const hours: Record<string, PartEntry> = {};
  for (const hour of manifest.data.hours) {
    hours[hour.hour] = { key: hour.key, digest: hour.digest, events: hour.events, posted: true };
  }
  const manifestGaps: FailedHour[] = (manifest.data.gaps ?? []).map(entry =>
    typeof entry === 'string' ? { hourStart: entry, minObservedEvents: 1 } : entry
  );
  const progress: DailyProgress = {
    day: gap.day,
    hours,
    gaps:
      gap.failedHours.length > 0 ? gap.failedHours.map(failed => ({ ...failed })) : manifestGaps,
  };
  return progress;
}

function logHour(from: Date, result: WindowExport): void {
  console.log(
    JSON.stringify({
      event: 'infisical_audit.window_exported',
      window: 'hourly',
      from: from.toISOString(),
      events: result.events,
      bytes: result.bytes,
      archive: result.archive,
      axiom: result.axiom,
    })
  );
}

function logDaily(from: Date, finished: { parts: number; gaps: number; events: number }): boolean {
  if (finished.gaps > 0) {
    console.error(
      JSON.stringify({
        event: 'infisical_audit.window_incomplete',
        window: 'daily',
        from: from.toISOString(),
        parts: finished.parts,
        gaps: finished.gaps,
        status: 'incomplete',
      })
    );
    return true;
  }
  console.log(
    JSON.stringify({
      event: 'infisical_audit.window_exported',
      window: 'daily',
      from: from.toISOString(),
      parts: finished.parts,
      events: finished.events,
      archive: 'written',
      axiom: 'ok',
    })
  );
  return false;
}

function logFailure(window: string, from: Date, error: unknown): void {
  console.error(
    JSON.stringify({
      event: 'infisical_audit.export_failed',
      window,
      from: from.toISOString(),
      error: infisicalExportErrorDetail(error),
    })
  );
}

/** A window that can never be exported: size at the floor, or an archive cap. */
function isPermanentWindowFailure(error: unknown): boolean {
  return (
    error instanceof ObservedGapError ||
    (error instanceof InfisicalAuditFetchError && error.stage === 'size')
  );
}

function minObservedFor(error: unknown): number {
  if (error instanceof ObservedGapError) return Math.max(1, error.observedEvents);
  if (error instanceof InfisicalAuditFetchError) {
    return Math.max(1, error.observedEvents ?? 1);
  }
  return 1;
}

function sampleIdsFor(error: unknown): string[] | undefined {
  if (error instanceof ObservedGapError) return error.sampleEventIds;
  if (error instanceof InfisicalAuditFetchError) return error.sampleEventIds;
  return undefined;
}

function gapRecovered(gap: FailedHour, recoveredIds: readonly string[]): boolean {
  if (recoveredIds.length < gap.minObservedEvents) return false;
  if (gap.sampleEventIds === undefined || gap.sampleEventIds.length === 0) return true;
  const recovered = new Set(recoveredIds);
  return gap.sampleEventIds.every(id => recovered.has(id));
}

function addFailedHour(
  gaps: FailedHour[],
  hourStart: string,
  minObservedEvents: number,
  sampleEventIds?: string[]
): FailedHour[] {
  const existing = gaps.find(gap => gap.hourStart === hourStart);
  if (existing === undefined) {
    const failed: FailedHour = { hourStart, minObservedEvents };
    if (sampleEventIds !== undefined && sampleEventIds.length > 0) {
      failed.sampleEventIds = sampleEventIds.slice(0, 32);
    }
    gaps.push(failed);
  } else {
    existing.minObservedEvents = Math.max(existing.minObservedEvents, minObservedEvents);
    if (
      existing.sampleEventIds === undefined &&
      sampleEventIds !== undefined &&
      sampleEventIds.length > 0
    ) {
      existing.sampleEventIds = sampleEventIds.slice(0, 32);
    }
  }
  return gaps;
}

function logGapUnrecoverable(
  window: 'hourly' | 'daily',
  from: string,
  events: number,
  minObservedEvents: number
): void {
  console.error(
    JSON.stringify({
      event: 'infisical_audit.gap_unrecoverable',
      window,
      from,
      events,
      minObservedEvents,
    })
  );
}

function stepHour(iso: string): string {
  return addUtcHours(new Date(iso), 1).toISOString();
}

function stepDay(iso: string): string {
  return addUtcDays(new Date(iso), 1).toISOString();
}

function maxIso(left: string | null, right: string): string {
  return left === null || right > left ? right : left;
}

/**
 * The pure contiguous boundary: every window in `(through, scannedThrough]`
 * that is not in `gaps` was delivered, so extend `through` across it and stop at
 * the first gap. Works when `through` is null (start at the anchor).
 */
export function coalesceThrough(
  anchor: string | null,
  through: string | null,
  scannedThrough: string | null,
  gaps: readonly string[],
  step: (value: string) => string
): string | null {
  if (scannedThrough === null) return through;
  const gapSet = new Set(gaps);
  let current = through === null ? anchor : step(through);
  let settled = through;
  while (current !== null && current <= scannedThrough && !gapSet.has(current)) {
    settled = current;
    current = step(current);
  }
  return settled;
}

function logGap(window: 'hourly' | 'daily', from: Date, error: unknown): void {
  console.error(
    JSON.stringify({
      event: 'infisical_audit.window_gap',
      window,
      from: from.toISOString(),
      error: infisicalExportErrorDetail(error),
    })
  );
}

function isBudget(error: unknown): boolean {
  return error instanceof InfisicalAuditFetchError && error.stage === 'budget';
}

/** Delivers one hourly window: R2 first, pending checkpoint, then Axiom. */
async function deliverHour(
  env: Env,
  token: string,
  baseUrl: string,
  hour: Date,
  cursor: InfisicalAuditCursor,
  http: typeof fetch,
  budget: FetchBudget
): Promise<WindowExport> {
  const fetched = await fetchInfisicalAuditWindow(
    baseUrl,
    token,
    hour,
    addUtcHours(hour, 1),
    http,
    budget
  );
  const jsonl = infisicalJsonl(fetched.logs);
  const digest = await digestOf(fetched.logs);
  const key = infisicalHourlyKey(hour, digest);
  let archive: 'written' | 'existing';
  try {
    archive = await putJsonl(env, key, jsonl, budget);
  } catch (error) {
    if (isPermanentWindowFailure(error)) {
      throw new ObservedGapError(
        fetched.logs.length,
        fetched.logs.slice(0, 32).map(log => log.id)
      );
    }
    throw error;
  }
  cursor.pendingHourly = { hourStart: hour.toISOString(), key, digest };
  await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor);
  const axiom = await postAxiom(env, key, digest, fetched.logs, cursor, http, budget);
  cursor.pendingHourly = null;
  return {
    events: fetched.logs.length,
    eventIds: fetched.logs.map(log => log.id),
    bytes: fetched.bytes,
    archive,
    axiom,
    key,
  };
}

/**
 * One scheduled run. `now` and `http` are injected for tests; production passes
 * neither. A missing token or a disabled flag returns `skipped`; an STS failure
 * throws; a budget exhaustion defers the remaining windows to the next cron.
 *
 * Two independent streams, each with a delivered boundary and a scan boundary:
 * `hourlyThrough`/`dailyThrough` only ever cross a window whose R2 write and
 * Axiom receipt both succeeded and which is not in that stream's gap list.
 * `hourlyScannedThrough`/`dailyScannedThrough` may pass a gap, so later healthy
 * windows still export; `coalesceThrough` then pulls the delivered boundary
 * across every already-delivered window once the gap recovers.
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
  const hourlyBudget: FetchBudget = createFetchBudget(100, 4 * 60 * 1000);

  let hours = 0;
  let days = 0;
  let deferred = false;
  let dailyDeferred = false;
  let incomplete = false;
  let failure: string | null = null;

  if (cursor.hourlyAnchor === null) {
    cursor.hourlyAnchor = previousHour.toISOString();
    await registry.writeInfisicalAuditCursor(cursor);
  }
  const hourlyAnchor = cursorDate(cursor.hourlyAnchor) ?? previousHour;

  /**
   * The hour is delivered: drop any gap and pull the boundary across it. A
   * gapped hour returning fewer rows than earlier observed proved nothing
   * (the data may have aged out), so its gap stays as unrecoverable.
   */
  const settleHour = (hourIso: string, recoveredIds: readonly string[]): boolean => {
    const gap = cursor.hourlyGaps.find(entry => entry.hourStart === hourIso);
    if (gap !== undefined && !gapRecovered(gap, recoveredIds)) {
      gap.unrecoverable = true;
      logGapUnrecoverable('hourly', hourIso, recoveredIds.length, gap.minObservedEvents);
      return false;
    }
    cursor.hourlyGaps = cursor.hourlyGaps.filter(entry => entry.hourStart !== hourIso);
    cursor.hourlyScannedThrough = maxIso(cursor.hourlyScannedThrough, hourIso);
    cursor.hourlyThrough = coalesceThrough(
      cursor.hourlyAnchor,
      cursor.hourlyThrough,
      cursor.hourlyScannedThrough,
      cursor.hourlyGaps.map(entry => entry.hourStart),
      stepHour
    );
    return true;
  };

  let hourlyBlocked = false;
  // Resume a written-but-unconfirmed hourly object from its exact R2 key.
  if (cursor.pendingHourly !== null) {
    const pending = cursor.pendingHourly;
    const pendingStart = new Date(pending.hourStart);
    try {
      const logs = await readArchivedPart(env, pending.key, hourlyBudget);
      if ((await digestOf(logs)) !== pending.digest) {
        throw new Error('hourly_pending_digest_mismatch');
      }
      const axiom = await postAxiom(
        env,
        pending.key,
        pending.digest,
        logs,
        cursor,
        http,
        hourlyBudget
      );
      logHour(pendingStart, {
        events: logs.length,
        eventIds: logs.map(log => log.id),
        bytes: 0,
        archive: 'existing',
        axiom,
        key: pending.key,
      });
      cursor.pendingHourly = null;
      cursor.hourlyDeferredAttempts = 0;
      if (
        settleHour(
          pending.hourStart,
          logs.map(log => log.id)
        )
      )
        hours += 1;
      await registry.writeInfisicalAuditCursor(cursor);
    } catch (error) {
      logFailure('hourly', pendingStart, error);
      if (isBudget(error)) deferred = true;
      else failure = infisicalExportErrorDetail(error);
      hourlyBlocked = true;
    }
  }

  // Bounded retry of the oldest recoverable gap, wherever it sits; delivery
  // stays pinned before any earlier unresolved gap via coalesceThrough.
  const oldestGapEntry = cursor.hourlyGaps
    .filter(gap => gap.unrecoverable !== true)
    .sort(
      (left, right) =>
        (left.lastAttemptAt ?? 0) - (right.lastAttemptAt ?? 0) ||
        left.hourStart.localeCompare(right.hourStart)
    )[0];
  const oldestGap =
    oldestGapEntry === undefined ? undefined : (cursorDate(oldestGapEntry.hourStart) ?? undefined);
  if (!hourlyBlocked && oldestGap !== undefined && oldestGapEntry !== undefined) {
    try {
      const gapBudget = createFetchBudget(20, 30_000);
      const result = await deliverHour(env, token, baseUrl, oldestGap, cursor, http, gapBudget);
      logHour(oldestGap, result);
      cursor.hourlyDeferredAttempts = 0;
      if (settleHour(oldestGap.toISOString(), result.eventIds)) hours += 1;
      await registry.writeInfisicalAuditCursor(cursor);
    } catch (error) {
      logFailure('hourly', oldestGap, error);
      if (isPermanentWindowFailure(error) || isBudget(error)) {
        oldestGapEntry.lastAttemptAt = now.getTime();
        await registry.writeInfisicalAuditCursor(cursor);
      }
      hourlyBlocked = cursor.pendingHourly !== null;
    }
  }

  const scannedHour = cursorDate(cursor.hourlyScannedThrough) ?? cursorDate(cursor.hourlyThrough);
  let nextHour = scannedHour === null ? hourlyAnchor : addUtcHours(scannedHour, 1);
  while (
    !hourlyBlocked &&
    nextHour.getTime() <= previousHour.getTime() &&
    hours < MAX_HOURS_PER_RUN
  ) {
    const windowEnd = addUtcHours(nextHour, 1);
    const hourIso = nextHour.toISOString();
    try {
      const result = await deliverHour(env, token, baseUrl, nextHour, cursor, http, hourlyBudget);
      logHour(nextHour, result);
      hours += 1;
      cursor.hourlyDeferredAttempts = 0;
      settleHour(hourIso, result.eventIds);
      await registry.writeInfisicalAuditCursor(cursor);
      nextHour = windowEnd;
    } catch (error) {
      logFailure('hourly', nextHour, error);
      if (isPermanentWindowFailure(error)) {
        const known = cursor.hourlyGaps.some(gap => gap.hourStart === hourIso);
        if (!known && cursor.hourlyGaps.length >= MAX_GAPS) {
          logGap('hourly', nextHour, error);
          console.error(
            JSON.stringify({ event: 'infisical_audit.gap_capacity_reached', window: 'hourly' })
          );
          break;
        }
        cursor.hourlyGaps = addFailedHour(
          cursor.hourlyGaps,
          hourIso,
          minObservedFor(error),
          sampleIdsFor(error)
        );
        logGap('hourly', nextHour, error);
        cursor.hourlyScannedThrough = maxIso(cursor.hourlyScannedThrough, hourIso);
        cursor.hourlyDeferredAttempts = 0;
        await registry.writeInfisicalAuditCursor(cursor);
        nextHour = windowEnd;
        continue;
      }
      if (isBudget(error)) {
        cursor.hourlyDeferredAttempts += 1;
        await registry.writeInfisicalAuditCursor(cursor);
        if (cursor.hourlyDeferredAttempts > MAX_HOURLY_DEFERRALS) {
          failure = 'hourly_budget_exhausted';
        } else {
          deferred = true;
        }
        break;
      }
      failure = infisicalExportErrorDetail(error);
      break;
    }
  }

  const reconcileFrom = addUtcDays(yesterday, -1);
  if (cursor.dailyAnchor === null) {
    cursor.dailyAnchor = reconcileFrom.toISOString();
    await registry.writeInfisicalAuditCursor(cursor);
  }
  const dailyAnchor = cursorDate(cursor.dailyAnchor) ?? reconcileFrom;
  /** The day a normal scan starts from: catch up, else the 2-day lookback. */
  const normalDailyStart = (): Date => {
    const scanned = cursorDate(cursor.dailyScannedThrough) ?? cursorDate(cursor.dailyThrough);
    if (scanned === null) return dailyAnchor;
    return scanned.getTime() < reconcileFrom.getTime() ? addUtcDays(scanned, 1) : reconcileFrom;
  };

  const dailyBudget: FetchBudget = createFetchBudget(100, 4 * 60 * 1000);

  // ONE bounded gap repair with its own small budget, seeded from the day's
  // manifest so only the failed hours are fetched. Fresh exports keep the full
  // daily budget and always get their turn afterwards.
  const existingRepair: DailyProgress | null = cursor.dailyRepair;
  let repair: DailyProgress | null = existingRepair;
  const repairGap: DailyGap | undefined =
    existingRepair !== null
      ? cursor.dailyGaps.find(gap => gap.day === existingRepair.day)
      : cursor.dailyGaps
          .filter(
            gap =>
              gap.failedHours.length === 0 ||
              gap.failedHours.some(failed => failed.unrecoverable !== true)
          )
          .sort(
            (left, right) =>
              (left.lastAttemptAt ?? 0) - (right.lastAttemptAt ?? 0) ||
              left.day.localeCompare(right.day)
          )[0];
  if (repairGap !== undefined && repairGap.day <= yesterday.toISOString()) {
    const gapDay = new Date(repairGap.day);
    const gapBudget = createFetchBudget(20, 30_000);
    try {
      if (repair === null) {
        repair = await seedRepairFromManifest(env, repairGap, gapBudget);
        if (repair !== null) {
          cursor.dailyRepair = repair;
          await registry.writeInfisicalAuditCursor(cursor);
        }
      }
      if (repair !== null && repair.day === gapDay.toISOString()) {
        const activeRepair: DailyProgress = repair;
        const gapDayEnd = addUtcDays(gapDay, 1);
        for (let at = gapDay.getTime(); at < gapDayEnd.getTime(); at += 60 * 60 * 1000) {
          const hour = new Date(at);
          try {
            await ensureDailyPart(
              env,
              token,
              baseUrl,
              gapDay,
              hour,
              cursor,
              activeRepair,
              http,
              gapBudget
            );
          } catch (error) {
            if (!isPermanentWindowFailure(error)) throw error;
            activeRepair.gaps = addFailedHour(
              activeRepair.gaps,
              hour.toISOString(),
              minObservedFor(error),
              sampleIdsFor(error)
            );
            logGap('daily', hour, error);
            await registry.writeInfisicalAuditCursor(cursor);
          }
        }
        const repaired = await finishDay(env, gapDay, cursor, gapBudget, 'dailyRepair');
        if (logDaily(gapDay, repaired)) incomplete = true;
        if (repaired.gaps > 0) {
          const stillGapped = cursor.dailyGaps.find(gap => gap.day === gapDay.toISOString());
          if (stillGapped !== undefined) {
            stillGapped.lastAttemptAt = now.getTime();
            await registry.writeInfisicalAuditCursor(cursor);
          }
        }
      }
    } catch (error) {
      logFailure('daily', gapDay, error);
      if (isPermanentWindowFailure(error) || isBudget(error)) {
        repairGap.lastAttemptAt = now.getTime();
        await registry.writeInfisicalAuditCursor(cursor);
      }
    }
  }

  let nextDay =
    cursor.dailyProgress !== null ? new Date(cursor.dailyProgress.day) : normalDailyStart();
  while (!dailyDeferred && days < MAX_DAYS_PER_RUN) {
    if (nextDay.getTime() > yesterday.getTime()) break;
    const dayEnd = addUtcDays(nextDay, 1);
    const dayIso = nextDay.toISOString();
    if (cursor.dailyRepair?.day === dayIso) {
      nextDay = dayEnd;
      continue;
    }
    try {
      let progress: DailyProgress | null = cursor.dailyProgress;
      if (progress === null || progress.day !== dayIso) {
        const knownGap = cursor.dailyGaps.find(gap => gap.day === dayIso);
        progress = {
          day: dayIso,
          hours: {},
          gaps: knownGap === undefined ? [] : knownGap.failedHours.map(failed => ({ ...failed })),
        };
        cursor.dailyProgress = progress;
        await registry.writeInfisicalAuditCursor(cursor);
      }
      const activeProgress: DailyProgress = progress;
      for (let at = nextDay.getTime(); at < dayEnd.getTime(); at += 60 * 60 * 1000) {
        const hour = new Date(at);
        try {
          await ensureDailyPart(
            env,
            token,
            baseUrl,
            nextDay,
            hour,
            cursor,
            activeProgress,
            http,
            dailyBudget
          );
        } catch (error) {
          if (!isPermanentWindowFailure(error)) throw error;
          activeProgress.gaps = addFailedHour(
            activeProgress.gaps,
            hour.toISOString(),
            minObservedFor(error),
            sampleIdsFor(error)
          );
          logGap('daily', hour, error);
          await registry.writeInfisicalAuditCursor(cursor);
        }
      }
      const finished = await finishDay(env, nextDay, cursor, dailyBudget, 'dailyProgress');
      if (logDaily(nextDay, finished)) incomplete = true;
      if (finished.capacityReached) break;
      days += 1;
      nextDay = dayEnd;
    } catch (error) {
      logFailure('daily', nextDay, error);
      if (isBudget(error)) {
        dailyDeferred = true;
        break;
      }
      failure = failure ?? infisicalExportErrorDetail(error);
      break;
    }
  }

  if (failure !== null) return { status: 'failed', detail: failure };
  if (incomplete || cursor.hourlyGaps.length > 0 || cursor.dailyGaps.length > 0) {
    return {
      status: 'incomplete',
      hours,
      days,
      gaps: cursor.hourlyGaps.length + cursor.dailyGaps.length,
    };
  }
  return { status: 'ok', hours, days, deferred: deferred || dailyDeferred };
}

/** The WORM key prefixes a test or operator reads back. */
export const INFISICAL_AUDIT_EXPORT_PREFIXES = {
  hourly: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly/`,
  daily: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily/`,
} as const;
