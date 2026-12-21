import {
  type GuardrailsDraft,
  type GuardrailsIssue,
  INPUT_DETECTOR_IDS,
} from '@/lib/organization/guardrails-draft';

/**
 * Everything the server refuses, checked here first so Save can stay disabled
 * with the reason beside it instead of failing the round trip.
 */
export function guardrailsIssues(draft: GuardrailsDraft): readonly GuardrailsIssue[] {
  const issues: GuardrailsIssue[] = [];
  if (draft.inputEnabled && !INPUT_DETECTOR_IDS.some(id => draft.detectors[id].enabled)) {
    issues.push('inputDetectorRequired');
  }

  const { pii } = draft.detectors;
  if (pii.enabled && pii.groups.length === 0) {
    issues.push('piiGroupRequired');
  }
  return issues;
}
