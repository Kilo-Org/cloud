import 'server-only';

import { eq, sql } from 'drizzle-orm';
import {
  spend_alert_deliveries,
  spend_alert_rule_state,
  spend_alert_rules,
  spend_alert_settings,
} from '@kilocode/db/schema';
import type { SpendAlertRuleKind } from '@kilocode/app-shared/organizations';
import {
  authorizedBillingContactsForScopes,
  parseSpendAlertScopeKey,
  type SpendAlertRecipients,
  type SpendAlertRuleView,
} from './settings';
import { readSpendTotals } from './spend';
import { logExceptInTest, sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { getPostgresErrorCode } from '@/lib/db-errors';
import type { db as defaultDb } from '@kilocode/web-shared/lib/drizzle';

// Limit each spend query and rotate the selection if enabled accounts outgrow one tick.
export const SCOPE_BATCH_SIZE = 100;
export const MAX_SCOPE_DECISIONS_PER_RUN = 5000;
// The route has 300s. Leave time for two bounded spend reads and persistence.
const BATCH_START_BUDGET_MS = 200_000;
const TICK_INTERVAL_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Hysteresis band. A firing condition clears only once its value falls below
 * this fraction of the threshold it crossed, so a value hovering on the line
 * cannot flap between fire and clear on consecutive sweeps.
 */
export const HYSTERESIS_RATIO = 0.95;

/**
 * Units of `multiplier_basis_points` per 1x the baseline. The spend view offers
 * 100 (1x) through 5000 (50x), so the stored unit is one hundredth of a
 * multiplier.
 */
const MULTIPLIER_UNITS_PER_X = 100;

type Db = typeof defaultDb;

/** One rule row plus its live state and identity, as the sweep reads it. */
export type SpendAlertRuleSnapshot = SpendAlertRuleView & { ruleId: string };

/**
 * Everything one decision needs for one scope: the settings, both rules with
 * their state, and the spend aggregates the conditions are compared against.
 * The store produces it; `evaluateSnapshot` decides over it without touching a
 * database, which is what makes the one-alert guarantee testable.
 */
export type SpendAlertScopeSnapshot = {
  scopeKey: string;
  enabled: boolean;
  rules: SpendAlertRuleSnapshot[];
  /** Rolling spend per configured threshold window, keyed by window hours. */
  windowMicrodollars: Record<number, number>;
  /** Spend in the partial hour bucket that contains `now`. */
  currentHourMicrodollars: number;
  /**
   * p95 of the complete hourly buckets in the trailing baseline window, exactly
   * as the spend view derives it. `null` below 24
   * buckets, which is what keeps the anomaly kind quiet on a new scope.
   */
  baselineHourlyMicrodollars: number | null;
};

/**
 * Read seam of the sweep. Production reads Postgres; tests inject a stub. The
 * batch form is what keeps a run's round trips bounded: one call reads one
 * chunk of scope keys in a fixed number of statements, whether the chunk holds
 * one scope or {@link SCOPE_BATCH_SIZE}.
 */
export interface SpendAlertSweepStore {
  /**
   * Reads the settings, rules and aggregates for a batch of scope keys. A key
   * with no settings row is absent from the map; the unconfigured owners stay
   * cheap to skip.
   */
  loadScopeSnapshots(scopeKeys: string[], now: Date): Promise<Map<string, SpendAlertScopeSnapshot>>;
}

/** A rule liveness change the sweep has to persist. */
export type SpendAlertTransition = {
  action: 'fire' | 'clear';
  ruleId: string;
  kind: SpendAlertRuleKind;
  /**
   * When the firing episode started. Retained through a clear so the delivery
   * dedupe key of a later crossing in the same hour differs from the episode
   * that just ended; see {@link deliveryDedupeKey}.
   */
  conditionStartedAt: string | null;
  lastValueMicrodollars: number | null;
};

export type SpendAlertChannel = 'email' | 'push';

/** One outbox row to enqueue, before recipients are resolved. */
export type SpendAlertDeliveryDraft = {
  /**
   * Unique per firing episode, channel and observed hour. The unique index on
   * `spend_alert_deliveries.dedupe_key` collapses a concurrent sweep of the
   * same episode onto one row.
   */
  dedupeKey: string;
  scopeKey: string;
  ruleId: string;
  kind: SpendAlertRuleKind;
  channel: SpendAlertChannel;
  firedAt: string;
  payload: {
    valueMicrodollars: number;
    thresholdMicrodollars: number;
    windowHours: number | null;
    multiplierBasisPoints: number | null;
    baselineHourlyMicrodollars: number | null;
  };
};

export type SpendAlertEvaluation = {
  scopeKey: string;
  transitions: SpendAlertTransition[];
  deliveries: SpendAlertDeliveryDraft[];
};

/**
 * The hour bucket a value or a delivery belongs to. Anchoring the dedupe key to
 * this (rather than the sweep's exact `now`) is what lets two concurrent sweeps
 * of the same hour compute the same key.
 */
function hourBucketStart(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

/**
 * Identity of one firing episode's alert on one channel:
 * `<scope>:<kind>:<channel>:<observed hour>:<previous episode>`.
 *
 * The observed hour keeps concurrent sweeps of one episode on the same key. The
 * previous episode's start (or `armed` for the first crossing) keeps a crossing
 * that clears and crosses again inside the same hour on a new key, because the
 * cleared state retains the episode watermark.
 */
function deliveryDedupeKey(
  scopeKey: string,
  kind: SpendAlertRuleKind,
  channel: SpendAlertChannel,
  now: Date,
  previousEpisodeStartedAt: string | null
): string {
  const episode =
    previousEpisodeStartedAt === null ? 'armed' : new Date(previousEpisodeStartedAt).toISOString();
  return `${scopeKey}:${kind}:${channel}:${hourBucketStart(now).toISOString()}:${episode}`;
}

/**
 * The value a rule's condition compares and the threshold it compares against,
 * or `null` when the rule cannot be evaluated (feature or rule disabled, or the
 * rule has no complete configuration yet).
 */
function ruleCondition(
  snapshot: SpendAlertScopeSnapshot,
  rule: SpendAlertRuleSnapshot
): { valueMicrodollars: number; thresholdMicrodollars: number } | null {
  if (!snapshot.enabled || !rule.enabled) return null;

  if (rule.kind === 'threshold') {
    if (rule.thresholdMicrodollars === null || rule.windowHours === null) return null;
    const windowSum = snapshot.windowMicrodollars[rule.windowHours];
    if (windowSum === undefined) return null;
    return { valueMicrodollars: windowSum, thresholdMicrodollars: rule.thresholdMicrodollars };
  }

  if (rule.multiplierBasisPoints === null || snapshot.baselineHourlyMicrodollars === null)
    return null;
  return {
    valueMicrodollars: snapshot.currentHourMicrodollars,
    thresholdMicrodollars: Math.round(
      (snapshot.baselineHourlyMicrodollars * rule.multiplierBasisPoints) / MULTIPLIER_UNITS_PER_X
    ),
  };
}

type RuleDecision = {
  transition: SpendAlertTransition;
  deliveries: SpendAlertDeliveryDraft[];
};

/**
 * One rule's decision. Rising crossing fires; while firing nothing fires again;
 * falling below the hysteresis band clears. A rule that cannot be evaluated
 * cannot fire, and one that was firing goes back to armed without an alert.
 */
function decideRule(
  snapshot: SpendAlertScopeSnapshot,
  rule: SpendAlertRuleSnapshot,
  now: Date
): RuleDecision | null {
  const condition = ruleCondition(snapshot, rule);

  if (condition === null) {
    return rule.firing ? { transition: clearTransition(rule, null), deliveries: [] } : null;
  }

  const { valueMicrodollars, thresholdMicrodollars } = condition;

  if (!rule.firing) {
    const crossed =
      rule.kind === 'threshold'
        ? valueMicrodollars >= thresholdMicrodollars
        : valueMicrodollars > thresholdMicrodollars;
    if (!crossed) return null;
    return fireDecision(snapshot, rule, now, valueMicrodollars, thresholdMicrodollars);
  }

  const belowBand =
    rule.kind === 'anomaly' && thresholdMicrodollars === 0
      ? valueMicrodollars <= 0
      : valueMicrodollars < thresholdMicrodollars * HYSTERESIS_RATIO;
  if (belowBand) {
    return { transition: clearTransition(rule, valueMicrodollars), deliveries: [] };
  }

  return null;
}

function clearTransition(
  rule: SpendAlertRuleSnapshot,
  valueMicrodollars: number | null
): SpendAlertTransition {
  return {
    action: 'clear',
    ruleId: rule.ruleId,
    kind: rule.kind,
    // Retained, not nulled: the next crossing's dedupe key needs the episode
    // that just ended to tell itself apart from a crossing in the same hour.
    conditionStartedAt: rule.conditionStartedAt,
    lastValueMicrodollars: valueMicrodollars ?? rule.lastValueMicrodollars,
  };
}

function fireDecision(
  snapshot: SpendAlertScopeSnapshot,
  rule: SpendAlertRuleSnapshot,
  now: Date,
  valueMicrodollars: number,
  thresholdMicrodollars: number
): RuleDecision {
  const firedAt = now.toISOString();
  const channels: SpendAlertChannel[] = [];
  if (rule.emailEnabled) channels.push('email');
  if (rule.pushEnabled) channels.push('push');

  return {
    transition: {
      action: 'fire',
      ruleId: rule.ruleId,
      kind: rule.kind,
      conditionStartedAt: firedAt,
      lastValueMicrodollars: valueMicrodollars,
    },
    // Push delivery still honors each recipient's own notification category;
    // the sender filters on it, the sweep just enqueues the channel.
    deliveries: channels.map(channel => ({
      dedupeKey: deliveryDedupeKey(
        snapshot.scopeKey,
        rule.kind,
        channel,
        now,
        rule.conditionStartedAt
      ),
      scopeKey: snapshot.scopeKey,
      ruleId: rule.ruleId,
      kind: rule.kind,
      channel,
      firedAt,
      payload: {
        valueMicrodollars,
        thresholdMicrodollars,
        windowHours: rule.kind === 'threshold' ? rule.windowHours : null,
        multiplierBasisPoints: rule.kind === 'anomaly' ? rule.multiplierBasisPoints : null,
        baselineHourlyMicrodollars: snapshot.baselineHourlyMicrodollars,
      },
    })),
  };
}

/**
 * Decides one scope from an already-read snapshot. Pure over the snapshot: it
 * writes nothing, and the returned transitions plus delivery rows are the whole
 * effect of a sweep, so the one-alert guarantee is testable without a database.
 */
export function evaluateSnapshot(
  snapshot: SpendAlertScopeSnapshot,
  now: Date
): SpendAlertEvaluation {
  const transitions: SpendAlertTransition[] = [];
  const deliveries: SpendAlertDeliveryDraft[] = [];

  for (const rule of snapshot.rules) {
    const decision = decideRule(snapshot, rule, now);
    if (decision === null) continue;
    transitions.push(decision.transition);
    deliveries.push(...decision.deliveries);
  }

  return { scopeKey: snapshot.scopeKey, transitions, deliveries };
}

/**
 * Decides one scope through the store's batch read: the single-scope form of
 * {@link evaluateSnapshot}, kept for callers that hold one scope.
 */
export async function evaluateScope(
  store: SpendAlertSweepStore,
  scopeKey: string,
  now: Date
): Promise<SpendAlertEvaluation> {
  const snapshots = await store.loadScopeSnapshots([scopeKey], now);
  const snapshot = snapshots.get(scopeKey);
  if (snapshot === undefined) return { scopeKey, transitions: [], deliveries: [] };
  return evaluateSnapshot(snapshot, now);
}

// ---------------------------------------------------------------------------
// Postgres reads
// ---------------------------------------------------------------------------

/**
 * One settings+rules+state read and at most one aggregate query per batch.
 * Only scopes with a monthly threshold need more than the baseline's 14 days.
 */
export function createSpendAlertSweepStore(database: Db): SpendAlertSweepStore {
  return {
    async loadScopeSnapshots(
      scopeKeys: string[],
      now: Date
    ): Promise<Map<string, SpendAlertScopeSnapshot>> {
      const snapshots = new Map<string, SpendAlertScopeSnapshot>();

      // A key that names neither scope has no settings to read.
      const keys = [...new Set(scopeKeys)].filter(key => parseSpendAlertScopeKey(key) !== null);
      if (keys.length === 0) return snapshots;

      // One read for the whole batch: the settings row, its rules and their live
      // state, over `scope_key = ANY($1)`.
      const ruleRows = await database
        .select({
          scopeKey: spend_alert_settings.scope_key,
          enabled: spend_alert_settings.enabled,
          ruleId: spend_alert_rules.id,
          kind: spend_alert_rules.kind,
          ruleEnabled: spend_alert_rules.enabled,
          thresholdMicrodollars: spend_alert_rules.threshold_microdollars,
          windowHours: spend_alert_rules.window_hours,
          multiplierBasisPoints: spend_alert_rules.multiplier_basis_points,
          emailEnabled: spend_alert_rules.email_enabled,
          pushEnabled: spend_alert_rules.push_enabled,
          firing: spend_alert_rule_state.firing,
          conditionStartedAt: spend_alert_rule_state.condition_started_at,
          lastValueMicrodollars: spend_alert_rule_state.last_value_microdollars,
        })
        .from(spend_alert_settings)
        .leftJoin(spend_alert_rules, eq(spend_alert_rules.settings_id, spend_alert_settings.id))
        .leftJoin(spend_alert_rule_state, eq(spend_alert_rule_state.rule_id, spend_alert_rules.id))
        .where(sql`${spend_alert_settings.scope_key} = ANY(${sql.param(keys)}::text[])`);

      const rulesByScope = new Map<string, SpendAlertRuleSnapshot[]>();
      const enabledByScope = new Map<string, boolean>();
      for (const row of ruleRows) {
        enabledByScope.set(row.scopeKey, row.enabled);
        if (!rulesByScope.has(row.scopeKey)) rulesByScope.set(row.scopeKey, []);

        // A settings row without rules (or a missing state row) still yields a
        // snapshot: `enabledByScope` always gets the scope, so a half-written
        // scope is decided with no rules rather than being mistaken for an
        // unconfigured owner and skipped.
        const ruleId: string | null = row.ruleId ?? null;
        const kind: SpendAlertRuleKind | null = row.kind ?? null;
        if (ruleId === null || kind === null) continue;

        rulesByScope.get(row.scopeKey)?.push({
          ruleId,
          kind,
          // The rule columns are NOT NULL; the fallbacks only satisfy the left
          // join's nullable type and cannot be reached once `ruleId` is set.
          enabled: row.ruleEnabled ?? true,
          thresholdMicrodollars: row.thresholdMicrodollars,
          windowHours: row.windowHours,
          multiplierBasisPoints: row.multiplierBasisPoints,
          emailEnabled: row.emailEnabled ?? true,
          pushEnabled: row.pushEnabled ?? false,
          firing: row.firing ?? false,
          conditionStartedAt: row.conditionStartedAt ?? null,
          lastValueMicrodollars: row.lastValueMicrodollars ?? null,
        });
      }

      if (enabledByScope.size === 0) return snapshots;

      // A disabled scope can still need to clear a latched rule. Its spend
      // cannot affect that decision, so only read the enabled payers.
      const standard: string[] = [];
      const monthly: string[] = [];
      const thresholdWindow = new Map<string, number>();
      for (const [key, enabled] of enabledByScope) {
        if (!enabled) continue;
        const threshold = rulesByScope
          .get(key)
          ?.find(
            rule => rule.kind === 'threshold' && rule.enabled && rule.thresholdMicrodollars !== null
          );
        if (threshold?.windowHours) thresholdWindow.set(key, threshold.windowHours);
        if (threshold?.windowHours === 720) monthly.push(key);
        else standard.push(key);
      }
      const totalsByScope: Awaited<ReturnType<typeof readSpendTotals>> =
        standard.length === 0 && monthly.length === 0
          ? new Map()
          : await database.transaction(async tx => {
              // During an outage the unbuilt range can cover the entire alert window.
              // Abort a slow read instead of deciding alerts from incomplete totals.
              await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
              return readSpendTotals(tx, [...standard, ...monthly], now, {
                monthlyScopeKeys: monthly,
              });
            });

      for (const [scopeKey, enabled] of enabledByScope) {
        const rules = rulesByScope.get(scopeKey) ?? [];
        const totals = totalsByScope.get(scopeKey);

        const windowMicrodollars: Record<number, number> = {};
        const hours = thresholdWindow.get(scopeKey);
        if (hours !== undefined) windowMicrodollars[hours] = totals?.windowMicrodollars[hours] ?? 0;

        snapshots.set(scopeKey, {
          scopeKey,
          enabled,
          rules,
          windowMicrodollars,
          currentHourMicrodollars: totals?.currentHourMicrodollars ?? 0,
          baselineHourlyMicrodollars: totals?.baselineHourlyMicrodollars ?? null,
        });
      }

      return snapshots;
    },
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export type SpendAlertSweepDeps = {
  /**
   * Read seam. The write path is the sweep's own SQL so a rule's state change
   * and its delivery rows commit in one transaction.
   */
  store: SpendAlertSweepStore;
};

export type SpendAlertSweepOptions = { now: Date };

export type SpendAlertSweepResult = {
  candidateScopes: number;
  fired: number;
  cleared: number;
  deliveriesEnqueued: number;
};

/** Ticks take consecutive slices of a stable ordering, wrapping at the end. */
function rotatedSlice(scopeKeys: string[], now: Date, take: number): string[] {
  if (scopeKeys.length === 0 || take <= 0) return [];
  const count = Math.min(take, scopeKeys.length);
  const tick = Math.floor(now.getTime() / TICK_INTERVAL_MS);
  // Rotate even when the whole set fits, so a slow run doesn't always skip the tail.
  const step = count < scopeKeys.length ? count : SCOPE_BATCH_SIZE;
  const offset = (tick * step) % scopeKeys.length;
  const tail = scopeKeys.length - offset;
  if (count <= tail) return scopeKeys.slice(offset, offset + count);
  return [...scopeKeys.slice(offset), ...scopeKeys.slice(0, count - tail)];
}

/**
 * Re-evaluate enabled accounts even without a recent request: a late repair
 * can change their totals. Include disabled accounts with firing rules so the
 * usual clear transition can re-arm them. UNION deduplicates both rules.
 */
export async function runSpendAlertSweep(
  database: Db,
  deps: SpendAlertSweepDeps,
  options: SpendAlertSweepOptions
): Promise<SpendAlertSweepResult> {
  const { now } = options;

  const startedAt = Date.now();
  const stats = {
    type: 'spend_alert_sweep',
    asOf: now.toISOString(),
    eligibleScopes: 0,
    cappedScopes: 0,
    budgetSkippedScopes: 0,
    batches: 0,
    failedBatches: 0,
    failedReadScopes: 0,
    lastReadErrorCode: null as string | null,
    candidateMs: 0,
    readMs: 0,
    slowestBatchReadMs: 0,
    persistMs: 0,
  };
  const result: SpendAlertSweepResult = {
    candidateScopes: 0,
    fired: 0,
    cleared: 0,
    deliveriesEnqueued: 0,
  };
  let stage = 'candidates';
  try {
    const { rows } = await database.execute<{ scope_key: string }>(sql`
      SELECT scope_key FROM spend_alert_settings WHERE enabled
      UNION
      SELECT s.scope_key FROM spend_alert_rule_state state
      JOIN spend_alert_rules r ON r.id = state.rule_id
      JOIN spend_alert_settings s ON s.id = r.settings_id
      WHERE state.firing
      ORDER BY scope_key
    `);
    const decided = rotatedSlice(
      rows.map(row => row.scope_key),
      now,
      MAX_SCOPE_DECISIONS_PER_RUN
    );
    stats.candidateMs = Date.now() - startedAt;
    stats.eligibleScopes = rows.length;
    stats.cappedScopes = rows.length - decided.length;
    for (let offset = 0; offset < decided.length; offset += SCOPE_BATCH_SIZE) {
      if (Date.now() - startedAt >= BATCH_START_BUDGET_MS) {
        stats.budgetSkippedScopes = decided.length - offset;
        break;
      }
      const batch = decided.slice(offset, offset + SCOPE_BATCH_SIZE);
      stats.batches++;
      const readStart = Date.now();
      let snapshots: Map<string, SpendAlertScopeSnapshot>;
      try {
        snapshots = await deps.store.loadScopeSnapshots(batch, now);
      } catch (error) {
        // Drizzle errors include bound parameters. Report counts, never payer IDs.
        stats.failedBatches++;
        stats.failedReadScopes += batch.length;
        stats.lastReadErrorCode = getPostgresErrorCode(error);
        continue;
      } finally {
        const elapsed = Date.now() - readStart;
        stats.readMs += elapsed;
        stats.slowestBatchReadMs = Math.max(stats.slowestBatchReadMs, elapsed);
      }

      const evaluations: SpendAlertEvaluation[] = [];
      for (const scopeKey of batch) {
        stage = 'decision';
        const snapshot = snapshots.get(scopeKey);
        result.candidateScopes++;
        if (snapshot === undefined) continue;

        const evaluation = evaluateSnapshot(snapshot, now);
        if (evaluation.transitions.length === 0 && evaluation.deliveries.length === 0) continue;
        evaluations.push(evaluation);
      }
      if (evaluations.length === 0) continue;

      stage = 'persist';
      const persistStart = Date.now();
      try {
        result.deliveriesEnqueued += await persistEvaluations(database, evaluations);
      } finally {
        stats.persistMs += Date.now() - persistStart;
      }
      for (const evaluation of evaluations) {
        for (const transition of evaluation.transitions) {
          if (transition.action === 'fire') result.fired += 1;
          else result.cleared += 1;
        }
      }
    }
  } catch (error) {
    const failure = {
      ...stats,
      ...result,
      outcome: 'failed',
      stage,
      postgresCode: getPostgresErrorCode(error),
      durationMs: Date.now() - startedAt,
    };
    logExceptInTest(JSON.stringify(failure));
    sentryLogger('cron', 'error')('Spend alert sweep failed', failure);
    throw new Error(`Spend alert sweep failed during ${stage}`);
  }

  const skipped = stats.failedReadScopes + stats.budgetSkippedScopes;
  const summary = {
    ...stats,
    ...result,
    outcome: skipped ? 'incomplete' : 'ok',
    durationMs: Date.now() - startedAt,
  };
  logExceptInTest(JSON.stringify(summary));
  if (skipped) {
    sentryLogger('cron', 'error')('Spend alert sweep incomplete', summary);
    throw new Error(
      `Spend alert sweep incomplete: ${stats.failedBatches} failed batches, ${skipped} scopes not evaluated`
    );
  }
  return result;
}

/**
 * Persists a batch's rule transitions and delivery drafts in one transaction,
 * so a rule can never end up firing with no outbox row. Recipients are
 * resolved once for every scope that has deliveries, and each table is written
 * with one multi-row insert. Rule rows are sorted by id for a stable lock
 * order, and the delivery insert is keyed on `dedupe_key` so concurrent sweeps
 * of the same episode collapse onto one row. Returns the number of delivery
 * rows actually enqueued.
 */
async function persistEvaluations(
  database: Db,
  evaluations: SpendAlertEvaluation[]
): Promise<number> {
  const scopeKeysWithDeliveries = [
    ...new Set(
      evaluations
        .filter(evaluation => evaluation.deliveries.length > 0)
        .map(evaluation => evaluation.scopeKey)
    ),
  ];
  const recipientsByScopeKey: Map<string, SpendAlertRecipients | null> =
    scopeKeysWithDeliveries.length === 0
      ? new Map()
      : await authorizedBillingContactsForScopes(database, scopeKeysWithDeliveries);

  const transitions = evaluations
    .flatMap(evaluation => evaluation.transitions)
    .sort((a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));

  const deliveryRows = evaluations.flatMap(evaluation => {
    if (evaluation.deliveries.length === 0) return [];
    const recipients = recipientsByScopeKey.get(evaluation.scopeKey);
    if (recipients === null || recipients === undefined) return [];
    return evaluation.deliveries.map(draft => ({
      dedupe_key: draft.dedupeKey,
      scope_key: draft.scopeKey,
      rule_id: draft.ruleId,
      kind: draft.kind,
      channel: draft.channel,
      fired_at: draft.firedAt,
      recipients,
      payload: draft.payload,
    }));
  });

  if (transitions.length === 0 && deliveryRows.length === 0) return 0;

  return database.transaction(async tx => {
    if (transitions.length > 0) {
      await tx
        .insert(spend_alert_rule_state)
        .values(
          transitions.map(transition => ({
            rule_id: transition.ruleId,
            firing: transition.action === 'fire',
            condition_started_at: transition.conditionStartedAt,
            last_value_microdollars: transition.lastValueMicrodollars,
          }))
        )
        .onConflictDoUpdate({
          target: spend_alert_rule_state.rule_id,
          set: {
            firing: sql`excluded.firing`,
            condition_started_at: sql`excluded.condition_started_at`,
            last_value_microdollars: sql`excluded.last_value_microdollars`,
            updated_at: sql`now()`,
          },
        });
    }

    if (deliveryRows.length === 0) return 0;

    const enqueued = await tx
      .insert(spend_alert_deliveries)
      .values(deliveryRows)
      .onConflictDoNothing({ target: spend_alert_deliveries.dedupe_key })
      .returning({ id: spend_alert_deliveries.id });

    return enqueued.length;
  });
}
