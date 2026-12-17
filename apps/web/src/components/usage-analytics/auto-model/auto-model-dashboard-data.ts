import type { inferRouterOutputs } from '@trpc/server';
import { classifierTaxonomy } from '@kilocode/auto-routing-contracts/classifier';
import type { RootRouter } from '@/routers/root-router';
import type { RequestLogRow } from '@/components/organizations/request-logs/RequestLogDetailsSheet';
import { AUTO_SELECTION_MODELS } from '@/routers/auto-routing-analytics-schemas';
import { humanize } from '../format';

type AutoRoutingOutputs = inferRouterOutputs<RootRouter>['autoRoutingAnalytics'];
export type AutoRoutingSummary = AutoRoutingOutputs['getSummary'];
export type AutoRoutingDailySavings = AutoRoutingOutputs['getDailySavings'];
export type AutoRoutingBreakdown = AutoRoutingOutputs['getBreakdown'];
export type AutoRoutingTable = AutoRoutingOutputs['getTable'];

export type AutoModelPeriod = '7d' | '30d' | '90d';
export type AutoModelStrategy = 'all' | 'efficient' | 'frontier';
export type AutoUsageGroup = 'agents' | 'tasks' | 'models';

export type AutoModelCrossFilter =
  | { readonly type: 'agent'; readonly value: string; readonly label: string }
  | { readonly type: 'task'; readonly value: string; readonly label: string }
  | {
      readonly type: 'subtask';
      readonly value: string;
      readonly label: string;
      readonly parentTask: string;
      readonly parentTaskLabel: string;
    }
  | { readonly type: 'model'; readonly value: string; readonly label: string };

export const AUTO_MODEL_PERIOD_LABELS: Record<AutoModelPeriod, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
};

export const AUTO_MODEL_STRATEGY_LABELS: Record<AutoModelStrategy, string> = {
  all: 'All strategies',
  efficient: 'Auto Efficient',
  frontier: 'Auto Frontier',
};

/** Palette from usage-analytics/colors.ts (excluding amber/orange/red to avoid warning collision). */
export const TASK_COLORS: Readonly<Record<string, string>> = {
  implementation: '#3b82f6',
  debugging: '#ec4899',
  investigation: '#14b8a6',
  planning_design: '#8b5cf6',
  refactoring: '#10b981',
  agentic_execution: '#6366f1',
  unknown: '#52525b',
};

const AGENT_COLORS: Readonly<Record<string, string>> = {
  ask: '#14b8a6',
  code: '#3b82f6',
  debug: '#ec4899',
  plan: '#8b5cf6',
  architect: '#8b5cf6',
  orchestrator: '#6366f1',
};

const MODEL_FALLBACK_PALETTE = [
  '#3b82f6',
  '#ec4899',
  '#10b981',
  '#8b5cf6',
  '#14b8a6',
  '#6366f1',
  '#84cc16',
] as const;

export const SUBTASK_SHADE_ALPHAS = ['ff', 'b3', '73', '4d'] as const;

const MICRODOLLARS_PER_USD = 1_000_000;
const HOUR_MS = 60 * 60 * 1000;

const TASK_LABEL_MAP = new Map<string, string>();
const SUBTASK_LABEL_MAP = new Map<string, { readonly label: string; readonly taskId: string }>();

for (const task of classifierTaxonomy.taskTypes) {
  TASK_LABEL_MAP.set(task.id, task.label);
  for (const sub of task.subtypes) {
    SUBTASK_LABEL_MAP.set(sub.id, { label: sub.label, taskId: task.id });
  }
}

export function taskLabel(taskId: string | null | undefined): string {
  if (!taskId || taskId === 'unknown') return 'Unclassified';
  return TASK_LABEL_MAP.get(taskId) ?? humanize(taskId);
}

export function subtaskLabel(subtaskId: string | null | undefined): string {
  if (!subtaskId || subtaskId === 'unknown') return 'Unclassified';
  return SUBTASK_LABEL_MAP.get(subtaskId)?.label ?? humanize(subtaskId);
}

export function parentTaskIdForSubtask(subtaskId: string): string | null {
  return SUBTASK_LABEL_MAP.get(subtaskId)?.taskId ?? null;
}

export function colorForTask(taskId: string | null | undefined): string {
  if (!taskId) return TASK_COLORS.unknown;
  return TASK_COLORS[taskId] ?? '#6b7280';
}

