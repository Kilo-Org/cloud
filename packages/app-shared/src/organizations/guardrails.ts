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
 * The tRPC refusal the server throws when an organization does not have the AI
 * Guardrails feature. Mobile classifies this expected `FORBIDDEN` by exact
 * message, so the server and client must share one canonical wire string.
 */
export const GUARDRAILS_UNAVAILABLE_MESSAGE =
  'AI Guardrails is not available for this organization.';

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

/*
 * Policy violation detection is no longer supported: the gateway never sends it to Enkrypt and
 * admins cannot configure it. The policy constants and schemas below stay because saved detectors
 * and guardrail reports may hold policies, and support may be re-added in the future.
 */
export const ENKRYPT_RULE_RISK_CATEGORIES = [
  'security_fraud',
  'safety_harm',
  'privacy_data_protection',
  'brand_reputation_trust',
  'bias_fairness_ethical',
  'legal_ip_liability',
  'product_misuse_abuse',
  'performance_reliability_quality',
] as const;

/** Only rules that apply to user input matter while the guardrail scans inputs alone. */
export const ENKRYPT_RULE_APPLICABILITIES = ['user', 'user_assistant'] as const;

export const ENKRYPT_RULE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export const ENKRYPT_RULE_FRAMEWORKS = [
  'hipaa',
  'finra',
  'gdpr',
  'ccpa',
  'owasp_llm_2025',
  'nist_ai_rmf',
  'eu_ai_act',
  'iso_42001',
] as const;

export const ENKRYPT_POLICY_FORMATS = ['policy_text', 'rules'] as const;

export const ENKRYPT_DETECTOR_LIMITS = {
  topics: 50,
  topicLength: 100,
  keywords: 200,
  keywordLength: 100,
  policyTextLength: 10_000,
  rules: 5,
  ruleIdLength: 64,
  ruleDisplayTextLength: 120,
  ruleTextLength: 1_000,
  serializedLength: 64_000,
} as const;

/**
 * Policies saved before rules were capped at `ENKRYPT_DETECTOR_LIMITS.rules` can hold up to this
 * many. Saved detectors accept them so the gateway keeps enforcing those policies instead of
 * rejecting every request; only a save applies the lower cap.
 */
export const ENKRYPT_SAVED_RULES_LIMIT = 50;

const enkryptLimits = ENKRYPT_DETECTOR_LIMITS;

export const EnkryptToggleDetectorSchema = z.strictObject({ enabled: z.boolean() });

/**
 * Prompt injection and policy violation detections always blocked before admins could choose Log
 * only, so detectors saved without an action keep blocking.
 */
export const EnkryptConfigurableInputDetectorActionSchema =
  EnkryptReviseDetectorActionSchema.default('block');

function enkryptListItemSchema(noun: string, maxLength: number) {
  return z
    .string()
    .trim()
    .min(1, `Remove empty ${noun}s.`)
    .max(maxLength, `Each ${noun} can be up to ${maxLength} characters.`);
}

export const EnkryptBannedKeywordsSchema = z
  .array(enkryptListItemSchema('keyword', enkryptLimits.keywordLength))
  .max(enkryptLimits.keywords, `Add up to ${enkryptLimits.keywords} keywords.`);

export const EnkryptTopicsSchema = z
  .array(enkryptListItemSchema('topic', enkryptLimits.topicLength))
  .max(enkryptLimits.topics, `Add up to ${enkryptLimits.topics} topics.`);

export const EnkryptPolicyRuleSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1, 'Enter a rule ID.')
    .max(
      enkryptLimits.ruleIdLength,
      `Rule IDs can be up to ${enkryptLimits.ruleIdLength} characters.`
    )
    .regex(
      /^[A-Za-z0-9._-]+$/,
      'Rule IDs can only contain letters, numbers, dots, dashes, and underscores.'
    ),
  display_text: z
    .string()
    .trim()
    .max(
      enkryptLimits.ruleDisplayTextLength,
      `Rule names can be up to ${enkryptLimits.ruleDisplayTextLength} characters.`
    ),
  text: z
    .string()
    .trim()
    .min(1, 'Describe what the rule forbids or requires.')
    .max(
      enkryptLimits.ruleTextLength,
      `Rules can be up to ${enkryptLimits.ruleTextLength} characters.`
    ),
  risk_category: z.enum(ENKRYPT_RULE_RISK_CATEGORIES),
  applicability: z.enum(ENKRYPT_RULE_APPLICABILITIES),
  severity: z.enum(ENKRYPT_RULE_SEVERITIES),
  frameworks: z.array(z.enum(ENKRYPT_RULE_FRAMEWORKS)).max(ENKRYPT_RULE_FRAMEWORKS.length),
});

export type EnkryptPolicyRule = z.infer<typeof EnkryptPolicyRuleSchema>;

export const EnkryptPolicyFields = {
  format: z.enum(ENKRYPT_POLICY_FORMATS),
  policy_text: z
    .string()
    .trim()
    .max(
      enkryptLimits.policyTextLength,
      `Policy text can be up to ${enkryptLimits.policyTextLength.toLocaleString('en-US')} characters.`
    ),
  rules: z
    .array(EnkryptPolicyRuleSchema)
    .max(ENKRYPT_SAVED_RULES_LIMIT, `Add up to ${enkryptLimits.rules} rules.`),
};

