import type { ZodType } from 'zod';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  passkeyAuthenticationResponseSchema,
  passkeyRegistrationResponseSchema,
} from '@kilocode/uts-contracts';

/**
 * Request-boundary schemas for the WebAuthn responses the passkey routes accept.
 *
 * Verification stays with `@simplewebauthn/server`: `verifyRegistrationResponse`
 * and `verifyAuthenticationResponse` decode the client data, compare the
 * challenge, origin and rpId, and check the signature against the stored public
 * key. These schemas only make the type the routes hand to those helpers a
 * runtime fact, so a body that is not a WebAuthn response is refused as a bad
 * request instead of being asserted into one. The assertion schema is the
 * canonical one shared with the mobile app through `@kilocode/uts-contracts`.
 */

/** The `navigator.credentials.create()` result, JSON-encoded. */
export const registrationResponseSchema =
  passkeyRegistrationResponseSchema as unknown as ZodType<RegistrationResponseJSON>;

/** The `navigator.credentials.get()` result, JSON-encoded. */
export const authenticationResponseSchema =
  passkeyAuthenticationResponseSchema as unknown as ZodType<AuthenticationResponseJSON>;
