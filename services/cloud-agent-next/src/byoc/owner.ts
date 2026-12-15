import { z } from 'zod';

export const byocOwnerSchema = z.union([
  z.object({ organizationId: z.uuid(), userId: z.never().optional() }),
  z.object({ organizationId: z.never().optional(), userId: z.string().min(1) }),
]);
export type ByocOwner = z.infer<typeof byocOwnerSchema>;
export type ByocSource = ByocOwner & { credentialId: string };

export function byocOwnerFields(owner: ByocOwner): ByocOwner {
  return owner.organizationId !== undefined
    ? { organizationId: owner.organizationId }
    : { userId: owner.userId };
}

/**
 * Whether two sources name the same credential of the same owner. Stored and requested sources
 * differ in shape (a stored binding source also carries `kind`), so compare identity, not JSON.
 */
export function sameByocSource(left: ByocSource, right: ByocSource): boolean {
  if (left.credentialId !== right.credentialId) return false;
  if (left.organizationId !== undefined && right.organizationId !== undefined) {
    return left.organizationId === right.organizationId;
  }
  if (left.userId !== undefined && right.userId !== undefined) {
    return left.userId === right.userId;
  }
  return false;
}

export function byocOwnerKey(owner: ByocOwner): string {
  return owner.organizationId ?? `user:${owner.userId}`;
}

export function enrolledByocOwner(
  ids: string | undefined,
  owner: { userId?: string; orgId?: string }
): ByocOwner | undefined {
  const id = owner.orgId ?? owner.userId;
  if (!id) return undefined;
  const entries = (ids ?? '').split(',').map(value => value.trim());
  if (!entries.includes('*') && !entries.includes(id)) return undefined;
  return owner.orgId !== undefined ? { organizationId: owner.orgId } : { userId: id };
}
