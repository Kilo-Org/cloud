import {
  enkryptGuardrailsConfigKey,
  enkryptGuardrailsConfigsEqual,
} from '@kilocode/app-shared/organizations';

import {
  fromDraft,
  type GuardrailsDraft,
  type OrgGuardrailsConfig,
} from '@/lib/organization/guardrails-draft';

/**
 * A configuration's identity by content, for the dirty check and for noticing a
 * refetch that moved the baseline.
 */
export function configKey(config: OrgGuardrailsConfig): string {
  return enkryptGuardrailsConfigKey(config);
}

export function draftsEqual(a: GuardrailsDraft, b: GuardrailsDraft): boolean {
  return enkryptGuardrailsConfigsEqual(fromDraft(a), fromDraft(b));
}
