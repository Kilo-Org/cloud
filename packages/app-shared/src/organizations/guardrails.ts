import * as z from 'zod';

export type KiloEncryptOrganizationSettings = { kilo_encrypt?: boolean | null } | null | undefined;

/**
 * Whether Kilo admins granted the organization the AI Guardrails feature (`settings.kilo_encrypt`).
 * Off unless explicitly enabled.
 */
export function isKiloEncryptEnabled(settings: KiloEncryptOrganizationSettings): boolean {
  return settings?.kilo_encrypt === true;
}

/**
 * The Enkrypt input detectors admins can configure, in the order the guardrail page shows them.
 * Policy violation detection was configurable too; its support was removed, but may be re-added in
 * the future.
 */
export const ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS = ['injection_attack', 'pii'] as const;

/** The selectable Enkrypt PII groups, in the order the guardrail page shows them. */
export const ENKRYPT_PII_GROUPS = [
  'api_key',
  'credentials',
  'personal_info',
  'contact_info',
] as const;

/** What a revise-type input detector or a configurable input detector does when it fires. */
export const ENKRYPT_REVISE_DETECTOR_ACTIONS = ['log', 'block'] as const;

export const EnkryptReviseDetectorActionSchema = z.enum(ENKRYPT_REVISE_DETECTOR_ACTIONS);

export type EnkryptReviseDetectorAction = (typeof ENKRYPT_REVISE_DETECTOR_ACTIONS)[number];

export const EnkryptPiiGroupSchema = z.enum(ENKRYPT_PII_GROUPS);

export type EnkryptPiiGroup = (typeof ENKRYPT_PII_GROUPS)[number];

// The stored guardrails draft has the router's field shapes and each selectable PII group can
// appear once. Allow a draft with PII on and no groups selected: the screen reports that on Save.
const formDraftActionSchema = EnkryptReviseDetectorActionSchema;
const formDraftToggleDetectorSchema = z.object({ enabled: z.boolean() });
const formDraftActionDetectorSchema = z.object({
  enabled: z.boolean(),
  action: formDraftActionSchema,
});
const formDraftPiiDetectorSchema = formDraftActionDetectorSchema.extend({
  groups: z.array(EnkryptPiiGroupSchema).refine(groups => new Set(groups).size === groups.length),
});
const formDraftKeywordDetectorSchema = formDraftActionDetectorSchema.extend({
  banned_keywords: z.array(z.string()),
});
const formDraftInputTopicDetectorSchema = z.object({
  enabled: z.boolean(),
  topic: z.array(z.string()),
});
const formDraftPolicyRuleSchema = z.object({
  id: z.string(),
  display_text: z.string(),
  text: z.string(),
  risk_category: z.string(),
  applicability: z.string(),
  severity: z.string(),
  frameworks: z.array(z.string()),
});
const formDraftPolicyDetectorSchema = formDraftActionDetectorSchema.extend({
  format: z.string(),
  policy_text: z.string(),
  rules: z.array(formDraftPolicyRuleSchema),
});

/**
 * The input detectors are the whole set the server stores, because a save sends
 * them all back: `ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS` is the two the page
 * configures and the gateway enforces, and the rest travel unchanged.
 */
const formDraftInputDetectorsSchema = z.object({
  injection_attack: formDraftActionDetectorSchema,
  pii: formDraftPiiDetectorSchema,
  keyword_detector: formDraftKeywordDetectorSchema,
  topic_detector: formDraftInputTopicDetectorSchema,
  policy_violation: formDraftPolicyDetectorSchema,
  toxicity: formDraftToggleDetectorSchema,
  nsfw: formDraftToggleDetectorSchema,
  bias: formDraftActionDetectorSchema,
  sponge_attack: formDraftToggleDetectorSchema,
});

/**
 * Runtime shape guard for a stored guardrails draft. A value another build
 * wrote, or a foreign entry under this key, stays stored instead of seeding the
 * form with fields it cannot render.
 */
export const EnkryptGuardrailsFormDraftSchema = z.object({
  inputEnabled: z.boolean(),
  groupId: z.string().nullable(),
  detectors: formDraftInputDetectorsSchema,
});

export type EnkryptGuardrailsFormDraft = z.infer<typeof EnkryptGuardrailsFormDraftSchema>;

export function isEnkryptGuardrailsFormDraft(value: unknown): value is EnkryptGuardrailsFormDraft {
  return EnkryptGuardrailsFormDraftSchema.safeParse(value).success;
}

export type EnkryptDetectorChoice = 'off' | EnkryptReviseDetectorAction;

export type EnkryptInputDetectorActionState = {
  enabled: boolean;
  action: EnkryptReviseDetectorAction;
};

export function detectorChoice(detector: EnkryptInputDetectorActionState): EnkryptDetectorChoice {
  return detector.enabled ? detector.action : 'off';
}

/**
 * A detector saved while off carries the action it resumes with: Block for prompt injection, and
 * Log only for PII, because Enkrypt flags many identifiers in source code as personal data or
 * credentials.
 */
const ENKRYPT_OFF_ACTIONS: Record<
  (typeof ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS)[number],
  EnkryptReviseDetectorAction
> = {
  injection_attack: 'block',
  pii: 'log',
};

type ConfigurableInputDetectorId = (typeof ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS)[number];

type WithInputDetectorChoice<TDetectors, TId> = {
  [K in keyof TDetectors]: K extends TId
    ? Omit<TDetectors[K], keyof EnkryptInputDetectorActionState> & EnkryptInputDetectorActionState
    : TDetectors[K];
};

export function withInputDetectorChoice<
  TDetectors extends Record<
    (typeof ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS)[number],
    EnkryptInputDetectorActionState
  >,
  TId extends ConfigurableInputDetectorId = ConfigurableInputDetectorId,
>(
  detectors: TDetectors,
  id: TId,
  choice: EnkryptDetectorChoice
): WithInputDetectorChoice<TDetectors, TId> {
  const detector = detectors[id];
  const next =
    choice === 'off'
      ? { ...detector, enabled: false, action: ENKRYPT_OFF_ACTIONS[id] }
      : { ...detector, enabled: true, action: choice };
  return { ...detectors, [id]: next } as WithInputDetectorChoice<TDetectors, TId>;
}

/**
 * Whether a configured detector blocks flagged requests. A blocking scan holds
 * the request until Enkrypt answers, so the screen warns that it can delay them.
 */
export function hasBlockingDetector(
  detectors: Record<
    (typeof ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS)[number],
    EnkryptInputDetectorActionState
  >
): boolean {
  return ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.some(
    id => detectorChoice(detectors[id]) === 'block'
  );
}
