import {
  DEPENDABOT_DISMISSAL_REASONS,
  type DependabotDismissalReason,
  isDependabotDismissalReason,
} from '@kilocode/app-shared/security-agent';
import { DISMISSAL_REASON_LABEL_KEYS } from '@/components/security-agent/dismissal-reason-keys';

// The canonical GitHub dismissal reasons, in picker order. The sheet renders
// them as one pill group and reads the stored draft's reason back through
// `isDismissReason`.
export const DISMISS_REASONS = DEPENDABOT_DISMISSAL_REASONS.map(value => ({
  value,
  labelKey: DISMISSAL_REASON_LABEL_KEYS[value],
}));

export type DismissReason = DependabotDismissalReason;

/** Narrows a stored draft's reason to one this backend accepts. */
export function isDismissReason(value: string): value is DismissReason {
  return isDependabotDismissalReason(value);
}
