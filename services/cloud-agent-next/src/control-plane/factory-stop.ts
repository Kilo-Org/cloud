import { z } from 'zod';

export const factoryStopFenceSchema = z.strictObject({
  grantId: z.uuid(),
  sandboxId: z.string().min(1),
  sessionId: z.string().min(1),
  kiloSessionId: z.string().min(1),
  attemptId: z.string().min(1).nullable(),
  allocationId: z.string().min(1).nullable(),
  deniedAt: z.number().int().nonnegative(),
  grantDenied: z.literal(true).optional(),
});

export type FactoryStopFence = z.infer<typeof factoryStopFenceSchema>;
export type FactoryStopResult = 'confirmed' | 'pending' | 'not_owned';
