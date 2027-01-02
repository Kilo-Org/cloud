import { SecretUnavailableError } from '@kilocode/secrets-client';
import { normalizeManagerBaseUrl, normalizeManagerIdentityId } from '@kilocode/sts-contracts';
import {
  getRegistryDOStub,
  REGISTRY_DO_NAME,
  type DailyProgress,
  type HourlyProgress,
  type InfisicalAuditCursor,
} from './dos/RegistryDO';
import { mintDoCapability } from './dos/capability-auth';
import { resolveAuditEnvironment, type Env } from './env';
import { gzipBytes, putImmutable, readAtMost } from './relay/archive';
import { ingestAuditEvents } from './relay/axiom';
import {
  INFISICAL_AUDIT_ARCHIVE_PREFIX,
  INFISICAL_AUDIT_DEFAULT_URL,
  INFISICAL_AUDIT_TOKEN_SECRET,
  addUtcDays,
  addUtcHours,
  createFetchBudget,
  exchangeInfisicalOidcToken,
  fetchInfisicalAuditWindow,
  infisicalAuditEvent,
  infisicalExportErrorDetail,
  infisicalHourlyKey,
  parseInfisicalJsonl,
  sha256Hex,
  utcDayStart,
  utcHourStart,
  InfisicalAuditFetchError,
  type FetchBudget,
  type InfisicalWindow,
  type SanitizedInfisicalAuditLog,
} from './relay/infisical-audit';
import { AUDIT_RELAY_SECRET_NAMES, secretsFor } from './secrets';

async function readCursor(env: Env): Promise<InfisicalAuditCursor> {
  const capability = await mintDoCapability(
    env,
    'RegistryDO',
    'readInfisicalAuditCursor',
    REGISTRY_DO_NAME
  );
  return getRegistryDOStub(env).readInfisicalAuditCursor(capability);
}

async function writeCursor(env: Env, cursor: InfisicalAuditCursor): Promise<void> {
  const capability = await mintDoCapability(
    env,
    'RegistryDO',
    'writeInfisicalAuditCursor',
    REGISTRY_DO_NAME
  );
  await getRegistryDOStub(env).writeInfisicalAuditCursor(cursor, capability);
}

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
 * Before the read-only token is provisioned (no anchor recorded) the exporter
 * logs one `infisical_audit.export_skipped` line and does nothing; once either
 * stream is anchored, a missing or empty token fails the run visibly.
 */

const MAX_HOURS_PER_RUN = 24;
const MAX_DAYS_PER_RUN = 7;
/** R2 archive read bounds: compressed before inflating, inflated before decoding. */
const MAX_ARCHIVE_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_DIGEST_HISTORY = 200;
/**
 * The oldest window may defer twice without progress; the third attempt records it as a gap (a
 * pending hourly replay, already archived, fails visibly instead).
 */
const MAX_HOURLY_DEFERRALS = 2;
/** Each gap stream stops scanning rather than evicting an unresolved gap. */
const MAX_GAPS = 200;

export type InfisicalAuditExportResult =
  | { status: 'skipped'; reason: string }
  | { status: 'ok'; hours: number; days: number; deferred: boolean }
  | { status: 'incomplete'; hours: number; days: number; gaps: number }
  | { status: 'failed'; detail: string };

type WindowExport = {
  events: number;
  bytes: number;
  archive: 'written' | 'existing';
  axiom: 'ok' | 'skipped';
  key: string;
};

export const AXIOM_EVENTS_PER_POST = 500;
export const AXIOM_INGEST_CONCURRENCY = 4;
const UTF8_ENCODER = new TextEncoder();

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

/** Encodes one canonical JSONL body once for digest, size check, and compression. */
function encodeJsonl(jsonl: string): Uint8Array {
  return UTF8_ENCODER.encode(jsonl);
}

/** The canonical JSONL digest used for every archive key and replay check. */
async function digestOfJsonl(jsonlBytes: Uint8Array): Promise<string> {
  return sha256Hex(jsonlBytes);
}

/** Saves one immutable gzip JSONL object and verifies an existing copy. */
async function putJsonl(
  env: Env,
  key: string,
  jsonl: string,
  jsonlBytes: Uint8Array,
  budget: FetchBudget
): Promise<'written' | 'existing'> {
  assertDeadline(budget);
  if (jsonlBytes.byteLength > MAX_ARCHIVE_EXPANDED_BYTES) {
    throw new InfisicalAuditFetchError('size');
  }
  const body = await gzipBytes(jsonlBytes);
  if (body.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new InfisicalAuditFetchError('size');
  }
  const stored = await putImmutable(env.AUDIT_ARCHIVE, key, body, 'application/gzip');
  if (stored === 'existing') await verifyExisting(env, key, jsonl, 'gzip');
  return stored;
}

