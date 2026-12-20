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
 * How long a genuine verdict stays cached. An allow stays cached this long after it was last used:
 * each request that finds it renews it to this TTL; see `refreshRequestVerdicts`. A block is never
 * renewed and expires this long after its scan, so a false positive lapses even while the content
 * keeps being sent, which is exactly what hits a block.
 */
export const ENKRYPT_VERDICT_CACHE_TTL_SECONDS = 24 * 60 * 60;

/**
 * How long content whose scan Enkrypt failed is cached as allowed. Deliberately short: long enough
 * that the following steps of a conversation do not resend the same content to an Enkrypt that is
 * already failing, short enough that the content is rescanned soon, once Enkrypt has recovered.
 * Hits never renew it.
 */
export const ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS = 5 * 60;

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
   * Writes all `entries` in one pipelined round trip, with the same per-entry `EX`/`NX` options as
   * `set`. Returns one reply per entry in order: `null` for an NX no-op, `'OK'` for a write, or an
   * error for a failed entry.
   */
  setMany?(entries: EnkryptVerdictCacheEntry[]): Promise<unknown[]>;
  /**
   * Resets the TTL of each of `keys` to `ex` seconds, but only of a key that still holds an allow
   * and has more than `minRemainingMs` milliseconds left, so neither a block, including one that
   * replaced the allow since the lookup, nor a failed scan's short-lived allow is ever renewed.
   */
  refresh(keys: string[], options: { ex: number; minRemainingMs: number }): Promise<unknown>;
};

export type EnkryptCreditReservation = {
  /** This request's unique, independently expiring reservation entry in Redis. */
  reservationId: string;
  /** Microdollars reserved in Redis for this request's scans; 0 when Redis was unavailable. */
  reservedMicrodollars: number;
  /** Most Enkrypt calls this request may make across its blocking and log-only scans. */
  maxCalls: number;
};

export type EnkryptGuardrailRequest = EnkryptScanContext & {
  parts: RequestScanParts;
  creditReservation: EnkryptCreditReservation;
};

type RequestPart = keyof RequestScanParts;

export type EnkryptCachedScanResult = Omit<EnkryptGuardrailScanResult, 'report'> & {
  /** Null when no scan ran. */
  report: EnkryptInputPartScanReport | null;
  /** One entry per segment, or slice of one, whose verdict can be cached. */
  cacheEntries: EnkryptVerdictCacheEntry[];
};

type ReadyConfig = Extract<EnkryptGuardrailConfig, { status: 'ready' }>;

type VerdictCacheWrite = EnkryptGuardrailReport['scans'][number]['verdict_cache_write'];

/** How many uncached scan calls one request may have in flight at once by default. */
const DEFAULT_SCAN_CONCURRENCY = 4;

