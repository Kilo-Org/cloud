import { z } from 'zod';

/**
 * Shared WebAuthn passkey response boundaries for the browser and native apps.
 *
 * Verification stays with `@simplewebauthn/server` on the web app and the issuer. These schemas
 * only make the `AuthenticationResponseJSON` payload a runtime fact and normalize the shapes the
 * browser and the iOS `react-native-passkeys` bridge hand to sign-in.
 */

/** A WebAuthn binary member: non-empty base64url text. The verifier decodes it and bounds it. */
const passkeyBufferSchema = z.string().min(1);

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
  return z.preprocess(value => (value === null ? undefined : value), schema.optional());
}

/** WebAuthn options as the platform API JSON object: non-null and not an array. */
export const passkeyOptionsObjectSchema = z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value)
);

/** A passkey route's `{ challengeId, options }` answer, with the route's options schema. */
export function createPasskeyOptionsResponseSchema<T extends z.ZodType>(optionsSchema: T) {
  return z.object({
    challengeId: z.string().min(1),
    options: optionsSchema,
  });
}

/** The shared passkey options response envelope for clients that do not narrow the options. */
export const passkeyOptionsResponseSchema = createPasskeyOptionsResponseSchema(
  passkeyOptionsObjectSchema
);

export type PasskeyOptionsResponse<Options = Record<string, unknown>> = {
  challengeId: string;
  options: Options;
};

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
  .object({
    id: passkeyBufferSchema,
    rawId: passkeyBufferSchema.nullish(),
    type: z.literal('public-key'),
    authenticatorAttachment: passkeyAuthenticatorAttachmentSchema,
    clientExtensionResults: passkeyClientExtensionResultsSchema,
    response: z.object({
      clientDataJSON: passkeyBufferSchema,
      authenticatorData: passkeyBufferSchema,
      signature: passkeyBufferSchema,
      // The verifier ignores a user handle it cannot use, and a native authenticator may report
      // an empty one, so any string is accepted here and null or empty is dropped.
      userHandle: z
        .string()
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
