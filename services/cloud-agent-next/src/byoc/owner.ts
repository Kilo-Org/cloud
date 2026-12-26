import {
  awsSetupOwnerKey,
  awsSetupOwnerSchema,
  type AwsSetupOwner as CanonicalAwsSetupOwner,
} from '@kilocode/worker-utils/aws-onboarding';

export const byocOwnerSchema = awsSetupOwnerSchema;
export type AwsSetupOwner = CanonicalAwsSetupOwner;
export type ByocOwner = CanonicalAwsSetupOwner;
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

export const byocOwnerKey = awsSetupOwnerKey;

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