type ScanDependencies = EnkryptDetectDependencies & {
  store: EnkryptVerdictCacheStore | null;
  /**
   * How many uncached scan calls one request may have in flight at once. Clamped to at least 1;
   * defaults to `DEFAULT_SCAN_CONCURRENCY`.
   */
  concurrency?: number;
  /**
   * Called with a call's cache entry as soon as the call finishes. The same object is also in the
   * part's result and in a batch passed to `onCacheEntries`.
   */
  onCacheEntry?: (entry: EnkryptVerdictCacheEntry) => void;
  /**
   * Called with the scan's collected cache entries in completion order: when the scan aborts
   * (client disconnect or deadline) with the entries collected so far, as subsequent post-abort
   * entries finish (coalesced per microtask turn so they do not stall behind hung siblings), and
   * once after its in-flight calls drain, including after a mid-scan rejection. This lets a caller
   * persist each batch in one pipelined round trip. Never called with an empty batch.
   */
  onCacheEntries?: (entries: EnkryptVerdictCacheEntry[]) => void;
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
 * The cached verdicts of `units`, by key, looked up in one call, and whether the lookup failed: a
 * failed lookup finds no verdict, so every unit is scanned. The cache status of a part is derived
 * from its own units with `cacheStatus`.
 */
async function lookup(
  organizationId: string,
  units: KeyedUnit[],
  cache: VerdictCache | null
): Promise<VerdictLookup> {
  const verdicts = new Map<string, CachedVerdict>();
  const keys = units.flatMap(unit => (unit.key ? [unit.key] : []));
  if (!cache || keys.length === 0) return { failed: false, verdicts };
  try {
    const values = await cache.store.mget(keys);
    keys.forEach((key, index) => {
      const verdict = cachedVerdict(values[index], cache.config);
      if (!verdict) return;
      verdicts.set(key, verdict);
      if (verdict === 'allow') cache.hits.add(key);
    });
    return { failed: false, verdicts };
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] verdict cache lookup failed; scanning in full', {
      organization_id: organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { failed: true, verdicts };
  }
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

/**
 * The units without a cached verdict, each once and each scanned by its own Enkrypt call, so
 * different segments, such as a user message and a tool result, are never judged together. A unit
 * that appears more than once, such as a repeated message, is scanned once, in the order of its
 * first occurrence, and scheduled by its last; see `newestFirst`.
 */
function uncachedUnits(units: LookedUpUnit[]): CallUnit[] {
  const calls = new Map<string, CallUnit>();
  units.forEach((unit, index) => {
    if (unit.verdict) return;
    const id = unit.key ?? unit.text;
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
 * What to cache for a call, the scan of one unit: an allow or a genuine block, or for a failed call
 * a short-lived allow, so the next request rescans only the units without a verdict, and a failed
 * unit only once its allow expired. A call that was skipped, because the request was blocked
 * first, caches nothing. The caller collects each entry as its call finishes and writes each
 * collected batch, and an allow is never overwritten.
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

function sumCallOutcomes(each: CallOutcomes[]): CallOutcomes {
  return {
    allowed: sum(each.map(outcomes => outcomes.allowed)),
    flagged: sum(each.map(outcomes => outcomes.flagged)),
    blocked: sum(each.map(outcomes => outcomes.blocked)),
    failed: sum(each.map(outcomes => outcomes.failed)),
    not_sent: sum(each.map(outcomes => outcomes.not_sent)),
  };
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
 * does. Its calls' latencies are summed, so with bounded concurrency the part's `latency_ms` is
 * total Enkrypt call time, which can exceed the elapsed time of the scan. When none of them ran,
 * because the request was blocked first, the part reports no call and gates nothing.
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
    | { kind: 'cached'; verdict: EnkryptVerdictCacheEntry['verdict']; callsSkipped: number }
    | {
        kind: 'scanned';
        result: EnkryptGuardrailScanResult;
        cacheEntries: EnkryptVerdictCacheEntry[];
        failedCallsCached: number;
        callsCached: number;
        callOutcomes: CallOutcomes;
        calls: number;
        callsSkipped: number;
      };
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
  outcomes: ToolOutcome[]
): EnkryptToolScanReport {
  const cached = outcomes.filter(each => each.outcome.kind === 'cached');
  const reports = outcomes.flatMap(({ outcome }) =>
    outcome.kind === 'scanned' ? [outcome.result.report] : []
  );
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
    failed_calls_cached: sum(
      outcomes.map(({ outcome }) => (outcome.kind === 'scanned' ? outcome.failedCallsCached : 0))
    ),
    calls_cached: sum(
      outcomes.map(({ outcome }) => (outcome.kind === 'scanned' ? outcome.callsCached : 0))
    ),
    call_outcomes: sumCallOutcomes(
      outcomes.flatMap(({ outcome }) => (outcome.kind === 'scanned' ? [outcome.callOutcomes] : []))
    ),
    calls_skipped: sum(outcomes.map(({ outcome }) => outcome.callsSkipped)),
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
  | { verdict: CachedVerdict; callsSkipped: number }
  | { calls: CallUnit[]; scans: EnkryptGuardrailScan[] }
);

/**
 * Plans the tool definitions and response formats. Each segment of each is cached on its own, as
 * for the other parts, so a changed, added, or removed tool rescans only what changed. Each tool
 * with uncached segments is scanned by its own Enkrypt calls, one per uncached unit, so a detection
 * is reported for the tool that fired it. Each call pays Enkrypt's per-call minimum, so an uncached
 * tool set costs more than one combined call would; verdicts are shared across the organization,
 * so that is paid once per tool and detector set. The results are aggregated into one result for
 * the part: it blocks when any tool blocks, and is otherwise unavailable or fails open when any
 * tool's scan is or does.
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
      const callsSkipped = uncachedUnits(units).length;
      return { tool, characters, cachedCharacters, ...unitCounts, verdict: block, callsSkipped };
    }
    if (units.every(unit => unit.verdict === 'allow')) {
      return {
        tool,
        characters,
        cachedCharacters: characters,
        ...unitCounts,
        verdict: 'allow',
        callsSkipped: 0,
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
  return {
    scans: plans.flatMap(plan => ('scans' in plan ? plan.scans : [])),
    scanOrder: plans
      .toReversed()
      .flatMap(plan => ('scans' in plan ? newestFirst(plan.scans, plan.calls) : [])),
    unitOfScan: new Map(
      plans.flatMap(plan => ('scans' in plan ? scanUnitEntries(plan.scans, plan.calls) : []))
    ),
    cachedBlock: plans.some(plan => 'verdict' in plan && plan.verdict !== 'allow'),
    finish(resultOf, entryOf) {
      const outcomes = plans.map((plan): ToolOutcome => {
        const { tool, characters, cachedCharacters, totalUnits, cachedUnits } = plan;
        if ('verdict' in plan) {
          return {
            tool,
            characters,
            cachedCharacters,
            totalUnits,
            cachedUnits,
            outcome: { kind: 'cached', verdict: plan.verdict, callsSkipped: plan.callsSkipped },
          };
        }
        const results = plan.scans.map(resultOf);
        return {
          tool,
          characters,
          cachedCharacters,
          totalUnits,
          cachedUnits,
          outcome: {
            kind: 'scanned',
            result: combineChunks(plan.scans, results),
            cacheEntries: plan.scans.flatMap(scan => entryOf(scan) ?? []),
            failedCallsCached: failedCallsCached(results, cache),
            callsCached: callsCached(results, cache),
            callOutcomes: callOutcomes(plan.calls, results),
            calls: plan.calls.length,
            callsSkipped: skippedCalls(results),
          },
        };
      });
      const report = toolsReport(config, status, outcomes);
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
        usageRecords: outcomes.flatMap(({ outcome }) =>
          outcome.kind === 'scanned' ? outcome.result.usageRecords : []
        ),
        report,
        cacheEntries: outcomes.flatMap(({ outcome }) =>
          outcome.kind === 'scanned' ? outcome.cacheEntries : []
        ),
      };
    },
  };
}

/**
 * Scans the request's tool definitions, each on its own, its system prompt, when it has any, and
 * its conversation, each with its own verdict cache entries. Returns one result per scanned part,
 * in tools, system, conversation order.
 *
 * Every verdict cache lookup finishes before any scan starts. The calls then run with bounded
 * concurrency (`deps.concurrency`, default 4): Enkrypt is shared by every request of every
 * organization, so one request holds only a few calls in flight at once. They start in this order:
 *
 * 1. The conversation, last unit first: earlier content was usually scanned by an earlier step of
 *    the conversation and is cached, so what is left is mostly the newest content, which is where
 *    new injected instructions arrive. Scanning it first rejects such a request after the fewest
 *    calls. The slices of a long segment go last slice first too, for one rule.
 * 2. The system prompt, then the tool definitions, each last unit first as well: they rarely change
 *    between the steps of a conversation, so they are usually cached and cost no call, and when
 *    uncached they are scanned once for every member of the organization.
 *
 * Only the order of the calls changes: each part's chunk indices and cache entries follow its
 * units.
 *
 * The first call that blocks, and any cached block, stops the scan: no further call is started and
 * the unstarted calls are skipped, neither scanned nor cached, since they cannot change the
 * outcome. Calls already in flight finish and are cached. Only blocking scans block. A scan the
 * guardrail cannot run, for an invalid configuration or a missing API key, makes no call, so it
 * does not stop the others. An unexpected rejection stops the scan the same way, except that the
 * calls already in flight only finish before the error is rethrown; their results are not recorded
 * and no further cache entries are emitted.
 *
 * Each finished call is cached on its own, so when the deadline cuts a long conversation short, the
 * next request rescans only the calls that did not finish. Its entry goes to `deps.onCacheEntry` as
 * soon as it finishes, and the part's result holds the same entry object. `deps.onCacheEntries`
 * receives the collected entries in batches: when the scan aborts (a client disconnect or the
 * deadline) with the entries collected so far, as post-abort calls finish (coalesced per microtask
 * turn), and once after the scan's in-flight calls drain, including after a mid-scan rejection. A
 * call the deadline leaves no time to start is not made, and fails like one that ran out of time,
 * but caches nothing, so the next request tries it again;
 * see `isFailedAllow`. They all share one deadline, started before the lookups unless
 * `deps.deadline` is given, so the part results arrive within `deps.timeoutMs` plus the lookup.
 */
export async function scanRequestWithVerdictCache(
  { parts, ...request }: EnkryptGuardrailRequest,
  { store, onCacheEntry, onCacheEntries, onCacheHits, concurrency, ...deps }: ScanDependencies
): Promise<EnkryptCachedScanResult[]> {
  const deadline = deps.deadline ?? AbortSignal.timeout(deps.timeoutMs);
  const scanDeps: EnkryptDetectDependencies = {
    ...deps,
    deadline,
  };
  const requestedConcurrency = concurrency ?? DEFAULT_SCAN_CONCURRENCY;
  const concurrencyLimit = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : DEFAULT_SCAN_CONCURRENCY;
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
  const pendingEntries: EnkryptVerdictCacheEntry[] = [];
  let postAbortFlushQueued = false;
  let blocked = plans.some(plan => plan.cachedBlock);
  let next = 0;
  const failure: { stopped: boolean; error: unknown } = { stopped: false, error: undefined };
  const fail = (error: unknown) => {
    if (!failure.stopped) {
      failure.stopped = true;
      failure.error = error;
    }
  };
  const flushEntries = () => {
    if (pendingEntries.length === 0) return;
    onCacheEntries?.(pendingEntries.splice(0));
  };
  const flushEntriesGuarded = () => {
    try {
      flushEntries();
    } catch (error) {
      fail(error);
    }
  };
  const schedulePostAbortFlush = () => {
    if (postAbortFlushQueued || pendingEntries.length === 0) return;
    postAbortFlushQueued = true;
    queueMicrotask(() => {
      postAbortFlushQueued = false;
      flushEntriesGuarded();
    });
  };
  const emptyScans: Promise<void>[] = [];
  const worker = async () => {
    while (!failure.stopped && next < scanOrder.length) {
      const scan = required(scanOrder[next++]);
      // A scan of no text makes no call, never consumes a concurrency slot, and is never skipped
      // on block; it only reports a fully cached part.
      if (scan.text.length === 0) {
        emptyScans.push(
          scanRequest(scan, scanDeps).then(
            result => {
              results.set(scan, result);
            },
            error => {
              fail(error);
            }
          )
        );
        continue;
      }
      if (blocked) {
        results.set(scan, null);
        continue;
      }
      const result = await scanRequest(scan, scanDeps);
      // Another call failed while this one was in flight: drain it, but do not record or cache
      // anything more before rejecting.
      if (failure.stopped) continue;
      results.set(scan, result);
      blocked ||= result.verdict.action === 'block';
      const unit = unitOfScan.get(scan);
      const entry = unit && callCacheEntry(unit, result, cache);
      if (entry) {
        entries.set(scan, entry);
        pendingEntries.push(entry);
        onCacheEntry?.(entry);
        if (deps.signal.aborted || deadline.aborted) schedulePostAbortFlush();
      }
    }
  };
  deps.signal.addEventListener('abort', flushEntriesGuarded, { once: true });
  deadline.addEventListener('abort', flushEntriesGuarded, { once: true });
  try {
    const workers = Array.from(
      { length: Math.min(concurrencyLimit, scanOrder.length) },
      async () => {
        try {
          await worker();
        } catch (error) {
          fail(error);
        }
      }
    );
    await Promise.all(workers);
    await Promise.all(emptyScans);
  } finally {
    deps.signal.removeEventListener('abort', flushEntriesGuarded);
    deadline.removeEventListener('abort', flushEntriesGuarded);
  }
  flushEntriesGuarded();
  if (failure.stopped) throw failure.error;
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
): Promise<VerdictCacheWrite> {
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
 * Writes the cache entries of one scan, in input order, in a single `store.setMany` round trip
 * when the store supports it, else one `store.set` per entry. Returns one outcome per entry: an
 * NX no-op is `skipped`, `'OK'` is `written`, and a failed entry, an incomplete reply, or a
 * rejected batch is `failed`. Never rejects. Partial and batch failures are logged.
 */
export async function rememberRequestVerdicts(
  entries: EnkryptVerdictCacheEntry[],
  store: EnkryptVerdictCacheStore
): Promise<VerdictCacheWrite[]> {
  if (entries.length === 0) return [];
  if (!store.setMany) {
    return Promise.all(entries.map(entry => rememberRequestVerdict(entry, store)));
  }
  try {
    const replies = await store.setMany(entries);
    const outcomes = entries.map((_, index): VerdictCacheWrite => {
      const reply = Array.isArray(replies) && index < replies.length ? replies[index] : undefined;
      if (reply === null) return 'skipped';
      if (reply === 'OK') return 'written';
      return 'failed';
    });
    const failed = outcomes.filter(outcome => outcome === 'failed').length;
    if (failed > 0) {
      warnExceptInTest('[enkrypt-guardrail] verdict cache write failed', {
        entries: entries.length,
        failed,
      });
    }
    return outcomes;
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] verdict cache write failed', {
      entries: entries.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return entries.map(() => 'failed' as const);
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
  try {
    await store.refresh(keys, {
      ex: ENKRYPT_VERDICT_CACHE_TTL_SECONDS,
      minRemainingMs: ENKRYPT_FAILED_SCAN_CACHE_TTL_SECONDS * 1_000,
    });
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] verdict cache refresh failed', {
      keys: keys.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
