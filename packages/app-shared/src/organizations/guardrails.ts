import * as z from 'zod';

/**
 * The Enkrypt input detectors admins can configure, in the order the guardrail page shows them.
 * Policy violation detection was configurable too; its support was removed, but may be re-added in
 * the future.
 */
export const ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS = ['injection_attack', 'pii'] as const;

export type EnkryptConfigurableInputDetectorId =
  (typeof ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS)[number];

/** The selectable Enkrypt PII groups, in the order the guardrail page shows them. */
export const ENKRYPT_PII_GROUPS = [
  'api_key',
  'credentials',
  'personal_info',
  'contact_info',
] as const;

export const EnkryptPiiGroupSchema = z.enum(ENKRYPT_PII_GROUPS);
export type EnkryptPiiGroup = z.infer<typeof EnkryptPiiGroupSchema>;

/** What a revise-type or configurable Enkrypt input detector does when it fires. */
export const ENKRYPT_DETECTOR_ACTIONS = ['log', 'block'] as const;

export const EnkryptDetectorActionSchema = z.enum(ENKRYPT_DETECTOR_ACTIONS);
export type EnkryptDetectorAction = z.infer<typeof EnkryptDetectorActionSchema>;

export type EnkryptDetectorChoice = 'off' | EnkryptDetectorAction;

/** The choice shown for a detector: off while disabled, otherwise the action it would take. */
export function enkryptDetectorChoice(detector: {
  enabled: boolean;
  action: EnkryptDetectorAction;
}): EnkryptDetectorChoice {
  return detector.enabled ? detector.action : 'off';
}

/**
 * The patch for choosing a detector's state. A detector saved while off keeps the action it
 * resumes with: Block for prompt injection, and Log only for PII, because Enkrypt flags many
 * identifiers in source code as personal data or credentials.
 */
export function enkryptInputDetectorChoicePatch(
  id: EnkryptConfigurableInputDetectorId,
  choice: EnkryptDetectorChoice
): { enabled: boolean; action: EnkryptDetectorAction } {
  if (choice === 'off') {
    return { enabled: false, action: id === 'pii' ? 'log' : 'block' };
  }
  return { enabled: true, action: choice };
}

/**
 * Whether a configured detector blocks flagged requests. A blocking scan holds the request until
 * Enkrypt answers, so the screen warns that it can delay them.
 */
export function hasEnkryptBlockingDetector(
  detectors: Record<
    EnkryptConfigurableInputDetectorId,
    { enabled: boolean; action: EnkryptDetectorAction }
  >
): boolean {
  return ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.some(
    id => enkryptDetectorChoice(detectors[id]) === 'block'
  );
}
