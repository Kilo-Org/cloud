import { UTS_REFRESH_TOKEN_PREFIX } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { deliveryCleanupSchema } from './delivery-cleanup-record';

export const refreshGrantSchema = z
  .string()
  .regex(new RegExp(`^${UTS_REFRESH_TOKEN_PREFIX}[A-Za-z0-9_-]{65}$`));

export const mobileGrantRecordSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant'),
    key: z.string().regex(/^[a-f0-9]{64}$/),
    refreshToken: refreshGrantSchema,
    boundUserId: z.string().min(1).optional(),
    legacyRetired: z.literal(true).optional(),
    legacyCleanupPending: z.literal(true).optional(),
    deliveryCleanup: deliveryCleanupSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('revoking'),
    refreshToken: refreshGrantSchema,
    legacyRetired: z.literal(true).optional(),
    legacyCleanupPending: z.literal(true).optional(),
    legacyAllowed: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('retired'), legacyCleanupPending: z.literal(true).optional() }),
]);
