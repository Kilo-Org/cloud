import {
  rankCandidates,
  taxonomyRouteKey,
  DEFAULT_AUTO_ROUTING_MODE,
  isVirtualAutoModelId,
  type AutoRoutingDecision,
  type AutoRoutingMode,
  type BenchmarkPair,
  type ClassifierOutput,
  type RankedCandidate,
  type ReasoningEffort,
  type RoutingConstraints,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import type { ModelCapabilities, ModelCapabilitiesMap } from './model-capabilities';

// Modalities the worker actively enforces against `model_stats.input_modalities`.
// Required modalities outside this set are intentionally ignored: they pass
// the filter today even though we have no way to confirm candidate support.
// Vocabulary evidence: `image` is folded from `image` / `image_url` per the
// existing web-side `modelSupportsImages` helper, and `file` is a confirmed
// OpenRouter `architecture.input_modalities` value (documented enum:
// `text | image | file | audio | video`), mirrored verbatim into
// `model_stats.inputModalities` (`apps/web/src/lib/model-stats/sync-openrouter.ts:77,95,124`).
export const ENFORCED_MODALITIES: ReadonlyArray<string> = ['image', 'file'];

export type DecisionIncumbent = BenchmarkPair;

// A required+enforced modality the model does not (or might not) support fails
// closed: unknown capability data is treated as unsupported.
export function satisfiesRequiredModalities(
  caps: ModelCapabilities | undefined,
  constraints: RoutingConstraints
): boolean {
  const enforcedAndRequired = (constraints.requiredInputModalities ?? []).filter(m =>
    ENFORCED_MODALITIES.includes(m)
  );
  if (enforcedAndRequired.length === 0) return true;
  if (!caps) return false;
  return enforcedAndRequired.every(modality => caps.inputModalities.has(modality));
}

// True only when the model has a known context length provably smaller than the
// estimate. Unknown context length is NOT proof of unfitness (keeps its rank).
export function contextProvablyTooSmall(
  caps: ModelCapabilities | undefined,
  constraints: RoutingConstraints
): boolean {
  const estimate = constraints.promptTokensEstimate;
  return (
    typeof estimate === 'number' &&
    !!caps &&
    typeof caps.contextLength === 'number' &&
    caps.contextLength < estimate
  );
}

function candidateVariant(candidate: RankedCandidate): string | null {
  // Prefer canonical variant; legacy effort-only candidates use reasoningEffort
  // as the variant key for exact-pair identity during rolling deploy.
  if (candidate.variant !== undefined && candidate.variant !== null) {
    return candidate.variant;
  }
  if (candidate.reasoningEffort !== undefined && candidate.reasoningEffort !== null) {
    return candidate.reasoningEffort;
  }
  return null;
}

function pairOf(candidate: RankedCandidate): BenchmarkPair {
  return { model: candidate.model, variant: candidateVariant(candidate) };
}

// Keep only each mapped model's final variant. Unmapped models keep every
// variant; a mapping whose pair is absent from the eligible set keeps the
// model's candidates instead of dropping or resurrecting a filtered pair.
function selectFinalCandidates(
  candidates: ReadonlyArray<RankedCandidate>,
  table: RoutingTable,
  routeKey: string,
  complexity: ClassifierOutput['reasoningComplexity'],
  applyMapping: boolean
): ReadonlyArray<RankedCandidate> {
  if (!applyMapping) return candidates;
  return candidates.filter(candidate => {
    const variant = table.effortByComplexity?.[routeKey]?.[candidate.model]?.[complexity];
    if (variant === undefined) return true;
    const mappedPresent = candidates.some(
      c => c.model === candidate.model && candidateVariant(c) === variant
    );
    return !mappedPresent || candidateVariant(candidate) === variant;
  });
}

function findIncumbentCandidate(
  candidates: ReadonlyArray<RankedCandidate>,
  incumbent: DecisionIncumbent | null
): RankedCandidate | undefined {
  if (incumbent === null) return undefined;

  // Exact-pair match when the sticky record carries a variant.
  if (incumbent.variant !== null) {
    return candidates.find(
      c => c.model === incumbent.model && candidateVariant(c) === incumbent.variant
    );
  }

  // Legacy model-only sticky: match only when exactly one current candidate
  // has that model. Multiple variants of the same model → no incumbent.
  const modelMatches = candidates.filter(c => c.model === incumbent.model);
  if (modelMatches.length === 1) {
    return modelMatches[0];
  }
  return undefined;
}

function decisionFieldsFromCandidate(candidate: RankedCandidate): {
  variant?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  stale?: boolean;
} {
  // Only custom router tables flag stale measurements (ADR 0005).
  const stale = candidate.stale === undefined ? {} : { stale: candidate.stale };
  // New writers emit variant only. Legacy platform candidates keep
  // reasoningEffort. Never both (contract rejects both-set).
  if (candidate.variant !== undefined && candidate.variant !== null) {
    return { variant: candidate.variant, ...stale };
  }
  if (candidate.variant === null) {
    // Explicit null variant on a new-style candidate: emit variant null,
    // no reasoningEffort.
    return { variant: null, ...stale };
  }
  // Absent variant: legacy path.
  return { reasoningEffort: candidate.reasoningEffort ?? null, ...stale };
}

function pickFreshCandidate(
  candidates: ReadonlyArray<RankedCandidate>,
  mode: AutoRoutingMode
): RankedCandidate {
  if (mode === 'cheapest') {
    let cheapest: RankedCandidate | undefined;
    for (const candidate of candidates) {
      if (!candidate.meetsThreshold) continue;
      const cost = candidate.estimatedRequestCostUsd ?? candidate.avgCostUsd;
      const cheapestCost = cheapest?.estimatedRequestCostUsd ?? cheapest?.avgCostUsd;
      if (
        cheapest === undefined ||
        cheapestCost === undefined ||
        cost < cheapestCost ||
        (cost === cheapestCost && candidate.accuracy > cheapest.accuracy)
      ) {
        cheapest = candidate;
      }
    }
    return cheapest ?? pickFreshCandidate(candidates, 'best_accuracy');
  }
  if (mode === 'best_accuracy') {
    const [candidate] = candidates.toSorted(
      (a, b) => b.accuracy - a.accuracy || a.avgCostUsd - b.avgCostUsd
    );
    if (!candidate) {
      throw new Error('Expected at least one routing candidate');
    }
    return candidate;
  }
  const [candidate] = candidates;
  if (!candidate) {
    throw new Error('Expected at least one routing candidate');
  }
  return candidate;
}

// Apply the modality and context filters to the route candidates.
//
//   * `ENFORCED_MODALITIES` is the only vocabulary we check: required
//     modalities outside the set are ignored (no fail-closed for unknown
//     vocabulary) so a future gateway sending `audio` does not break routing
//     before the worker learns to honour it.
//   * Missing capability data is treated the same as "no modalities" and
//     fails the modality check; that matches the existing fail-closed web-
//     side behaviour for image support.
//   * Unknown context length is NOT proof of unfitness: a candidate whose
//     row is missing `context_length` keeps its rank inside the eligible
//     set. Only candidates with a known, provably-too-small context are
//     excluded.
//   * When every candidate's known context is provably too small, fall
//     back to the candidates sharing the maximum known context so a
//     large-but-still-too-small model is preferred over a slightly-smaller
//     one we know cannot fit either.
function applyCapabilityFilters(
  candidates: ReadonlyArray<RankedCandidate>,
  constraints: RoutingConstraints | undefined,
  capabilityMap: ModelCapabilitiesMap | undefined
): { filtered: ReadonlyArray<RankedCandidate>; reason: 'empty' | 'no_constraints' | 'ok' } {
  if (!constraints) {
    return { filtered: candidates, reason: 'no_constraints' };
  }

  const afterModality = candidates.filter(c =>
    satisfiesRequiredModalities(capabilityMap?.get(c.model), constraints)
  );
  if (afterModality.length === 0) {
    return { filtered: [], reason: 'empty' };
  }

  const eligible: RankedCandidate[] = [];
  const provablyTooSmall: RankedCandidate[] = [];
  for (const candidate of afterModality) {
    if (contextProvablyTooSmall(capabilityMap?.get(candidate.model), constraints)) {
      provablyTooSmall.push(candidate);
    } else {
      eligible.push(candidate);
    }
  }

  if (eligible.length > 0) {
    return { filtered: eligible, reason: 'ok' };
  }

  // Every candidate's known context is too small. Pick the candidates
  // sharing the maximum known context so the largest-context option wins.
  let maxKnown = -Infinity;
  for (const candidate of provablyTooSmall) {
    const caps = capabilityMap?.get(candidate.model);
    if (caps && typeof caps.contextLength === 'number' && caps.contextLength > maxKnown) {
      maxKnown = caps.contextLength;
    }
  }
  const maxContextFallback = provablyTooSmall.filter(candidate => {
    const caps = capabilityMap?.get(candidate.model);
    return caps?.contextLength === maxKnown;
  });
  return { filtered: maxContextFallback, reason: 'ok' };
}

// The single capability gate for candidates: a candidate is routable only with a capability
// row that is explicitly active. Missing data and a null `isActive` both fail closed.
export function isCapabilityActive(caps: ModelCapabilities | undefined): boolean {
  return caps != null && caps.isActive === true;
}

function applyActiveFilter(
  candidates: ReadonlyArray<RankedCandidate>,
  capabilityMap: ModelCapabilitiesMap | undefined,
  failClosedOnInactive: boolean
): ReadonlyArray<RankedCandidate> {
  if (!failClosedOnInactive) return candidates;
  return candidates.filter(c => isCapabilityActive(capabilityMap?.get(c.model)));
}

// A route's accuracy is graded on 10 distinct benchmark cases
// (datasets/decider-cases.ts, >=10 per taxonomy route; repetitions re-run the
// same prompts and add no independent tasks). At n=10 the one-sided 95% Wilson
// upper bound only drops below a 0.95 bar at an observed accuracy of ~0.837, so
// pass/fail at 0.95 flips on binomial noise — and each flip ejects every session
// parked on that model, paying a full prompt-cache rebuild for a difference the
// benchmark cannot resolve. Keep a cost-mode incumbent inside the band instead.
// This is a fixed band, not a per-route interval: replace it with a published
// Wilson bound once the routing table carries per-route case counts. 0.10 is
// deliberately inside the [0.0833, 0.1167) plateau where behaviour is identical
// on the current table, and stricter than the n=10 boundary (~0.113), so it never
// keeps a model a real interval would eject. Do not nudge it toward either edge:
// published accuracies are toFixed(4) roundings of k/30, so 0.083 rounds the floor
// above 26/30 and silently drops that entire tier of retained incumbents (not
// the single largest group, which sits at 27/30 and is unaffected).
const STICKY_ACCURACY_TOLERANCE = 0.1;

function sameExactPair(a: DecisionIncumbent, b: BenchmarkPair): boolean {
  return a.model === b.model && a.variant === b.variant;
}

export function isLowConfidence(
  table: RoutingTable | null,
  confidence: number | undefined
): boolean {
  return (
    typeof table?.lowConfidenceThreshold === 'number' &&
    confidence !== undefined &&
    confidence < table.lowConfidenceThreshold
  );
}

// Bounds the candidate list a decision reports; the engine itself ranks every candidate.
export const MAX_REPORTED_SELECTION_CANDIDATES = 10;

/** What the fresh pick of one engine run chose from, as the engine saw it. */
export type DecisionSelection = {
  effectiveMode: AutoRoutingMode;
  modeOverride: 'low_confidence' | 'no_candidate_meets_threshold' | null;
  freshPick: BenchmarkPair;
  candidates: Array<{
    model: string;
    variant: string | null;
    accuracy: number;
    avgCostUsd: number;
    estimatedRequestCostUsd: number | null;
  }>;
  candidateCount: number;
};

export function computeDecision(
  classification: ClassifierOutput,
  table: RoutingTable | null,
  incumbent: DecisionIncumbent | null,
  deniedModelIds: ReadonlySet<string> = new Set(),
  mode: AutoRoutingMode = DEFAULT_AUTO_ROUTING_MODE,
  options: {
    confidence?: number;
    constraints?: RoutingConstraints | undefined;
    contextTokens?: number | undefined;
    capabilityMap?: ModelCapabilitiesMap | undefined;
    preserveIncumbentVariant?: boolean;
    // True only for custom-pool tables: drop candidates whose capability row
    // is missing or isActive !== true. Platform tables leave this unset.
    failClosedOnInactive?: boolean;
    // Receives the fresh pick's selection when the engine reaches one.
    onSelection?: (selection: DecisionSelection) => void;
  } = {}
): AutoRoutingDecision | null {
  if (!table) return null;
  const routeKey = taxonomyRouteKey(classification);
  const routeCandidates = table.routes[routeKey]?.filter(
    c => !deniedModelIds.has(c.model) && !isVirtualAutoModelId(c.model)
  );
  if (!routeCandidates?.length) return null;

  const activeFiltered = applyActiveFilter(
    routeCandidates,
    options.capabilityMap,
    options.failClosedOnInactive === true
  );
  if (activeFiltered.length === 0) {
    return null;
  }

  const { filtered: candidates, reason } = applyCapabilityFilters(
    activeFiltered,
    options.constraints,
    options.capabilityMap
  );
  if (reason === 'empty' || candidates.length === 0) {
    return null;
  }

  const effectiveMode = isLowConfidence(table, options.confidence) ? 'best_accuracy' : mode;
  const requestTokens = options.constraints?.promptTokensEstimate ?? options.contextTokens;
  const applyMapping =
    effectiveMode !== 'cheapest' &&
    !options.preserveIncumbentVariant &&
    !!classification.reasoningComplexity;
  const finalCandidates = selectFinalCandidates(
    candidates,
    table,
    routeKey,
    classification.reasoningComplexity,
    applyMapping
  );
  const canReprice =
    requestTokens != null &&
    table.accuracyNoiseBand != null &&
    finalCandidates.some(candidate => candidate.pricing != null);
  const selectionCandidates = canReprice
    ? rankCandidates(
        finalCandidates.map(candidate => ({
          ...candidate,
          p50LatencyMs: candidate.p50LatencyMs ?? null,
        })),
        table.minAccuracy,
        {
          requestTokens,
          accuracyNoiseBand: table.accuracyNoiseBand,
          ignoreLatency: finalCandidates.every(candidate => candidate.p50LatencyMs == null),
        }
      )
    : finalCandidates;
  const pickedSelection = pickFreshCandidate(selectionCandidates, effectiveMode);
  if (options.onSelection) {
    const fellThrough =
      effectiveMode === 'cheapest' && !selectionCandidates.some(c => c.meetsThreshold);
    options.onSelection({
      effectiveMode: fellThrough ? 'best_accuracy' : effectiveMode,
      modeOverride:
        effectiveMode !== mode
          ? 'low_confidence'
          : fellThrough
            ? 'no_candidate_meets_threshold'
            : null,
      freshPick: pairOf(pickedSelection),
      candidates: selectionCandidates.slice(0, MAX_REPORTED_SELECTION_CANDIDATES).map(c => ({
        model: c.model,
        variant: candidateVariant(c),
        accuracy: c.accuracy,
        avgCostUsd: c.avgCostUsd,
        estimatedRequestCostUsd: c.estimatedRequestCostUsd ?? null,
      })),
      candidateCount: selectionCandidates.length,
    });
  }
  // Selection copies may carry cold request estimates. Sticky economics and
  // the decision keep the published candidate, so the horizon cache-loss
  // term below is counted once, against published estimates.
  const picked =
    selectionCandidates === finalCandidates
      ? pickedSelection
      : (finalCandidates.find(
          c =>
            c.model === pickedSelection.model &&
            candidateVariant(c) === candidateVariant(pickedSelection) &&
            c.avgCostUsd === pickedSelection.avgCostUsd &&
            c.accuracy === pickedSelection.accuracy
        ) ??
        finalCandidates.find(
          c =>
            c.model === pickedSelection.model &&
            candidateVariant(c) === candidateVariant(pickedSelection)
        ) ??
        pickedSelection);
  const freshPair = pairOf(picked);
  const applyComplexityEffort = (candidate: RankedCandidate): RankedCandidate => {
    if (!applyMapping) return candidate;
    const variant =
      table.effortByComplexity?.[routeKey]?.[candidate.model]?.[classification.reasoningComplexity];
    if (variant === undefined) return candidate;
    return (
      candidates.find(c => c.model === candidate.model && candidateVariant(c) === variant) ??
      candidate
    );
  };

  const incumbentCandidate = findIncumbentCandidate(candidates, incumbent);
  const incumbentPick = incumbentCandidate ? applyComplexityEffort(incumbentCandidate) : undefined;
  // Only cost_per_accuracy tolerates a below-threshold incumbent within benchmark noise.
  const incumbentStickyEligible = (candidate: RankedCandidate): boolean =>
    mode === 'cost_per_accuracy'
      ? candidate.accuracy >= table.minAccuracy - STICKY_ACCURACY_TOLERANCE
      : candidate.meetsThreshold;
  const costSwitchWorthwhile = (candidate: RankedCandidate): boolean => {
    if (
      table.switchHorizonTurns != null &&
      requestTokens != null &&
      candidate.estimatedRequestCostUsd != null &&
      picked.estimatedRequestCostUsd != null &&
      candidate.pricing != null &&
      picked.pricing != null
    ) {
      const expectedSavings =
        (candidate.estimatedRequestCostUsd - picked.estimatedRequestCostUsd) *
        table.switchHorizonTurns;
      const cacheLossCost =
        requestTokens *
        (picked.pricing.promptUsdPerToken -
          (candidate.pricing.cacheReadUsdPerToken ?? candidate.pricing.promptUsdPerToken));
      return expectedSavings > cacheLossCost;
    }
    return picked.avgCostUsd * table.switchCostFactor < candidate.avgCostUsd;
  };
  const incumbentPair = incumbentCandidate ? pairOf(incumbentCandidate) : null;
  const incumbentServedPair = incumbentPick ? pairOf(incumbentPick) : null;
  const stickyIncumbent =
    incumbentCandidate &&
    incumbentPick &&
    incumbentPair &&
    incumbentServedPair &&
    incumbentStickyEligible(incumbentCandidate) &&
    !sameExactPair(incumbentPair, freshPair) &&
    (sameExactPair(incumbentServedPair, freshPair) ||
      (options.preserveIncumbentVariant && incumbentCandidate.model === picked.model) ||
      (mode !== 'best_accuracy' && !costSwitchWorthwhile(incumbentPick)) ||
      (mode === 'best_accuracy' &&
        !(picked.accuracy - incumbentPick.accuracy > table.bestAccuracySwitchThreshold)));

  if (stickyIncumbent && incumbentCandidate && incumbentPick) {
    return {
      model: incumbentCandidate.model,
      taskType: classification.taskType,
      subtaskType: classification.subtaskType,
      source: table.source,
      tableVersion: table.version,
      ...decisionFieldsFromCandidate(incumbentPick),
      sticky: true,
      switchReason: null,
    };
  }

  const switched =
    incumbent !== null &&
    (incumbent.variant === null
      ? incumbent.model !== picked.model
      : !sameExactPair(incumbent, freshPair));

  return {
    model: picked.model,
    taskType: classification.taskType,
    subtaskType: classification.subtaskType,
    source: table.source,
    tableVersion: table.version,
    ...decisionFieldsFromCandidate(picked),
    sticky: false,
    // 'cost': the incumbent was eligible but the mode's switch condition
    // (cost factor / accuracy gap) made the fresh pick worth it;
    // 'capability': the modality/context filters ejected it from the route;
    // 'threshold': it is denied, off the route, or outside the accuracy band.
    switchReason: (() => {
      if (!switched || incumbent === null) return null;
      if (incumbentCandidate) {
        return incumbentStickyEligible(incumbentCandidate) ? 'cost' : 'threshold';
      }
      // Exact-pair sticky: model still on the route with a different
      // variant is a removed pair (threshold), not a capability eject.
      // Model-only legacy sticky still uses model presence.
      const stillOnRoute = routeCandidates.some(
        c =>
          c.model === incumbent.model &&
          (incumbent.variant === null || candidateVariant(c) === incumbent.variant)
      );
      return stillOnRoute ? 'capability' : 'threshold';
    })(),
  };
}

export type ShadowDecision = {
  shadowModel: string | null;
  shadowVariant: string | null;
  shadowDiffers: boolean;
};

export function computeShadowDecision(
  liveDecision: AutoRoutingDecision | null,
  ...inputs: Parameters<typeof computeDecision>
): ShadowDecision | null {
  if (inputs[1] === null) return null;
  try {
    const shadow = computeDecision(...inputs);
    const shadowModel = shadow?.model ?? null;
    const shadowVariant =
      shadow?.source === 'benchmark' ? (shadow.variant ?? shadow.reasoningEffort ?? null) : null;
    const liveVariant =
      liveDecision?.source === 'benchmark'
        ? (liveDecision.variant ?? liveDecision.reasoningEffort ?? null)
        : null;
    return {
      shadowModel,
      shadowVariant,
      shadowDiffers: shadowModel !== (liveDecision?.model ?? null) || shadowVariant !== liveVariant,
    };
  } catch {
    return null;
  }
}
