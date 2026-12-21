import { z } from 'zod';

/** The allowed values of `UTS_PERSONAL_DOMAIN_SSO_MODE`, the personal-grant SSO policy switch. */
export const PERSONAL_DOMAIN_SSO_MODES = ['observe', 'enforce'] as const;

/** Personal-grant domain-SSO handling: `observe` logs the cohort, `enforce` refuses the grant. */
export const personalDomainSsoModeSchema = z.enum(PERSONAL_DOMAIN_SSO_MODES);

export type PersonalDomainSsoMode = z.infer<typeof personalDomainSsoModeSchema>;

/** Absent configuration keeps the personal domain-SSO check observing. */
export const DEFAULT_PERSONAL_DOMAIN_SSO_MODE: PersonalDomainSsoMode = 'observe';

/** Resolves an absent personal domain-SSO mode to the shared default. */
export function resolvePersonalDomainSsoMode(
  mode: PersonalDomainSsoMode | undefined
): PersonalDomainSsoMode {
  return mode ?? DEFAULT_PERSONAL_DOMAIN_SSO_MODE;
}
