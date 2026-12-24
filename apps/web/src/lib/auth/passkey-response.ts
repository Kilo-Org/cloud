import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { AuthenticationResponseSchema, RegistrationResponseSchema } from '@kilocode/uts-contracts';
import type * as z from 'zod';

/**
 * Request-boundary schemas for the WebAuthn responses the passkey routes accept.
 *
 * Verification stays with `@simplewebauthn/server`: `verifyRegistrationResponse`
 * and `verifyAuthenticationResponse` decode the client data, compare the
 * challenge, origin and rpId, and check the signature against the stored public
 * key. These schemas only make the type the routes hand to those helpers a
 * runtime fact, so a body that is not a WebAuthn response is refused as a bad
 * request instead of being asserted into one.
 *
 * The schemas themselves live in `@kilocode/uts-contracts` so web, the issuer
 * service, and mobile share one native-null normalization boundary.
 */
export const registrationResponseSchema =
  RegistrationResponseSchema as unknown as z.ZodType<RegistrationResponseJSON>;

export const authenticationResponseSchema =
  AuthenticationResponseSchema as unknown as z.ZodType<AuthenticationResponseJSON>;
