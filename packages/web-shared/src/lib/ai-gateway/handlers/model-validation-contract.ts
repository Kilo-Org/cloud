import * as z from 'zod';

export const ModelValidationRequestSchema = z.looseObject({
  modelId: z.string().trim().regex(/\S/),
});

export type ModelValidationRequest = z.infer<typeof ModelValidationRequestSchema>;

export const ModelValidationResponseSchema = z.union([
  z.object({ valid: z.literal(true) }),
  z.object({ valid: z.literal(false), reason: z.literal('unavailable') }),
]);

export type ModelValidationResponse = z.infer<typeof ModelValidationResponseSchema>;

export function modelValidationResponse(available: boolean): ModelValidationResponse {
  return available ? { valid: true } : { valid: false, reason: 'unavailable' };
}
