import {
  SECURITY_DISMISSAL_REASONS,
  type SecurityDismissalReason,
} from '@kilocode/app-shared/security-agent';

import { DISMISSAL_REASON_LABEL_KEYS } from '@/components/security-agent/dismissal-reason-keys';

// The five GitHub dismissal reasons the backend's DismissReasonSchema accepts,
// matching web's dismissal reason picker. The sheet renders them as one pill
// group and reads the stored draft's reason back through `isDismissReason`, so
// the table has one owner.
export const DISMISS_REASONS = SECURITY_DISMISSAL_REASONS.map(value => ({
  value,
  labelKey: DISMISSAL_REASON_LABEL_KEYS[value],
}));

export type DismissReason = SecurityDismissalReason;

/** Narrows a stored draft's reason to one this backend accepts. */
export function isDismissReason(value: string): value is DismissReason {
  return (SECURITY_DISMISSAL_REASONS as readonly string[]).includes(value);
}
