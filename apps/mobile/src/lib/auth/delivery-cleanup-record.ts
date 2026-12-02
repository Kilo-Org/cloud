import { z } from 'zod';

const version = z.object({ id: z.string(), updatedAt: z.string() });

export const deliveryCleanupSchema = z.object({
  expo: version.nullable().optional(),
  activity: z.array(version.extend({ token: z.string() })).optional(),
});

export type DeliveryCleanup = z.infer<typeof deliveryCleanupSchema>;