/** Posts one part's events, skipping a part whose digest was already delivered. */
export async function postAxiom(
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
  const axiomToken = await secretsFor(env).get(AUDIT_RELAY_SECRET_NAMES.axiomToken);
  const environment = resolveAuditEnvironment(env.AUDIT_ENVIRONMENT);
  const chunkCount = Math.ceil(logs.length / AXIOM_EVENTS_PER_POST);
  let nextChunk = 0;
  let hasError = false;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (!hasError) {
      const index = nextChunk;
      if (index >= chunkCount) return;
      nextChunk += 1;
      const start = index * AXIOM_EVENTS_PER_POST;
      try {
        assertDeadline(budget);
        const batch = logs
          .slice(start, start + AXIOM_EVENTS_PER_POST)
          .map(log => infisicalAuditEvent(log, environment));
        const ingest = await ingestAuditEvents(
          { url: env.AXIOM_URL, dataset: env.AXIOM_DATASET, token: axiomToken },
          batch,
          http
        );
        if (ingest.kind === 'payload_rejected') {
          throw new InfisicalAuditFetchError('rejected');
        }
        if (ingest.kind !== 'ok') {
          const detail = ingest.kind === 'refused' ? `http_${ingest.status}` : ingest.detail;
          throw new Error(`axiom_${ingest.kind}:${detail}`);
        }
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };
  const workers = Math.min(AXIOM_INGEST_CONCURRENCY, chunkCount);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (hasError) throw firstError;
  cursor.axiomDigests[key] = digest;
  const keys = Object.keys(cursor.axiomDigests);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_DIGEST_HISTORY))) {
    delete cursor.axiomDigests[stale];
  }
  return 'ok';
}

/**
 * Reads one accepted part by its exact key. `digest` must match the stored JSONL bytes exactly as
 * read, so the rows replayed are the rows the checkpoint authenticated; a mismatch throws
 * `mismatch`.
 */
async function readArchivedPart(
  env: Env,
  key: string,
  digest: string,
  mismatch: string,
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
  if ((await sha256Hex(UTF8_ENCODER.encode(text))) !== digest) throw new Error(mismatch);
  return parseInfisicalJsonl(text);
}

