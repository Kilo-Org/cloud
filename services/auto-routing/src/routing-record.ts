import type {
  AutoRoutingDecision,
  AutoRoutingLabelSource,
  AutoRoutingMode,
  AutoRoutingRecord,
} from '@kilocode/auto-routing-contracts';
import type { DecisionIncumbent, DecisionSelection } from './decision-engine';
import type { AutoRoutingModeSource } from './routing-mode';

/**
 * Whether the engine left the incumbent it compared with. It sets `switchReason` exactly when it
 * does, so the answer is read from the engine instead of recomputed from the returned pair, which
 * can lose the variant the engine compared. Null without an incumbent.
 */
export function switchedFromIncumbent(
  incumbent: DecisionIncumbent | null,
  decision: AutoRoutingDecision
): boolean | null {
  if (incumbent === null) return null;
  return decision.switchReason != null;
}

export type ConfiguredMode = { mode: AutoRoutingMode; source: AutoRoutingModeSource };

/**
 * Attaches the record, fixed when the response is formed. `incumbent` must be the one the engine
 * compared this decision with, so `switched` and `switchReason` describe the same comparison, and
 * `selection` must come from that same engine run.
 */
export function withRoutingRecord(
  decision: AutoRoutingDecision | null,
  labelSource: AutoRoutingLabelSource,
  incumbent: DecisionIncumbent | null,
  configured: ConfiguredMode,
  selection: DecisionSelection | null
): AutoRoutingDecision | null {
  if (decision === null) return null;
  const routing: AutoRoutingRecord = {
    labelSource,
    switched: switchedFromIncumbent(incumbent, decision),
    mode: selection && {
      configured: configured.mode,
      source: configured.source,
      effective: selection.effectiveMode,
      override: selection.modeOverride,
    },
    freshPick: selection?.freshPick ?? null,
    candidates: selection?.candidates ?? null,
    candidateCount: selection?.candidateCount ?? null,
  };
  return { ...decision, routing };
}
