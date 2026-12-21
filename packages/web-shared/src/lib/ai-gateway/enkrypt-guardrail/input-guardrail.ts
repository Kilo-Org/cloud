import 'server-only';

import { after } from 'next/server';
import {
  ENKRYPT_MAX_CALLS_PER_REQUEST,
  enkryptCreditsToMicrodollars,
  recordEnkryptUsage,
  recordEnkryptUsageBatch,
  type EnkryptUsageRecord,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import type { EnkryptGuardrailVerdict } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detect';
import { splitEnkryptInputGuardrail } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';
import {
  guardrailSettings,
  type EnkryptGuardrailReport,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import {
  mostSevereVerdict,
  refreshRequestVerdicts,
  rememberRequestVerdicts,
  scanRequestWithVerdictCache,
  type EnkryptCachedScanResult,
  type EnkryptGuardrailRequest,
  type EnkryptVerdictCacheEntry,
  type EnkryptVerdictCacheStore,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/verdict-cache';
import {
  countEnkryptCalls,
  enkryptCallRateLimiter,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/call-counter';
import { getRuntimeEnkryptLimits } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/limits';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  releaseEnkryptCredits,
  type EnkryptCreditReservation,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation';
import {
  getDeferredRedisClient,
  getRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { EnkryptRequestLog } from '@kilocode/web-shared/lib/r2/api-request-log';

export type EnkryptInputGuardrail = {
  /**
   * Await immediately before the upstream call. Never rejects. Waits only for the blocking
   * detectors' scan and, for a block, its cache write. The measured wait is the latency the
   * guardrail added to the request, and is stored in the report. A guardrail that only logs adds
   * none, so the report stores its log-only scan time instead. That is not what a blocking scan
   * would add, since one stops at its first detection.
   */
  awaitVerdict(): Promise<EnkryptGuardrailVerdict>;
  /**
   * The settings and steps of the guardrail for this request, or null without a guardrail. Waits
   * for every scan and verdict cache write, so call it after the response, like `after()` work.
   */
  report(): Promise<EnkryptGuardrailReport | null>;
  requestLogs(captureResponse?: boolean): Promise<EnkryptRequestLog[]>;
};

type VerdictCacheWrite = EnkryptGuardrailReport['scans'][number]['verdict_cache_write'];

/**
 * The write of each cache entry a scan reported, by entry, started when its scan flushes its
 * entries: on abort, or once its calls drain.
 */
type CacheWrites = Map<EnkryptVerdictCacheEntry, Promise<VerdictCacheWrite>>;

/** For a result's cache entries: `failed` if any write failed, else `written` if any was written. */
function combinedWrite(writes: VerdictCacheWrite[]): VerdictCacheWrite {
  if (writes.includes('failed')) return 'failed';
  return writes.includes('written') ? 'written' : 'skipped';
}

type EnkryptGuardrailScans = {
  blocking: EnkryptGuardrailRequest | null;
  logOnly: EnkryptGuardrailRequest | null;
};

function splitScan(scan: EnkryptGuardrailRequest | null): EnkryptGuardrailScans {
  if (!scan) return { blocking: null, logOnly: null };
  const { blocking, logOnly } = splitEnkryptInputGuardrail(scan.config);
  return {
    blocking: blocking && { ...scan, config: blocking },
    logOnly: logOnly && { ...scan, config: logOnly },
  };
}

/** Never rejects: a failed write is logged, with `logFields` first, and the record dropped. */
export async function recordEnkryptUsageRecords(
  usageRecords: EnkryptUsageRecord[],
  logFields: Record<string, unknown> = {}
): Promise<void> {
  if (usageRecords.length === 0) return;
  if (usageRecords.length === 1) {
    const [usageRecord] = usageRecords;
    await recordEnkryptUsage(usageRecord).catch((error: unknown) => {
      logDroppedRecord(usageRecord, logFields, error);
    });
    return;
  }
  await recordEnkryptUsageBatch(usageRecords).catch((error: unknown) => {
    for (const usageRecord of usageRecords) logDroppedRecord(usageRecord, logFields, error);
  });
}

function logDroppedRecord(
  usageRecord: EnkryptUsageRecord,
  logFields: Record<string, unknown>,
  error: unknown
): void {
  console.error('[enkrypt-guardrail] usage record write failed; record dropped', {
    ...logFields,
    organization_id: usageRecord.organizationId,
    kilo_user_id: usageRecord.kiloUserId,
    session_id: usageRecord.sessionId,
    microdollar_usage_id: usageRecord.microdollarUsageId,
    decision: usageRecord.decision,
    credits_cost: usageRecord.creditsCost,
    charged_microdollars: enkryptCreditsToMicrodollars(usageRecord.creditsCost),
    added_latency_ms: usageRecord.addedLatencyMs,
    error: error instanceof Error ? error.message : String(error),
  });
}

type Acquisition<T> = { kind: 'ready'; value: T } | { kind: 'aborted' } | { kind: 'failed' };

async function acquire<T>(read: () => Promise<T>, signal: AbortSignal): Promise<Acquisition<T>> {
  if (signal.aborted) return { kind: 'aborted' };
  try {
    // Observe the promise before starting the read, even if the reader aborts synchronously.
    const value = await untilAborted(
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return read();
      }),
      signal
    );
    return signal.aborted ? { kind: 'aborted' } : { kind: 'ready', value };
  } catch {
    return { kind: signal.aborted ? 'aborted' : 'failed' };
  }
}

export type EnkryptApiKeyRead = Acquisition<string>;

export function readEnkryptApiKey(signal: AbortSignal): Promise<EnkryptApiKeyRead> {
  return acquire(() => readServerSecret('ENKRYPT_API_KEY'), signal);
}

/**
 * Renews each key that still holds an allow and has more than `ARGV[2]` milliseconds left to
 * `ARGV[1]` seconds, in one command instead of one per key. A block, including one written since
 * the lookup, is never renewed.
 */
const REFRESH_VERDICTS_SCRIPT = `
local refreshed = 0
for _, key in ipairs(KEYS) do
  if redis.call('GET', key) == 'allow' and redis.call('PTTL', key) > tonumber(ARGV[2]) then
    redis.call('EXPIRE', key, ARGV[1])
    refreshed = refreshed + 1
  end
end
return refreshed
`;

/** How long a late cache write may wait for its own Redis credential read. */
const LATE_CACHE_WRITE_TIMEOUT_MS = 2_000;

async function acquireWithin<T>(
  read: () => Promise<T>,
  timeoutMs: number
): Promise<Acquisition<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await acquire(read, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function verdictCacheStore(signal: AbortSignal, stop: AbortSignal): EnkryptVerdictCacheStore {
  let acquiredClient: RedisClient | undefined;
  const writeClient = async (): Promise<RedisClient> => {
    if (acquiredClient) return acquiredClient;
    if (!stop.aborted) {
      const result = await acquire(getRedisClient, stop);
      if (result.kind === 'ready') {
        acquiredClient = result.value;
        return acquiredClient;
      }
      if (!stop.aborted) throw new Error('cache_client_read_failed');
    }
    // Entries collected before a client disconnect or the deadline are still written under
    // after(), with a fresh bounded credential read when the scan no longer holds a client.
    const result = await acquireWithin(getRedisClient, LATE_CACHE_WRITE_TIMEOUT_MS);
    if (result.kind !== 'ready') throw new Error('cache_client_read_failed');
    acquiredClient = result.value;
    // The command itself remains subject to Redis's own deadline.
    return acquiredClient;
  };
  return {
    async mget(keys) {
      const result = await acquire(getRedisClient, stop);
      if (stop.aborted) throw new Error(signal.aborted ? 'client_aborted' : 'timeout');
      if (result.kind !== 'ready') throw new Error('cache_lookup_failed');
      acquiredClient = result.value;
      try {
        // An in-flight lookup can still find a cached block. Let Redis's timeout bound it.
        return await result.value.mget(keys);
      } catch {
        throw new Error('cache_lookup_failed');
      }
    },
    async set(key, value, options) {
      const client = await writeClient();
      return client.set(key, value, options);
    },
    async setMany(entries) {
      if (entries.length === 0) return [];
      const client = await writeClient();
      const pipeline = client.pipeline();
      for (const { key, verdict, ttlSeconds } of entries) {
        if (verdict === 'allow') pipeline.set(key, verdict, { ex: ttlSeconds, nx: true });
        else pipeline.set(key, verdict, { ex: ttlSeconds });
      }
      return pipeline.exec();
    },
    // A write, so on an sfo1 gateway a round trip to the fra1 primary: nothing waits for it.
    async refresh(keys, { ex, minRemainingMs }) {
      const client = await getDeferredRedisClient();
      return client.eval(REFRESH_VERDICTS_SCRIPT, keys, [ex, minRemainingMs]);
    },
  };
}

type GuardrailRuntime = {
  keepAlive(): Promise<void>;
  recordUsage(): Promise<void>;
  releaseCredits(): Promise<void>;
  awaitVerdict(startedAt: number): Promise<EnkryptGuardrailVerdict>;
  report(): Promise<EnkryptGuardrailReport | null>;
  requestLogs(captureResponse?: boolean): Promise<EnkryptRequestLog[]>;
};

const SKIPPED_VERDICT: EnkryptGuardrailVerdict = Object.freeze({ action: 'skip' });

const SKIPPED_INPUT_GUARDRAIL: EnkryptInputGuardrail = Object.freeze({
  awaitVerdict: async () => SKIPPED_VERDICT,
  report: async () => null,
  requestLogs: async () => [],
});

function failedGuardrailRuntime(
  error: unknown,
  reservation?: { organizationId: string; reservation: EnkryptCreditReservation }
): GuardrailRuntime {
  console.error('[enkrypt-guardrail] scan failed unexpectedly; request rejected', {
    error: error instanceof Error ? error.message : String(error),
  });
  let addedLatencyMs: number | null = null;
  return {
    keepAlive: () => Promise.resolve(),
    recordUsage: () => Promise.resolve(),
    releaseCredits: () =>
      reservation
        ? releaseEnkryptCredits(reservation.organizationId, reservation.reservation, 0)
        : Promise.resolve(),
    async awaitVerdict(startedAt) {
      addedLatencyMs = Math.round(performance.now() - startedAt);
      return { action: 'unavailable', reason: 'failed' };
    },
    async report() {
      return {
        settings: null,
        verdict: 'unavailable',
        unavailable_reason: 'failed',
        added_latency_ms: addedLatencyMs,
        scans: [],
      };
    },
    async requestLogs() {
      return [];
    },
  };
}

/**
 * Starts the organization's input guardrail scans. A null scan (no organization, or the guardrail
 * is off) makes no Enkrypt call. Blocking detectors and log-only detectors are scanned separately,
 * each over every tool definition, the system prompt, and the conversation; only the blocking calls
 * gate the request, so log-only detectors never reject it.
 *
 * The input guardrail's Enkrypt calls run with bounded concurrency within each scan: the blocking
 * scan's calls first, then the log-only scan's, which starts only once every blocking scan call
 * finished. The request waits only for the blocking scan, so running it first means log-only work
 * never delays the verdict. All calls share one deadline,
 * started once the scan is prepared, so the log-only scan gets what
 * the blocking scan leaves of it; a call with no time left is not made and fails, like any call that
 * runs out of time. The deadline and the scan size are the gateway configuration's Enkrypt limits,
 * and a call the Enkrypt rate limit refuses is not made and fails open. The log-only scan also runs when the blocking scan blocked the request, so the
 * report still shows what its detectors would have flagged.
 *
 * Usage records are written in an `after()` callback registered now, so a request that returns
 * early still accounts for a scan Enkrypt performed. A request's verdict cache entries, each for
 * one segment or slice of one, are collected per scan and written in one pipelined batch when its
 * calls drain, or with the entries collected so far when the scan aborts on a client disconnect or
 * deadline, so concurrent requests of the organization and the agent's next step can already use
 * them, and `after()` keeps the function alive until the writes finish. The cached verdicts a scan
 * found have their TTLs renewed as soon as its lookups finish, through the deferred Redis client,
 * since on an sfo1 gateway that write goes to the fra1 primary; nothing waits for it but
 * `after()`.
 */
export function startEnkryptInputGuardrail(
  scan: Promise<EnkryptGuardrailRequest | null> | null,
  signal: AbortSignal,
  admitted?: { organizationId: string; creditReservation: EnkryptCreditReservation }
): EnkryptInputGuardrail {
  if (scan === null) return SKIPPED_INPUT_GUARDRAIL;

  const activeRuntime = async (resolved: EnkryptGuardrailRequest): Promise<GuardrailRuntime> => {
    const limits = await getRuntimeEnkryptLimits();
    const deadline = AbortSignal.timeout(limits.timeout_ms);
    const stop = AbortSignal.any([signal, deadline]);
    const { blocking, logOnly } = splitScan(resolved);
    const store = verdictCacheStore(signal, stop);
    const requestLogs: Promise<EnkryptRequestLog>[] = [];
    const captureResponse = Promise.withResolvers<boolean>();
    const calls = countEnkryptCalls();
    /** TTL renewals of the cached verdicts the scans found; nothing on the request path awaits them. */
    const refreshes: Promise<void>[] = [];
    const reservation = resolved.creditReservation;
    let remainingCalls = reservation.maxCalls ?? ENKRYPT_MAX_CALLS_PER_REQUEST;
    const budget = {
      hasCapacity: (): boolean => remainingCalls > 0,
      consume: (): void => {
        remainingCalls -= 1;
      },
    };
    const admitCall = (): boolean => enkryptCallRateLimiter.tryAcquire(limits.calls_per_minute);
    let acquiredApiKey: string | undefined;
    const runScan = async (
      request: EnkryptGuardrailRequest | null,
      writes: CacheWrites
    ): Promise<EnkryptCachedScanResult[]> => {
      if (!request) return [];
      // With a previously acquired key the scan planner can still report calls the deadline
      // prevented, without another key read or an outbound scan.
      const key =
        deadline.aborted && !signal.aborted && acquiredApiKey !== undefined
          ? { kind: 'ready' as const, value: acquiredApiKey }
          : await readEnkryptApiKey(stop);
      if (key.kind === 'failed') throw new Error('key_read_failed');
      const { parts, config } = request;
      if (
        key.kind === 'aborted' &&
        config.status === 'ready' &&
        (parts.conversation.length > 0 || parts.system.length > 0 || parts.tools.length > 0)
      ) {
        const fields = { error: signal.aborted ? 'client_aborted' : 'key_read_timeout' };
        if (signal.aborted) console.debug('[enkrypt-guardrail] input key read interrupted', fields);
        else warnExceptInTest('[enkrypt-guardrail] input key read interrupted', fields);
        return [
          {
            verdict:
              config.blockingDetectors.length === 0
                ? { action: 'allow' }
                : { action: 'unavailable', reason: 'failed' },
            usageRecords: [],
            report: null,
            cacheEntries: [],
          },
        ];
      }
      const apiKey = key.kind === 'ready' ? key.value : undefined;
      if (apiKey !== undefined) acquiredApiKey = apiKey;
      return scanRequestWithVerdictCache(request, {
        apiKey,
        fetch: calls.fetch,
        timeoutMs: limits.timeout_ms,
        deadline,
        signal,
        maxScanCharacters: limits.max_scan_characters,
        budget,
        admitCall,
        store,
        onCacheEntries: entries => {
          const outcomes = rememberRequestVerdicts(entries, store);
          entries.forEach((entry, index) => {
            writes.set(
              entry,
              outcomes.then(result => result[index] ?? 'failed')
            );
          });
        },
        onCacheHits: keys => refreshes.push(refreshRequestVerdicts(keys, store)),
        requestLog: {
          guardrail: 'input',
          capture: entry => requestLogs.push(entry),
          captureResponse: captureResponse.promise,
        },
      });
    };
    const blockingWrites: CacheWrites = new Map();
    const logOnlyWrites: CacheWrites = new Map();
    const blockingResults = runScan(blocking, blockingWrites).catch(
      (error: unknown): EnkryptCachedScanResult[] => {
        console.error('[enkrypt-guardrail] scan failed unexpectedly; request rejected', {
          error: error instanceof Error ? error.message : String(error),
        });
        return [
          {
            verdict: { action: 'unavailable', reason: 'failed' },
            usageRecords: [],
            report: null,
            cacheEntries: [],
          },
        ];
      }
    );
    const logOnlyResults = (async (): Promise<EnkryptCachedScanResult[]> => {
      await blockingResults;
      return runScan(logOnly, logOnlyWrites);
    })().catch((error: unknown): EnkryptCachedScanResult[] => {
      console.error('[enkrypt-guardrail] log-only scan failed unexpectedly', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    });
    /**
     * The outcome of each result's cache writes, which a scan starts when its collected entries
     * flush: on abort, or once its calls drain. Settles once every write started, also when the
     * scan threw after some had, so `after()` keeps them alive.
     */
    const resultWrites = async (
      results: Promise<EnkryptCachedScanResult[]>,
      writes: CacheWrites
    ): Promise<VerdictCacheWrite[]> => {
      const each = await results;
      await Promise.all(writes.values());
      return Promise.all(
        each.map(async ({ cacheEntries }) =>
          combinedWrite(
            await Promise.all(
              cacheEntries.map(async entry => (await writes.get(entry)) ?? 'skipped')
            )
          )
        )
      );
    };
    const cacheWrites = [
      resultWrites(blockingResults, blockingWrites),
      resultWrites(logOnlyResults, logOnlyWrites),
    ];
    let waitStartedAt: number | null = null;
    let addedLatencyMs: number | null = null;
    const logOnlyFinishedAt = logOnlyResults.then(() => performance.now());
    /**
     * The wait the guardrail added. A guardrail that only logs adds none, so this is its log-only
     * scan time: from when the request awaited the verdict until the log-only scan finished.
     * Settles once every scan has.
     */
    const latencyMs = async (): Promise<number | null> => {
      const finishedAt = await logOnlyFinishedAt;
      await blockingResults;
      return !blocking && logOnly && waitStartedAt !== null
        ? Math.max(0, Math.round(finishedAt - waitStartedAt))
        : addedLatencyMs;
    };
    return {
      async keepAlive() {
        await Promise.all([blockingResults, logOnlyResults]);
        await Promise.all([...cacheWrites, ...refreshes, calls.written()]);
      },
      async recordUsage() {
        const results = (await Promise.all([blockingResults, logOnlyResults])).flat();
        await recordEnkryptUsageRecords(results.flatMap(result => result.usageRecords));
      },
      async releaseCredits() {
        if (reservation.reservationId === '') return;
        const results = (await Promise.all([blockingResults, logOnlyResults])).flat();
        const usageRecords = results.flatMap(result => result.usageRecords);
        const spent = usageRecords.reduce(
          (total, usageRecord) =>
            total +
            (usageRecord.benchmarkCase ? 0 : enkryptCreditsToMicrodollars(usageRecord.creditsCost)),
          0
        );
        await releaseEnkryptCredits(resolved.organizationId, reservation, spent);
      },
      async requestLogs(shouldCaptureResponse = true) {
        captureResponse.resolve(shouldCaptureResponse);
        await Promise.all([blockingResults, logOnlyResults]);
        return Promise.all(requestLogs);
      },
      async awaitVerdict(startedAt) {
        waitStartedAt = startedAt;
        const verdict = mostSevereVerdict((await blockingResults).map(result => result.verdict));
        if (verdict.action === 'block') await cacheWrites[0];
        addedLatencyMs = Math.round(performance.now() - startedAt);
        return verdict;
      },
      async report() {
        const [
          blockingResult,
          logOnlyResult,
          [blockingWriteResults, logOnlyWriteResults],
          latency,
        ] = await Promise.all([
          blockingResults,
          logOnlyResults,
          Promise.all(cacheWrites),
          latencyMs(),
        ]);
        const verdict = mostSevereVerdict(blockingResult.map(result => result.verdict));
        const scanReports = (results: EnkryptCachedScanResult[], writes: VerdictCacheWrite[]) =>
          results.flatMap(({ report }, index) =>
            report ? [{ ...report, verdict_cache_write: writes[index] ?? 'skipped' }] : []
          );
        const scans = [
          ...scanReports(blockingResult, blockingWriteResults),
          ...scanReports(logOnlyResult, logOnlyWriteResults),
        ];
        return {
          settings: guardrailSettings(resolved.config),
          verdict: verdict.action,
          unavailable_reason: verdict.action === 'unavailable' ? verdict.reason : null,
          added_latency_ms: latency,
          deadline_ms: limits.timeout_ms,
          scans,
        };
      },
    };
  };

  let pendingReservation: {
    organizationId: string;
    reservation: EnkryptCreditReservation;
  } | null =
    admitted && admitted.creditReservation.reservationId !== ''
      ? {
          organizationId: admitted.organizationId,
          reservation: admitted.creditReservation,
        }
      : null;
  const runtime = scan
    .then(async resolved => {
      if (!resolved) {
        const reservation = pendingReservation;
        pendingReservation = null;
        if (reservation) {
          await releaseEnkryptCredits(reservation.organizationId, reservation.reservation, 0);
        }
        return null;
      }
      if (resolved.creditReservation.reservationId !== '') {
        pendingReservation = {
          organizationId: resolved.organizationId,
          reservation: resolved.creditReservation,
        };
      }
      const started = await activeRuntime(resolved);
      pendingReservation = null;
      return started;
    })
    .catch((error: unknown) => {
      const reservation = pendingReservation;
      pendingReservation = null;
      return failedGuardrailRuntime(error, reservation ?? undefined);
    });

  // Keep active scans, cache writes, refreshes, and call counts alive without allocating any
  // per-request state when the scan resolves to null.
  after(runtime.then(started => started?.keepAlive()));
  after(
    runtime.then(async started => {
      if (!started) return;
      // Settle the reservation before billing can post, so the spent hold is reconciled against
      // the debit that follows.
      await started.releaseCredits();
      await started.recordUsage();
    })
  );
  return {
    async requestLogs(shouldCaptureResponse = true) {
      const started = await runtime;
      return started ? started.requestLogs(shouldCaptureResponse) : [];
    },
    async awaitVerdict() {
      const startedAt = performance.now();
      const started = await runtime;
      return started ? started.awaitVerdict(startedAt) : SKIPPED_VERDICT;
    },
    async report() {
      const started = await runtime;
      return started ? started.report() : null;
    },
  };
}