/**
 * One exact hourly part of a day. A recorded part is reused from its exact key;
 * otherwise the hour is fetched, archived, forwarded, and its key/digest is
 * checkpointed before the next hour. A dense hour falls back to the same resumable
 * per-slice checkpoints as the hourly stream (its part is then a small manifest
 * referencing the slice keys, posted slice by slice). Peak memory is one slice.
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
      const logs = await readArchivedPart(
        env,
        recorded.key,
        recorded.digest,
        'daily_part_digest_mismatch',
        budget
      );
      if (logs.length > 0) {
        await postAxiom(env, recorded.key, recorded.digest, logs, cursor, http, budget);
      }
      recorded.posted = true;
      await writeCursor(env, cursor);
    }
    return;
  }
  if (progress.gaps.includes(hourIso)) return;
  const hourSlices = (progress.hourSlices ??= {});
  let sliceProgress = hourSlices[label];
  if (sliceProgress === undefined) {
    try {
      const fetched = await fetchInfisicalAuditWindow(
        baseUrl,
        token,
        hour,
        addUtcHours(hour, 1),
        http,
        budget
      );
      const jsonl = fetched.jsonl;
      const jsonlBytes = encodeJsonl(jsonl);
      const digest = await digestOfJsonl(jsonlBytes);
      const key = dailyPartKey(day, label, digest);
      await putJsonl(env, key, jsonl, jsonlBytes, budget);
      const empty = fetched.logs.length === 0;
      progress.hours[label] = {
        key,
        digest,
        events: fetched.logs.length,
        posted: empty,
      };
      await writeCursor(env, cursor);
      if (empty) return;
      await postAxiom(env, key, digest, fetched.logs, cursor, http, budget);
      progress.hours[label].posted = true;
      await writeCursor(env, cursor);
      return;
    } catch (error) {
      if (isBudget(error)) {
        // The next run resumes this hour slice by slice instead of restarting it whole.
        hourSlices[label] = { hourStart: hourIso, slices: {}, gaps: [] };
        await writeCursor(env, cursor);
        throw error;
      }
      if (!isPermanentWindowFailure(error)) throw error;
      delete progress.hours[label];
      sliceProgress = { hourStart: hourIso, slices: {}, gaps: [] };
      hourSlices[label] = sliceProgress;
      await writeCursor(env, cursor);
    }
  }
  if (sliceProgress === undefined) throw new Error('daily_slice_progress_missing');
  const result = await fetchSlicedHour(
    env,
    token,
    baseUrl,
    hour,
    cursor,
    sliceProgress,
    (sliceLabel, digest) => `${dailyDir(day)}hour-${label}-slice-${sliceLabel}-${digest}.jsonl.gz`,
    'daily',
    async madeProgress => {
      if (madeProgress) cursor.dailyDeferredAttempts = 0;
      if (sliceProgress.gaps.length > 0) rollbackDailyThrough(cursor, progress.day);
      await writeCursor(env, cursor);
    },
    http,
    budget
  );
  // A slice gap gaps the whole daily hour, exactly as a permanent whole-hour failure did;
  // the caller records it and the finished slices stay archived as evidence.
  if (result.gaps.length > 0) throw new InfisicalAuditFetchError('size');
  const manifest = JSON.stringify({ hour: hourIso, slices: result.entries, gaps: [] });
  const manifestBytes = UTF8_ENCODER.encode(manifest);
  const digest = await sha256Hex(manifestBytes);
  const key = `${dailyDir(day)}hour-${label}-manifest-${digest}.json`;
  assertDeadline(budget);
  const stored = await putImmutable(env.AUDIT_ARCHIVE, key, manifestBytes, 'application/json');
  if (stored === 'existing') await verifyExisting(env, key, manifest, 'json');
  progress.hours[label] = { key, digest, events: result.events, posted: true };
  delete hourSlices[label];
  await writeCursor(env, cursor);
}

/** Finishes one day: writes its manifest from the exact part checkpoint and clears progress. */
async function finishDay(
  env: Env,
  day: Date,
  cursor: InfisicalAuditCursor,
  budget: FetchBudget
): Promise<{
  key: string;
  digest: string;
  events: number;
  parts: number;
  gaps: number;
  capacityReached: boolean;
}> {
  const progress = cursor.dailyProgress;
  const dayIso = day.toISOString();
  if (progress === null || progress.day !== dayIso) {
    throw new Error('daily_progress_missing');
  }
  const hours = Object.entries(progress.hours)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([hour, entry]) => ({ hour, key: entry.key, digest: entry.digest, events: entry.events }));
  const gaps = [...new Set(progress.gaps)].sort();
  if (hours.length + gaps.length !== 24) throw new Error('daily_progress_incomplete');
  const events = hours.reduce((total, hour) => total + hour.events, 0);
  const manifest = JSON.stringify({ day: dayKey(day), hours, gaps }, null, 0);
  const manifestBytes = UTF8_ENCODER.encode(manifest);
  const digest = await sha256Hex(manifestBytes);
  const key = manifestKey(day, digest);
  assertDeadline(budget);
  const stored = await putImmutable(env.AUDIT_ARCHIVE, key, manifestBytes, 'application/json');
  if (stored === 'existing') await verifyExisting(env, key, manifest, 'json');
  let capacityReached = false;
  if (gaps.length > 0) {
    const dayKnown = cursor.dailyGaps.includes(dayKey(day));
    const newGappedHours = gaps.filter(hour => !cursor.dailyGappedHours.includes(hour));
    if (
      (!dayKnown && cursor.dailyGaps.length >= MAX_GAPS) ||
      cursor.dailyGappedHours.length + newGappedHours.length > MAX_GAPS
    ) {
      capacityReached = true;
      console.error(
        JSON.stringify({ event: 'infisical_audit.gap_capacity_reached', window: 'daily' })
      );
    } else {
      if (!dayKnown) cursor.dailyGaps.push(dayKey(day));
      cursor.dailyGappedHours.push(...newGappedHours);
    }
  }
  if (!capacityReached) {
    cursor.dailyScannedThrough = maxIso(cursor.dailyScannedThrough, dayIso);
    const gapDays = cursor.dailyGaps.map(gapDay => `${gapDay}T00:00:00.000Z`);
    // The two-day lookback can discover a permanent gap on a day the delivered boundary already
    // crossed. The boundary must fall back before the earliest such day instead of claiming a
    // gapped day delivered; `dailyScannedThrough` still points past it, so later days keep
    // scanning forward.
    const previousThrough = cursor.dailyThrough;
    const crossedGap =
      previousThrough !== null && gapDays.some(gapDay => gapDay <= previousThrough);
    cursor.dailyThrough = coalesceThrough(
      cursor.dailyAnchor,
      crossedGap ? null : previousThrough,
      cursor.dailyScannedThrough,
      gapDays,
      stepDay
    );
    cursor.dailyProgress = null;
  }
  cursor.dailyDeferredAttempts = 0;
  await writeCursor(env, cursor);
  return { key, digest, events, parts: hours.length, gaps: gaps.length, capacityReached };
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

/**
 * A window that can never be exported: size at the floor or an archive cap, a row that fails
 * validation, or events Axiom rejects. Each becomes a durable gap instead of blocking later
 * windows.
 */
function isPermanentWindowFailure(error: unknown): boolean {
  return (
    error instanceof InfisicalAuditFetchError &&
    (error.stage === 'size' || error.stage === 'validation' || error.stage === 'rejected')
  );
}