export const EnkryptPiiGroupsSchema = z.array(EnkryptPiiGroupSchema).max(ENKRYPT_PII_GROUPS.length);

export const EnkryptPiiDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
  groups: EnkryptPiiGroupsSchema,
});

export const EnkryptKeywordDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
  banned_keywords: EnkryptBannedKeywordsSchema,
});

export const EnkryptActionDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
});

type EnkryptConfigurableInputDetectors = Record<
  (typeof ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS)[number],
  { enabled: boolean }
>;

/** Whether at least one input detector the guardrail page configures is on. */
export function hasEnabledConfigurableInputDetector(
  detectors: EnkryptConfigurableInputDetectors
): boolean {
  return ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.some(id => detectors[id].enabled);
}

/** Whether PII detection has the group selection a save requires. */
export function hasRequiredPiiGroups(pii: {
  enabled: boolean;
  groups: readonly EnkryptPiiGroup[];
}): boolean {
  return !pii.enabled || pii.groups.length > 0;
}

/** Whether each PII group is selected at most once. */
export function hasUniquePiiGroups(groups: readonly EnkryptPiiGroup[]): boolean {
  return new Set(groups).size === groups.length;
}

// The stored guardrails draft has the router's field shapes and each selectable PII group can
// appear once. Allow a draft with PII on and no groups selected: the screen reports that on Save.
const formDraftPiiDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
  groups: EnkryptPiiGroupsSchema.refine(hasUniquePiiGroups),
});
const formDraftInputTopicDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  topic: EnkryptTopicsSchema,
});
const formDraftPolicyDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
  ...EnkryptPolicyFields,
});

/**
 * The input detectors are the whole set the server stores, because a save sends
 * them all back: `ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS` is the two the page
 * configures and the gateway enforces, and the rest travel unchanged.
 */
const formDraftInputDetectorsSchema = z.object({
  injection_attack: EnkryptActionDetectorSchema,
  pii: formDraftPiiDetectorSchema,
  keyword_detector: EnkryptKeywordDetectorSchema,
  topic_detector: formDraftInputTopicDetectorSchema,
  policy_violation: formDraftPolicyDetectorSchema,
  toxicity: EnkryptToggleDetectorSchema,
  nsfw: EnkryptToggleDetectorSchema,
  bias: EnkryptActionDetectorSchema,
  sponge_attack: EnkryptToggleDetectorSchema,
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

export type EnkryptGuardrailsConfigIdentity = {
  enabled: boolean;
  group_id?: string | null;
  detectors: unknown;
};

function isPiiGroupsPath(path: readonly string[]): boolean {
  return path.length === 3 && path[0] === 'detectors' && path[1] === 'pii' && path[2] === 'groups';
}

function normalizeConfigKeyValue(value: unknown, path: readonly string[]): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      items.push(normalizeConfigKeyValue(item, path));
    }
    if (isPiiGroupsPath(path)) {
      return [...items].sort((left, right) => String(left).localeCompare(String(right)));
    }
    return items;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    const normalized: Record<string, unknown> = {};
    for (const [key, entry] of entries) {
      normalized[key] =
        key === 'group_id' ? entry || null : normalizeConfigKeyValue(entry, [...path, key]);
    }
    return normalized;
  }
  return value;
}

/**
 * Identifies a guardrails configuration by content; PostgreSQL `jsonb` does not preserve key
 * order, and the order of PII group selections is immaterial.
 */
export function enkryptGuardrailsConfigKey(config: EnkryptGuardrailsConfigIdentity): string {
  return JSON.stringify(normalizeConfigKeyValue(config, []));
}

function enkryptPiiGroupsEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  const matched = new Array<boolean>(b.length).fill(false);
  for (const item of a) {
    let found = false;
    for (let index = 0; index < b.length; index += 1) {
      if (!matched[index] && b[index] === item) {
        matched[index] = true;
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function configValuesEqual(a: unknown, b: unknown, path: readonly string[]): boolean {
  if (a === b) return true;
  if (path[path.length - 1] === 'group_id') {
    return (a ?? '') === (b ?? '');
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    if (isPiiGroupsPath(path)) return enkryptPiiGroupsEqual(a, b);
    for (let index = 0; index < a.length; index += 1) {
      if (!configValuesEqual(a[index], b[index], path)) return false;
    }
    return true;
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord);
    if (aKeys.length !== Object.keys(bRecord).length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
      if (!configValuesEqual(aRecord[key], bRecord[key], [...path, key])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Structural equality for guardrails configurations: treats `group_id` null and empty string as
 * equivalent, compares PII groups order-independently, and compares every other field generically
 * so new detector or policy rule fields are covered without enumeration.
 */
export function enkryptGuardrailsConfigsEqual(
  a: EnkryptGuardrailsConfigIdentity,
  b: EnkryptGuardrailsConfigIdentity
): boolean {
  return configValuesEqual(a, b, []);
}
