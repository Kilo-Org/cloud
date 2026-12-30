import { z } from 'zod';

/**
 * Shared WebAuthn passkey response boundaries for the browser and native apps.
 *
 * Verification stays with `@simplewebauthn/server` on the web app and the issuer. These schemas
 * only make the `AuthenticationResponseJSON` payload a runtime fact and normalize the shapes the
 * browser and the iOS `react-native-passkeys` bridge hand to sign-in.
 */

/** A WebAuthn binary member: base64url text, bounded at 8192 characters. */
export const passkeyBase64UrlSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(8192);

/** The WebAuthn authenticator transports the sign-in script and registration schema accept. */
export const PASSKEY_TRANSPORTS = [
  'ble',
  'hybrid',
  'internal',
  'nfc',
  'usb',
  'smart-card',
  'cable',
] as const;

/** A field a native bridge (iOS `react-native-passkeys`) reports as null when absent. */
export function optionalNativePasskeyField<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform(value => value ?? undefined);
}

export const passkeyAuthenticatorAttachmentSchema = optionalNativePasskeyField(
  z.enum(['platform', 'cross-platform'])
);

/**
 * Client extension outputs are opaque to the relying party: the verifier never reads them, and
 * their wire form differs from the browser's object type, so only presence as an object is
 * checked. Native bridges emit null for absent optional fields; absent outputs normalize to an
 * empty object.
 */
export const passkeyClientExtensionResultsSchema = z
  .custom<Record<string, unknown>>(
    value => typeof value === 'object' && value !== null && !Array.isArray(value)
  )
  .nullish()
  .transform(value => value ?? {});

/** The `navigator.credentials.get()` result, JSON-encoded. */
export const passkeyAuthenticationResponseSchema = z
  .strictObject({
    id: passkeyBase64UrlSchema,
    rawId: passkeyBase64UrlSchema.nullish(),
    type: z.literal('public-key'),
    authenticatorAttachment: passkeyAuthenticatorAttachmentSchema,
    clientExtensionResults: passkeyClientExtensionResultsSchema,
    response: z.strictObject({
      clientDataJSON: passkeyBase64UrlSchema,
      authenticatorData: passkeyBase64UrlSchema,
      signature: passkeyBase64UrlSchema,
      // A native authenticator may report an empty user handle, which means none and is dropped.
      userHandle: passkeyBase64UrlSchema
        .or(z.literal(''))
        .nullish()
        .transform(value => (value === null || value === '' ? undefined : value)),
      attestationObject: z.null().optional(),
    }),
  })
  .transform(({ id, rawId, type, authenticatorAttachment, clientExtensionResults, response }) => ({
    id,
    rawId: rawId ?? id,
    type,
    ...(authenticatorAttachment === undefined ? {} : { authenticatorAttachment }),
    clientExtensionResults,
    response: {
      clientDataJSON: response.clientDataJSON,
      authenticatorData: response.authenticatorData,
      signature: response.signature,
      ...(response.userHandle === undefined ? {} : { userHandle: response.userHandle }),
    },
  }));

/** The `navigator.credentials.create()` result, JSON-encoded. */
export const passkeyRegistrationResponseSchema = z.strictObject({
  id: passkeyBase64UrlSchema,
  rawId: passkeyBase64UrlSchema,
  type: z.literal('public-key'),
  authenticatorAttachment: passkeyAuthenticatorAttachmentSchema,
  clientExtensionResults: passkeyClientExtensionResultsSchema,
  response: z.strictObject({
    clientDataJSON: passkeyBase64UrlSchema,
    attestationObject: passkeyBase64UrlSchema,
    authenticatorData: optionalNativePasskeyField(passkeyBase64UrlSchema),
    transports: optionalNativePasskeyField(z.array(z.enum(PASSKEY_TRANSPORTS)).max(8)),
    publicKeyAlgorithm: optionalNativePasskeyField(z.number().int()),
    publicKey: optionalNativePasskeyField(passkeyBase64UrlSchema),
  }),
});