export function colorForAgent(agentId: string, index: number): string {
  const key = agentId.trim().toLowerCase();
  return AGENT_COLORS[key] ?? MODEL_FALLBACK_PALETTE[index % MODEL_FALLBACK_PALETTE.length];
}

export function colorForModel(index: number): string {
  return MODEL_FALLBACK_PALETTE[index % MODEL_FALLBACK_PALETTE.length];
}

export function strategyFilterModels(strategy: AutoModelStrategy): string[] {
  if (strategy === 'efficient') return ['kilo-auto/efficient'];
  if (strategy === 'frontier') return ['kilo-auto/frontier'];
  return [...AUTO_SELECTION_MODELS];
}

/**
 * Rolling UTC-hour-aligned range matching `periodToDateRange` in usage-analytics/hooks.ts,
 * capped at 90 days so every query stays inside `getDailySavings`'s 93-day window.
 */
export function autoModelPeriodDateRange(
  period: AutoModelPeriod,
  now: Date = new Date()
): { readonly startDate: string; readonly endDate: string } {
  const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
  const end = new Date(Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS);
  const start = new Date(end.getTime() - HOUR_MS);
  start.setUTCDate(start.getUTCDate() - days);
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

export function matchesStrategyRouter(
  router: 'efficient' | 'frontier',
  strategy: AutoModelStrategy
): boolean {
  return strategy === 'all' || router === strategy;
}

export interface ComparisonOption {
  readonly id: string;
  readonly kind: 'benchmark' | 'manual_mix' | 'model';
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly isMono: boolean;
  /** Used for `manual_mix` and `model` comparisons (billed microdollars per request). */
  readonly costPerRequestMicrodollars?: number;
}

export interface ManualModelStat {
  readonly model: string;
  readonly requestCount: number;
  readonly costMicrodollars: number;
}

export function buildComparisonOptions(input: {
  readonly summary: AutoRoutingSummary | undefined;
  readonly dailySavings: AutoRoutingDailySavings | undefined;
  readonly strategy: AutoModelStrategy;
  readonly manualModels: readonly ManualModelStat[];
}): ComparisonOption[] {
  const { summary, dailySavings, strategy, manualModels } = input;
  const options: ComparisonOption[] = [];

  const activeBaselines = (dailySavings?.baselines ?? []).filter(baseline =>
    matchesStrategyRouter(baseline.router, strategy)
  );
  const visibleBaselineModels = [
    ...new Set(activeBaselines.map(b => b.model).filter((m): m is string => Boolean(m))),
  ];
  const benchmarkLabel =
    visibleBaselineModels.length === 1 ? visibleBaselineModels[0] : 'published benchmark baseline';

  options.push({
    id: 'benchmark',
    kind: 'benchmark',
    label: benchmarkLabel,
    shortLabel: visibleBaselineModels.length === 1 ? benchmarkLabel : 'benchmark baseline',
    description: 'Kilo-wide 30-day benchmark baseline per subtask',
    isMono: visibleBaselineModels.length === 1,
  });

  const manual = summary?.usageSelection.manual;
  if (manual && manual.requestCount > 0 && manual.costPerRequest > 0) {
    options.push({
      id: 'manual_mix',
      kind: 'manual_mix',
      label: 'your manual mix',
      shortLabel: 'manual mix',
      description: 'What developers paid per request when not using Auto Model',
      isMono: false,
      costPerRequestMicrodollars: manual.costPerRequest,
    });
  }

  const topManualModels = manualModels
    .filter(
      item =>
        item.model &&
        item.model !== 'unknown' &&
        !item.model.startsWith('kilo-auto/') &&
        item.requestCount > 0 &&
        item.costMicrodollars > 0
    )
    .sort((a, b) => b.costMicrodollars - a.costMicrodollars)
    .slice(0, 3);

  for (const item of topManualModels) {
    options.push({
      id: `model:${item.model}`,
      kind: 'model',
      label: item.model,
      shortLabel: item.model,
      description: `${item.requestCount.toLocaleString()} manual requests in this period`,
      isMono: true,
      costPerRequestMicrodollars: item.costMicrodollars / item.requestCount,
    });
  }

  return options;
}

export interface CumulativeDayPoint {
  readonly day: string;
  readonly partial: boolean;
  readonly covered: boolean;
  readonly dailyAutoUsd: number;
  readonly dailyBaselineUsd: number | null;
  readonly cumAutoUsd: number;
  readonly cumBaselineUsd: number | null;
}

export interface CumulativeCostSeries {
  readonly points: readonly CumulativeDayPoint[];
  readonly totalAutoBilledUsd: number;
  readonly totalBaselineUsd: number | null;
  readonly totalSavingsUsd: number | null;
  readonly savingsPct: number | null;
  readonly hasCoveredDays: boolean;
  readonly hasEstimate: boolean;
}

export function buildCumulativeCostSeries(input: {
  readonly dailySavings: AutoRoutingDailySavings | undefined;
  readonly strategy: AutoModelStrategy;
  readonly comparison: ComparisonOption;
}): CumulativeCostSeries {
  const { dailySavings, strategy, comparison } = input;
  if (!dailySavings || dailySavings.days.length === 0) {
    return {
      points: [],
      totalAutoBilledUsd: 0,
      totalBaselineUsd: null,
      totalSavingsUsd: null,
      savingsPct: null,
      hasCoveredDays: false,
      hasEstimate: false,
    };
  }

  const cellsByDay = new Map<
    string,
    {
      answers: number;
      billedMicrodollars: number;
      baselineMicrodollars: number;
      hasBaseline: boolean;
    }
  >();

  for (const cell of dailySavings.cells) {
    if (!matchesStrategyRouter(cell.router, strategy)) continue;
    if (cell.answerCount === null || cell.billedCostMicrodollars === null) continue;
    const entry = cellsByDay.get(cell.day) ?? {
      answers: 0,
      billedMicrodollars: 0,
      baselineMicrodollars: 0,
      hasBaseline: false,
    };
    entry.answers += cell.answerCount;
    entry.billedMicrodollars += cell.billedCostMicrodollars;
    if (cell.baselineCostMicrodollars !== null) {
      entry.baselineMicrodollars += cell.baselineCostMicrodollars;
      entry.hasBaseline = true;
    }
    cellsByDay.set(cell.day, entry);
  }

  const points: CumulativeDayPoint[] = [];
  let cumAutoMicrodollars = 0;
  let cumBaselineMicrodollars = 0;
  let anyBaseline = false;
  let anyCovered = false;

  for (const dayMeta of dailySavings.days) {
    const covered = dayMeta.coveredHours > 0;
    if (covered) anyCovered = true;
    const agg = cellsByDay.get(dayMeta.day);
    const dailyAutoMicrodollars = agg?.billedMicrodollars ?? 0;
    cumAutoMicrodollars += dailyAutoMicrodollars;

    let dailyBaselineMicrodollars: number | null = null;
    if (covered && agg && agg.answers > 0) {
      if (comparison.kind === 'benchmark') {
        if (agg.hasBaseline) {
          dailyBaselineMicrodollars = agg.baselineMicrodollars;
        }
      } else if (comparison.costPerRequestMicrodollars !== undefined) {
        dailyBaselineMicrodollars = agg.answers * comparison.costPerRequestMicrodollars;
      }
    }

    if (dailyBaselineMicrodollars !== null) {
      anyBaseline = true;
      cumBaselineMicrodollars += dailyBaselineMicrodollars;
    }

    points.push({
      day: dayMeta.day,
      partial: dayMeta.partial,
      covered,
      dailyAutoUsd: dailyAutoMicrodollars / MICRODOLLARS_PER_USD,
      dailyBaselineUsd:
        dailyBaselineMicrodollars === null
          ? null
          : dailyBaselineMicrodollars / MICRODOLLARS_PER_USD,
      cumAutoUsd: cumAutoMicrodollars / MICRODOLLARS_PER_USD,
      cumBaselineUsd: anyBaseline ? cumBaselineMicrodollars / MICRODOLLARS_PER_USD : null,
    });
  }

  const totalAutoBilledUsd = cumAutoMicrodollars / MICRODOLLARS_PER_USD;
  const totalBaselineUsd = anyBaseline ? cumBaselineMicrodollars / MICRODOLLARS_PER_USD : null;
  const totalSavingsUsd = totalBaselineUsd !== null ? totalBaselineUsd - totalAutoBilledUsd : null;
  const savingsPct =
    totalBaselineUsd !== null && totalBaselineUsd > 0 && totalSavingsUsd !== null
      ? Math.round((totalSavingsUsd / totalBaselineUsd) * 100)
      : null;

  return {
    points,
    totalAutoBilledUsd,
    totalBaselineUsd,
    totalSavingsUsd,
    savingsPct,
    hasCoveredDays: anyCovered,
    hasEstimate: anyBaseline,
  };
}

export interface BenchmarkQualitySummary {
  readonly minAccuracyPct: number | null;
  readonly weightedBaselineAccuracyPct: number | null;
  readonly costShareOfBaselinePct: number | null;
}

export function computeBenchmarkQualitySummary(input: {
  readonly dailySavings: AutoRoutingDailySavings | undefined;
  readonly strategy: AutoModelStrategy;
}): BenchmarkQualitySummary {
  const { dailySavings, strategy } = input;
  if (!dailySavings) {
    return {
      minAccuracyPct: null,
      weightedBaselineAccuracyPct: null,
      costShareOfBaselinePct: null,
    };
  }

  const baselines = dailySavings.baselines.filter(b => matchesStrategyRouter(b.router, strategy));
  if (baselines.length === 0) {
    return {
      minAccuracyPct: null,
      weightedBaselineAccuracyPct: null,
      costShareOfBaselinePct: null,
    };
  }

  const minAccuracyPct = Math.round(Math.min(...baselines.map(b => b.minAccuracy)) * 100);
  const accuracyByRouterSubtask = new Map<string, number>();
  for (const b of baselines) {
    for (const sub of b.subtasks) {
      accuracyByRouterSubtask.set(`${b.router}:${sub.subtask}`, sub.accuracy);
    }
  }

  let weightedAccSum = 0;
  let answerWeight = 0;
  let billedSum = 0;
  let baselineSum = 0;
  for (const cell of dailySavings.cells) {
    if (!matchesStrategyRouter(cell.router, strategy)) continue;
    if (!cell.answerCount || cell.answerCount <= 0) continue;
    const acc = accuracyByRouterSubtask.get(`${cell.router}:${cell.subtask}`);
    if (acc !== undefined) {
      weightedAccSum += acc * cell.answerCount;
      answerWeight += cell.answerCount;
    }
    if (cell.billedCostMicrodollars !== null && cell.baselineCostMicrodollars !== null) {
      billedSum += cell.billedCostMicrodollars;
      baselineSum += cell.baselineCostMicrodollars;
    }
  }

  return {
    minAccuracyPct,
    weightedBaselineAccuracyPct:
      answerWeight > 0 ? Math.round((weightedAccSum / answerWeight) * 100) : null,
    costShareOfBaselinePct: baselineSum > 0 ? Math.round((billedSum / baselineSum) * 100) : null,
  };
}

export interface SubtaskPerformanceRow {
  readonly taskId: string;
  readonly subtaskId: string;
  readonly label: string;
  readonly topModel: string;
  readonly requestCount: number;
  readonly avgCostUsd: number;
  readonly accuracyPct: number | null;
  readonly baselineAvgCostUsd: number | null;
}

export interface TaskPerformanceRow {
  readonly taskId: string;
  readonly label: string;
  readonly color: string;
  readonly topModel: string;
  readonly requestCount: number;
  readonly avgCostUsd: number;
  readonly accuracyPct: number | null;
  readonly minAccuracyPct: number | null;
  readonly baselineAvgCostUsd: number | null;
  readonly subtasks: readonly SubtaskPerformanceRow[];
}

export function buildTaskModelRows(input: {
  readonly table: AutoRoutingTable | undefined;
  readonly dailySavings: AutoRoutingDailySavings | undefined;
  readonly strategy: AutoModelStrategy;
}): readonly TaskPerformanceRow[] {
  const { table, dailySavings, strategy } = input;
  if (!table || table.rows.length === 0) return [];

  const baselines = (dailySavings?.baselines ?? []).filter(b =>
    matchesStrategyRouter(b.router, strategy)
  );
  const minAccuracyPct =
    baselines.length > 0 ? Math.round(Math.min(...baselines.map(b => b.minAccuracy)) * 100) : null;

  // Map `taskType/subtaskType` -> accuracy & baseline cost per answer
  const benchmarkByRoute = new Map<
    string,
    { accuracySum: number; costSum: number; count: number }
  >();
  for (const b of baselines) {
    for (const sub of b.subtasks) {
      const prev = benchmarkByRoute.get(sub.subtask) ?? { accuracySum: 0, costSum: 0, count: 0 };
      prev.accuracySum += sub.accuracy;
      prev.costSum += sub.costPerAnswerMicrodollars;
      prev.count += 1;
      benchmarkByRoute.set(sub.subtask, prev);
    }
  }

  // Group table rows by task -> subtask -> model
  type ModelAgg = { requests: number; costMicrodollars: number };
  type SubtaskAgg = {
    requests: number;
    costMicrodollars: number;
    models: Map<string, ModelAgg>;
  };
  type TaskAgg = {
    requests: number;
    costMicrodollars: number;
    models: Map<string, ModelAgg>;
    subtasks: Map<string, SubtaskAgg>;
  };

  const tasksMap = new Map<string, TaskAgg>();
  for (const row of table.rows) {
    const taskId = row.dimensions.taskType || 'unknown';
    if (taskId === 'unknown') continue;
    const subtaskId = row.dimensions.subtaskType || 'unknown';
    const modelId = row.dimensions.model || 'unknown';

    const taskAgg = tasksMap.get(taskId) ?? {
      requests: 0,
      costMicrodollars: 0,
      models: new Map(),
      subtasks: new Map(),
    };
    taskAgg.requests += row.requestCount;
    taskAgg.costMicrodollars += row.costMicrodollars;

    const tm = taskAgg.models.get(modelId) ?? { requests: 0, costMicrodollars: 0 };
    tm.requests += row.requestCount;
    tm.costMicrodollars += row.costMicrodollars;
    taskAgg.models.set(modelId, tm);

    if (subtaskId !== 'unknown') {
      const subAgg = taskAgg.subtasks.get(subtaskId) ?? {
        requests: 0,
        costMicrodollars: 0,
        models: new Map(),
      };
      subAgg.requests += row.requestCount;
      subAgg.costMicrodollars += row.costMicrodollars;
      const sm = subAgg.models.get(modelId) ?? { requests: 0, costMicrodollars: 0 };
      sm.requests += row.requestCount;
      sm.costMicrodollars += row.costMicrodollars;
      subAgg.models.set(modelId, sm);
      taskAgg.subtasks.set(subtaskId, subAgg);
    }

    tasksMap.set(taskId, taskAgg);
  }

  const pickTopModel = (models: Map<string, ModelAgg>): string => {
    let best = 'unknown';
    let bestCount = -1;
    for (const [modelId, agg] of models) {
      if (agg.requests > bestCount) {
        best = modelId;
        bestCount = agg.requests;
      }
    }
    return best;
  };

  return [...tasksMap.entries()]
    .map(([taskId, agg]): TaskPerformanceRow => {
      const subtasks: SubtaskPerformanceRow[] = [...agg.subtasks.entries()]
        .map(([subtaskId, subAgg]): SubtaskPerformanceRow => {
          const routeKey = `${taskId}/${subtaskId}`;
          const bench = benchmarkByRoute.get(routeKey);
          return {
            taskId,
            subtaskId,
            label: subtaskLabel(subtaskId),
            topModel: pickTopModel(subAgg.models),
            requestCount: subAgg.requests,
            avgCostUsd:
              subAgg.requests > 0
                ? subAgg.costMicrodollars / subAgg.requests / MICRODOLLARS_PER_USD
                : 0,
            accuracyPct: bench ? Math.round((bench.accuracySum / bench.count) * 100) : null,
            baselineAvgCostUsd: bench ? bench.costSum / bench.count / MICRODOLLARS_PER_USD : null,
          };
        })
        .sort((a, b) => b.requestCount - a.requestCount);

      // Weighted accuracy & baseline cost across subtasks of this task.
      let accNum = 0;
      let accDen = 0;
      let baseCostNum = 0;
      let baseCostDen = 0;
      for (const sub of subtasks) {
        if (sub.accuracyPct !== null) {
          accNum += sub.accuracyPct * sub.requestCount;
          accDen += sub.requestCount;
        }
        if (sub.baselineAvgCostUsd !== null) {
          baseCostNum += sub.baselineAvgCostUsd * sub.requestCount;
          baseCostDen += sub.requestCount;
        }
      }

      return {
        taskId,
        label: taskLabel(taskId),
        color: colorForTask(taskId),
        topModel: pickTopModel(agg.models),
        requestCount: agg.requests,
        avgCostUsd:
          agg.requests > 0 ? agg.costMicrodollars / agg.requests / MICRODOLLARS_PER_USD : 0,
        accuracyPct: accDen > 0 ? Math.round(accNum / accDen) : null,
        minAccuracyPct,
        baselineAvgCostUsd: baseCostDen > 0 ? baseCostNum / baseCostDen : null,
        subtasks,
      };
    })
    .sort((a, b) => b.requestCount - a.requestCount);
}

export interface SimpleUsageBarRow {
  readonly key: string;
  readonly label: string;
  readonly percentage: number;
  readonly requestCount: number;
  readonly color: string;
  readonly dimmed?: boolean;
}

export interface StackedTaskUsageRow {
  readonly taskId: string;
  readonly label: string;
  readonly color: string;
  readonly shareOfTotalPct: number;
  readonly requestCount: number;
  readonly isUnknown: boolean;
  readonly subtasks: readonly {
    readonly subtaskId: string;
    readonly label: string;
    readonly shareOfTaskPct: number;
    readonly shareOfTotalPct: number;
    readonly colorWithAlpha: string;
  }[];
}

export function buildStackedTaskUsage(
  table: AutoRoutingTable | undefined
): readonly StackedTaskUsageRow[] {
  if (!table || table.rows.length === 0) return [];

  const totalsByTask = new Map<string, { requests: number; subtasks: Map<string, number> }>();
  let grandTotal = 0;

  for (const row of table.rows) {
    const taskId = row.dimensions.taskType || 'unknown';
    const subtaskId = row.dimensions.subtaskType || 'unknown';
    grandTotal += row.requestCount;

    const entry = totalsByTask.get(taskId) ?? { requests: 0, subtasks: new Map() };
    entry.requests += row.requestCount;
    if (taskId !== 'unknown' && subtaskId !== 'unknown') {
      entry.subtasks.set(subtaskId, (entry.subtasks.get(subtaskId) ?? 0) + row.requestCount);
    }
    totalsByTask.set(taskId, entry);
  }

  if (grandTotal <= 0) return [];

  return [...totalsByTask.entries()]
    .sort(([aKey, aVal], [bKey, bVal]) => {
      if (aKey === 'unknown') return 1;
      if (bKey === 'unknown') return -1;
      return bVal.requests - aVal.requests;
    })
    .map(([taskId, agg]): StackedTaskUsageRow => {
      const color = colorForTask(taskId);
      const isUnknown = taskId === 'unknown';
      const shareOfTotalPct = Math.round((agg.requests / grandTotal) * 100);
      const subtasks = isUnknown
        ? []
        : [...agg.subtasks.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([subtaskId, subCount], index) => ({
              subtaskId,
              label: subtaskLabel(subtaskId),
              shareOfTaskPct: agg.requests > 0 ? Math.round((subCount / agg.requests) * 100) : 0,
              shareOfTotalPct: (subCount / grandTotal) * 100,
              colorWithAlpha: `${color}${SUBTASK_SHADE_ALPHAS[index % SUBTASK_SHADE_ALPHAS.length]}`,
            }));

      return {
        taskId,
        label: taskLabel(taskId),
        color,
        shareOfTotalPct,
        requestCount: agg.requests,
        isUnknown,
        subtasks,
      };
    });
}

export function buildSimpleUsageBars(
  breakdown: AutoRoutingBreakdown | undefined,
  kind: 'agents' | 'models'
): readonly SimpleUsageBarRow[] {
  if (!breakdown || breakdown.breakdown.length === 0) return [];
  return breakdown.breakdown.map((row, index) => {
    const isUnknown = row.key === 'unknown' || !row.key;
    const label =
      kind === 'agents'
        ? isUnknown
          ? 'Other'
          : humanize(row.key)
        : isUnknown
          ? 'Unknown'
          : row.key;
    return {
      key: row.key,
      label,
      percentage: Math.round(row.percentage),
      requestCount: row.value,
      color: isUnknown
        ? '#52525b'
        : kind === 'agents'
          ? colorForAgent(row.key, index)
          : colorForModel(index),
      dimmed: isUnknown,
    };
  });
}

export function filterAutoModelRequests(
  rows: readonly RequestLogRow[],
  filter: AutoModelCrossFilter | null
): readonly RequestLogRow[] {
  if (!filter) return rows;
  return rows.filter(row => {
    switch (filter.type) {
      case 'agent': {
        const agent = (row.mode || row.feature || '').toLowerCase();
        if (filter.value === 'unknown') return !agent;
        return agent === filter.value.toLowerCase();
      }
      case 'task':
        if (filter.value === 'unknown') return row.task_type === null;
        return row.task_type === filter.value;
      case 'subtask':
        return row.subtask_type === filter.value;
      case 'model': {
        const served = row.served_model || row.model || '';
        return served === filter.value;
      }
    }
  });
}
