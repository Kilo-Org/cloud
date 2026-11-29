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
 * counts. `alert: null` means the configured multiwindow predicate was
 * observed false for a valid sample, not that data was missing; an absent
 * sample or an invalid one leaves an open episode alone. Confirmed pages are
 * applied as each window finishes, so an independent failure later in the tick
 * cannot discard them.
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

/**
 * A sample can page or clear only when Analytics Engine returned finite,
 * non-negative weighted counts with enough volume to evaluate the predicate.
 * Anything else is unobserved: it must not be read as a healthy sample.
 */
function isUsableSample(total: number, bad: number, minRequests: number): boolean {
  return (
    Number.isFinite(total) &&
    Number.isFinite(bad) &&
    total >= minRequests &&
    total > 0 &&
    bad >= 0 &&
    bad <= total
  );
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
  ctx: SecretsExecutionContext | undefined,
  errors: unknown[]
): Promise<WindowOutcome> {
  const outcome: WindowOutcome = new Map();
  if (configByModel.size === 0) return outcome;

  const longRows = await queryErrorRates(window.longWindowMinutes, 1, env, ctx);
  if (longRows.length === 0) return outcome;

  // Dimensions with too few requests or unusable counts cannot prove either
  // state, so they are left out instead of closing an open episode.
  const tripped: Array<{ row: ErrorRateRow; config: AlertingConfig }> = [];
  for (const row of longRows) {
    const config = configByModel.get(row.model);
    if (!config || !config.enabled) continue;
    if (!isUsableSample(row.weighted_total, row.weighted_errors, config.minRequestsPerWindow)) {
      continue;
    }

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

  let shortMap: Map<DimensionKey, ErrorRateRow>;
  try {
    shortMap = rowsToMap(await queryErrorRates(window.shortWindowMinutes, 1, env, ctx));
  } catch (err) {
    // Keep the clears already proven by the long window; the tripped
    // dimensions stay unobserved this tick instead of becoming a breach.
    errors.push(
      new Error(`error_rate short window (${window.longWindowMinutes}m)`, { cause: err })
    );
    return outcome;
  }

  for (const { row: longRow, config } of tripped) {
    const key = dimensionKey(longRow.provider, longRow.model, longRow.client_name);
    const shortRow = shortMap.get(key);
    if (
      !shortRow ||
      !isUsableSample(
        shortRow.weighted_total,
        shortRow.weighted_errors,
        config.minRequestsPerWindow
      )
    ) {
      continue;
    }

    const shortErrorRate = shortRow.weighted_errors / shortRow.weighted_total;
    const shortBurnRate = computeBurnRate(shortErrorRate, config.errorRateSlo);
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
  ctx: SecretsExecutionContext | undefined,
  errors: unknown[]
): Promise<WindowOutcome> {
  const outcome: WindowOutcome = new Map();
  if (configByModel.size === 0) return outcome;

  for (const [thresholdMs, modelSet] of groupByThreshold(configByModel)) {
    let longRows: TtfbExceedRow[];
    try {
      longRows = await queryTtfbExceedRates(window.longWindowMinutes, 1, thresholdMs, env, ctx);
    } catch (err) {
      // One threshold group failing must not discard another group's outcome.
      errors.push(
        new Error(`ttfb long window (${window.longWindowMinutes}m, ${thresholdMs}ms)`, {
          cause: err,
        })
      );
      continue;
    }
    if (longRows.length === 0) continue;

    const tripped: Array<{ row: TtfbExceedRow; config: TtfbAlertingConfig }> = [];
    for (const row of longRows) {
      if (!modelSet.has(row.model)) continue;
      const config = configByModel.get(row.model);
      if (!config) continue;
      if (!isUsableSample(row.weighted_total, row.weighted_slow, config.minRequestsPerWindow)) {
        continue;
      }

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

    let shortMap: Map<DimensionKey, TtfbExceedRow>;
    try {
      shortMap = rowsToMap(
        await queryTtfbExceedRates(window.shortWindowMinutes, 1, thresholdMs, env, ctx)
      );
    } catch (err) {
      // Keep this group's clears; its tripped dimensions stay unobserved.
      errors.push(
        new Error(`ttfb short window (${window.longWindowMinutes}m, ${thresholdMs}ms)`, {
          cause: err,
        })
      );
      continue;
    }

    for (const { row: longRow, config } of tripped) {
      const key = dimensionKey(longRow.provider, longRow.model, longRow.client_name);
      const shortRow = shortMap.get(key);
      if (
        !shortRow ||
        !isUsableSample(
          shortRow.weighted_total,
          shortRow.weighted_slow,
          config.minRequestsPerWindow
        )
      ) {
        continue;
      }

      const shortSlowFraction = shortRow.weighted_slow / shortRow.weighted_total;
      const shortBurnRate = computeBurnRate(shortSlowFraction, config.ttfbSlo);
      if (shortBurnRate < window.burnRate) {
        outcome.set(key, {
          provider: longRow.provider,
          model: longRow.model,
          clientName: longRow.client_name,
          alert: null,
        });
        continue;
      }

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
 * Post one page per episode for the dimensions a finished window observed
 * breaching, and persist the transition.
 *
 * A page is never posted twice inside one tick, so a second page window or a
 * retried read cannot duplicate it. When a page cooldown marker from before
 * episodes already exists for a currently breaching dimension, the episode is
 * seeded instead of re-posting. The episode state is written before the
 * cooldown marker: a marker failure then cannot re-page the same breach.
 *
 * A failed post throws before any state is written, so the next tick retries.
 * A failed state write after a successful post can post twice; KV propagation
 * has the same race. Both are bounded duplicates, not an exactly-once path.
 */
async function applyPageCrossings(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  evidence: PageEvidence,
  errors: unknown[],
  pagedThisTick: Set<string>
): Promise<void> {
  for (const [key, sample] of evidence.samples) {
    // Error rate and TTFB share dimension keys, so the in-tick guard is scoped
    // by alert type as well.
    const guard = `${alertType}:${key}`;
    if (sample.alert === null || pagedThisTick.has(guard)) continue;

    try {
      const scope = `page:${alertType}`;
      const current = await readAlertEpisodeState(
        env.O11Y_ALERT_STATE,
        scope,
        sample.provider,
        sample.model,
        sample.clientName
      );
      const transition = transitionAlertEpisode(current.state, 'above');

      if (!transition.page) {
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
        continue;
      }

      pagedThisTick.add(guard);
      // A marker may stand in for the page only when no episode state exists,
      // i.e. before episodes shipped. An explicit closed record means the
      // episode ended, so this crossing pages even inside the marker TTL.
      const alreadyPaged =
        current.absent &&
        (await shouldSuppress(
          env.O11Y_ALERT_STATE,
          'page',
          alertType,
          sample.provider,
          sample.model,
          sample.clientName
        ));
      if (!alreadyPaged) {
        await sendAlertNotification(sample.alert, env);
      }
      await writeAlertEpisodeState(
        env.O11Y_ALERT_STATE,
        scope,
        sample.provider,
        sample.model,
        sample.clientName,
        transition.state
      );
      if (!alreadyPaged) {
        // Keep the cooldown marker so a ticket for the same dimension stays
        // suppressed for the page cooldown, exactly as before episodes.
        await recordAlertFired(
          env.O11Y_ALERT_STATE,
          'page',
          alertType,
          sample.provider,
          sample.model,
          sample.clientName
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

/**
 * Close episodes only for dimensions every page window observed clear. Runs
 * after all page windows, so healthy KV work can never delay a page.
 */
async function applyPageRecovery(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  evidence: PageEvidence,
  errors: unknown[]
): Promise<void> {
  for (const sample of evidence.samples.values()) {
    if (sample.alert !== null) continue;
    if (sample.observedWindows < evidence.pageWindowCount) continue;

    try {
      const scope = `page:${alertType}`;
      const current = await readAlertEpisodeState(
        env.O11Y_ALERT_STATE,
        scope,
        sample.provider,
        sample.model,
        sample.clientName
      );
      const transition = transitionAlertEpisode(current.state, 'below');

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
          `${alertType} page recovery (${sample.provider}/${sample.model}/${sample.clientName})`,
          { cause: err }
        )
      );
    }
  }
}

function pageBreachKeys(evidence: PageEvidence): Set<DimensionKey> {
  const keys = new Set<DimensionKey>();
  for (const [key, sample] of evidence.samples) {
    if (sample.alert !== null) keys.add(key);
  }
  return keys;
}

async function pageEpisodeIsActive(
  env: Env,
  alertType: 'error_rate' | 'ttfb',
  sample: WindowSample
): Promise<boolean> {
  const current = await readAlertEpisodeState(
    env.O11Y_ALERT_STATE,
    `page:${alertType}`,
    sample.provider,
    sample.model,
    sample.clientName
  );
  return current.state.active;
}

/**
 * Ticket windows keep the cooldown marker; they never open an episode. A page
 * breach observed in this tick, or an open page episode, outranks a ticket even
 * after its cooldown marker expires.
 */
async function fireWindowAlerts(
  outcome: WindowOutcome,
  alertType: 'error_rate' | 'ttfb',
  env: Env,
  pageBreaches: Set<DimensionKey>,
  errors: unknown[]
): Promise<void> {
  for (const [key, sample] of outcome) {
    const alert = sample.alert;
    if (alert === null) continue;

    try {
      if (pageBreaches.has(key)) continue;
      if (await pageEpisodeIsActive(env, alertType, sample)) continue;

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
    } catch (err) {
      errors.push(
        new Error(
          `${alertType} ${alert.severity} alert (${sample.provider}/${sample.model}/${sample.clientName})`,
          { cause: err }
        )
      );
    }
  }
}

/**
 * Top-level alert evaluation, called once per cron tick (every minute).
 *
 * Page windows are collected first, and each window's crossings are applied
 * before the next window or any healthy read, so a later failure cannot drop a
 * confirmed page. Ticket windows run after the page phases and suppress a
 * ticket while that dimension is breaching at page level or has an open page
 * episode.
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
  const pagedThisTick = new Set<string>();

  // A page confirmed by one window is applied before the next window's reads,
  // so an unrelated query failure later in the tick cannot discard it.
  for (const window of pageWindows) {
    try {
      mergePageOutcome(
        errorRatePages,
        await collectErrorRateWindow(window, configByModel, env, ctx, errors)
      );
    } catch (err) {
      errors.push(new Error(`error_rate window (${window.longWindowMinutes}m)`, { cause: err }));
    }
    await applyPageCrossings(env, 'error_rate', errorRatePages, errors, pagedThisTick);

    try {
      mergePageOutcome(
        ttfbPages,
        await collectTtfbWindow(window, ttfbConfigByModel, env, ctx, errors)
      );
    } catch (err) {
      errors.push(new Error(`ttfb window (${window.longWindowMinutes}m)`, { cause: err }));
    }
    await applyPageCrossings(env, 'ttfb', ttfbPages, errors, pagedThisTick);
  }

  // Healthy KV work runs last and only for dimensions every window observed
  // clear, so it can neither delay nor discard a page.
  await applyPageRecovery(env, 'error_rate', errorRatePages, errors);
  await applyPageRecovery(env, 'ttfb', ttfbPages, errors);

  const errorRatePageBreaches = pageBreachKeys(errorRatePages);
  const ttfbPageBreaches = pageBreachKeys(ttfbPages);

  for (const window of ticketWindows) {
    try {
      await fireWindowAlerts(
        await collectErrorRateWindow(window, configByModel, env, ctx, errors),
        'error_rate',
        env,
        errorRatePageBreaches,
        errors
      );
    } catch (err) {
      errors.push(new Error(`error_rate window (${window.longWindowMinutes}m)`, { cause: err }));
    }

    try {
      await fireWindowAlerts(
        await collectTtfbWindow(window, ttfbConfigByModel, env, ctx, errors),
        'ttfb',
        env,
        ttfbPageBreaches,
        errors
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
