import { type TFunction } from 'i18next';

import { type GuardrailsIssue, type InputDetectorId } from '@/lib/organization/guardrails-draft';

export const INPUT_DETECTOR_LABELS = {
  injection_attack: 'organizationGuardrails.detector.promptInjection.label',
  pii: 'organizationGuardrails.detector.pii.label',
} as const satisfies Record<InputDetectorId, string>;

/** Give the Enkrypt group IDs localized context with the data types they cover. */
export function inputDetectorDescription(t: TFunction, id: InputDetectorId): string {
  if (id === 'injection_attack') {
    return t('organizationGuardrails.detector.promptInjection.description');
  }
  const personalData = t('organizationGuardrails.pii.personalData.label');
  const personalExamples = t('organizationGuardrails.pii.personalData.description');
  const secrets = t('organizationGuardrails.pii.secrets.label');
  const secretExamples = t('organizationGuardrails.pii.secrets.description');
  return `${personalData}: ${personalExamples} ${secrets}: ${secretExamples}`;
}

const ISSUE_KEYS = {
  inputDetectorRequired: 'organizationGuardrails.inputDetectorRequired',
  piiGroupRequired: 'organizationGuardrails.piiEntityRequired',
} satisfies Record<GuardrailsIssue, string>;

/** The sentence that explains why a draft cannot be saved. */
export function issueMessage(t: TFunction, issue: GuardrailsIssue): string {
  return t(ISSUE_KEYS[issue]);
}
