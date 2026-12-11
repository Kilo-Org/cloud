import {
  ENKRYPT_CONFIGURABLE_PII_ENTITIES,
  ENKRYPT_DETECTOR_IDS,
  ENKRYPT_PII_ENTITIES,
  type EnkryptConfigurablePiiEntity,
  type EnkryptDetectorId,
  type EnkryptInputDetectors,
  type EnkryptInputDetectorsSchema,
  type EnkryptOutputDetectorId,
  type EnkryptOutputDetectors,
  type EnkryptPiiEntity,
  type EnkryptPolicyRule,
} from '@kilocode/db/schema-types';
import type * as z from 'zod';

/**
 * Enkrypt's detector types. Block-type detectors answer with a block message; revise-type
 * detectors answer with rewritten input text. Either way the gateway decides from the verdict
 * whether a detection blocks.
 */
export const ENKRYPT_DETECTOR_TYPES = {
  injection_attack: 'block',
  topic_detector: 'block',
  policy_violation: 'block',
  toxicity: 'block',
  nsfw: 'block',
  sponge_attack: 'block',
  pii: 'revise',
  keyword_detector: 'revise',
  bias: 'revise',
} as const satisfies Record<EnkryptDetectorId, 'block' | 'revise'>;

/** Enkrypt reports two detectors in `summary` under names that differ from their request keys. */
export const ENKRYPT_SUMMARY_DETECTORS = {
  injection_attack: 'injection_attack',
  on_topic: 'topic_detector',
  policy_violation: 'policy_violation',
  toxicity: 'toxicity',
  nsfw: 'nsfw',
  sponge_attack: 'sponge_attack',
  pii: 'pii',
  keyword_detected: 'keyword_detector',
  bias: 'bias',
} as const satisfies Record<string, EnkryptDetectorId>;

const ENKRYPT_SUMMARY_DETECTOR_BY_NAME = new Map<string, EnkryptDetectorId>(
  Object.entries(ENKRYPT_SUMMARY_DETECTORS)
);

export function enkryptSummaryDetectorId(name: string): EnkryptDetectorId | undefined {
  return ENKRYPT_SUMMARY_DETECTOR_BY_NAME.get(name);
}

type EnkryptSharedDetectorDefaults = {
  [Id in EnkryptOutputDetectorId]: Omit<EnkryptOutputDetectors[Id], 'action'>;
};

/**
 * Per-detector settings that the default input detectors and the empty output detectors share,
 * so a default lives in one place. A new output detector fails the typecheck here. A fresh object
 * per call: callers set a detector on the result, and two calls must not share one.
 */
function enkryptDetectorDefaults(): EnkryptSharedDetectorDefaults {
  return {
    pii: { enabled: false, entities: [...ENKRYPT_CONFIGURABLE_PII_ENTITIES] },
    keyword_detector: { enabled: false, banned_keywords: [] },
    topic_detector: { enabled: false, topic: [] },
    policy_violation: {
      enabled: false,
      format: 'rules',
      policy_text: '',
      rules: [],
    },
    toxicity: { enabled: false },
    nsfw: { enabled: false },
    bias: { enabled: false },
  };
}

/**
 * The input detectors of an organization that enabled the guardrail without saving any: prompt
 * injection is logged, not blocked, and PII detection is off. When an admin turns PII detection on,
 * it starts at Log only: Enkrypt flags many identifiers in source code as personal data or
 * credentials (for example `access_token_encrypted` or type names), so blocking rejects ordinary
 * coding requests. Detectors without input controls stay off; see `enforcedEnkryptInputDetectors`.
 */
export function createDefaultEnkryptInputDetectors(): EnkryptInputDetectors {
  const defaults = enkryptDetectorDefaults();
  return {
    injection_attack: { enabled: true, action: 'log' },
    pii: { ...defaults.pii, action: 'log' },
    keyword_detector: { ...defaults.keyword_detector, action: 'block' },
    topic_detector: { ...defaults.topic_detector },
    policy_violation: { ...defaults.policy_violation, action: 'block' },
    toxicity: { ...defaults.toxicity },
    nsfw: { ...defaults.nsfw },
    bias: { ...defaults.bias, action: 'log' },
    sponge_attack: { enabled: false },
  };
}

