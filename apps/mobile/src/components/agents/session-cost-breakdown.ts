import { KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';
import { getSessionUsageSummary, type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { CURRENCY_ZERO_THRESHOLD } from '@/lib/format';

type SessionCostBreakdownTotals = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cacheRatePct: number | null;
};

export type SessionCostBreakdownModel = {
  providerID: string;
  modelID: string;
  steps: number;
  costUsd: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
};

export type SessionCostBreakdown = {
  totals: SessionCostBreakdownTotals;
  models: SessionCostBreakdownModel[];
  attributedCostUsd: number;
  subagentCostUsd: number;
};

// One micro-dollar — below the sheet's 4-decimal display precision.
const COST_RECONCILIATION_EPSILON_USD = 1e-6;

/**
 * Aggregate a session's cost + token usage by model, with a subagent
 * residual so the per-model rows reconcile to the session total.
 *
 * Sums step-finish parts (preferred) plus a single info-level fallback per
 * assistant message that had no step-finish parts. The model key for each
 * step is the routed model stamped by the CLI on the part, falling back to
 * the message's own providerID/modelID.
 *
 * The session's `totalCostUsd` is the source of truth: we never recompute it.
 * The subagent residual is the delta between the session total and the sum
 * of per-step costs (subagent cost is folded into the parent message but
 * never appears on a step-finish part). Token totals are this-session-only.
 */
export function getSessionCostBreakdown(
  messages: StoredMessage[],
  totalCostUsd: number
): SessionCostBreakdown {
  const summary = getSessionUsageSummary(messages);
  const models: SessionCostBreakdownModel[] = summary.models.map(model => ({
    providerID: model.providerID,
    modelID: model.modelID,
    steps: model.steps,
    costUsd: model.costUsd,
    tokens: {
      ...model.tokens,
      total:
        model.tokens.input +
        model.tokens.output +
        model.tokens.reasoning +
        model.tokens.cacheRead +
        model.tokens.cacheWrite,
    },
  }));

  const totalsInput = summary.tokens.input;
  const totalsOutput = summary.tokens.output;
  const totalsReasoning = summary.tokens.reasoning;
  const totalsCacheRead = summary.tokens.cacheRead;
  const totalsCacheWrite = summary.tokens.cacheWrite;

  const cacheDenominator = totalsInput + totalsCacheRead + totalsCacheWrite;
  const cacheRatePct = cacheDenominator > 0 ? (totalsCacheRead / cacheDenominator) * 100 : null;

  const totals: SessionCostBreakdownTotals = {
    input: totalsInput,
    output: totalsOutput,
    reasoning: totalsReasoning,
    cacheRead: totalsCacheRead,
    cacheWrite: totalsCacheWrite,
    total: totalsInput + totalsOutput + totalsReasoning + totalsCacheRead + totalsCacheWrite,
    cacheRatePct,
  };

  const attributedCostUsd = models.reduce((sum, m) => sum + m.costUsd, 0);
  // `totalCostUsd` is authoritative and >= `attributedCostUsd` by the cost-propagation
  // model. A residual within +/-epsilon is floating-point noise, so no "Subagents" row
  // is emitted. A genuinely negative residual (should not occur) is treated as zero
  // rather than surfaced as a negative cost. This makes the clamp a deliberate,
  // documented reconciliation step, not a silent guard.
  const costResidualUsd = totalCostUsd - attributedCostUsd;
  const subagentCostUsd = costResidualUsd > COST_RECONCILIATION_EPSILON_USD ? costResidualUsd : 0;

  return { totals, models, attributedCostUsd, subagentCostUsd };
}

/**
 * Models-section display filter (R8): hide the session's selected auto model
 * so the list only shows concrete routed models. Render-only — never applied
 * when computing totals or the subagent residual.
 *
 * Hidden iff provider is `kilo` and modelID starts with `kilo-auto/`.
 * Routed rows (`providerID: 'kilo'`, concrete `modelID` e.g. `anthropic/...`)
 * always pass. Info-fallback steps that resolve only to an auto id are hidden
 * by the same rule.
 */
export function isHiddenAutoModelRow(model: { providerID: string; modelID: string }): boolean {
  return model.providerID === 'kilo' && model.modelID.startsWith(KILO_AUTO_MODEL_NAMESPACE_PREFIX);
}

/** Models rows that should render in the context-sheet Models section. */
export function getVisibleSessionCostModels(
  models: SessionCostBreakdownModel[]
): SessionCostBreakdownModel[] {
  return models.filter(model => !isHiddenAutoModelRow(model));
}

/**
 * Persisted-vs-live cost residual for activity outside the loaded message
 * page (unpaginated history / ingest gaps). Distinct from the subagent
 * residual, which is computed on the live-message basis alone.
 *
 * Returns a row-ready amount: 0 when total is null/non-finite, when the
 * delta is within ±epsilon, when live already covers the page total, or when
 * the residual rounds to $0.0000 in the sheet's 4-decimal display. Sub-display
 * residuals are absorbed as display rounding; reconciliation fixtures must use
 * residuals above the display threshold.
 */
export function getOlderActivityCostUsd(
  totalCostMicrodollars: number | null,
  liveCostUsd: number
): number {
  if (totalCostMicrodollars === null || !Number.isFinite(totalCostMicrodollars)) {
    return 0;
  }
  const residualUsd = totalCostMicrodollars / 1e6 - liveCostUsd;
  if (residualUsd <= COST_RECONCILIATION_EPSILON_USD) {
    return 0;
  }
  return residualUsd < CURRENCY_ZERO_THRESHOLD ? 0 : residualUsd;
}

/**
 * Section title count and visibility source: filtered model rows + optional
 * Subagents / Older activity residuals. Never derived from the unfiltered list.
 */
export function getModelsSectionCount(
  models: SessionCostBreakdownModel[],
  subagentCostUsd: number,
  olderActivityCostUsd = 0
): number {
  return (
    getVisibleSessionCostModels(models).length +
    (subagentCostUsd > 0 ? 1 : 0) +
    (olderActivityCostUsd > 0 ? 1 : 0)
  );
}
