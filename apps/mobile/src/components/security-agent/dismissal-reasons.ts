import {
  MAX_DISMISS_COMMENT_LENGTH,
  SECURITY_DISMISSAL_REASONS,
  type SecurityDismissalReason,
  truncateDismissComment,
} from '@kilocode/app-shared/security-agent';

import { DISMISSAL_REASON_LABEL_KEYS } from '@/components/security-agent/dismissal-reason-keys';
import { storedText } from '@/components/security-agent/stored-text';
import { type SecurityFinding } from '@/lib/security-agent';

export { MAX_DISMISS_COMMENT_LENGTH };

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

type DismissFindingDefaults = {
  reason: DismissReason;
  comment: string;
};

/**
 * Suggests the dismissal reason and comment from the finding's analysis when
 * no durable draft exists, matching web's `getDismissFindingFormDefaults`.
 * Returns null when the analysis does not recommend dismissing so the reason
 * stays unselected until the user picks one.
 */
export function getDismissFindingDefaults(
  analysis: SecurityFinding['analysis'] | null | undefined
): DismissFindingDefaults | null {
  const sandbox = analysis?.sandboxAnalysis;
  if (sandbox) {
    if (sandbox.isExploitable === false) {
      return {
        reason: 'not_used',
        comment: truncateDismissComment(storedText(sandbox.exploitabilityReasoning) ?? ''),
      };
    }
    return null;
  }

  const triage = analysis?.triage;
  if (triage?.needsSandboxAnalysis === false && triage.suggestedAction === 'dismiss') {
    return {
      reason: 'not_used',
      comment: truncateDismissComment(storedText(triage.needsSandboxReasoning) ?? ''),
    };
  }

  return null;
}
