import { DISMISS_REASONS as DISMISS_REASON_CODES } from '@kilocode/app-shared/security-agent';
import { DISMISSAL_REASON_LABEL_KEYS } from '@/components/security-agent/dismissal-reason-keys';

export { isDismissReason, type DismissReason } from '@kilocode/app-shared/security-agent';

// The five GitHub dismissal reasons the backend accepts, ordered by the shared
// canonical list. The sheet renders them as one pill group and reads the
// stored draft's reason back through `isDismissReason`, so the table has one
// owner.
export const DISMISS_REASONS = DISMISS_REASON_CODES.map(value => ({
  value,
  labelKey: DISMISSAL_REASON_LABEL_KEYS[value],
}));
