import {
  hasEnabledConfigurableInputDetector,
  hasRequiredPiiGroups,
} from '@kilocode/app-shared/organizations';
import { type GuardrailsDraft, type GuardrailsIssue } from '@/lib/organization/guardrails-draft';

/**
 * Everything the server refuses, checked here first so Save can stay disabled
 * with the reason beside it instead of failing the round trip.
 */
export function guardrailsIssues(draft: GuardrailsDraft): readonly GuardrailsIssue[] {
  const issues: GuardrailsIssue[] = [];
  if (draft.inputEnabled && !hasEnabledConfigurableInputDetector(draft.detectors)) {
    issues.push('inputDetectorRequired');
  }

  if (!hasRequiredPiiGroups(draft.detectors.pii)) {
    issues.push('piiGroupRequired');
  }
  return issues;
}
