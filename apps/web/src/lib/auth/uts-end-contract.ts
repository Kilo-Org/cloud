import { z } from 'zod';
export const utsEndReceiptSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const utsEndRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('prepare'),
    revokeAllBrowsers: z.boolean(),
    expectedUserId: z.string().min(1).max(255).optional(),
    pendingEndOnly: z.literal(true).optional(),
  }),
  z.strictObject({ action: z.literal('commit'), receipt: utsEndReceiptSchema }),
]);
export type UtsEndRequest = z.infer<typeof utsEndRequestSchema>;
export const utsEndEndedResponseSchema = z.strictObject({ status: z.literal('ended') });
export const utsEndPreparedResponseSchema = z.strictObject({
  status: z.literal('prepared'),
  receipt: utsEndReceiptSchema,
});
export const utsEndNothingPendingResponseSchema = z.strictObject({
  status: z.literal('nothing_pending'),
});
export type UtsEndEndedResponse = z.infer<typeof utsEndEndedResponseSchema>;
export type UtsEndPreparedResponse = z.infer<typeof utsEndPreparedResponseSchema>;
export type UtsEndNothingPendingResponse = z.infer<typeof utsEndNothingPendingResponseSchema>;
