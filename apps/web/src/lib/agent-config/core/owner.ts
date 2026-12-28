import * as z from 'zod';
import { createOwnerSchema } from '@/lib/owner';

/**
 * Owner of an automation run (code review): an
 * organization or a personal user. `id` is the owner key (organization UUID or
 * user id); `userId` is the Kilo user the run is attributed to (the org bot
 * user, or the requester when the organization has no bot user yet, or the
 * personal user itself).
 */
export const OwnerSchema = createOwnerSchema({
  orgId: z.string().uuid(),
  userId: z.string(),
  extra: { userId: z.string() },
});

export type Owner = z.infer<typeof OwnerSchema>;
