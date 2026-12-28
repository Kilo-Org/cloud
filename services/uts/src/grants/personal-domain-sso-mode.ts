import { z } from 'zod';

/** How a personal grant treats a primary-email domain requiring unproven SSO. */
export const PersonalDomainSsoModeSchema = z.enum(['observe', 'enforce']);
export type PersonalDomainSsoMode = z.infer<typeof PersonalDomainSsoModeSchema>;
export const DEFAULT_PERSONAL_DOMAIN_SSO_MODE: PersonalDomainSsoMode = 'observe';
export const resolvePersonalDomainSsoMode = (mode?: PersonalDomainSsoMode): PersonalDomainSsoMode =>
  mode ?? DEFAULT_PERSONAL_DOMAIN_SSO_MODE;
