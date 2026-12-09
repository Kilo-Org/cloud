import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';
import * as z from 'zod';

/*
 * Output guardrails (scanning model responses) and policy violation detection are no longer
 * supported: the gateway never runs them and the screen neither shows nor sends them. The server
 * still answers with a disabled `output` for released app builds, which this module ignores, and the
 * saved policy violation detector travels back unchanged. Support may be re-added in the future.
 */

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type RouterInputs = inferRouterInputs<MobileRouter>;

/** What `organizations.guardrails.get` answers, before the screen splits it into a draft. */
export type OrgGuardrails = RouterOutputs['organizations']['guardrails']['get'];
export type OrgGuardrailsInputDetectors = OrgGuardrails['detectors'];
export type OrgGuardrailsConfig = Omit<
  OrgGuardrails,
  | 'groups'
  | 'output'
  | 'output_available'
  | 'invalid_saved_detectors'
  | 'invalid_saved_output_detectors'
>;
export type OrgGuardrailsGroup = OrgGuardrails['groups'][number];

/** The update input without the organization id, which the hook adds. */
export type OrgGuardrailsUpdate = Omit<
  RouterInputs['organizations']['guardrails']['update'],
  'organizationId'
>;

export type PiiEntity = OrgGuardrailsInputDetectors['pii']['entities'][number];
export type DetectorAction = OrgGuardrailsInputDetectors['injection_attack']['action'];

/**
 * The input detectors the page configures. The gateway enforces only these two
 * and turns every other input detector off whatever was saved
 * (`enforcedEnkryptInputDetectors` in web-shared), so the screen does not offer
 * the rest.
 */
export const INPUT_DETECTOR_IDS = [
  'injection_attack',
  'pii',
] as const satisfies readonly (keyof OrgGuardrailsInputDetectors)[];

export type InputDetectorId = (typeof INPUT_DETECTOR_IDS)[number];

/**
 * The PII entities the page offers, the server's `ENKRYPT_CONFIGURABLE_PII_ENTITIES`
 * (`packages/db/src/schema-types.ts`). Mobile cannot import the db package, and
 * the server refuses a save that selects any other entity.
 */
export const PII_ENTITIES = ['pii', 'secrets'] as const satisfies readonly PiiEntity[];

export type GuardrailsDraft = {
  inputEnabled: boolean;
  groupId: string | null;
  detectors: OrgGuardrailsInputDetectors;
};

// The stored draft's shape, field by field. It is deliberately a shape check
// and not a policy check: `guardrailsIssues` owns the limits (no entity
// selected for PII), so a draft that arrived from another build and breaks a
// limit still loads and the form reports the reason on Save. Every
// detector's `enabled` flag and every action a detector chooses are checked
// against the server's own two actions; the remaining fields are checked for
// presence and type only. A draft stored by a build that still had output
// guardrails keeps its extra fields, which nothing reads.
const formDraftActionSchema = z.enum(['log', 'block']);
const formDraftToggleDetectorSchema = z.object({ enabled: z.boolean() });
const formDraftActionDetectorSchema = z.object({
  enabled: z.boolean(),
  action: formDraftActionSchema,
});
const formDraftPiiDetectorSchema = formDraftActionDetectorSchema.extend({
  entities: z.array(z.string()),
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
 * them all back: `INPUT_DETECTOR_IDS` is the two the page configures and the
 * gateway enforces, and the rest travel unchanged.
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

const formDraftSchema = z.object({
  inputEnabled: z.boolean(),
  groupId: z.string().nullable(),
  detectors: formDraftInputDetectorsSchema,
});

/**
 * Runtime shape guard for a stored guardrails draft. A value another build
 * wrote, or a foreign entry under this key, stays stored instead of seeding the
 * form with fields it cannot render.
 */
export function isGuardrailsFormDraft(value: unknown): value is GuardrailsDraft {
  return formDraftSchema.safeParse(value).success;
}

/**
 * The reasons a draft cannot be saved, in the order the screen reports them.
 * They name the server's own refusals (`EnkryptInputDetectorsSchema` in
 * `packages/db/src/schema-types.ts` and the router's detector check), so a
 * refused save never reaches the round trip.
 */
export type GuardrailsIssue = 'inputDetectorRequired' | 'piiEntityRequired';

function configurablePiiEntities(
  detectors: OrgGuardrailsInputDetectors
): OrgGuardrailsInputDetectors {
  return {
    ...detectors,
    pii: {
      ...detectors.pii,
      entities: detectors.pii.entities.filter(entity => PII_ENTITIES.some(own => own === entity)),
    },
  };
}

/**
 * The page offers personal data and credentials only, and the server refuses a
 * save that selects another entity. A configuration from before that limit may
 * still hold IP addresses or URLs, which the gateway never looks for, so they
 * are dropped here instead of failing the first save.
 */
export function toDraft(config: OrgGuardrailsConfig): GuardrailsDraft {
  return {
    inputEnabled: config.enabled,
    groupId: config.group_id,
    detectors: configurablePiiEntities(config.detectors),
  };
}

export function fromDraft(draft: GuardrailsDraft): OrgGuardrailsConfig {
  return {
    enabled: draft.inputEnabled,
    group_id: draft.groupId,
    detectors: configurablePiiEntities(draft.detectors),
  };
}

export type DetectorChoice = 'off' | DetectorAction;

export function detectorChoice(detector: {
  enabled: boolean;
  action: DetectorAction;
}): DetectorChoice {
  return detector.enabled ? detector.action : 'off';
}

/**
 * A detector saved while off carries the action it resumes with: Block for prompt injection, and
 * Log only for PII, because Enkrypt flags many identifiers in source code as personal data or
 * credentials.
 */
export function withInputDetectorChoice(
  detectors: OrgGuardrailsInputDetectors,
  id: InputDetectorId,
  choice: DetectorChoice
): OrgGuardrailsInputDetectors {
  const detector = detectors[id];
  return {
    ...detectors,
    [id]:
      choice === 'off'
        ? { ...detector, enabled: false, action: id === 'pii' ? 'log' : 'block' }
        : { ...detector, enabled: true, action: choice },
  };
}

/**
 * Kilo Default's detector selection and actions: prompt injection on and
 * logged, PII off and resuming at Log only. Every detector the page does not configure is turned off,
 * and the reader's keywords, topics and policy survive; the preset only turns
 * them off.
 */
export function applyKiloDefaultPreset(
  detectors: OrgGuardrailsInputDetectors
): OrgGuardrailsInputDetectors {
  return {
    ...detectors,
    injection_attack: { enabled: true, action: 'log' },
    pii: { ...detectors.pii, enabled: false, action: 'log' },
    keyword_detector: { ...detectors.keyword_detector, enabled: false },
    topic_detector: { ...detectors.topic_detector, enabled: false },
    policy_violation: { ...detectors.policy_violation, enabled: false, action: 'log' },
    toxicity: { enabled: false },
    nsfw: { enabled: false },
    bias: { ...detectors.bias, enabled: false, action: 'log' },
    sponge_attack: { enabled: false },
  };
}

/** The mutation input a draft saves. It never carries an `output` guardrail. */
export function buildUpdateInput(draft: GuardrailsDraft): OrgGuardrailsUpdate {
  return fromDraft(draft);
}