/** Durable gap list: deduplicated and NEVER evicted or auto-cleared. */
function addGap(gaps: string[], iso: string): string[] {
  if (!gaps.includes(iso)) gaps.push(iso);
  return gaps;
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

function hasDailyProgressGap(progress: DailyProgress): boolean {
  return (
    progress.gaps.length > 0 ||
    Object.values(progress.hourSlices ?? {}).some(slice => slice.gaps.length > 0)
  );
}

function rollbackDailyThrough(cursor: InfisicalAuditCursor, day: string): boolean {
  if (cursor.dailyThrough === null || cursor.dailyThrough < day) return false;
  const gapDays = cursor.dailyGaps.map(gap => `${gap}T00:00:00.000Z`);
  gapDays.push(day);
  cursor.dailyThrough = coalesceThrough(
    cursor.dailyAnchor,
    null,
    cursor.dailyScannedThrough,
    gapDays,
    stepDay
  );
  return true;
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

/** Slices of a dense hour: 12 five-minute windows, each archived and checkpointed in turn. */
const HOURLY_SLICE_MS = 5 * 60 * 1000;
const HOURLY_SLICES = 12;

function hourlySliceKey(hour: Date, label: string, digest: string): string {
  return `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly-slices/${hour.toISOString().slice(0, 13)}/${label}-${digest}.jsonl.gz`;
}

function hourlyManifestKey(hour: Date, digest: string): string {
  return `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly/${hour.toISOString().slice(0, 13)}-manifest-${digest}.json`;
}

type SlicedHourResult = {
  events: number;
  bytes: number;
  axiom: 'ok' | 'skipped';
  entries: { label: string; key: string; digest: string; events: number }[];
  gaps: string[];
};

/**
 * One dense hour, slice by slice. Every finished slice is archived, forwarded to Axiom, and
 * checkpointed before the next starts, so a run that exhausts its 100-request budget resumes
 * where it stopped instead of restarting the hour forever, and no run ever holds more than
 * one slice in memory. A slice that can never be exported is recorded as a slice-granularity
 * gap in `progress.gaps` and the rest of the hour still archives.
 */
async function fetchSlicedHour(
  env: Env,
  token: string,
  baseUrl: string,
  hour: Date,
  cursor: InfisicalAuditCursor,
  progress: HourlyProgress,
  sliceKeyFor: (label: string, digest: string) => string,
  gapWindow: 'hourly' | 'daily',
  checkpoint: (madeProgress: boolean) => Promise<void>,
  http: typeof fetch,
  budget: FetchBudget
): Promise<SlicedHourResult> {
  let axiom: 'ok' | 'skipped' = 'skipped';
  let bytes = 0;
  for (let index = 0; index < HOURLY_SLICES; index++) {
    const label = String(index * 5).padStart(2, '0');
    const sliceStart = new Date(hour.getTime() + index * HOURLY_SLICE_MS);
    const sliceIso = sliceStart.toISOString();
    const recorded = progress.slices[label];
    if (recorded !== undefined) {
      if (!recorded.posted) {
        try {
          const logs = await readArchivedPart(
            env,
            recorded.key,
            recorded.digest,
            'hourly_slice_digest_mismatch',
            budget
          );
          if ((await postSlice(env, recorded, logs, cursor, http, budget, checkpoint)) === 'ok')
            axiom = 'ok';
        } catch (error) {
          if (!isPermanentWindowFailure(error)) throw error;
          await recordSliceGap(
            cursor,
            progress,
            gapWindow,
            sliceStart,
            error,
            checkpoint,
            recorded
          );
        }
      }
      continue;
    }
    if (progress.gaps.includes(sliceIso)) continue;
    let fetched: InfisicalWindow;
    let entry: HourlyProgress['slices'][string];
    try {
      fetched = await fetchInfisicalAuditWindow(
        baseUrl,
        token,
        sliceStart,
        new Date(sliceStart.getTime() + HOURLY_SLICE_MS),
        http,
        budget
      );
      const jsonl = fetched.jsonl;
      const jsonlBytes = encodeJsonl(jsonl);
      const digest = await digestOfJsonl(jsonlBytes);
      const key = sliceKeyFor(label, digest);
      // The archive write is part of the slice: a permanent archive size failure gaps
      // only this slice, never the whole hour.
      await putJsonl(env, key, jsonl, jsonlBytes, budget);
      entry = { key, digest, events: fetched.logs.length, posted: fetched.logs.length === 0 };
    } catch (error) {
      if (!isPermanentWindowFailure(error)) {
        // No slice, receipt, or gap advanced: persist the cursor as-is without
        // resetting the caller's no-progress deferral counter.
        await checkpoint(false);
        throw error;
      }
      await recordSliceGap(cursor, progress, gapWindow, sliceStart, error, checkpoint);
      continue;
    }
    bytes += fetched.bytes;
    progress.slices[label] = entry;
    await checkpoint(true);
    if (entry.posted) continue;
    try {
      if ((await postSlice(env, entry, fetched.logs, cursor, http, budget, checkpoint)) === 'ok')
        axiom = 'ok';
    } catch (error) {
      if (!isPermanentWindowFailure(error)) throw error;
      await recordSliceGap(cursor, progress, gapWindow, sliceStart, error, checkpoint, entry);
    }
  }
  const entries = Object.entries(progress.slices)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([label, entry]) => ({
      label,
      key: entry.key,
      digest: entry.digest,
      events: entry.events,
    }));
  return {
    events: entries.reduce((total, entry) => total + entry.events, 0),
    bytes,
    axiom,
    entries,
    gaps: [...progress.gaps].sort(),
  };
}

async function recordSliceGap(
  cursor: InfisicalAuditCursor,
  progress: HourlyProgress,
  gapWindow: 'hourly' | 'daily',
  sliceStart: Date,
  error: unknown,
  checkpoint: (madeProgress: boolean) => Promise<void>,
  postedEntry?: HourlyProgress['slices'][string]
): Promise<void> {
  if (gapWindow === 'hourly' && hourlyGapCapacityReached(cursor, progress.hourStart)) {
    throw error;
  }
  progress.gaps = addGap(progress.gaps, sliceStart.toISOString());
  if (postedEntry !== undefined) postedEntry.posted = true;
  logGap(gapWindow, sliceStart, error);
  await checkpoint(true);
}

async function postSlice(
  env: Env,
  entry: HourlyProgress['slices'][string],
  logs: readonly SanitizedInfisicalAuditLog[],
  cursor: InfisicalAuditCursor,
  http: typeof fetch,
  budget: FetchBudget,
  checkpoint: (madeProgress: boolean) => Promise<void>
): Promise<'ok' | 'skipped'> {
  let result: 'ok' | 'skipped' = 'skipped';
  if (logs.length > 0) {
    result = await postAxiom(env, entry.key, entry.digest, logs, cursor, http, budget);
  }
  entry.posted = true;
  await checkpoint(true);
  return result;
}

function hourlyGapCapacityReached(cursor: InfisicalAuditCursor, hour: string): boolean {
  return cursor.hourlyGaps.length >= MAX_GAPS && !cursor.hourlyGaps.includes(hour);
}

/**
 * One dense hour on the hourly stream. Slices deliver directly; the hour finalizes as a
 * small manifest referencing them, never as one merged whole-hour object. A gapped hour
 * also joins the hourly gap list, so the delivered boundary never crosses it.
 */
async function deliverHourSliced(
  env: Env,
  token: string,
  baseUrl: string,
  hour: Date,
  cursor: InfisicalAuditCursor,
  http: typeof fetch,
  budget: FetchBudget
): Promise<WindowExport> {
  const hourIso = hour.toISOString();
  const progress =
    cursor.hourlyProgress?.hourStart === hourIso
      ? cursor.hourlyProgress
      : { hourStart: hourIso, slices: {}, gaps: [] };
  if (progress.gaps.length > 0 && hourlyGapCapacityReached(cursor, hourIso)) {
    throw new InfisicalAuditFetchError('size');
  }
  cursor.hourlyProgress = progress;
  const result = await fetchSlicedHour(
    env,
    token,
    baseUrl,
    hour,
    cursor,
    progress,
    (label, digest) => hourlySliceKey(hour, label, digest),
    'hourly',
    async madeProgress => {
      // Only an advancing slice, receipt, or gap resets the deferral counter: a budget
      // throw that completed nothing must keep counting toward the exhausted failure.
      if (madeProgress) cursor.hourlyDeferredAttempts = 0;
      await writeCursor(env, cursor);
    },
    http,
    budget
  );
  const manifest = JSON.stringify({ hour: hourIso, slices: result.entries, gaps: result.gaps });
  const manifestBytes = UTF8_ENCODER.encode(manifest);
  const digest = await sha256Hex(manifestBytes);
  const key = hourlyManifestKey(hour, digest);
  assertDeadline(budget);
  const archive = await putImmutable(env.AUDIT_ARCHIVE, key, manifestBytes, 'application/json');
  if (archive === 'existing') await verifyExisting(env, key, manifest, 'json');
  for (const gap of progress.gaps) {
    if (!cursor.hourlySliceGaps.includes(gap)) cursor.hourlySliceGaps.push(gap);
  }
  if (progress.gaps.length > 0) cursor.hourlyGaps = addGap(cursor.hourlyGaps, hourIso);
  cursor.hourlyProgress = null;
  // No cursor write here: the run loop's settleHour write persists the cleared progress,
  // the gap records, and the advanced scannedThrough in one state write, so a crash can
  // never strand a finalized hour with its progress cleared but its boundary unadvanced
  // (the slices and manifest are immutable and re-finalize identically on the next run).
  return { events: result.events, bytes: result.bytes, archive, axiom: result.axiom, key };
}

/** Delivers one hourly window whole: R2 first, pending checkpoint, then Axiom. */
async function deliverHourWhole(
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
  const jsonl = fetched.jsonl;
  const jsonlBytes = encodeJsonl(jsonl);
  const digest = await digestOfJsonl(jsonlBytes);
  const key = infisicalHourlyKey(hour, digest);
  const archive = await putJsonl(env, key, jsonl, jsonlBytes, budget);
  cursor.pendingHourly = { hourStart: hour.toISOString(), key, digest };
  await writeCursor(env, cursor);
  const axiom = await postAxiom(env, key, digest, fetched.logs, cursor, http, budget);
  cursor.pendingHourly = null;
  return { events: fetched.logs.length, bytes: fetched.bytes, archive, axiom, key };
}

/**
 * Delivers one hourly window. A whole-hour fetch that exhausts the run budget switches the
 * hour to slice mode for the next run; one that fails permanently switches at once, so only
 * the unexportable slice gaps instead of the whole hour.
 */
async function deliverHour(
  env: Env,
  token: string,
  baseUrl: string,
  hour: Date,
  cursor: InfisicalAuditCursor,
  http: typeof fetch,
  budget: FetchBudget
): Promise<WindowExport> {
  if (cursor.hourlyProgress?.hourStart === hour.toISOString()) {
    return deliverHourSliced(env, token, baseUrl, hour, cursor, http, budget);
  }
  try {
    return await deliverHourWhole(env, token, baseUrl, hour, cursor, http, budget);
  } catch (error) {
    if (isBudget(error)) {
      cursor.pendingHourly = null;
      cursor.hourlyProgress = { hourStart: hour.toISOString(), slices: {}, gaps: [] };
      await writeCursor(env, cursor);
      throw error;
    }
    if (isPermanentWindowFailure(error)) {
      cursor.pendingHourly = null;
      await writeCursor(env, cursor);
      return deliverHourSliced(env, token, baseUrl, hour, cursor, http, budget);
    }
    throw error;
  }
}

/** The read-only Infisical token, or why there is none to use. */
type ExportToken = { token: string } | { missing: 'missing' | 'empty' };

async function readExportToken(env: Env): Promise<ExportToken> {
  let token: string;
  try {
    token = await secretsFor(env).get(INFISICAL_AUDIT_TOKEN_SECRET);
  } catch (error) {
    if (error instanceof SecretUnavailableError && error.reason === 'missing') {
      return { missing: 'missing' };
    }
    throw error;
  }
  return token.trim() === '' ? { missing: 'empty' } : { token };
}

/**
 * One scheduled run. `now` and `http` are injected for tests; production passes
 * neither. A disabled flag, or a missing token before either stream is anchored,
 * returns `skipped`; a token lost after activation fails; an STS failure throws;
 * a budget exhaustion defers the remaining windows to the next cron.
 *
 * Two independent streams, each with a delivered boundary and a scan boundary:
 * `hourlyThrough`/`dailyThrough` only ever cross a window whose R2 write and
 * Axiom receipt both succeeded and which is not in that stream's gap list.
 * `hourlyScannedThrough`/`dailyScannedThrough` may pass a gap, so later healthy
 * windows still export. A permanent failure (size or archive cap, a row that
 * fails validation, events Axiom rejects) and a window still out of budget after
 * its deferrals are gaps: permanent operator-attention records that are never
 * auto-retried or auto-cleared, with the delivered boundary pinned before them
 * and every later run `incomplete`.
 */
export async function runInfisicalAuditExport(
  env: Env,
  now: Date = new Date(),
  http: typeof fetch = fetch
): Promise<InfisicalAuditExportResult> {
  if (env.INFISICAL_AUDIT_EXPORT_ENABLED === 'false') {
    return { status: 'skipped', reason: 'disabled' };
  }

  const baseUrl = normalizeManagerBaseUrl(env.INFISICAL_AUDIT_URL ?? INFISICAL_AUDIT_DEFAULT_URL);
  const oidcIdentityId =
    env.INFISICAL_AUDIT_IDENTITY_ID === undefined
      ? ''
      : normalizeManagerIdentityId(env.INFISICAL_AUDIT_IDENTITY_ID);
  let secret: ExportToken;
  if (
    resolveAuditEnvironment(env.AUDIT_ENVIRONMENT) === 'production' ||
    env.INFISICAL_AUDIT_OIDC !== undefined ||
    oidcIdentityId !== ''
  ) {
    // Fail closed: production, or any OIDC configuration, never falls back to a stored token.
    if (env.INFISICAL_AUDIT_OIDC === undefined) {
      const detail = 'oidc_binding_missing';
      console.error(JSON.stringify({ event: 'infisical_audit.export_failed', error: detail }));
      return { status: 'failed', detail };
    }
    if (oidcIdentityId === '') {
      const detail = 'oidc_identity_missing';
      console.error(JSON.stringify({ event: 'infisical_audit.export_failed', error: detail }));
      return { status: 'failed', detail };
    }
    try {
      secret = {
        token: await exchangeInfisicalOidcToken(
          baseUrl,
          oidcIdentityId,
          env.INFISICAL_AUDIT_OIDC,
          http
        ),
      };
    } catch (error) {
      const detail = infisicalExportErrorDetail(error);
      console.error(JSON.stringify({ event: 'infisical_audit.export_failed', error: detail }));
      return { status: 'failed', detail };
    }
  } else {
    secret = await readExportToken(env);
  }
  const cursor = await readCursor(env);
  if ('missing' in secret) {
    // An anchored exporter that loses its token must alert, never stop silently.
    if (cursor.hourlyAnchor !== null || cursor.dailyAnchor !== null) {
      const detail = `token_${secret.missing}`;
      console.error(JSON.stringify({ event: 'infisical_audit.export_failed', error: detail }));
      return { status: 'failed', detail };
    }
    console.log(
      JSON.stringify({ event: 'infisical_audit.export_skipped', reason: secret.missing })
    );
    return { status: 'skipped', reason: secret.missing };
  }
  const token = secret.token;
  if (
    cursor.dailyProgress !== null &&
    hasDailyProgressGap(cursor.dailyProgress) &&
    rollbackDailyThrough(cursor, cursor.dailyProgress.day)
  ) {
    await writeCursor(env, cursor);
  }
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
    await writeCursor(env, cursor);
  }
  const hourlyAnchor = cursorDate(cursor.hourlyAnchor) ?? previousHour;

  /** Delivered: advance the scan and pull delivery across it, never over a gap. */
  const settleHour = (hourIso: string): void => {
    cursor.hourlyScannedThrough = maxIso(cursor.hourlyScannedThrough, hourIso);
    cursor.hourlyThrough = coalesceThrough(
      cursor.hourlyAnchor,
      cursor.hourlyThrough,
      cursor.hourlyScannedThrough,
      cursor.hourlyGaps,
      stepHour
    );
  };

  /**
   * Records `hour` as a durable hourly gap and moves the scan past it, dropping any progress or
   * pending delivery of that hour (its archived objects stay as evidence). False when the gap
   * list is full: nothing changes and the stream stops.
   */
  const gapHour = (hour: Date, error: unknown): boolean => {
    const hourIso = hour.toISOString();
    logGap('hourly', hour, error);
    if (hourlyGapCapacityReached(cursor, hourIso)) {
      console.error(
        JSON.stringify({ event: 'infisical_audit.gap_capacity_reached', window: 'hourly' })
      );
      return false;
    }
    cursor.hourlyGaps = addGap(cursor.hourlyGaps, hourIso);
    cursor.hourlyScannedThrough = maxIso(cursor.hourlyScannedThrough, hourIso);
    cursor.hourlyDeferredAttempts = 0;
    if (cursor.hourlyProgress?.hourStart === hourIso) cursor.hourlyProgress = null;
    if (cursor.pendingHourly?.hourStart === hourIso) cursor.pendingHourly = null;
    return true;
  };

  let hourlyBlocked = false;
  // Resume a written-but-unconfirmed hourly object from its exact R2 key.
  if (cursor.pendingHourly !== null) {
    const pending = cursor.pendingHourly;
    const pendingStart = new Date(pending.hourStart);
    try {
      const logs = await readArchivedPart(
        env,
        pending.key,
        pending.digest,
        'hourly_pending_digest_mismatch',
        hourlyBudget
      );
      const axiom =
        logs.length === 0
          ? 'skipped'
          : await postAxiom(env, pending.key, pending.digest, logs, cursor, http, hourlyBudget);
      logHour(pendingStart, {
        events: logs.length,
        bytes: 0,
        archive: 'existing',
        axiom,
        key: pending.key,
      });
      hours += 1;
      cursor.pendingHourly = null;
      cursor.hourlyDeferredAttempts = 0;
      settleHour(pending.hourStart);
      await writeCursor(env, cursor);
    } catch (error) {
      logFailure('hourly', pendingStart, error);
      if (isPermanentWindowFailure(error)) {
        if (gapHour(pendingStart, error)) await writeCursor(env, cursor);
        else hourlyBlocked = true;
      } else if (isBudget(error)) {
        // A replay that never finishes counts toward the same bound as a new hour's deferrals.
        cursor.hourlyDeferredAttempts += 1;
        await writeCursor(env, cursor);
        if (cursor.hourlyDeferredAttempts > MAX_HOURLY_DEFERRALS) {
          failure = 'hourly_budget_exhausted';
        } else {
          deferred = true;
        }
        hourlyBlocked = true;
      } else {
        failure = infisicalExportErrorDetail(error);
        try {
          await writeCursor(env, cursor);
        } catch {
          // Preserve the original failure when the cursor write itself is what failed.
        }
        hourlyBlocked = true;
      }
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
      settleHour(hourIso);
      await writeCursor(env, cursor);
      nextHour = windowEnd;
    } catch (error) {
      logFailure('hourly', nextHour, error);
      if (isPermanentWindowFailure(error)) {
        if (!gapHour(nextHour, error)) break;
        await writeCursor(env, cursor);
        nextHour = windowEnd;
        continue;
      }
      if (isBudget(error)) {
        cursor.hourlyDeferredAttempts += 1;
        // An hour still out of budget after its deferrals becomes a gap, so later hours export
        // on the next run; a full gap list fails the run instead.
        if (cursor.hourlyDeferredAttempts > MAX_HOURLY_DEFERRALS && !gapHour(nextHour, error)) {
          failure = 'hourly_budget_exhausted';
        } else {
          deferred = true;
        }
        await writeCursor(env, cursor);
        break;
      }
      failure = infisicalExportErrorDetail(error);
      try {
        await writeCursor(env, cursor);
      } catch {
        // Preserve the original failure when the cursor write itself is what failed.
      }
      break;
    }
  }

  const reconcileFrom = addUtcDays(yesterday, -1);
  if (cursor.dailyAnchor === null) {
    cursor.dailyAnchor = reconcileFrom.toISOString();
    await writeCursor(env, cursor);
  }
  const dailyAnchor = cursorDate(cursor.dailyAnchor) ?? reconcileFrom;
  /** The day a normal scan starts from: catch up, else the 2-day lookback. */
  const normalDailyStart = (): Date => {
    const scanned = cursorDate(cursor.dailyScannedThrough) ?? cursorDate(cursor.dailyThrough);
    if (scanned === null) return dailyAnchor;
    return scanned.getTime() < reconcileFrom.getTime() ? addUtcDays(scanned, 1) : reconcileFrom;
  };

  const dailyBudget: FetchBudget = createFetchBudget(100, 4 * 60 * 1000);

  /** Checkpointed daily work, for the no-progress deferral bound below. */
  const dailySignature = (): number => {
    const progress = cursor.dailyProgress;
    if (progress === null) return 0;
    let signature = Object.keys(progress.hours).length * 100 + progress.gaps.length;
    for (const hour of Object.values(progress.hourSlices ?? {})) {
      signature += Object.keys(hour.slices).length + hour.gaps.length;
    }
    return signature;
  };

  /**
   * Records one hour of the day in progress as a durable gap, dropping any part recorded for it
   * (its archived objects stay as evidence), and pins daily delivery before the day.
   */
  const gapDailyHour = (progress: DailyProgress, hour: Date, error: unknown): void => {
    delete progress.hours[hourLabel(hour)];
    progress.gaps = addGap(progress.gaps, hour.toISOString());
    rollbackDailyThrough(cursor, progress.day);
    logGap('daily', hour, error);
  };

  let nextDay =
    cursor.dailyProgress !== null ? new Date(cursor.dailyProgress.day) : normalDailyStart();
  while (!dailyDeferred && days < MAX_DAYS_PER_RUN) {
    if (nextDay.getTime() > yesterday.getTime()) break;
    const dayEnd = addUtcDays(nextDay, 1);
    const dayIso = nextDay.toISOString();
    const daySignatureBefore = dailySignature();
    /** The hour a budget stop interrupted; null once every hour of the day is settled. */
    let stalledHour: Date | null = null;
    try {
      let progress: DailyProgress | null = cursor.dailyProgress;
      if (progress === null || progress.day !== dayIso) {
        progress = {
          day: dayIso,
          hours: {},
          gaps: cursor.dailyGappedHours.filter(hour => hour.startsWith(dayKey(nextDay))),
        };
        cursor.dailyProgress = progress;
        await writeCursor(env, cursor);
      }
      const activeProgress: DailyProgress = progress;
      for (let at = nextDay.getTime(); at < dayEnd.getTime(); at += 60 * 60 * 1000) {
        const hour = new Date(at);
        stalledHour = hour;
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
          gapDailyHour(activeProgress, hour, error);
          await writeCursor(env, cursor);
        }
      }
      stalledHour = null;
      const finished = await finishDay(env, nextDay, cursor, dailyBudget);
      if (logDaily(nextDay, finished)) incomplete = true;
      if (finished.capacityReached) break;
      days += 1;
      nextDay = dayEnd;
    } catch (error) {
      logFailure('daily', nextDay, error);
      if (isBudget(error)) {
        // Bound no-progress deferrals like the hourly stream: a day whose checkpoints advanced
        // (parts or slices) defers cleanly; past the bound the stalled hour becomes a gap, so
        // the rest of the day and later days export while every run stays incomplete.
        cursor.dailyDeferredAttempts =
          dailySignature() > daySignatureBefore ? 0 : (cursor.dailyDeferredAttempts ?? 0) + 1;
        if ((cursor.dailyDeferredAttempts ?? 0) <= MAX_HOURLY_DEFERRALS) {
          dailyDeferred = true;
        } else if (stalledHour !== null && cursor.dailyProgress?.day === dayIso) {
          gapDailyHour(cursor.dailyProgress, stalledHour, error);
          cursor.dailyDeferredAttempts = 0;
          dailyDeferred = true;
        } else {
          failure = 'daily_budget_exhausted';
        }
        await writeCursor(env, cursor);
        break;
      }
      if (dailySignature() > daySignatureBefore) cursor.dailyDeferredAttempts = 0;
      failure = failure ?? infisicalExportErrorDetail(error);
      try {
        await writeCursor(env, cursor);
      } catch {
        // Preserve the original failure when the cursor write itself is what failed.
      }
      break;
    }
  }

  if (failure !== null) return { status: 'failed', detail: failure };
  const pendingHourlyGap =
    cursor.hourlyProgress !== null &&
    cursor.hourlyProgress.gaps.length > 0 &&
    !cursor.hourlyGaps.includes(cursor.hourlyProgress.hourStart);
  const pendingDailyGap =
    cursor.dailyProgress !== null &&
    hasDailyProgressGap(cursor.dailyProgress) &&
    !cursor.dailyGaps.includes(dayKey(new Date(cursor.dailyProgress.day)));
  const gaps =
    cursor.hourlyGaps.length +
    cursor.dailyGaps.length +
    Number(pendingHourlyGap) +
    Number(pendingDailyGap && cursor.dailyGaps.length < MAX_GAPS);
  if (incomplete || gaps > 0) {
    return {
      status: 'incomplete',
      hours,
      days,
      gaps,
    };
  }
  return { status: 'ok', hours, days, deferred: deferred || dailyDeferred };
}

/** The WORM key prefixes a test or operator reads back. */
export const INFISICAL_AUDIT_EXPORT_PREFIXES = {
  hourly: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}hourly/`,
  daily: `${INFISICAL_AUDIT_ARCHIVE_PREFIX}daily/`,
} as const;
