import * as z from 'zod';

/**
 * Single source of truth for the org/user owner discriminator.
 *
 * Features supply only their ID validators and any extra fields so the
 * discriminator literals (`type: 'user' | 'org'`) and shape are declared once.
 */
export type OwnerType = 'user' | 'org';

export type Owner = { type: 'user'; id: string } | { type: 'org'; id: string };

export function createOwnerSchema<
  TUserId extends z.ZodType<string>,
  TOrgId extends z.ZodType<string>,
  TExtra extends z.ZodRawShape = {},
>(options: { userId: TUserId; orgId: TOrgId; extra?: TExtra }) {
  const extra = (options.extra ?? {}) as TExtra;
  return z.discriminatedUnion('type', [
    z.object({ type: z.literal('user'), id: options.userId, ...extra }),
    z.object({ type: z.literal('org'), id: options.orgId, ...extra }),
  ]);
}
