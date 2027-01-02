/**
 * Main alert evaluation logic, invoked by the scheduled() cron handler.
 *
 * For each burn-rate window, queries Analytics Engine for error rates
 * and latency, then checks if the burn rate exceeds the threshold in
 * both the long and short windows (multiwindow approach).
 *
 * Page windows open a KV-backed episode: one page per crossing, silence while
 * the same breach persists, and a new page only after three consecutive ticks
 * show the dimension healthy. Ticket windows keep the cooldown marker.
 *
 * A dimension is observed only when AE returned finite, sufficiently sampled
 * counts. `alert: null` is a positive clear: the configured multiwindow
 * predicate was evaluated and was false for a valid sample. It is never the
 * absence of data; an unobserved or invalid sample leaves an open episode
 * alone. Each independently confirmed result is applied before the next query
 * runs, so an unrelated failure cannot stall or discard a page.
 */

import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { BURN_RATE_WINDOWS, type BurnRateWindow } from './slo-config';
import {
  queryErrorRates,
  queryTtfbExceedRatesByThresholds,
  type ErrorRateRow,
  type TtfbExceedRow,
} from './query';
import { serializeDimension } from './alert-keys';
import { alertMarkerKey, readAlertMarkers, shouldSuppress, recordAlertFired } from './dedup';
import {
  alertEpisodeKey,
  readAlertEpisodeState,
  readAlertEpisodeStates,
  type AlertEpisodeRead,
  type AlertEpisodeState,
} from './alert-episode';
import { observePageEpisode, pageEpisodeScope } from './page-episode';
import { sendAlertNotification, type SloAlertPayload } from './notify';
import { listAlertingConfigs, type AlertingConfig } from './config-store';
import { listTtfbAlertingConfigs, type TtfbAlertingConfig } from './ttfb-config-store';
import { evaluateContainerAllocations, queryContainerAllocations } from './container-allocations';
import { evaluateQueueBacklogAlert } from './queue-backlog-evaluate';
import { queryQueueBacklog } from './queue-backlog-query';
import { safeErrorClass } from '../error-class';
import { MONITORED_QUEUE_NAME, MONITORED_QUEUE_RUNBOOK } from './queue-backlog';
import { queryUsageQueueBacklog, USAGE_QUEUE_NAME } from './usage-queue-backlog-query';
import { evaluateDeadLetterQueueAlert } from './dead-letter-queue-evaluate';
import { queryDeadLetterQueue } from './dead-letter-queue-query';
import { DEAD_LETTER_QUEUE_NAMES } from './dead-letter-queue';
import { listQueueIds, selectQueueId } from './queue-lookup';

/**
 * Compute the burn rate from an observed bad-event fraction and the SLO.
 * burn_rate = (bad_fraction) / (1 - SLO)
 */
export function computeBurnRate(badFraction: number, slo: number): number {
  const errorBudget = 1 - slo;
  if (errorBudget <= 0) return Infinity;
  return badFraction / errorBudget;
}

/**
 * A sample can page or clear only when Analytics Engine returned finite,
 * non-negative weighted counts with enough volume to evaluate the predicate.
 * Anything else is unobserved: it must not be read as a healthy sample.
 */
function isUsableSample(total: number, bad: number, minRequests: number): boolean {
  return total >= minRequests && total > 0 && bad <= total;
}

/**
 * Alert outbound I/O (Analytics Engine queries, KV, Slack, and Cloudflare API)
 * shares one bounded pool, matching Cloudflare Workers' simultaneous outbound
 * connection limit.
 */
const ALERT_IO_CONCURRENCY = 6;
/** Cloudflare KV multi-get accepts at most 100 keys per call. */
const KV_BULK_GET_LIMIT = 100;

type IoLimiter = {
  active: number;
  waiting: Array<() => void>;
};

function createIoLimiter(): IoLimiter {
  return { active: 0, waiting: [] };
}

async function withIoSlot<T>(limiter: IoLimiter, run: () => Promise<T>): Promise<T> {
  if (limiter.active < ALERT_IO_CONCURRENCY) {
    limiter.active += 1;
  } else {
    await new Promise<void>(resolve => limiter.waiting.push(resolve));
  }
  try {
    return await run();
  } finally {
    const next = limiter.waiting.shift();
    if (next) next();
    else limiter.active -= 1;
  }
}

async function forEachWithConcurrency<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
  limiter: IoLimiter
): Promise<void> {
  if (items.length === 0) return;

  let next = 0;
  const workers = Array.from({ length: Math.min(ALERT_IO_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await withIoSlot(limiter, () => run(item));
    }
  });
  await Promise.all(workers);
}

/** Episode reads at most once per dimension per tick, reused by every phase. */
type EpisodeReadCache = Map<string, Promise<AlertEpisodeRead>>;

function episodeCacheKey(
  scope: string,
  provider: string,
  model: string,
  clientName: string
): string {
  return `${scope}:${serializeDimension(provider, model, clientName)}`;
}

