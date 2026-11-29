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
 */

import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { BURN_RATE_WINDOWS, type BurnRateWindow } from './slo-config';
import {
  queryErrorRates,
  queryTtfbExceedRates,
  type ErrorRateRow,
  type TtfbExceedRow,
} from './query';
import { shouldSuppress, recordAlertFired } from './dedup';
import {
  readAlertEpisodeState,
  transitionAlertEpisode,
  writeAlertEpisodeState,
} from './alert-episode';
import { sendAlertNotification, type SloAlertPayload } from './notify';
import { listAlertingConfigs, type AlertingConfig } from './config-store';
import { listTtfbAlertingConfigs, type TtfbAlertingConfig } from './ttfb-config-store';
import { evaluateContainerAllocations, queryContainerAllocations } from './container-allocations';
import { evaluateQueueBacklogAlert } from './queue-backlog-evaluate';
import { queryQueueBacklog } from './queue-backlog-query';
import { queryUsageQueueBacklog } from './usage-queue-backlog-query';
import { evaluateDeadLetterQueueAlert } from './dead-letter-queue-evaluate';
import { queryDeadLetterQueue } from './dead-letter-queue-query';
import { ENKRYPT_DEAD_LETTER_QUEUE_NAME } from './dead-letter-queue';

/**
 * Compute the burn rate from an observed bad-event fraction and the SLO.
 * burn_rate = (bad_fraction) / (1 - SLO)
 */
export function computeBurnRate(badFraction: number, slo: number): number {
  const errorBudget = 1 - slo;
  if (errorBudget <= 0) return Infinity;
  return badFraction / errorBudget;
}

export type DimensionKey = `${string}:${string}:${string}`; // provider:model:clientName

