import { z } from 'zod';

/**
 * The authentication context class references (`acr`, OIDC Core 1.0 section 2, RFC 9470) UTS
 * honors in `acr_values` and states in its tokens. Two ordered levels: `aal1` is any sign-in;
 * `aal2` is a phishing-resistant one (a passkey sign-in or a passkey step-up of the session), the
 * level a step-up challenge asks for.
 */
export const UTS_ACR_AAL1 = 'urn:kilocode:acr:aal1';
export const UTS_ACR_AAL2 = 'urn:kilocode:acr:aal2';

/** Weakest first: a value's index is its level. */
export const UTS_ACR_VALUES = [UTS_ACR_AAL1, UTS_ACR_AAL2] as const;
export const UtsAcrSchema = z.enum(UTS_ACR_VALUES);
export type UtsAcr = z.infer<typeof UtsAcrSchema>;

/** The level a sign-in's `amr` reaches: a passkey proof reaches `aal2`, any other method `aal1`. */
export function acrOfAmr(amr: readonly string[]): UtsAcr {
  return amr.includes('passkey') ? UTS_ACR_AAL2 : UTS_ACR_AAL1;
}

/** Whether a sign-in at `achieved` satisfies a request for `required`: a higher level does. */
export function acrSatisfies(achieved: UtsAcr, required: UtsAcr): boolean {
  return UTS_ACR_VALUES.indexOf(achieved) >= UTS_ACR_VALUES.indexOf(required);
}
