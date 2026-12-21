import { z } from 'zod';

export const byocOwnerSchema = z.union([
  z.object({ organizationId: z.uuid(), userId: z.never().optional() }),
  z.object({ organizationId: z.never().optional(), userId: z.string().min(1) }),
]);
export type ByocOwner = z.infer<typeof byocOwnerSchema>;
export type ByocSource = ByocOwner & { credentialId: string };

/**
 * Enrolls every organization and no personal account: `BYOC_AWS_IDS=org:*`.
 * A bare `*` still enrolls both owner kinds. No allowlist in this service had an
 * organization-only token, so this one extends the repository's existing `org:`
 * scope prefix instead of inventing a second spelling.
 */
export const ALL_ORGANIZATIONS = 'org:*';

export function byocOwnerFields(owner: ByocOwner): ByocOwner {
  return owner.organizationId !== undefined
    ? { organizationId: owner.organizationId }
    : { userId: owner.userId };
}

export function byocOwnerKey(owner: ByocOwner): string {
  return owner.organizationId ?? `user:${owner.userId}`;
}

/**
 * The owner's enrollment for a BYOC allowlist. Each entry is a user ID or an
 * organization ID; `*` enrolls every owner, and `org:*` enrolls every
 * organization while personal accounts stay gated.
 */
export function enrolledByocOwner(
  ids: string | undefined,
  owner: { userId?: string; orgId?: string }
): ByocOwner | undefined {
  const id = owner.orgId ?? owner.userId;
  if (!id) return undefined;
  const entries = (ids ?? '').split(',').map(value => value.trim());
  const allOrganizations = owner.orgId !== undefined && entries.includes(ALL_ORGANIZATIONS);
  if (!entries.includes('*') && !entries.includes(id) && !allOrganizations) return undefined;
  return owner.orgId !== undefined ? { organizationId: owner.orgId } : { userId: id };
}
