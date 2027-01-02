import { z } from 'zod';

/**
 * Canonical `{ challengeId, options }` envelope for passkey options responses.
 *
 * Kept runtime-neutral so web routes, browser flows, and mobile clients enforce
 * one shape: a non-empty challenge id and a non-null, non-array object for the
 * options the server minted.
 */
export const passkeyOptionsRecordSchema = z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value)
);

export function passkeyOptionsEnvelopeSchema<TOptionsSchema extends z.ZodTypeAny>(
  optionsSchema: TOptionsSchema
) {
  return z.object({
    challengeId: z.string().min(1),
    options: optionsSchema,
  });
}

export const passkeyOptionsResponseSchema = passkeyOptionsEnvelopeSchema(
  passkeyOptionsRecordSchema
);

export type PasskeyOptionsEnvelope<TOptions = Record<string, unknown>> = {
  challengeId: string;
  options: TOptions;
};