function readEpisodeCached(
  cache: EpisodeReadCache,
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string
): Promise<AlertEpisodeRead> {
  const key = episodeCacheKey(scope, provider, model, clientName);
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = readAlertEpisodeState(kv, scope, provider, model, clientName).catch(err => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, pending);
  return pending;
}

function rememberEpisodeState(
  cache: EpisodeReadCache,
  scope: string,
  provider: string,
  model: string,
  clientName: string,
  state: AlertEpisodeState
): void {
  cache.set(
    episodeCacheKey(scope, provider, model, clientName),
    Promise.resolve({ state, absent: false })
  );
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Callers may await the promise only after the prefetch phase completes.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/**
 * Prefetch uncached episode states in bounded KV multi-get chunks under the
 * shared I/O limiter. Cache entries are reserved synchronously so concurrent
 * page windows in one tick share one in-flight read per dimension. A chunk
 * failure falls back to sequential single-key reads inside the same I/O slot.
 */
async function prefetchEpisodeReads(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  scope: string,
  dimensions: readonly WindowSample[],
  episodeReads: EpisodeReadCache,
  errors: unknown[],
  ioLimiter: IoLimiter
): Promise<void> {
  type PendingEpisodeRead = {
    key: string;
    sample: WindowSample;
    deferred: Deferred<AlertEpisodeRead>;
  };
  const pending: PendingEpisodeRead[] = [];
  for (const sample of dimensions) {
    const key = episodeCacheKey(scope, sample.provider, sample.model, sample.clientName);
    if (episodeReads.has(key)) continue;
    const deferred = createDeferred<AlertEpisodeRead>();
    episodeReads.set(key, deferred.promise);
    pending.push({ key, sample, deferred });
  }
  if (pending.length === 0) return;

  const chunks: PendingEpisodeRead[][] = [];
  for (let offset = 0; offset < pending.length; offset += KV_BULK_GET_LIMIT) {
    chunks.push(pending.slice(offset, offset + KV_BULK_GET_LIMIT));
  }
  await forEachWithConcurrency(
    chunks,
    async chunk => {
      try {
        const states = await readAlertEpisodeStates(
          env.O11Y_ALERT_STATE,
          scope,
          chunk.map(item => ({
            provider: item.sample.provider,
            model: item.sample.model,
            clientName: item.sample.clientName,
          }))
        );
        for (const item of chunk) {
          const state = states.get(
            alertEpisodeKey(scope, item.sample.provider, item.sample.model, item.sample.clientName)
          );
          item.deferred.resolve(
            state ?? { state: { active: false, consecutiveBelowCount: 0 }, absent: true }
          );
        }
      } catch (err) {
        errors.push(new Error(`${alertType} page episode batch read`, { cause: err }));
        for (const item of chunk) {
          try {
            const state = await readAlertEpisodeState(
              env.O11Y_ALERT_STATE,
              scope,
              item.sample.provider,
              item.sample.model,
              item.sample.clientName
            );
            item.deferred.resolve(state);
          } catch (readErr) {
            if (episodeReads.get(item.key) === item.deferred.promise) {
              episodeReads.delete(item.key);
            }
            item.deferred.reject(readErr);
          }
        }
      }
    },
    ioLimiter
  );
}

/**
 * Bulk-read legacy page cooldown markers only for dimensions whose cached
 * episode read resolves as absent. Present active and explicit closed episodes
 * never consult a marker. Chunk failures are isolated and recorded so affected
 * dimensions fall back to the per-dimension suppression check.
 */
async function prefetchAbsentPageMarkers(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  scope: string,
  samples: readonly WindowSample[],
  episodeReads: EpisodeReadCache,
  errors: unknown[],
  ioLimiter: IoLimiter,
  phase: 'page crossing' | 'page recovery'
): Promise<Map<string, boolean>> {
  const cacheKeyFor = (sample: WindowSample): string =>
    episodeCacheKey(scope, sample.provider, sample.model, sample.clientName);

  const absentSamples: WindowSample[] = [];
  for (const sample of samples) {
    const pending = episodeReads.get(cacheKeyFor(sample));
    if (!pending) continue;
    try {
      const current = await pending;
      if (current.absent) absentSamples.push(sample);
    } catch {
      // A rejected cached read was already dropped by readEpisodeCached; the
      // per-dimension phase retries it and reports its own error.
    }
  }

  const markerSuppressed = new Map<string, boolean>();
  const markerChunks: WindowSample[][] = [];
  for (let offset = 0; offset < absentSamples.length; offset += KV_BULK_GET_LIMIT) {
    markerChunks.push(absentSamples.slice(offset, offset + KV_BULK_GET_LIMIT));
  }
  await forEachWithConcurrency(
    markerChunks,
    async chunk => {
      try {
        const markers = await readAlertMarkers(
          env.O11Y_ALERT_STATE,
          'page',
          alertType,
          chunk.map(sample => ({
            provider: sample.provider,
            model: sample.model,
            clientName: sample.clientName,
          }))
        );
        for (const sample of chunk) {
          const markerKey = alertMarkerKey(
            'page',
            alertType,
            sample.provider,
            sample.model,
            sample.clientName
          );
          markerSuppressed.set(cacheKeyFor(sample), markers.get(markerKey) === true);
        }
      } catch (err) {
        errors.push(new Error(`${alertType} ${phase} marker batch read`, { cause: err }));
      }
    },
    ioLimiter
  );
  return markerSuppressed;
}

export type DimensionKey = `${string}:${string}:${string}`; // provider:model:clientName

export function dimensionKey(provider: string, model: string, clientName: string): DimensionKey {
  return serializeDimension(provider, model, clientName) as DimensionKey;
}

export function rowsToMap<T extends { provider: string; model: string; client_name: string }>(
  rows: T[]
): Map<DimensionKey, T> {
  const map = new Map<DimensionKey, T>();
  for (const row of rows) {
    map.set(dimensionKey(row.provider, row.model, row.client_name), row);
  }
  return map;
}

type ConfigByModel = Map<string, AlertingConfig>;

type TtfbConfigByModel = Map<string, TtfbAlertingConfig>;

/**
 * One dimension observed in one burn-rate window. `alert` is null only for a
 * positive clear: a usable sample whose configured predicate was false.
 */
type WindowSample = {
  provider: string;
  model: string;
  clientName: string;
  alert: SloAlertPayload | null;
};

type WindowOutcome = Map<DimensionKey, WindowSample>;

type PageEvidence = {
  pageWindowCount: number;
  samples: Map<
    DimensionKey,
    WindowSample & {
      observedWindows: number;
    }
  >;
};

function createPageEvidence(pageWindowCount: number): PageEvidence {
  return { pageWindowCount, samples: new Map() };
}

/**
 * Merge one page window's outcome into the tick's evidence. A dimension is only
 * treated as clear when every page window observed it healthy, so a still
 * breaching long window cannot be closed by a short window that looks fine.
 */
function mergePageOutcome(evidence: PageEvidence, outcome: WindowOutcome): void {
  for (const [key, sample] of outcome) {
    const existing = evidence.samples.get(key);
    if (existing) {
      existing.observedWindows += 1;
      existing.alert ??= sample.alert;
    } else {
      evidence.samples.set(key, { ...sample, observedWindows: 1 });
    }
  }
}

type TwoWindowRow = {
  provider: string;
  model: string;
  client_name: string;
  weighted_total: number;
};

type MinimumSampleConfig = { minRequestsPerWindow: number };

type TwoWindowOptions<TRow extends TwoWindowRow, TConfig extends MinimumSampleConfig> = {
  window: BurnRateWindow;
  models: Iterable<string>;
  query: (windowMinutes: number, models: Iterable<string>) => Promise<TRow[]>;
  configForRow: (row: TRow) => TConfig | undefined;
  badCount: (row: TRow) => number;
  slo: (config: TConfig) => number;
  buildAlert: (params: {
    row: TRow;
    config: TConfig;
    longFraction: number;
    burnRate: number;
  }) => SloAlertPayload;
  shortWindowError: (err: unknown) => Error;
  onLongWindowError?: (err: unknown) => void;
  errors: unknown[];
  ioLimiter: IoLimiter;
  onOutcome: (outcome: WindowOutcome) => Promise<void>;
};

/**
 * Evaluate a burn-rate multiwindow predicate for one group of models: the long
 * window proves a clear or selects candidates, and the short window confirms
 * or clears each candidate. Unusable samples keep a dimension unobserved
 * rather than closing an open episode.
 */
async function collectTwoWindowOutcome<
  TRow extends TwoWindowRow,
  TConfig extends MinimumSampleConfig,
>(options: TwoWindowOptions<TRow, TConfig>): Promise<void> {
  const {
    window,
    models,
    query,
    configForRow,
    badCount,
    slo,
    buildAlert,
    shortWindowError,
    onLongWindowError,
    errors,
    ioLimiter,
    onOutcome,
  } = options;
  const outcome: WindowOutcome = new Map();
  let longRows: TRow[];
  try {
    longRows = await withIoSlot(ioLimiter, () => query(window.longWindowMinutes, models));
  } catch (err) {
    if (!onLongWindowError) throw err;
    onLongWindowError(err);
    await onOutcome(outcome);
    return;
  }
  if (longRows.length === 0) {
    await onOutcome(outcome);
    return;
  }

  // Dimensions with too few requests or unusable counts cannot prove either
  // state, so they are left out instead of closing an open episode.
  const tripped: Array<{ row: TRow; config: TConfig }> = [];
  for (const row of longRows) {
    const config = configForRow(row);
    if (!config) continue;
    const bad = badCount(row);
    if (!isUsableSample(row.weighted_total, bad, config.minRequestsPerWindow)) {
      continue;
    }

    const burnRate = computeBurnRate(bad / row.weighted_total, slo(config));
    if (burnRate >= window.burnRate) {
      tripped.push({ row, config });
      continue;
    }

    outcome.set(dimensionKey(row.provider, row.model, row.client_name), {
      provider: row.provider,
      model: row.model,
      clientName: row.client_name,
      alert: null,
    });
  }

  if (tripped.length === 0) {
    await onOutcome(outcome);
    return;
  }

  let shortMap: Map<DimensionKey, TRow>;
  try {
    shortMap = rowsToMap(
      await withIoSlot(ioLimiter, () =>
        query(
          window.shortWindowMinutes,
          tripped.map(entry => entry.row.model)
        )
      )
    );
  } catch (err) {
    // Keep the clears already proven by the long window; the tripped
    // dimensions stay unobserved this tick instead of becoming a breach.
    errors.push(shortWindowError(err));
    await onOutcome(outcome);
    return;
  }

  for (const { row: longRow, config } of tripped) {
    const key = dimensionKey(longRow.provider, longRow.model, longRow.client_name);
    const shortRow = shortMap.get(key);
    const shortBad = shortRow ? badCount(shortRow) : 0;
    if (
      !shortRow ||
      !isUsableSample(shortRow.weighted_total, shortBad, config.minRequestsPerWindow)
    ) {
      continue;
    }

    const shortBurnRate = computeBurnRate(shortBad / shortRow.weighted_total, slo(config));
    if (shortBurnRate < window.burnRate) {
      // A valid, sufficiently sampled short window below threshold is the
      // configured predicate observed false, not missing data.
      outcome.set(key, {
        provider: longRow.provider,
        model: longRow.model,
        clientName: longRow.client_name,
        alert: null,
      });
      continue;
    }

    const longFraction = badCount(longRow) / longRow.weighted_total;
    const actualBurnRate = computeBurnRate(longFraction, slo(config));

    outcome.set(key, {
      provider: longRow.provider,
      model: longRow.model,
      clientName: longRow.client_name,
      alert: buildAlert({ row: longRow, config, longFraction, burnRate: actualBurnRate }),
    });
  }

  await onOutcome(outcome);
}

async function collectErrorRateWindow(
  window: BurnRateWindow,
  configByModel: ConfigByModel,
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  errors: unknown[],
  onOutcome: (outcome: WindowOutcome) => Promise<void>,
  ioLimiter: IoLimiter
): Promise<void> {
  if (configByModel.size === 0) {
    await onOutcome(new Map());
    return;
  }

  const enabledModels: string[] = [];
  for (const [model, config] of configByModel) {
    if (config.enabled) enabledModels.push(model);
  }

  await collectTwoWindowOutcome<ErrorRateRow, AlertingConfig>({
    window,
    models: enabledModels,
    query: (windowMinutes, models) => queryErrorRates(windowMinutes, 1, env, ctx, models),
    configForRow: row => {
      const config = configByModel.get(row.model);
      return config && config.enabled ? config : undefined;
    },
    badCount: row => row.weighted_errors,
    slo: config => config.errorRateSlo,
    buildAlert: ({ row, config, longFraction, burnRate }) => ({
      severity: window.severity,
      alertType: 'error_rate',
      provider: row.provider,
      model: row.model,
      clientName: row.client_name,
      burnRate,
      burnRateThreshold: window.burnRate,
      windowMinutes: window.longWindowMinutes,
      currentRate: longFraction,
      totalRequests: row.weighted_total,
      slo: config.errorRateSlo,
    }),
    shortWindowError: err =>
      new Error(`error_rate short window (${window.longWindowMinutes}m)`, { cause: err }),
    errors,
    ioLimiter,
    onOutcome,
  });
}

function thresholdGroupsForModels(
  configByModel: TtfbConfigByModel,
  models: Iterable<string>
): Map<number, Set<string>> {
  const groups = new Map<number, Set<string>>();
  for (const model of models) {
    const config = configByModel.get(model);
    if (!config || !config.enabled) continue;
    const existing = groups.get(config.ttfbThresholdMs);
    if (existing) existing.add(model);
    else groups.set(config.ttfbThresholdMs, new Set([model]));
  }
  return groups;
}

async function collectTtfbWindow(
  window: BurnRateWindow,
  configByModel: TtfbConfigByModel,
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  errors: unknown[],
  onOutcome: (outcome: WindowOutcome) => Promise<void>,
  ioLimiter: IoLimiter
): Promise<void> {
  const enabledModels: string[] = [];
  for (const [model, config] of configByModel) {
    if (config.enabled) enabledModels.push(model);
  }
  if (enabledModels.length === 0) {
    await onOutcome(new Map());
    return;
  }

  await collectTwoWindowOutcome<TtfbExceedRow, TtfbAlertingConfig>({
    window,
    models: enabledModels,
    query: (windowMinutes, models) =>
      queryTtfbExceedRatesByThresholds(
        windowMinutes,
        1,
        thresholdGroupsForModels(configByModel, models),
        env,
        ctx
      ),
    configForRow: row => {
      const config = configByModel.get(row.model);
      return config && config.enabled ? config : undefined;
    },
    badCount: row => row.weighted_slow,
    slo: config => config.ttfbSlo,
    buildAlert: ({ row, config, longFraction, burnRate }) => ({
      severity: window.severity,
      alertType: 'ttfb',
      provider: row.provider,
      model: row.model,
      clientName: row.client_name,
      burnRate,
      burnRateThreshold: window.burnRate,
      windowMinutes: window.longWindowMinutes,
      totalRequests: row.weighted_total,
      slo: config.ttfbSlo,
      currentTtfbFraction: longFraction,
      ttfbThresholdMs: config.ttfbThresholdMs,
    }),
    shortWindowError: err =>
      new Error(`ttfb short window (${window.longWindowMinutes}m)`, { cause: err }),
    errors,
    ioLimiter,
    onOutcome,
  });
}

/**
 * Post one page per episode for the dimensions a finished window observed
 * breaching, and persist the transition.
 *
 * A page is never posted twice inside one tick, so a second page window or a
 * retried read cannot duplicate it. When a page cooldown marker from before
 * episodes already exists and no episode state has been recorded, the episode
 * is seeded instead of re-posting. The episode state is written before the
 * cooldown marker: a marker failure then cannot re-page the same breach.
 *
 * A failed post throws before any state or marker is written, so the next tick
 * retries and a qualifying ticket may act as the alternate delivery while the
 * cooldown allows it. A delivered page is recorded as soon as Slack accepts
 * it, before storage writes, so an alternate ticket cannot repeat the page.
 */
async function applyPageCrossings(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  outcome: WindowOutcome,
  errors: unknown[],
  pagedThisTick: Set<string>,
  deliveredPages: Set<string>,
  episodeReads: EpisodeReadCache,
  ioLimiter: IoLimiter
): Promise<void> {
  const eligible: Array<{
    key: DimensionKey;
    sample: WindowSample;
    alert: SloAlertPayload;
  }> = [];
  for (const [key, sample] of outcome) {
    if (sample.alert === null) continue;
    // Error rate and TTFB share dimension keys, so the in-tick guard is scoped
    // by alert type as well. Skip dimensions whose page is already being
    // handled by a concurrent window; the guard is claimed only once the
    // episode transition confirms a page, so recovery-count resets stay
    // eligible for retry.
    const guard = `${alertType}:${key}`;
    if (pagedThisTick.has(guard)) continue;
    eligible.push({ key, sample, alert: sample.alert });
  }

  const scope = pageEpisodeScope(alertType);
  await prefetchEpisodeReads(
    env,
    alertType,
    scope,
    eligible.map(item => item.sample),
    episodeReads,
    errors,
    ioLimiter
  );

  // A sibling page window may have reserved some of these cache entries while
  // its own prefetch chunks are still in flight. Wait for those reads without
  // holding an I/O slot: observations waiting on a deferred while occupying a
  // slot could take every slot and starve the KV chunks that resolve it.
  await Promise.allSettled(
    eligible.flatMap(({ sample }) => {
      const pending = episodeReads.get(
        episodeCacheKey(scope, sample.provider, sample.model, sample.clientName)
      );
      return pending ? [pending] : [];
    })
  );

  const markerSuppressed = await prefetchAbsentPageMarkers(
    env,
    alertType,
    scope,
    eligible.map(item => item.sample),
    episodeReads,
    errors,
    ioLimiter,
    'page crossing'
  );

  await forEachWithConcurrency(
    eligible,
    async ({ key, sample, alert }) => {
      const guard = `${alertType}:${key}`;
      const cacheKey = episodeCacheKey(scope, sample.provider, sample.model, sample.clientName);
      let claimed = false;
      try {
        await observePageEpisode(
          env.O11Y_ALERT_STATE,
          alertType,
          {
            provider: sample.provider,
            model: sample.model,
            clientName: sample.clientName,
          },
          'above',
          {
            readEpisode: () =>
              readEpisodeCached(
                episodeReads,
                env.O11Y_ALERT_STATE,
                scope,
                sample.provider,
                sample.model,
                sample.clientName
              ),
            isLegacyPaged: async () => {
              if (markerSuppressed.has(cacheKey)) {
                return markerSuppressed.get(cacheKey) === true;
              }
              return shouldSuppress(
                env.O11Y_ALERT_STATE,
                'page',
                alertType,
                sample.provider,
                sample.model,
                sample.clientName
              );
            },
            claimPage: () => {
              // Claim the paging guard synchronously once the transition
              // confirms a page, before any await, so a concurrent window
              // cannot duplicate it.
              if (pagedThisTick.has(guard)) return false;
              pagedThisTick.add(guard);
              claimed = true;
              return true;
            },
            notify: () => sendAlertNotification(alert, env),
            onPageDelivered: () => deliveredPages.add(guard),
            onStateWritten: state =>
              rememberEpisodeState(
                episodeReads,
                scope,
                sample.provider,
                sample.model,
                sample.clientName,
                state
              ),
          }
        );
      } catch (err) {
        if (claimed && !deliveredPages.has(guard)) pagedThisTick.delete(guard);
        errors.push(
          new Error(
            `${alertType} page episode (${sample.provider}/${sample.model}/${sample.clientName})`,
            { cause: err }
          )
        );
      }
    },
    ioLimiter
  );
}

/**
 * Close episodes only for dimensions every page window observed clear, and
 * seed a closed record on the first clear when a pre-episode page marker is
 * all that exists. A positive clear is a valid sample whose configured
 * predicate was false; absence of data never reaches this loop because the
 * sample would not have been observed.
 *
 * Runs after all page windows, so healthy KV work can never delay a page.
 */
async function applyPageRecovery(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  evidence: PageEvidence,
  errors: unknown[],
  episodeReads: EpisodeReadCache,
  ioLimiter: IoLimiter
): Promise<void> {
  const eligible: Array<WindowSample & { observedWindows: number }> = [];
  for (const sample of evidence.samples.values()) {
    if (sample.alert !== null) continue;
    if (sample.observedWindows < evidence.pageWindowCount) continue;
    eligible.push(sample);
  }
  if (eligible.length === 0) return;

  const scope = pageEpisodeScope(alertType);
  const cacheKeyFor = (sample: WindowSample): string =>
    episodeCacheKey(scope, sample.provider, sample.model, sample.clientName);

  // Prefetch uncached episode states in bounded KV multi-get chunks. A chunk
  // failure is isolated: its dimensions still fall back to per-dimension reads.
  const pendingEpisodes: Array<WindowSample & { observedWindows: number }> = [];
  for (const sample of eligible) {
    if (!episodeReads.has(cacheKeyFor(sample))) pendingEpisodes.push(sample);
  }
  const episodeChunks: Array<Array<WindowSample & { observedWindows: number }>> = [];
  for (let offset = 0; offset < pendingEpisodes.length; offset += KV_BULK_GET_LIMIT) {
    episodeChunks.push(pendingEpisodes.slice(offset, offset + KV_BULK_GET_LIMIT));
  }
  await forEachWithConcurrency(
    episodeChunks,
    async chunk => {
      try {
        const states = await readAlertEpisodeStates(
          env.O11Y_ALERT_STATE,
          scope,
          chunk.map(sample => ({
            provider: sample.provider,
            model: sample.model,
            clientName: sample.clientName,
          }))
        );
        for (const sample of chunk) {
          const state = states.get(
            alertEpisodeKey(scope, sample.provider, sample.model, sample.clientName)
          );
          if (state) episodeReads.set(cacheKeyFor(sample), Promise.resolve(state));
        }
      } catch (err) {
        errors.push(new Error(`${alertType} page recovery episode batch read`, { cause: err }));
      }
    },
    ioLimiter
  );

  // Only dimensions whose episode record is absent may adopt a legacy page
  // marker. Closed episodes are present and never consult or reseed a marker.
  const markerSuppressed = await prefetchAbsentPageMarkers(
    env,
    alertType,
    scope,
    eligible,
    episodeReads,
    errors,
    ioLimiter,
    'page recovery'
  );

  await forEachWithConcurrency(
    eligible,
    async sample => {
      const cacheKey = cacheKeyFor(sample);
      try {
        await observePageEpisode(
          env.O11Y_ALERT_STATE,
          alertType,
          {
            provider: sample.provider,
            model: sample.model,
            clientName: sample.clientName,
          },
          'below',
          {
            readEpisode: () =>
              readEpisodeCached(
                episodeReads,
                env.O11Y_ALERT_STATE,
                scope,
                sample.provider,
                sample.model,
                sample.clientName
              ),
            // Only dimensions whose episode record is absent may adopt a
            // legacy page marker. Closed episodes are present and never
            // consult or reseed a marker.
            isLegacyPaged: async () => {
              if (markerSuppressed.has(cacheKey)) {
                return markerSuppressed.get(cacheKey) === true;
              }
              return shouldSuppress(
                env.O11Y_ALERT_STATE,
                'page',
                alertType,
                sample.provider,
                sample.model,
                sample.clientName
              );
            },
            onStateWritten: state =>
              rememberEpisodeState(
                episodeReads,
                scope,
                sample.provider,
                sample.model,
                sample.clientName,
                state
              ),
          }
        );
      } catch (err) {
        errors.push(
          new Error(
            `${alertType} page recovery (${sample.provider}/${sample.model}/${sample.clientName})`,
            { cause: err }
          )
        );
      }
    },
    ioLimiter
  );
}

function pageBreachKeys(evidence: PageEvidence): Set<DimensionKey> {
  const keys = new Set<DimensionKey>();
  for (const [key, sample] of evidence.samples) {
    if (sample.alert !== null) keys.add(key);
  }
  return keys;
}

/**
 * Ticket windows keep their pre-existing cooldown and never open an episode.
 *
 * A page breach observed in this tick suppresses the ticket unless the page
 * delivery itself failed, in which case the ticket is the alternate delivery.
 * When no page breach was observed and no cooldown marker is live, the ticket
 * is not suppressed by an open episode: missing short-window evidence is not
 * a reason to hold the lower tier off forever.
 */
async function fireWindowAlerts(
  outcome: WindowOutcome,
  alertType: 'error_rate' | 'ttfb',
  env: Env,
  pageBreaches: Set<DimensionKey>,
  deliveredPages: Set<string>,
  errors: unknown[],
  ioLimiter: IoLimiter
): Promise<void> {
  const eligible: Array<{
    key: DimensionKey;
    sample: WindowSample;
    alert: SloAlertPayload;
  }> = [];
  for (const [key, sample] of outcome) {
    if (sample.alert === null) continue;
    eligible.push({ key, sample, alert: sample.alert });
  }

  await forEachWithConcurrency(
    eligible,
    async ({ key, sample, alert }) => {
      try {
        const pageGuard = `${alertType}:${key}`;
        // Only a confirmed page delivery suppresses the alternate ticket; an
        // observed breach with no confirmed outcome keeps its cooldown check.
        if (pageBreaches.has(key) && deliveredPages.has(pageGuard)) return;

        const suppressed = await shouldSuppress(
          env.O11Y_ALERT_STATE,
          alert.severity,
          alertType,
          sample.provider,
          sample.model,
          sample.clientName
        );
        if (suppressed) return;

        await sendAlertNotification(alert, env);
        await recordAlertFired(
          env.O11Y_ALERT_STATE,
          alert.severity,
          alertType,
          sample.provider,
          sample.model,
          sample.clientName
        );
      } catch (err) {
        errors.push(
          new Error(
            `${alertType} ${alert.severity} alert (${sample.provider}/${sample.model}/${sample.clientName})`,
            { cause: err }
          )
        );
      }
    },
    ioLimiter
  );
}

/**
 * Top-level alert evaluation, called once per cron tick (every minute).
 *
 * Page windows are collected first, and each confirmed result's crossings are
 * applied before the next query runs, so a later failure cannot drop a page.
 * Ticket windows run after the page phases: a ticket is suppressed only while
 * that dimension is breaching at page level and the page was delivered, or by
 * its own pre-existing cooldown marker. A failed page delivery leaves the
 * ticket free to act, and missing page evidence does not outlive the marker.
 */
export async function evaluateAlerts(env: Env, ctx?: SecretsExecutionContext): Promise<void> {
  const errors: unknown[] = [];
  let configByModel: ConfigByModel = new Map();
  let ttfbConfigByModel: TtfbConfigByModel = new Map();

  const [errorRateConfigError, ttfbConfigError] = await Promise.all([
    (async () => {
      try {
        const configs = await listAlertingConfigs(env);
        const enabledConfigs = configs.filter(config => config.enabled);
        configByModel = new Map(enabledConfigs.map(config => [config.model, config]));
      } catch (err) {
        return new Error('error_rate config loading', { cause: err });
      }
    })(),
    (async () => {
      try {
        const ttfbConfigs = await listTtfbAlertingConfigs(env);
        const enabledTtfbConfigs = ttfbConfigs.filter(config => config.enabled);
        ttfbConfigByModel = new Map(enabledTtfbConfigs.map(config => [config.model, config]));
      } catch (err) {
        return new Error('ttfb config loading', { cause: err });
      }
    })(),
  ]);
  if (errorRateConfigError) errors.push(errorRateConfigError);
  if (ttfbConfigError) errors.push(ttfbConfigError);

  const pageWindows = BURN_RATE_WINDOWS.filter(window => window.severity === 'page');
  const ticketWindows = BURN_RATE_WINDOWS.filter(window => window.severity !== 'page');

  const errorRatePages = createPageEvidence(pageWindows.length);
  const ttfbPages = createPageEvidence(pageWindows.length);
  const pagedThisTick = new Set<string>();
  const deliveredPages = new Set<string>();
  const episodeReads: EpisodeReadCache = new Map();
  const ioLimiter = createIoLimiter();

  // Each independently confirmed result is merged and applied before the rest
  // of that window runs, so an unrelated query cannot stall or discard a page.
  const applyEvidence = async (
    alertType: 'error_rate' | 'ttfb',
    evidence: PageEvidence,
    outcome: WindowOutcome
  ): Promise<void> => {
    mergePageOutcome(evidence, outcome);
    await applyPageCrossings(
      env,
      alertType,
      outcome,
      errors,
      pagedThisTick,
      deliveredPages,
      episodeReads,
      ioLimiter
    );
  };

  const pageTasks: Promise<void>[] = [];
  for (const window of pageWindows) {
    pageTasks.push(
      (async () => {
        try {
          await collectErrorRateWindow(
            window,
            configByModel,
            env,
            ctx,
            errors,
            outcome => applyEvidence('error_rate', errorRatePages, outcome),
            ioLimiter
          );
        } catch (err) {
          errors.push(
            new Error(`error_rate window (${window.longWindowMinutes}m)`, { cause: err })
          );
        }
      })()
    );

    pageTasks.push(
      (async () => {
        try {
          await collectTtfbWindow(
            window,
            ttfbConfigByModel,
            env,
            ctx,
            errors,
            outcome => applyEvidence('ttfb', ttfbPages, outcome),
            ioLimiter
          );
        } catch (err) {
          errors.push(new Error(`ttfb window (${window.longWindowMinutes}m)`, { cause: err }));
        }
      })()
    );
  }
  await Promise.all(pageTasks);

  const errorRatePageBreaches = pageBreachKeys(errorRatePages);
  const ttfbPageBreaches = pageBreachKeys(ttfbPages);

  // Infrastructure page evaluators run before ticket queries, so a stalled
  // lower tier cannot delay a capacity, backlog or dead-letter page. Each runs
  // once per cron tick; the cron run's ctx keeps a bundle revalidation alive.
  // Queue IDs are resolved once per tick on their own I/O slot, before any
  // dependent task waits for a slot to query metrics, KV, or Slack.
  const queueInventory = withIoSlot(ioLimiter, () => listQueueIds(env, fetch, ctx)).then(
    queueIds => ({ ok: true as const, queueIds }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const infrastructureErrors = await Promise.all([
    (async () => {
      try {
        await withIoSlot(ioLimiter, () =>
          evaluateContainerAllocations(env, e => queryContainerAllocations(e, fetch, ctx))
        );
      } catch (err) {
        return new Error('container_allocations evaluation', { cause: err });
      }
    })(),
    (async () => {
      try {
        const inventory = await queueInventory;
        if (!inventory.ok) throw inventory.error;
        const queueId = selectQueueId(inventory.queueIds, MONITORED_QUEUE_NAME);
        // One page per open backlog episode: a larger backlog needs the same read
        // of backlog age, consumer concurrency and DeleteMessage outcomes, so a
        // magnitude change does not page again. A failed post leaves the episode
        // state unwritten and the next tick retries it.
        await withIoSlot(ioLimiter, () =>
          evaluateQueueBacklogAlert(env, async e => ({
            ...(await queryQueueBacklog(e, fetch, queueId, ctx)),
            queueName: MONITORED_QUEUE_NAME,
            runbookUrl: MONITORED_QUEUE_RUNBOOK,
            pageOnlyMetadata: true,
          }))
        );
      } catch (err) {
        return new Error('queue_backlog evaluation', { cause: err });
      }
    })(),
    (async () => {
      try {
        const inventory = await queueInventory;
        if (!inventory.ok) throw inventory.error;
        const queueId = selectQueueId(inventory.queueIds, USAGE_QUEUE_NAME);
        await withIoSlot(ioLimiter, () =>
          evaluateQueueBacklogAlert(env, e => queryUsageQueueBacklog(e, ctx, queueId))
        );
      } catch (err) {
        return new Error('usage_queue_backlog evaluation', { cause: err });
      }
    })(),
    ...DEAD_LETTER_QUEUE_NAMES.map(queueName =>
      (async () => {
        try {
          const inventory = await queueInventory;
          if (!inventory.ok) throw inventory.error;
          const queueId = selectQueueId(inventory.queueIds, queueName);
          await withIoSlot(ioLimiter, () =>
            evaluateDeadLetterQueueAlert(env, queueName, (e, name) =>
              queryDeadLetterQueue(e, fetch, name, ctx, queueId)
            )
          );
        } catch (err) {
          return new Error(`dead_letter_queue evaluation (${queueName})`, { cause: err });
        }
      })()
    ),
  ]);
  for (const err of infrastructureErrors) {
    if (err) errors.push(err);
  }

  const ticketTasks: Promise<void>[] = [];
  for (const window of ticketWindows) {
    ticketTasks.push(
      (async () => {
        try {
          await collectErrorRateWindow(
            window,
            configByModel,
            env,
            ctx,
            errors,
            collected =>
              fireWindowAlerts(
                collected,
                'error_rate',
                env,
                errorRatePageBreaches,
                deliveredPages,
                errors,
                ioLimiter
              ),
            ioLimiter
          );
        } catch (err) {
          errors.push(
            new Error(`error_rate window (${window.longWindowMinutes}m)`, { cause: err })
          );
        }
      })()
    );

    ticketTasks.push(
      (async () => {
        try {
          // Each threshold group's ticket is delivered in its own callback, so a
          // stalled short query in another group cannot hold it.
          await collectTtfbWindow(
            window,
            ttfbConfigByModel,
            env,
            ctx,
            errors,
            collected =>
              fireWindowAlerts(
                collected,
                'ttfb',
                env,
                ttfbPageBreaches,
                deliveredPages,
                errors,
                ioLimiter
              ),
            ioLimiter
          );
        } catch (err) {
          errors.push(new Error(`ttfb window (${window.longWindowMinutes}m)`, { cause: err }));
        }
      })()
    );
  }
  await Promise.all(ticketTasks);

  // Healthy KV recovery runs after every page evaluator, so a slow or stalled
  // scan cannot hold an infrastructure page. It stays before the aggregate
  // error so its own failures are still reported.
  await Promise.all([
    applyPageRecovery(env, 'error_rate', errorRatePages, errors, episodeReads, ioLimiter),
    applyPageRecovery(env, 'ttfb', ttfbPages, errors, episodeReads, ioLimiter),
  ]);

  if (errors.length > 0) {
    const sanitized = errors.map(e => {
      const label = e instanceof Error ? e.message : 'evaluation error';
      const underlying = e instanceof Error && e.cause !== undefined ? e.cause : e;
      return new Error(`${label}: ${safeErrorClass(underlying)}`);
    });
    const details = sanitized.map(e => `  - ${e.message}`).join('\n');
    throw new AggregateError(
      sanitized,
      `Alert evaluation failed with ${errors.length} error(s):\n${details}`
    );
  }
}
