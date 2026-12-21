import { type DismissReason, SECURITY_DISMISS_REASONS } from '@kilocode/app-shared/security-agent';
import { DISMISSAL_REASON_LABEL_KEYS } from '@/components/security-agent/dismissal-reason-keys';

// The five GitHub dismissal reasons the backend's DismissReasonSchema accepts,
// rendered as one pill group in the dismissal sheet. The sheet reads the stored
// draft's reason back through `isDismissReason`, so the canonical list has one
// owner.
export const DISMISS_REASONS = SECURITY_DISMISS_REASONS.map(value => ({
  value,
  labelKey: DISMISSAL_REASON_LABEL_KEYS[value],
}));

export type { DismissReason };

/** Narrows a stored draft's reason to one this backend accepts. */
export function isDismissReason(value: string): value is DismissReason {
  return (SECURITY_DISMISS_REASONS as readonly string[]).includes(value);
}
