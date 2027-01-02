import { createHash } from 'node:crypto';
import * as z from 'zod';
import { ENKRYPT_DETECTOR_IDS } from '@kilocode/db/schema-types';
import {
  coverageReport,
  detectorsReport,
  guardrailBlockMessage,
  scanRequest,
  skippedScanResult,
  type EnkryptDetectDependencies,
  type EnkryptGuardrailScan,
  type EnkryptGuardrailScanResult,
  type EnkryptGuardrailVerdict,
  type EnkryptScanContext,
  type EnkryptScanCoverage,
  scanKind,
  scanLogFields,
  totalCredits,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detect';
import {
  joinSegments,
  renderSegment,
  type RequestScanParts,
  type RequestSegment,
  type RequestToolDefinition,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/request-text';
import {
  scanUnits,
  type ScanUnit,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/scan-chunks';
import type { EnkryptGuardrailConfig } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';
import {
  MAX_REPORTED_FLAGGED_TOOLS,
  type EnkryptFlaggedTool,
  type EnkryptGuardrailReport,
  type EnkryptInputPartScanReport,
  type EnkryptScanReport,
  type EnkryptSegmentsPart,
  type EnkryptToolScanReport,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * Bump when key derivation or the meaning of a cached verdict changes, for example how detector
 * results are parsed or which detections block, so entries written by older code stop matching.
 * Extraction changes already change the hashed segments.
 */
const VERDICT_CACHE_VERSION = 6;

/**
 * `refreshRequestVerdicts` renews allows only above the failed-scan TTL, so a hit cannot
 * promote a short-lived failure to a full allow. Blocks expire even on repeated hits.
 */
export const ENKRYPT_VERDICT_CACHE_TTL_SECONDS = 24 * 60 * 60;

/**
 * How long content whose scan Enkrypt failed is cached as allowed. Deliberately short: long enough
 * that the following steps of a conversation do not resend the same content to an Enkrypt that is
 * already failing, short enough that the content is rescanned soon, once Enkrypt has recovered.
 * Hits never renew it.
 */
export const ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS = 5 * 60;

/** Maximum number of verdict cache keys sent to Redis in one read or refresh call. */
const VERDICT_CACHE_BATCH_SIZE = 256;

/** How many verdict cache read batches may be in flight at once. */
const VERDICT_CACHE_READ_CONCURRENCY = 4;

const UNSCANNABLE_ATTACHMENT_MESSAGE =
  "Your organization's Enkrypt AI guardrail cannot inspect a document or file attachment in this request, so it was not sent. Remove the attachment or send its text as UTF-8, then retry.";

const cachedBlockVerdictSchema = z
  .object({
    action: z.literal('block'),
    detectors: z.array(z.enum(ENKRYPT_DETECTOR_IDS)).nonempty(),
  })
  .strict();

export type EnkryptVerdictCacheEntry = {
  key: string;
  verdict: 'allow' | z.infer<typeof cachedBlockVerdictSchema>;
  ttlSeconds: number;
};

export type EnkryptVerdictCacheStore = {
  mget(keys: string[]): Promise<unknown[]>;
  set(
    key: string,
    value: EnkryptVerdictCacheEntry['verdict'],
    options: { ex: number } & ({ nx: true } | { nx?: never })
  ): Promise<unknown>;
  /**
   * Resets the TTL of each of `keys` to `ex` seconds, but only of a key that still holds an allow
   * and has more than `minRemainingMs` milliseconds left, so neither a block, including one that
   * replaced the allow since the lookup, nor a failed scan's short-lived allow is ever renewed.
   */
  refresh(keys: string[], options: { ex: number; minRemainingMs: number }): Promise<unknown>;
};

export type EnkryptGuardrailRequest = EnkryptScanContext & {
  parts: RequestScanParts;
};

type RequestPart = keyof RequestScanParts;

export type EnkryptCachedScanResult = Omit<EnkryptGuardrailScanResult, 'report'> & {
  /** Null when no scan ran. */
  report: EnkryptInputPartScanReport | null;
  /** One entry per segment, or slice of one, whose verdict can be cached. */
  cacheEntries: EnkryptVerdictCacheEntry[];
};

type ReadyConfig = Extract<EnkryptGuardrailConfig, { status: 'ready' }>;

type ScanDependencies = EnkryptDetectDependencies & {
  store: EnkryptVerdictCacheStore | null;
  /**
   * Called with a call's usage records as soon as the call finishes, so they survive a later call
   * that throws. The same records are also in the part's result, so account for only one of them.
   */
  onUsage?: (usageRecords: EnkryptGuardrailScanResult['usageRecords']) => void;
  /**
   * Called with a call's cache entry as soon as the call finishes, before the next call starts, so
   * the entry can be written while the scan goes on. The same object is also in the part's result.
   */
  onCacheEntry?: (entry: EnkryptVerdictCacheEntry) => void;
  /**
   * Called once, after every lookup and before any call starts, with the keys of the cached allows
   * the request found, each once, so their TTLs can be renewed with `refreshRequestVerdicts`.
   * Cached blocks are left out; see `ENKRYPT_VERDICT_CACHE_TTL_SECONDS`.
   */
  onCacheHits?: (keys: string[]) => void;
};

function configHash(config: ReadyConfig): Buffer {
  return createHash('sha256')
    .update(
      JSON.stringify({
        detectors: config.detectors,
        blockingDetectors: [...config.blockingDetectors].sort(),
      })
    )
    .digest();
}

/**
 * The key of one unit: a segment, or a slice of a segment too long for one Enkrypt call. Enkrypt
 * judges chunks of its input individually, so a unit's verdict does not depend on the text around
 * it, and each unit is cached on its own wherever it appears. Text is hashed as UTF-16 code units
 * to stay exact for lone surrogates, which UTF-8 would replace.
 *
 * The scope is the organization, the part, and the detector configuration, but not the user, so
 * members of an organization share verdicts: the same tool definitions, system prompts, and
 * messages are scanned once for all of them.
 *
 * Timing attacks on this cache between members of the same organization are deliberately not
 * defended against: scan latency can reveal to a member that someone in their organization sent
 * the same text before, and we accept that within an organization. Keys never cross organizations.
 */
export function verdictCacheKey(
  { organizationId }: Pick<EnkryptGuardrailRequest, 'organizationId'>,
  config: ReadyConfig,
  part: RequestPart,
  text: string
): string {
  return unitVerdictCacheKey(organizationId, part, configHash(config), text);
}

function unitVerdictCacheKey(
  organizationId: string,
  part: RequestPart,
  configDigest: Buffer,
  text: string
): string {
  const keyPrefix = `enkrypt-guardrail:verdict:v${VERDICT_CACHE_VERSION}:${organizationId}:${part}:`;
  const hash = createHash('sha256')
    .update(keyPrefix)
    .update(configDigest)
    .update(`${text.length}:`)
    .update(text, 'utf16le')
    .digest('hex');
  return `${keyPrefix}${hash}`;
}

/**
 * A cached verdict, or null for none. A block names only detectors that block now, so a detector
 * switched to log only no longer rejects content cached as blocked.
 */
function cachedVerdict(
  value: unknown,
  config: ReadyConfig
): EnkryptVerdictCacheEntry['verdict'] | null {
  if (value === 'allow') return 'allow';
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  const blocked = cachedBlockVerdictSchema.safeParse(parsed);
  return blocked.success &&
    blocked.data.detectors.every(detector => config.blockingDetectors.includes(detector))
    ? blocked.data
    : null;
}

type CachedVerdict = EnkryptVerdictCacheEntry['verdict'];

/**
 * The verdict cache of a request, when it is used: with a store and a ready configuration. `hits`
 * collects the keys of the allows its lookups found.
 */
type VerdictCache = {
  store: EnkryptVerdictCacheStore;
  config: ReadyConfig;
  configDigest: Buffer;
  hits: Set<string>;
};

/** A unit and its verdict cache key, or null when the cache is not used. */
type KeyedUnit = ScanUnit & { key: string | null };

/** A unit and its cached verdict, or null for none. */
type LookedUpUnit = KeyedUnit & { verdict: CachedVerdict | null };

/** The rendered segments and keyed units of a request part, prepared for the shared lookup. */
type PartUnits = { rendered: string[]; units: KeyedUnit[] };

/** A tool definition and the units of its segments, prepared for the shared lookup. */
type ToolUnits = PartUnits & { tool: RequestToolDefinition };

function keyedUnits(
  request: EnkryptScanContext,
  part: RequestPart,
  segments: RequestSegment[],
  cache: VerdictCache | null,
  maxScanCharacters: number
): KeyedUnit[] {
  return scanUnits(segments, maxScanCharacters).map(unit => ({
    ...unit,
    key: cache
      ? unitVerdictCacheKey(request.organizationId, part, cache.configDigest, unit.text)
      : null,
  }));
}

type VerdictLookup = { failed: boolean; verdicts: Map<string, CachedVerdict> };

/**
 * The cached verdicts of `units`, by key, looked up in bounded batches issued a bounded number at
 * a time, and whether any lookup failed. Each batch is looked up independently: a failed batch
 * finds no verdict for its units, so they are scanned, while verdicts from batches that succeeded
 * are kept. The cache status of a part is derived from its own units with `cacheStatus`.
 */
async function lookup(
  organizationId: string,
  units: KeyedUnit[],
  cache: VerdictCache | null
): Promise<VerdictLookup> {
  const verdicts = new Map<string, CachedVerdict>();
  const keys = [...new Set(units.flatMap(unit => (unit.key ? [unit.key] : [])))];
  if (!cache || keys.length === 0) return { failed: false, verdicts };
  const batches: string[][] = [];
  for (let start = 0; start < keys.length; start += VERDICT_CACHE_BATCH_SIZE) {
    batches.push(keys.slice(start, start + VERDICT_CACHE_BATCH_SIZE));
  }
  const allowHits: string[] = [];
  let failed = false;
  let failure: unknown;
  for (let start = 0; start < batches.length; start += VERDICT_CACHE_READ_CONCURRENCY) {
    const group = batches.slice(start, start + VERDICT_CACHE_READ_CONCURRENCY);
    const outcomes = await Promise.allSettled(group.map(async batch => cache.store.mget(batch)));
    let waveSucceeded = false;
    for (let index = 0; index < outcomes.length; index += 1) {
      const outcome = required(outcomes[index]);
      if (outcome.status === 'rejected') {
        if (!failed) failure = outcome.reason;
        failed = true;
        continue;
      }
      const batch = required(group[index]);
      try {
        const values = outcome.value;
        if (!Array.isArray(values)) {
          throw new TypeError('verdict cache batch response is not an array');
        }
        waveSucceeded = true;
        batch.forEach((key, keyIndex) => {
          const verdict = cachedVerdict(values[keyIndex], cache.config);
          if (!verdict) return;
          verdicts.set(key, verdict);
          if (verdict === 'allow') allowHits.push(key);
        });
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
    if (!waveSucceeded) break;
  }
  if (failed) {
    warnExceptInTest('[enkrypt-guardrail] verdict cache lookup failed; scanning uncached units', {
      organization_id: organizationId,
      error: failure instanceof Error ? failure.message : String(failure),
    });
  }
  for (const key of allowHits) cache.hits.add(key);
  return { failed, verdicts };
}

/**
 * The cache status of one part: `off` when the cache is not used or the part has nothing to look
 * up, `error` when the shared lookup failed, `hit` when any of its own units has a cached verdict,
 * otherwise `miss`. A part does not inherit another part's hit.
 */
function cacheStatus(
  units: KeyedUnit[],
  cache: VerdictCache | null,
  { failed, verdicts }: VerdictLookup
): EnkryptScanCoverage['cache'] {
  const keys = units.flatMap(unit => (unit.key ? [unit.key] : []));
  if (!cache || keys.length === 0) return 'off';
  if (failed) return 'error';
  return keys.some(key => verdicts.has(key)) ? 'hit' : 'miss';
}

function withVerdicts(units: KeyedUnit[], verdicts: Map<string, CachedVerdict>): LookedUpUnit[] {
  return units.map(unit => ({
    ...unit,
    verdict: unit.key === null ? null : (verdicts.get(unit.key) ?? null),
  }));
}

/** The first cached block among `units`, if any. */
function cachedBlock(units: LookedUpUnit[]): Exclude<CachedVerdict, 'allow'> | undefined {
  for (const { verdict } of units) {
    if (verdict !== null && verdict !== 'allow') return verdict;
  }
  return undefined;
}

/**
 * How much of a part the cache covers. The segments whose units all have a cached verdict count
 * whole, joined as in the part. Of a segment split into slices with some uncached, the body text
 * of its cached slices counts too, once where slices overlap. Units are counted as they appear, so
 * a repeated unit counts each time. `totalCharacters` is the part's joined length.
 */
function cachedCoverage(
  rendered: string[],
  units: LookedUpUnit[],
  totalCharacters: number
): Pick<EnkryptScanCoverage, 'cachedCharacters' | 'cachedSegments' | 'totalUnits' | 'cachedUnits'> {
  const uncached = new Set(units.filter(unit => !unit.verdict).map(unit => unit.segment));
  const cached = rendered.filter((_, index) => !uncached.has(index));
  let partial = 0;
  let coveredEnd = 0;
  let coveredSegment = -1;
  for (const { segment, verdict, bodyRange } of units) {
    if (!verdict || !bodyRange || !uncached.has(segment)) continue;
    if (segment !== coveredSegment) {
      coveredSegment = segment;
      coveredEnd = 0;
    }
    partial += Math.max(0, bodyRange.end - Math.max(bodyRange.start, coveredEnd));
    coveredEnd = Math.max(coveredEnd, bodyRange.end);
  }
  return {
    cachedCharacters: Math.min(joinSegments(cached).length + partial, totalCharacters),
    cachedSegments: cached.length,
    totalUnits: units.length,
    cachedUnits: units.filter(unit => unit.verdict).length,
  };
}

/** An uncached unit, and the position of its last occurrence among the units of its part. */
type CallUnit = KeyedUnit & { last: number };

function unitId(unit: KeyedUnit): string {
  return unit.key ?? unit.text;
}

/**
 * The units without a cached verdict, each once and each scanned by its own Enkrypt call, so
 * different segments, such as a user message and a tool result, are never judged together. A unit
 * that repeats keeps its first position in the result but runs at its last occurrence; see
 * `newestFirst`.
 */
function uncachedUnits(units: LookedUpUnit[]): CallUnit[] {
  const calls = new Map<string, CallUnit>();
  units.forEach((unit, index) => {
    if (unit.verdict) return;
    const id = unitId(unit);
    const call = calls.get(id);
    if (call) call.last = index;
    else calls.set(id, { ...unit, last: index });
  });
  return [...calls.values()];
}

/**
 * The scans of a part's calls in the order they run: by the last occurrence of their unit, latest
 * first, so a repeated unit runs at its newest position.
 */
function newestFirst(scans: EnkryptGuardrailScan[], calls: CallUnit[]): EnkryptGuardrailScan[] {
  if (calls.length === 0) return scans;
  return scans
    .map((scan, index) => ({ scan, last: required(calls[index]).last }))
    .sort((a, b) => b.last - a.last)
    .map(each => each.scan);
}

/**
 * A scan that let its content through without a clean result: a blocking scan that failed open, or
 * a failed log-only scan, other than for a client disconnect. Its content is cached as allowed, but
 * only for `ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS`. This is a deliberate tradeoff: without a cached
 * verdict, every later step of the conversation would resend the same content to an Enkrypt that is
 * already failing, and with the usual TTL it would stay unscanned for days. With the short TTL it is
 * rescanned soon anyway.
 *
 * A call that was never made is not cached, whether the Enkrypt rate limit refused it or the
 * request's deadline left no time to start it: it sent nothing to Enkrypt, so caching it spares
 * Enkrypt nothing and only delays the scan. A later request that sends the content tries it again.
 */
function isFailedAllow({ verdict, report }: EnkryptGuardrailScanResult): boolean {
  if (report.attempts === 0) return false;
  if (verdict.action === 'fail_open') return true;
  return (
    verdict.action === 'allow' &&
    report.scan === 'log_only' &&
    report.error !== null &&
    report.decision !== 'client_aborted'
  );
}

/**
 * What to cache for a scan whose content had no cached verdict, and for how long: an allow, a
 * genuine block, or nothing.
 */
function cacheableVerdict(
  result: EnkryptGuardrailScanResult,
  config: ReadyConfig
): Omit<EnkryptVerdictCacheEntry, 'key'> | null {
  if (isFailedAllow(result)) {
    return { verdict: 'allow', ttlSeconds: ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS };
  }
  const decision = result.usageRecords.at(-1)?.decision;
  if (result.verdict.action === 'allow' && decision === 'allowed') {
    return { verdict: 'allow', ttlSeconds: ENKRYPT_VERDICT_CACHE_TTL_SECONDS };
  }
  const blockingDetectors = result.report.detectors_fired.filter(detector =>
    config.blockingDetectors.includes(detector)
  );
  return result.verdict.action === 'block' && decision === 'blocked' && blockingDetectors.length > 0
    ? {
        verdict: { action: 'block', detectors: blockingDetectors },
        ttlSeconds: ENKRYPT_VERDICT_CACHE_TTL_SECONDS,
      }
    : null;
}

/**
 * A skipped unit has no result, and a unit without a cache key cannot be remembered.
 */
function callCacheEntry(
  { key }: KeyedUnit,
  result: EnkryptGuardrailScanResult | null,
  cache: VerdictCache | null
): EnkryptVerdictCacheEntry | null {
  const cacheable = cache && result ? cacheableVerdict(result, cache.config) : null;
  return cacheable && key ? { key, ...cacheable } : null;
}

/** Calls that failed but whose units are cached as allowed briefly anyway; see `isFailedAllow`. */
function failedCallsCached(
  results: (EnkryptGuardrailScanResult | null)[],
  cache: VerdictCache | null
): number {
  if (!cache) return 0;
  return results.filter(result => result !== null && isFailedAllow(result)).length;
}

/** Calls whose verdicts are cached for the usual TTL: a genuine allow or block. */
function callsCached(
  results: (EnkryptGuardrailScanResult | null)[],
  cache: VerdictCache | null
): number {
  if (!cache) return 0;
  return results.filter(
    result =>
      result !== null && !isFailedAllow(result) && cacheableVerdict(result, cache.config) !== null
  ).length;
}

type CallOutcomes = NonNullable<EnkryptScanReport['call_outcomes']>;

const NO_CALL_OUTCOMES: CallOutcomes = {
  allowed: 0,
  flagged: 0,
  blocked: 0,
  failed: 0,
  not_sent: 0,
};

/** How a call that was not skipped ended. A call that was never sent reports no attempt. */
function callOutcome({ report }: EnkryptGuardrailScanResult): keyof CallOutcomes {
  if (report.attempts === 0) return 'not_sent';
  if (report.decision === 'blocked') return 'blocked';
  if (report.decision !== 'allowed') return 'failed';
  return report.detectors_fired.length > 0 ? 'flagged' : 'allowed';
}

/** The outcomes of a part's calls, one per uncached unit; skipped calls are counted apart. */
function callOutcomes(
  calls: KeyedUnit[],
  results: (EnkryptGuardrailScanResult | null)[]
): CallOutcomes {
  const outcomes = { ...NO_CALL_OUTCOMES };
  if (calls.length === 0) return outcomes;
  for (const result of results) if (result) outcomes[callOutcome(result)] += 1;
  return outcomes;
}

const DECISION_SEVERITY: readonly EnkryptScanReport['decision'][] = [
  'blocked',
  'error_fail_closed',
  'error_fail_open',
  'error_logged',
  'client_aborted',
  'allowed',
];

function bySeverity<T extends { decision: EnkryptScanReport['decision'] }>(a: T, b: T): number {
  return DECISION_SEVERITY.indexOf(a.decision) - DECISION_SEVERITY.indexOf(b.decision);
}

function mostSevereDecision(
  decisions: EnkryptScanReport['decision'][]
): EnkryptScanReport['decision'] {
  return DECISION_SEVERITY.find(each => decisions.includes(each)) ?? 'allowed';
}

/** The error of the most severe report that failed. */
function mostSevereError(reports: EnkryptScanReport[]): EnkryptScanReport['error'] {
  return reports.toSorted(bySeverity).find(report => report.error !== null)?.error ?? null;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/**
 * The result of a part's calls that ran, one unit each: it blocks when any call blocks, is
 * otherwise unavailable when any call's scan is, and otherwise fails open when any call's scan
 * does. The calls run one at a time, so their latencies add up. When none of them ran, because the
 * request was blocked first, the part reports no call and gates nothing.
 */
function combineChunks(
  scans: EnkryptGuardrailScan[],
  results: (EnkryptGuardrailScanResult | null)[]
): EnkryptGuardrailScanResult {
  const ran = results.filter(result => result !== null);
  if (ran.length === 0) return skippedScanResult(required(scans[0]));
  const first = required(ran[0]);
  if (ran.length === 1) return first;
  const reports = ran.map(result => result.report);
  return {
    verdict: mostSevereVerdict(ran.map(result => result.verdict)),
    usageRecords: ran.flatMap(result => result.usageRecords),
    report: {
      ...first.report,
      scanned_characters: sum(reports.map(report => report.scanned_characters)),
      decision: mostSevereDecision(reports.map(report => report.decision)),
      error: mostSevereError(reports),
      detectors_fired: ENKRYPT_DETECTOR_IDS.filter(id =>
        reports.some(report => report.detectors_fired.includes(id))
      ),
      attempts: sum(reports.map(report => report.attempts)),
      credits_cost: totalCredits(reports.map(report => report.credits_cost)),
      latency_ms: sum(reports.map(report => report.latency_ms)),
    },
  };
}

/**
 * A part's verdict cache lookup, done before any of the request's scans start: the Enkrypt calls it
 * still needs, in the order of its units, whether a cached block already rejects the request, and
 * how to turn the results of its calls into the part's result. A call's result is null when it was
 * skipped because an earlier call, or a cached verdict, blocked the request.
 */
type PartPlan = {
  scans: EnkryptGuardrailScan[];
  /** `scans` in the order they run, newest unit first. */
  scanOrder: EnkryptGuardrailScan[];
  /** The unit each scan that makes a call scans. */
  unitOfScan: Map<EnkryptGuardrailScan, KeyedUnit>;
  cachedBlock: boolean;
  finish(
    resultOf: (scan: EnkryptGuardrailScan) => EnkryptGuardrailScanResult | null,
    entryOf: (scan: EnkryptGuardrailScan) => EnkryptVerdictCacheEntry | null
  ): EnkryptCachedScanResult;
};

/** Calls skipped because an earlier call blocked the request. */
function skippedCalls(results: (EnkryptGuardrailScanResult | null)[]): number {
  return results.filter(result => result === null).length;
}

/**
 * A scan for each call, of its one unit. With nothing to scan, one scan of no text still reports
 * the part, without an Enkrypt call.
 */
function callScans(
  request: EnkryptScanContext,
  coverage: EnkryptScanCoverage,
  calls: KeyedUnit[]
): EnkryptGuardrailScan[] {
  if (calls.length === 0) return [{ ...request, text: '', coverage }];
  return calls.map((call, index) => ({
    ...request,
    text: call.text,
    coverage: { ...coverage, chunk: { index, count: calls.length } },
  }));
}

/** Pairs each scan of `callScans` that makes a call with its unit. */
function scanUnitEntries(
  scans: EnkryptGuardrailScan[],
  calls: KeyedUnit[]
): [EnkryptGuardrailScan, KeyedUnit][] {
  return calls.map((call, index) => [required(scans[index]), call]);
}

/**
 * Plans the system prompt or the conversation. Each segment, or each slice of a segment too long
 * for one Enkrypt call, has its verdict cached on its own; only the units without one are scanned,
 * each by its own call. A cached block of any unit rejects the request. A cache failure scans the
 * part in full. A failed scan is cached as allowed only briefly; see `isFailedAllow`.
 */
function planSegmentsPart(
  part: EnkryptSegmentsPart,
  segments: RequestSegment[],
  { rendered, units: keyed }: PartUnits,
  request: EnkryptScanContext,
  cache: VerdictCache | null,
  lookupResult: VerdictLookup
): PartPlan {
  const status = cacheStatus(keyed, cache, lookupResult);
  const units = withVerdicts(keyed, lookupResult.verdicts);
  const totalCharacters = joinSegments(rendered).length;
  const coverage: EnkryptScanCoverage = {
    part,
    cache: status,
    totalCharacters,
    totalSegments: segments.length,
    ...cachedCoverage(rendered, units, totalCharacters),
    omittedAttachments: segments.filter(segment => segment.body === null).length,
  };
  const block = cachedBlock(units);
  if (block && cache) {
    const { detectors } = block;
    const skipped = uncachedUnits(units).length;
    const report: EnkryptInputPartScanReport = {
      ...coverageReport(cache.config, coverage),
      part,
      scanned_characters: 0,
      decision: 'blocked',
      error: null,
      detectors_fired: detectors,
      attempts: 0,
      credits_cost: null,
      latency_ms: 0,
      chunks: skipped,
      failed_calls_cached: 0,
      calls_cached: 0,
      call_outcomes: { ...NO_CALL_OUTCOMES },
      calls_skipped: skipped,
    };
    console.debug('[enkrypt-guardrail] decision', { ...scanLogFields(request), ...report });
    return {
      scans: [],
      scanOrder: [],
      unitOfScan: new Map(),
      cachedBlock: true,
      finish: () => ({
        verdict: { action: 'block', message: guardrailBlockMessage(detectors, null) },
        usageRecords: [],
        report,
        cacheEntries: [],
      }),
    };
  }
  if (
    request.config.status === 'ready' &&
    scanKind(request.config) === 'blocking' &&
    segments.some(segment => segment.unscannable === true)
  ) {
    const skipped = uncachedUnits(units).length;
    const report: EnkryptInputPartScanReport = {
      ...coverageReport(request.config, coverage),
      part,
      scanned_characters: 0,
      decision: 'error_fail_closed',
      error: 'unscannable_attachment',
      detectors_fired: [],
      attempts: 0,
      credits_cost: null,
      latency_ms: 0,
      chunks: skipped,
      failed_calls_cached: 0,
      calls_cached: 0,
      call_outcomes: { ...NO_CALL_OUTCOMES },
      calls_skipped: skipped,
    };
    console.debug('[enkrypt-guardrail] decision', { ...scanLogFields(request), ...report });
    return {
      scans: [],
      scanOrder: [],
      unitOfScan: new Map(),
      cachedBlock: true,
      finish: () => ({
        verdict: { action: 'block', message: UNSCANNABLE_ATTACHMENT_MESSAGE },
        usageRecords: [],
        report,
        cacheEntries: [],
      }),
    };
  }
  const calls = uncachedUnits(units);
  const scans = callScans(request, coverage, calls);
  return {
    scans,
    scanOrder: newestFirst(scans, calls),
    unitOfScan: new Map(scanUnitEntries(scans, calls)),
    cachedBlock: false,
    finish(resultOf, entryOf) {
      const results = scans.map(resultOf);
      const result = combineChunks(scans, results);
      return {
        ...result,
        report: {
          ...result.report,
          part,
          chunks: calls.length,
          failed_calls_cached: failedCallsCached(results, cache),
          calls_cached: callsCached(results, cache),
          call_outcomes: callOutcomes(calls, results),
          calls_skipped: skippedCalls(results),
        },
        cacheEntries: scans.flatMap(scan => entryOf(scan) ?? []),
      };
    },
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing scan result');
  return value;
}

/** A verdict acts on its most severe source: a block, then an unavailable scan, then a failed one. */
export function mostSevereVerdict(verdicts: EnkryptGuardrailVerdict[]): EnkryptGuardrailVerdict {
  return (
    verdicts.find(verdict => verdict.action === 'block') ??
    verdicts.find(verdict => verdict.action === 'unavailable') ??
    verdicts.find(verdict => verdict.action === 'fail_open') ??
    verdicts.find(verdict => verdict.action === 'allow') ?? { action: 'skip' }
  );
}

/**
 * The outcome of one tool definition: its cached verdict, or the scan of its uncached segments. A
 * tool all of whose `calls` were skipped, because an earlier call blocked the request, was not
 * scanned.
 */
type ToolOutcome = {
  tool: RequestToolDefinition;
  characters: number;
  cachedCharacters: number;
  totalUnits: number;
  cachedUnits: number;
  outcome:
    | { kind: 'cached'; verdict: EnkryptVerdictCacheEntry['verdict'] }
    | {
        kind: 'scanned';
        result: EnkryptGuardrailScanResult;
        calls: number;
        callsSkipped: number;
      };
};

/** Aggregates over each unique tool call, counted once even when tools share a unit. */
type ToolsCalls = {
  reports: EnkryptScanReport[];
  failedCallsCached: number;
  callsCached: number;
  callOutcomes: CallOutcomes;
  callsSkipped: number;
};

function flaggedTool({
  tool,
  outcome,
}: ToolOutcome): (EnkryptFlaggedTool & { decision: EnkryptToolScanReport['decision'] }) | null {
  const base = { kind: tool.kind, name: tool.name };
  if (outcome.kind === 'cached') {
    return outcome.verdict === 'allow'
      ? null
      : { ...base, detectors_fired: outcome.verdict.detectors, error: null, decision: 'blocked' };
  }
  const { report } = outcome.result;
  if (report.decision === 'client_aborted') return null;
  if (report.detectors_fired.length === 0 && report.error === null) return null;
  return {
    ...base,
    detectors_fired: report.detectors_fired,
    error: report.error,
    decision: report.decision,
  };
}

function toolsReport(
  config: EnkryptGuardrailConfig,
  cache: EnkryptToolScanReport['verdict_cache'],
  outcomes: ToolOutcome[],
  calls: ToolsCalls
): EnkryptToolScanReport {
  const cached = outcomes.filter(each => each.outcome.kind === 'cached');
  const { reports } = calls;
  const flagged = outcomes.flatMap(each => flaggedTool(each) ?? []).sort(bySeverity);
  return {
    scan: scanKind(config),
    part: 'tools',
    ...detectorsReport(config),
    verdict_cache: cache,
    tools_total: outcomes.length,
    tools_cached: cached.length,
    tools_scanned: outcomes.filter(
      ({ outcome }) => outcome.kind === 'scanned' && outcome.callsSkipped < outcome.calls
    ).length,
    tools_flagged: flagged.length,
    total_characters: sum(outcomes.map(each => each.characters)),
    cached_characters: sum(outcomes.map(each => each.cachedCharacters)),
    total_units: sum(outcomes.map(each => each.totalUnits)),
    cached_units: sum(outcomes.map(each => each.cachedUnits)),
    failed_calls_cached: calls.failedCallsCached,
    calls_cached: calls.callsCached,
    call_outcomes: calls.callOutcomes,
    calls_skipped: calls.callsSkipped,
    scanned_characters: sum(reports.map(report => report.scanned_characters)),
    decision: mostSevereDecision([
      ...reports.map(report => report.decision),
      ...flagged.map(each => each.decision),
    ]),
    error: mostSevereError(reports),
    detectors_fired: ENKRYPT_DETECTOR_IDS.filter(id =>
      flagged.some(each => each.detectors_fired.includes(id))
    ),
    attempts: sum(reports.map(report => report.attempts)),
    credits_cost: totalCredits(reports.map(report => report.credits_cost)),
    latency_ms: sum(reports.map(report => report.latency_ms)),
    flagged_tools: flagged.slice(0, MAX_REPORTED_FLAGGED_TOOLS).map(each => ({
      kind: each.kind,
      name: each.name,
      detectors_fired: each.detectors_fired,
      error: each.error,
    })),
  };
}

/**
 * A tool's cached verdict, or the calls that scan its uncached segments, with its cache coverage.
 * A tool decided by a cached block counts only what has a cached verdict as cached.
 */
type ToolPlan = {
  tool: RequestToolDefinition;
  characters: number;
  cachedCharacters: number;
  totalUnits: number;
  cachedUnits: number;
} & (
  | { verdict: CachedVerdict; skippedIds: string[] }
  | { calls: CallUnit[]; scans: EnkryptGuardrailScan[] }
);

/**
 * Plans the tool definitions and response formats. Each segment of each is cached on its own, as
 * for the other parts, so a changed, added, or removed tool rescans only what changed. Each
 * unique uncached unit across all tools is scanned once, at its newest occurrence, so tools that
 * share or repeat a segment share one Enkrypt call, while each tool still gets that unit's verdict
 * for its own report. The results are aggregated into one result for the part: it blocks when any
 * tool blocks, and is otherwise unavailable or fails open when any tool's scan is or does.
 */
function planTools(
  toolUnits: ToolUnits[],
  request: EnkryptScanContext,
  cache: VerdictCache | null,
  lookupResult: VerdictLookup
): PartPlan {
  const { config } = request;
  const status = cacheStatus(
    toolUnits.flatMap(each => each.units),
    cache,
    lookupResult
  );
  const plans = toolUnits.map(({ tool, rendered, units: keyed }): ToolPlan => {
    const characters = joinSegments(rendered).length;
    const units = withVerdicts(keyed, lookupResult.verdicts);
    const unitCounts = {
      totalUnits: units.length,
      cachedUnits: units.filter(unit => unit.verdict).length,
    };
    const allCached = unitCounts.cachedUnits === unitCounts.totalUnits;
    const block = cachedBlock(units);
    if (block) {
      const cachedCharacters = allCached
        ? characters
        : cachedCoverage(rendered, units, characters).cachedCharacters;
      const skippedIds = uncachedUnits(units).map(unitId);
      return { tool, characters, cachedCharacters, ...unitCounts, verdict: block, skippedIds };
    }
    if (units.every(unit => unit.verdict === 'allow')) {
      return {
        tool,
        characters,
        cachedCharacters: characters,
        ...unitCounts,
        verdict: 'allow',
        skippedIds: [],
      };
    }
    const calls = uncachedUnits(units);
    const coverage: EnkryptScanCoverage = {
      part: 'tools',
      cache: status,
      totalCharacters: characters,
      totalSegments: tool.segments.length,
      ...cachedCoverage(rendered, units, characters),
      omittedAttachments: 0,
    };
    return {
      tool,
      characters,
      cachedCharacters: coverage.cachedCharacters,
      ...unitCounts,
      calls,
      scans: callScans(request, coverage, calls),
    };
  });
  const scanOrder: EnkryptGuardrailScan[] = [];
  const unitOfScan = new Map<EnkryptGuardrailScan, KeyedUnit>();
  const resolvedScans = new Map<EnkryptGuardrailScan, EnkryptGuardrailScan>();
  const canonicalByUnit = new Map<string, EnkryptGuardrailScan>();
  for (const plan of plans.toReversed()) {
    if (!('scans' in plan)) continue;
    const unitOf = new Map(scanUnitEntries(plan.scans, plan.calls));
    for (const scan of newestFirst(plan.scans, plan.calls)) {
      const unit = required(unitOf.get(scan));
      const id = unitId(unit);
      const canonical = canonicalByUnit.get(id);
      if (canonical) {
        resolvedScans.set(scan, canonical);
        continue;
      }
      canonicalByUnit.set(id, scan);
      resolvedScans.set(scan, scan);
      scanOrder.push(scan);
      unitOfScan.set(scan, unit);
    }
  }
  const uniqueScans: EnkryptGuardrailScan[] = [];
  const seenCanonical = new Set<EnkryptGuardrailScan>();
  for (const plan of plans) {
    if (!('scans' in plan)) continue;
    for (const scan of plan.scans) {
      const canonical = required(resolvedScans.get(scan));
      if (seenCanonical.has(canonical)) continue;
      seenCanonical.add(canonical);
      uniqueScans.push(canonical);
    }
  }
  return {
    scans: uniqueScans,
    scanOrder,
    unitOfScan,
    cachedBlock: plans.some(plan => 'verdict' in plan && plan.verdict !== 'allow'),
    finish(resultOf, entryOf) {
      const uniqueUnits = uniqueScans.map(scan => required(unitOfScan.get(scan)));
      const uniqueResults = uniqueScans.map(scan => resultOf(scan));
      const cachedSkippedIds = new Set(
        plans
          .flatMap(plan => ('verdict' in plan && plan.verdict !== 'allow' ? plan.skippedIds : []))
          .filter(id => !canonicalByUnit.has(id))
      );
      const calls: ToolsCalls = {
        reports: uniqueResults.flatMap(result => (result ? [result.report] : [])),
        failedCallsCached: failedCallsCached(uniqueResults, cache),
        callsCached: callsCached(uniqueResults, cache),
        callOutcomes: callOutcomes(uniqueUnits, uniqueResults),
        callsSkipped: skippedCalls(uniqueResults) + cachedSkippedIds.size,
      };
      const outcomes = plans.map((plan): ToolOutcome => {
        const { tool, characters, cachedCharacters, totalUnits, cachedUnits } = plan;
        if ('verdict' in plan) {
          return {
            tool,
            characters,
            cachedCharacters,
            totalUnits,
            cachedUnits,
            outcome: { kind: 'cached', verdict: plan.verdict },
          };
        }
        const results = plan.scans.map(scan => resultOf(required(resolvedScans.get(scan))));
        return {
          tool,
          characters,
          cachedCharacters,
          totalUnits,
          cachedUnits,
          outcome: {
            kind: 'scanned',
            result: combineChunks(plan.scans, results),
            calls: plan.calls.length,
            callsSkipped: skippedCalls(results),
          },
        };
      });
      const report = toolsReport(config, status, outcomes, calls);
      if (report.tools_cached > 0) {
        console.debug('[enkrypt-guardrail] tool definitions', {
          ...scanLogFields(request),
          ...report,
        });
      }
      return {
        verdict: mostSevereVerdict(
          outcomes.map(({ outcome }): EnkryptGuardrailVerdict => {
            if (outcome.kind === 'scanned') return outcome.result.verdict;
            return outcome.verdict === 'allow'
              ? { action: 'allow' }
              : {
                  action: 'block',
                  message: guardrailBlockMessage(outcome.verdict.detectors, null),
                };
          })
        ),
        usageRecords: uniqueResults.flatMap(result => (result ? result.usageRecords : [])),
        report,
        cacheEntries: uniqueScans.flatMap(scan => entryOf(scan) ?? []),
      };
    },
  };
}

/**
 * Finish all lookups before dispatch: a cached block anywhere can save every call.
 * Follow the serial order in this directory's AGENTS.md. New instructions usually arrive
 * at the end of the conversation, so scanning there first can reject with fewer calls.
 * Return results in tools, system, conversation order regardless of execution order.
 * `onCacheEntry` receives the same entry object as the result, as soon as it is ready.
 */
export async function scanRequestWithVerdictCache(
  { parts, ...request }: EnkryptGuardrailRequest,
  { store, onUsage, onCacheEntry, onCacheHits, ...deps }: ScanDependencies
): Promise<EnkryptCachedScanResult[]> {
  const scanDeps: EnkryptDetectDependencies = {
    ...deps,
    deadline: deps.deadline ?? AbortSignal.timeout(deps.timeoutMs),
  };
  const { config } = request;
  const cache =
    store && config.status === 'ready'
      ? { store, config, configDigest: configHash(config), hits: new Set<string>() }
      : null;
  const toolUnits: ToolUnits[] = parts.tools.map(tool => ({
    tool,
    rendered: tool.segments.map(renderSegment),
    units: keyedUnits(request, 'tools', tool.segments, cache, deps.maxScanCharacters),
  }));
  const systemUnits: PartUnits | null =
    parts.system.length > 0
      ? {
          rendered: parts.system.map(renderSegment),
          units: keyedUnits(request, 'system', parts.system, cache, deps.maxScanCharacters),
        }
      : null;
  const conversationUnits: PartUnits = {
    rendered: parts.conversation.map(renderSegment),
    units: keyedUnits(request, 'conversation', parts.conversation, cache, deps.maxScanCharacters),
  };
  const lookupResult = await lookup(
    request.organizationId,
    [
      ...toolUnits.flatMap(each => each.units),
      ...(systemUnits?.units ?? []),
      ...conversationUnits.units,
    ],
    cache
  );
  const [tools, system, conversation] = [
    parts.tools.length > 0 ? planTools(toolUnits, request, cache, lookupResult) : null,
    systemUnits
      ? planSegmentsPart('system', parts.system, systemUnits, request, cache, lookupResult)
      : null,
    planSegmentsPart(
      'conversation',
      parts.conversation,
      conversationUnits,
      request,
      cache,
      lookupResult
    ),
  ];
  if (cache && cache.hits.size > 0) onCacheHits?.([...cache.hits]);
  const plans = [tools, system, conversation].filter(plan => plan !== null);
  const scanOrder = [conversation, system, tools].flatMap(plan => plan?.scanOrder ?? []);
  const unitOfScan = new Map(plans.flatMap(plan => [...plan.unitOfScan]));
  const results = new Map<EnkryptGuardrailScan, EnkryptGuardrailScanResult | null>();
  const entries = new Map<EnkryptGuardrailScan, EnkryptVerdictCacheEntry>();
  let blocked = plans.some(plan => plan.cachedBlock);
  for (const scan of scanOrder) {
    // A scan of no text makes no call; it only reports a fully cached part.
    if (blocked && scan.text.length > 0) {
      results.set(scan, null);
      continue;
    }
    const result = await scanRequest(scan, scanDeps);
    onUsage?.(result.usageRecords);
    results.set(scan, result);
    blocked ||= result.verdict.action === 'block';
    const unit = unitOfScan.get(scan);
    const entry = unit && callCacheEntry(unit, result, cache);
    if (entry) {
      entries.set(scan, entry);
      onCacheEntry?.(entry);
    }
  }
  return plans.map(plan =>
    plan.finish(
      scan => required(results.get(scan)),
      scan => entries.get(scan) ?? null
    )
  );
}

export async function rememberRequestVerdict(
  { key, verdict, ttlSeconds }: EnkryptVerdictCacheEntry,
  store: EnkryptVerdictCacheStore
): Promise<EnkryptGuardrailReport['scans'][number]['verdict_cache_write']> {
  try {
    const result = await store.set(
      key,
      verdict,
      verdict === 'allow' ? { ex: ttlSeconds, nx: true } : { ex: ttlSeconds }
    );
    return result === null ? 'skipped' : 'written';
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] verdict cache write failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

/**
 * Renews the TTL of cached allows a request used, so an allow stays cached for
 * `ENKRYPT_VERDICT_CACHE_TTL_SECONDS` after its last use. A key that holds a block is not renewed.
 * Nor is a key with no more than `ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS` left: that is the
 * short-lived allow of a failed scan, which must expire so the content is rescanned, or a genuine
 * allow unused for nearly the whole TTL, which may as well expire. Never rejects; a failed renewal
 * is logged.
 */
export async function refreshRequestVerdicts(
  keys: string[],
  store: EnkryptVerdictCacheStore
): Promise<void> {
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) return;
  try {
    for (let start = 0; start < uniqueKeys.length; start += VERDICT_CACHE_BATCH_SIZE) {
      await store.refresh(uniqueKeys.slice(start, start + VERDICT_CACHE_BATCH_SIZE), {
        ex: ENKRYPT_VERDICT_CACHE_TTL_SECONDS,
        minRemainingMs: ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS * 1_000,
      });
    }
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] verdict cache refresh failed', {
      keys: uniqueKeys.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
