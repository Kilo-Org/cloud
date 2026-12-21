/**
 * Canonical GitHub Dependabot dismissal reasons, in the order every surface
 * presents them. Kept runtime-neutral so worker validation, web schemas and
 * pickers, and mobile pickers all read the same list.
 */
export const DEPENDABOT_DISMISSAL_REASONS = [
  'fix_started',
  'no_bandwidth',
  'tolerable_risk',
  'inaccurate',
  'not_used',
] as const;

export type DependabotDismissalReason = (typeof DEPENDABOT_DISMISSAL_REASONS)[number];

const DEPENDABOT_DISMISSAL_REASON_SET: ReadonlySet<string> = new Set(DEPENDABOT_DISMISSAL_REASONS);

export function isDependabotDismissalReason(value: string): value is DependabotDismissalReason {
  return DEPENDABOT_DISMISSAL_REASON_SET.has(value);
}