/**
 * The input detectors admins can configure, in the order the page shows them. Policy violation
 * detection was configurable too; its support was removed, but may be re-added in the future.
 */
export const ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS = [
  'injection_attack',
  'pii',
] as const satisfies readonly EnkryptDetectorId[];

/**
 * The input detectors the gateway enforces: the configurable ones as saved and the defaults, which
 * turns them off, for every other one, whatever was saved for it. A detector without input controls
 * therefore never runs. PII detection only looks for the entities admins can select.
 */
export function enforcedEnkryptInputDetectors(
  detectors: EnkryptInputDetectors
): EnkryptInputDetectors {
  const enforced = createDefaultEnkryptInputDetectors();
  enforced.injection_attack = detectors.injection_attack;
  const entities = detectors.pii.entities.filter(isConfigurablePiiEntity);
  enforced.pii = {
    ...detectors.pii,
    enabled: detectors.pii.enabled && entities.length > 0,
    entities,
  };
  return enforced;
}

function isConfigurablePiiEntity(entity: EnkryptPiiEntity): entity is EnkryptConfigurablePiiEntity {
  return ENKRYPT_CONFIGURABLE_PII_ENTITIES.some(configurable => configurable === entity);
}

/**
 * The input detectors as saved. Prompt injection is saved with `action` only while it is set to
 * Log only, because versions from before the choice reject the key and then fail every scanned
 * request. A missing `action` reads as block, so a detector turned off resumes at Block. PII
 * detection always had an `action`; it is saved with only the entities admins can select.
 * Policy violation detection is saved off: its support was removed, and released mobile builds
 * still offer it, so a saved policy must not look enforced. It may be re-added in the future.
 */
export function storableEnkryptInputDetectors(
  detectors: EnkryptInputDetectors
): z.input<typeof EnkryptInputDetectorsSchema> {
  const { action, ...injectionAttack } = detectors.injection_attack;
  return {
    ...detectors,
    injection_attack:
      injectionAttack.enabled && action === 'log'
        ? { ...injectionAttack, action }
        : injectionAttack,
    pii: { ...detectors.pii, entities: detectors.pii.entities.filter(isConfigurablePiiEntity) },
    policy_violation: { ...detectors.policy_violation, enabled: false },
  };
}

export function enabledEnkryptDetectorIds(detectors: EnkryptInputDetectors): EnkryptDetectorId[] {
  return ENKRYPT_DETECTOR_IDS.filter(id => detectors[id].enabled);
}

export function blockingEnkryptDetectorIds(detectors: EnkryptInputDetectors): EnkryptDetectorId[] {
  return ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS.filter(id => {
    const detector = detectors[id];
    return detector.enabled && detector.action === 'block';
  });
}

/**
 * The output guardrail's detectors, all off. Output guardrails are no longer supported; the
 * organization guardrails API still answers with them for released mobile builds that read them.
 * Support may be re-added in the future.
 */
export function createEmptyEnkryptOutputDetectors(): EnkryptOutputDetectors {
  const defaults = enkryptDetectorDefaults();
  return {
    pii: { ...defaults.pii, action: 'block' },
    keyword_detector: { ...defaults.keyword_detector, action: 'block' },
    topic_detector: { ...defaults.topic_detector, action: 'block' },
    policy_violation: { ...defaults.policy_violation, action: 'block' },
    toxicity: { ...defaults.toxicity, action: 'block' },
    nsfw: { ...defaults.nsfw, action: 'block' },
    bias: { ...defaults.bias, action: 'block' },
  };
}

/**
 * The credential entities a `secrets` selection is sent as, as Enkrypt recommended. Enkrypt's own
 * `secrets` entity flags nearly any identifier, file name, hash or ID in coding-agent traffic, and
 * its generic `secret` entity does too.
 */
export const ENKRYPT_CREDENTIAL_ENTITIES = [
  'api_tokens',
  'aws_secret_key',
  'password',
  'api_key',
  'access_token',
  'recovery_code',
] as const;

/**
 * The personal data entities a `pii` selection is sent as. Enkrypt ignores its own `pii` and
 * `secrets` entities in a request that names any other entity, so `pii` cannot be sent next to the
 * credential entities.
 */
export const ENKRYPT_PERSONAL_DATA_ENTITIES = [
  'person_name',
  'email_address',
  'phone_number',
] as const;

