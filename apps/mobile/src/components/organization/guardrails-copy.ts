import { type TFunction } from 'i18next';

import { type GuardrailsIssue } from '@/lib/organization/guardrails-draft';

/**
 * The copy each input detector renders, by detector id. PII and secrets has no
 * description key of its own: it reads as its two entities' examples, which the
 * entity choices below it then only need to name.
 */
export const INPUT_DETECTOR_COPY = {
  injection_attack: {
    label: 'organizationGuardrails.detector.promptInjection.label',
    description: ['organizationGuardrails.detector.promptInjection.description'],
  },
  pii: {
    label: 'organizationGuardrails.detector.pii.label',
    description: [
      'organizationGuardrails.pii.personalData.description',
      'organizationGuardrails.pii.secrets.description',
    ],
  },
} as const;

const ISSUE_KEYS = {
  inputDetectorRequired: 'organizationGuardrails.inputDetectorRequired',
  piiEntityRequired: 'organizationGuardrails.piiEntityRequired',
} satisfies Record<GuardrailsIssue, string>;

/** The sentence that explains why a draft cannot be saved. */
export function issueMessage(t: TFunction, issue: GuardrailsIssue): string {
  return t(ISSUE_KEYS[issue]);
}
