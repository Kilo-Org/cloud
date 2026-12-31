/**
 * Canonical `{ challengeId, options }` response envelope shared by passkey
 * registration, sign-in, and step-up routes and their web/mobile clients.
 *
 * Requiring a non-empty challenge id and a non-null, non-array options object
 * keeps malformed responses from reaching WebAuthn APIs while letting each
 * caller supply its own stricter options schema.
 */

import { z } from 'zod';

const passkeyOptionsObjectSchema = z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value)
);

/** Build the shared envelope schema around a caller-specific options schema. */
export function createPasskeyOptionsResponseSchema<T extends z.ZodType>(optionsSchema: T) {
  return z.object({
    challengeId: z.string().min(1),
    options: optionsSchema,
  });
}

/** Generic envelope for routes/clients that hand options through verbatim. */
export const passkeyOptionsEnvelopeSchema = createPasskeyOptionsResponseSchema(
  passkeyOptionsObjectSchema
);

export type PasskeyOptionsEnvelope<Options = Record<string, unknown>> = {
  challengeId: string;
  options: Options;
};
