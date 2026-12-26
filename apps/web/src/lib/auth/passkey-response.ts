import * as z from 'zod';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  optionalNativePasskeyField,
  passkeyAuthenticatorAttachmentSchema,
  passkeyAuthenticationResponseSchema,
  passkeyClientExtensionResultsSchema,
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

/** A base64url member: non-empty text. The verifier decodes it and bounds it. */
const base64UrlStringSchema = z.string().min(1);

/** The `navigator.credentials.create()` result, JSON-encoded. */
export const registrationResponseSchema = z.object({
  id: base64UrlStringSchema,
  rawId: base64UrlStringSchema,
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: base64UrlStringSchema,
    attestationObject: base64UrlStringSchema,
    authenticatorData: optionalNativePasskeyField(base64UrlStringSchema),
    transports: optionalNativePasskeyField(z.array(z.string())),
    publicKeyAlgorithm: optionalNativePasskeyField(z.number().int()),
    publicKey: optionalNativePasskeyField(base64UrlStringSchema),
  }),
  authenticatorAttachment: passkeyAuthenticatorAttachmentSchema,
  clientExtensionResults: passkeyClientExtensionResultsSchema,
}) as unknown as z.ZodType<RegistrationResponseJSON>;

/** The `navigator.credentials.get()` result, JSON-encoded. */
export const authenticationResponseSchema =
  passkeyAuthenticationResponseSchema as unknown as z.ZodType<AuthenticationResponseJSON>;
