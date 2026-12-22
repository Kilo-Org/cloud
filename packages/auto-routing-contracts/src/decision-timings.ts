// Canonical ordered decision-timing phase keys. The routing worker derives its
// `DecisionTimings` keys from this tuple and the production scoreboard iterates
// it directly, so adding, removing, or renaming a phase cannot drift between them.
export const DECISION_TIMING_PHASES = [
  'capabilitiesMs',
  'tableMs',
  'prepMs',
  'cacheReadMs',
  'classifierMs',
  'totalMs',
] as const;

export type DecisionTimingPhase = (typeof DECISION_TIMING_PHASES)[number];
