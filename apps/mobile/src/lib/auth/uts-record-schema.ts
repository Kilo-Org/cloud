import { UTS_REFRESH_TOKEN_PREFIX } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { deliveryCleanupSchema } from './delivery-cleanup-record';

export const refreshGrantSchema = z
  .string()
  .regex(new RegExp(`^${UTS_REFRESH_TOKEN_PREFIX}[A-Za-z0-9_-]{65}$`));

export const nativeWidgetKeySchema = z
  .string()
  .regex(
    /^native:(development|staging|production):[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  );

export const mobileGrantRecordSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant'),
    key: z.union([z.string().regex(/^[a-f0-9]{64}$/), nativeWidgetKeySchema]),
    refreshToken: refreshGrantSchema,
    boundUserId: z.string().min(1).optional(),
    legacyRetired: z.literal(true).optional(),
    legacyCleanupPending: z.literal(true).optional(),
    deliveryCleanup: deliveryCleanupSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('revoking'),
    refreshToken: refreshGrantSchema,
    key: nativeWidgetKeySchema.optional(),
    legacyRetired: z.literal(true).optional(),
    legacyCleanupPending: z.literal(true).optional(),
    legacyAllowed: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('retired'), legacyCleanupPending: z.literal(true).optional() }),
]);
