import {
  type EnkryptDetectorChoice,
  type EnkryptGuardrailsFormDraft,
  EnkryptGuardrailsFormDraftSchema,
  ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS as SHARED_ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS,
  ENKRYPT_PII_GROUPS as SHARED_ENKRYPT_PII_GROUPS,
} from '@kilocode/app-shared/organizations';
import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';
import { z } from 'zod';

/*
 * Output guardrails (scanning model responses) and policy violation detection are no longer
 * supported: the gateway never runs them and the screen neither shows nor sends them. The server
 * still answers with a disabled `output`, which this module ignores, and the saved policy violation
 * detector travels back unchanged. Support may be re-added in the future.
 */

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type RouterInputs = inferRouterInputs<MobileRouter>;

/** What `organizations.guardrails.get` answers, before the screen splits it into a draft. */
export type OrgGuardrails = RouterOutputs['organizations']['guardrails']['get'];
export type OrgGuardrailsInputDetectors = OrgGuardrails['detectors'];
export type OrgGuardrailsConfig = Omit<
  OrgGuardrails,
  | 'groups'
  | 'version'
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

export type PiiGroup = OrgGuardrailsInputDetectors['pii']['groups'][number];

/**
 * The input detectors the page configures. The gateway enforces only these two
 * and turns every other input detector off whatever was saved
 * (`enforcedEnkryptInputDetectors` in web-shared), so the screen does not offer
 * the rest.
 */
export const INPUT_DETECTOR_IDS =
  SHARED_ENKRYPT_CONFIGURABLE_INPUT_DETECTOR_IDS satisfies readonly (keyof OrgGuardrailsInputDetectors)[];

export type InputDetectorId = (typeof INPUT_DETECTOR_IDS)[number];

export const PII_GROUPS = SHARED_ENKRYPT_PII_GROUPS satisfies readonly PiiGroup[];

export type GuardrailsDraft = EnkryptGuardrailsFormDraft & { version?: string };

type GuardrailsDraftDetectorsMatch = [GuardrailsDraft['detectors']] extends [
  OrgGuardrailsInputDetectors,
]
  ? [OrgGuardrailsInputDetectors] extends [GuardrailsDraft['detectors']]
    ? true
    : never
  : never;
const _guardrailsDraftDetectorsMatch: GuardrailsDraftDetectorsMatch = true;
void _guardrailsDraftDetectorsMatch;

const StoredGuardrailsDraftSchema = EnkryptGuardrailsFormDraftSchema.extend({
  version: z.string().length(64).optional(),
});

/**
 * Runtime shape guard for a stored guardrails draft. A value another build
 * wrote, or a foreign entry under this key, stays stored instead of seeding the
 * form with fields it cannot render.
 */
export function isGuardrailsFormDraft(value: unknown): value is GuardrailsDraft {
  return StoredGuardrailsDraftSchema.safeParse(value).success;
}

/**
 * The reasons a draft cannot be saved, in the order the screen reports them.
 * They name the server's own refusals (`EnkryptInputDetectorsSchema` in
 * `packages/db/src/schema-types.ts` and the router's detector check), so a
 * refused save never reaches the round trip.
 */
export type GuardrailsIssue = 'inputDetectorRequired' | 'piiGroupRequired';

export function toDraft(
  config: OrgGuardrailsConfig & { version?: string },
  version?: string
): GuardrailsDraft {
  const resolvedVersion = version ?? config.version;
  return {
    inputEnabled: config.enabled,
    groupId: config.group_id,
    detectors: config.detectors,
    ...(resolvedVersion === undefined ? {} : { version: resolvedVersion }),
  };
}

export function fromDraft(draft: GuardrailsDraft): OrgGuardrailsConfig {
  return {
    enabled: draft.inputEnabled,
    group_id: draft.groupId,
    detectors: draft.detectors,
  };
}

export type DetectorChoice = EnkryptDetectorChoice;

export {
  detectorChoice,
  hasBlockingDetector,
  withInputDetectorChoice,
} from '@kilocode/app-shared/organizations';

/** The mutation input a draft saves. It never carries an `output` guardrail. */
export function buildUpdateInput(draft: GuardrailsDraft): OrgGuardrailsUpdate {
  const config = fromDraft(draft);
  return draft.version === undefined ? config : { ...config, expected_version: draft.version };
}
