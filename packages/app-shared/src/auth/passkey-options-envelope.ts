import * as z from 'zod';

/**
 * The `{ challengeId, options }` response envelope returned by every passkey
 * ceremony route. Callers that know a stricter WebAuthn options shape extend
 * this schema; the envelope itself requires a non-empty challenge id and a
 * plain object options payload.
 */
export const passkeyOptionsEnvelopeSchema = z.object({
  challengeId: z.string().min(1),
  options: z.record(z.string(), z.unknown()),
});

export type PasskeyOptionsEnvelope<TOptions = Record<string, unknown>> = Omit<
  z.infer<typeof passkeyOptionsEnvelopeSchema>,
  'options'
> & { options: TOptions };