const ENKRYPT_REQUEST_PII_ENTITIES = {
  pii: ENKRYPT_PERSONAL_DATA_ENTITIES,
  secrets: ENKRYPT_CREDENTIAL_ENTITIES,
  ip_address: ['ip_address'],
  url: ['url'],
} as const satisfies Record<EnkryptPiiEntity, readonly string[]>;

export type EnkryptDetectRequestPiiEntity =
  (typeof ENKRYPT_REQUEST_PII_ENTITIES)[EnkryptPiiEntity][number];

function toRequestPiiEntities(
  entities: readonly EnkryptPiiEntity[]
): EnkryptDetectRequestPiiEntity[] {
  return ENKRYPT_PII_ENTITIES.filter(entity => entities.includes(entity)).flatMap(
    entity => ENKRYPT_REQUEST_PII_ENTITIES[entity]
  );
}

/** The selected PII entities a request's entities were built from; see `toRequestPiiEntities`. */
export function selectedPiiEntities(
  entities: readonly EnkryptDetectRequestPiiEntity[]
): EnkryptPiiEntity[] {
  return ENKRYPT_PII_ENTITIES.filter(entity =>
    ENKRYPT_REQUEST_PII_ENTITIES[entity].some(requested => entities.includes(requested))
  );
}

type EnabledToggle = { enabled: true };

type EnkryptRequestPolicyRule = Omit<EnkryptPolicyRule, 'display_text'> & {
  display_text?: string;
  source: 'user';
  suggested: false;
};

/** The `detectors` object of Enkrypt's `POST /guardrails/detect` request. */
export type EnkryptDetectRequestDetectors = {
  injection_attack?: EnabledToggle & { need_explanation: false };
  pii?: EnabledToggle & { entities: EnkryptDetectRequestPiiEntity[] };
  keyword_detector?: EnabledToggle & { banned_keywords: string[] };
  topic_detector?: EnabledToggle & { topic: string[] };
  policy_violation?: EnabledToggle & { need_explanation: false } & (
      | { policy_text: string }
      | { rules: EnkryptRequestPolicyRule[] }
    );
  toxicity?: EnabledToggle;
  nsfw?: EnabledToggle;
  bias?: EnabledToggle;
  sponge_attack?: EnabledToggle;
};

function toRequestPolicyRule({
  display_text,
  ...rule
}: EnkryptPolicyRule): EnkryptRequestPolicyRule {
  return {
    ...rule,
    ...(display_text ? { display_text } : {}),
    source: 'user',
    suggested: false,
  };
}

/**
 * `policy_violation` is still mapped although no enforced detector set enables it any more: its
 * support was removed, but may be re-added in the future.
 *
 * Explanations are always disabled: they cost extra credits, never change the verdict, and return
 * prompt-derived text Kilo neither stores nor shows. `policy_violation` explains unless told not to.
 */
export function buildEnkryptDetectRequestDetectors(
  detectors: EnkryptInputDetectors
): EnkryptDetectRequestDetectors {
  const request: EnkryptDetectRequestDetectors = {};
  const on = { enabled: true } as const;
  const {
    injection_attack,
    pii,
    keyword_detector,
    topic_detector,
    policy_violation,
    toxicity,
    nsfw,
    bias,
    sponge_attack,
  } = detectors;

  if (injection_attack.enabled) request.injection_attack = { ...on, need_explanation: false };
  if (pii.enabled) request.pii = { ...on, entities: toRequestPiiEntities(pii.entities) };
  if (keyword_detector.enabled) {
    request.keyword_detector = { ...on, banned_keywords: keyword_detector.banned_keywords };
  }
  if (topic_detector.enabled) request.topic_detector = { ...on, topic: topic_detector.topic };
  if (policy_violation.enabled) {
    request.policy_violation =
      policy_violation.format === 'rules'
        ? { ...on, need_explanation: false, rules: policy_violation.rules.map(toRequestPolicyRule) }
        : { ...on, need_explanation: false, policy_text: policy_violation.policy_text };
  }
  if (toxicity.enabled) request.toxicity = on;
  if (nsfw.enabled) request.nsfw = on;
  if (bias.enabled) request.bias = on;
  if (sponge_attack.enabled) request.sponge_attack = on;
  return request;
}