export function dimensionKey(provider: string, model: string, clientName: string): DimensionKey {
  return `${provider}:${model}:${clientName}`;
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
 * Group TTFB configs by their threshold value so we can batch AE queries.
 * Returns a map of thresholdMs -> set of model IDs.
 */
export function groupByThreshold(configs: TtfbConfigByModel): Map<number, Set<string>> {
  const groups = new Map<number, Set<string>>();
  for (const [model, config] of configs) {
    const existing = groups.get(config.ttfbThresholdMs);
    if (existing) {
      existing.add(model);
    } else {
      groups.set(config.ttfbThresholdMs, new Set([model]));
    }
  }
  return groups;
}

/** One dimension observed in one burn-rate window. `alert` is null when it was healthy. */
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

async function collectErrorRateWindow(
  window: BurnRateWindow,
  configByModel: ConfigByModel,
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<WindowOutcome> {
  const outcome: WindowOutcome = new Map();
  if (configByModel.size === 0) return outcome;

  const longRows = await queryErrorRates(window.longWindowMinutes, 1, env, ctx);
  if (longRows.length === 0) return outcome;

  // Dimensions with too few requests cannot prove either state, so they are
  // left out instead of closing an open episode.
  const tripped: Array<{ row: ErrorRateRow; config: AlertingConfig }> = [];
  for (const row of longRows) {
    const config = configByModel.get(row.model);
    if (!config || !config.enabled) continue;
    if (row.weighted_total < config.minRequestsPerWindow) continue;

    const errorRate = row.weighted_errors / row.weighted_total;
    const burnRate = computeBurnRate(errorRate, config.errorRateSlo);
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

  if (tripped.length === 0) return outcome;

  const shortRows = await queryErrorRates(window.shortWindowMinutes, 1, env, ctx);
  const shortMap = rowsToMap(shortRows);

  for (const { row: longRow, config } of tripped) {
    const key = dimensionKey(longRow.provider, longRow.model, longRow.client_name);
    const shortRow = shortMap.get(key);
    if (!shortRow) continue;
    if (shortRow.weighted_total < config.minRequestsPerWindow) continue;

    const shortErrorRate = shortRow.weighted_errors / shortRow.weighted_total;
    const shortBurnRate = computeBurnRate(shortErrorRate, config.errorRateSlo);
    if (shortBurnRate < window.burnRate) continue;

    const longErrorRate = longRow.weighted_errors / longRow.weighted_total;
    const actualBurnRate = computeBurnRate(longErrorRate, config.errorRateSlo);

    outcome.set(key, {
      provider: longRow.provider,
      model: longRow.model,
      clientName: longRow.client_name,
      alert: {
        severity: window.severity,
        alertType: 'error_rate',
        provider: longRow.provider,
        model: longRow.model,
        clientName: longRow.client_name,
        burnRate: actualBurnRate,
        burnRateThreshold: window.burnRate,
        windowMinutes: window.longWindowMinutes,
        currentRate: longErrorRate,
        totalRequests: longRow.weighted_total,
        slo: config.errorRateSlo,
      },
    });
  }

  return outcome;
}

async function collectTtfbWindow(
  window: BurnRateWindow,
  configByModel: TtfbConfigByModel,
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<WindowOutcome> {
  const outcome: WindowOutcome = new Map();
  if (configByModel.size === 0) return outcome;

  const thresholdGroups = groupByThreshold(configByModel);

  for (const [thresholdMs, modelSet] of thresholdGroups) {
    const longRows = await queryTtfbExceedRates(window.longWindowMinutes, 1, thresholdMs, env, ctx);
    if (longRows.length === 0) continue;

    const tripped: Array<{ row: TtfbExceedRow; config: TtfbAlertingConfig }> = [];
    for (const row of longRows) {
      if (!modelSet.has(row.model)) continue;
      const config = configByModel.get(row.model);
      if (!config) continue;
      if (row.weighted_total < config.minRequestsPerWindow) continue;

      const slowFraction = row.weighted_slow / row.weighted_total;
      const burnRate = computeBurnRate(slowFraction, config.ttfbSlo);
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

    if (tripped.length === 0) continue;

    const shortRows = await queryTtfbExceedRates(
      window.shortWindowMinutes,
      1,
      thresholdMs,
      env,
      ctx
    );
    const shortMap = rowsToMap(shortRows);

    for (const { row: longRow, config } of tripped) {
      const key = dimensionKey(longRow.provider, longRow.model, longRow.client_name);
      const shortRow = shortMap.get(key);
      if (!shortRow) continue;
      if (shortRow.weighted_total < config.minRequestsPerWindow) continue;

      const shortSlowFraction = shortRow.weighted_slow / shortRow.weighted_total;
      const shortBurnRate = computeBurnRate(shortSlowFraction, config.ttfbSlo);
      if (shortBurnRate < window.burnRate) continue;

      const longSlowFraction = longRow.weighted_slow / longRow.weighted_total;
      const actualBurnRate = computeBurnRate(longSlowFraction, config.ttfbSlo);

      outcome.set(key, {
        provider: longRow.provider,
        model: longRow.model,
        clientName: longRow.client_name,
        alert: {
          severity: window.severity,
          alertType: 'ttfb',
          provider: longRow.provider,
          model: longRow.model,
          clientName: longRow.client_name,
          burnRate: actualBurnRate,
          burnRateThreshold: window.burnRate,
          windowMinutes: window.longWindowMinutes,
          totalRequests: longRow.weighted_total,
          slo: config.ttfbSlo,
          currentTtfbFraction: longSlowFraction,
          ttfbThresholdMs: config.ttfbThresholdMs,
        },
      });
    }
  }

  return outcome;
}

/**
 * Post one page per episode and persist the transition.
 *
 * A failed post throws before any state is written, so the next tick retries.
 * A failed state write after a successful post can post twice; KV propagation
 * has the same race. Both are bounded duplicates, not an exactly-once path.
 * Each dimension is isolated so one delivery failure does not skip the rest.
 */
async function applyPageEpisodes(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  evidence: PageEvidence,
  errors: unknown[]
): Promise<void> {
  for (const sample of evidence.samples.values()) {
    const observedClear = sample.alert === null;
    if (observedClear && sample.observedWindows < evidence.pageWindowCount) continue;

    try {
      const scope = `page:${alertType}`;
      const transition = transitionAlertEpisode(
        await readAlertEpisodeState(
          env.O11Y_ALERT_STATE,
          scope,
          sample.provider,
          sample.model,
          sample.clientName
        ),
        observedClear ? 'below' : 'above'
      );

      if (transition.page && sample.alert !== null) {
        await sendAlertNotification(sample.alert, env);
        // Keep the cooldown marker so a ticket for the same dimension stays
        // suppressed for the page cooldown, exactly as before episodes.
        await recordAlertFired(
          env.O11Y_ALERT_STATE,
          sample.alert.severity,
          alertType,
          sample.provider,
          sample.model,
          sample.clientName
        );
      }

      if (transition.stateChanged) {
        await writeAlertEpisodeState(
          env.O11Y_ALERT_STATE,
          scope,
          sample.provider,
          sample.model,
          sample.clientName,
          transition.state
        );
      }
    } catch (err) {
      errors.push(
        new Error(
          `${alertType} page episode (${sample.provider}/${sample.model}/${sample.clientName})`,
          { cause: err }
        )
      );
    }
  }
}

/** Ticket windows keep the cooldown marker; they never open an episode. */
async function fireWindowAlerts(
  outcome: WindowOutcome,
  alertType: 'error_rate' | 'ttfb',
  env: Env
): Promise<void> {
  for (const sample of outcome.values()) {
    const alert = sample.alert;
    if (alert === null) continue;

    const suppressed = await shouldSuppress(
      env.O11Y_ALERT_STATE,
      alert.severity,
      alertType,
      sample.provider,
      sample.model,
      sample.clientName
    );
    if (suppressed) continue;

    await sendAlertNotification(alert, env);
    await recordAlertFired(
      env.O11Y_ALERT_STATE,
      alert.severity,
      alertType,
      sample.provider,
      sample.model,
      sample.clientName
    );
  }
}

/**
 * Top-level alert evaluation, called once per cron tick (every minute).
 *
 * Page windows are collected first, and their episodes are applied before the
 * ticket windows run. That preserves the ordering that lets a new page
 * suppress a ticket for the same dimension during the cooldown.
 */
export async function evaluateAlerts(env: Env, ctx?: SecretsExecutionContext): Promise<void> {
  const errors: unknown[] = [];
  let configByModel: ConfigByModel = new Map();
  let ttfbConfigByModel: TtfbConfigByModel = new Map();

  try {
    const configs = await listAlertingConfigs(env);
    const enabledConfigs = configs.filter(config => config.enabled);
    configByModel = new Map(enabledConfigs.map(config => [config.model, config]));
  } catch (err) {
    errors.push(new Error('error_rate config loading', { cause: err }));
  }

  try {
    const ttfbConfigs = await listTtfbAlertingConfigs(env);
    const enabledTtfbConfigs = ttfbConfigs.filter(config => config.enabled);
    ttfbConfigByModel = new Map(enabledTtfbConfigs.map(config => [config.model, config]));
  } catch (err) {
    errors.push(new Error('ttfb config loading', { cause: err }));
  }

  const pageWindows = BURN_RATE_WINDOWS.filter(window => window.severity === 'page');
  const ticketWindows = BURN_RATE_WINDOWS.filter(window => window.severity !== 'page');

  const errorRatePages = createPageEvidence(pageWindows.length);
  const ttfbPages = createPageEvidence(pageWindows.length);

  for (const window of pageWindows) {
    try {
      mergePageOutcome(
        errorRatePages,
        await collectErrorRateWindow(window, configByModel, env, ctx)
      );
    } catch (err) {
      errors.push(new Error(`error_rate window (${window.longWindowMinutes}m)`, { cause: err }));
    }

    try {
      mergePageOutcome(ttfbPages, await collectTtfbWindow(window, ttfbConfigByModel, env, ctx));
    } catch (err) {
      errors.push(new Error(`ttfb window (${window.longWindowMinutes}m)`, { cause: err }));
    }
  }

  try {
    await applyPageEpisodes(env, 'error_rate', errorRatePages, errors);
  } catch (err) {
    errors.push(new Error('error_rate page episodes', { cause: err }));
  }

  try {
    await applyPageEpisodes(env, 'ttfb', ttfbPages, errors);
  } catch (err) {
    errors.push(new Error('ttfb page episodes', { cause: err }));
  }

  for (const window of ticketWindows) {
    try {
      await fireWindowAlerts(
        await collectErrorRateWindow(window, configByModel, env, ctx),
        'error_rate',
        env
      );
    } catch (err) {
      errors.push(new Error(`error_rate window (${window.longWindowMinutes}m)`, { cause: err }));
    }

    try {
      await fireWindowAlerts(
        await collectTtfbWindow(window, ttfbConfigByModel, env, ctx),
        'ttfb',
        env
      );
    } catch (err) {
      errors.push(new Error(`ttfb window (${window.longWindowMinutes}m)`, { cause: err }));
    }
  }

  // Infrastructure evaluations run once per cron tick, independent of burn-rate windows. Each
  // query gets the cron run's ctx, which keeps a bundle revalidation it starts alive.
  try {
    await evaluateContainerAllocations(env, e => queryContainerAllocations(e, fetch, ctx));
  } catch (err) {
    errors.push(new Error('container_allocations evaluation', { cause: err }));
  }

  try {
    // One page per open backlog episode: a larger backlog needs the same read
    // of backlog age, consumer concurrency and DeleteMessage outcomes, so a
    // magnitude change does not page again. A failed post leaves the episode
    // state unwritten and the next tick retries it.
    await evaluateQueueBacklogAlert(env, e => queryQueueBacklog(e, fetch, undefined, ctx));
  } catch (err) {
    errors.push(new Error('queue_backlog evaluation', { cause: err }));
  }

  try {
    await evaluateQueueBacklogAlert(env, e => queryUsageQueueBacklog(e, ctx));
  } catch (err) {
    errors.push(new Error('usage_queue_backlog evaluation', { cause: err }));
  }

  try {
    await evaluateDeadLetterQueueAlert(env, undefined, (e, queueName) =>
      queryDeadLetterQueue(e, fetch, queueName, ctx)
    );
  } catch (err) {
    errors.push(new Error('dead_letter_queue evaluation', { cause: err }));
  }

  try {
    await evaluateDeadLetterQueueAlert(env, ENKRYPT_DEAD_LETTER_QUEUE_NAME, (e, queueName) =>
      queryDeadLetterQueue(e, fetch, queueName, ctx)
    );
  } catch (err) {
    errors.push(new Error('enkrypt_dead_letter_queue evaluation', { cause: err }));
  }

  if (errors.length > 0) {
    const details = errors
      .map(e => {
        const msg = e instanceof Error ? e.message : String(e);
        const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : '';
        return `  - ${msg}${cause}`;
      })
      .join('\n');
    throw new AggregateError(
      errors,
      `Alert evaluation failed with ${errors.length} error(s):\n${details}`
    );
  }
}
