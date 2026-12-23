import { z } from 'zod';
import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { hasBitbucketWorkspaceDisconnectingMetadata } from './metadata';

const CanonicalWorkspaceUuidSchema = z
  .string()
  .uuid()
  .refine(value => value === value.toLowerCase());

export const BitbucketWorkspaceSlugSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9][a-z0-9_.-]*$/);

export type BitbucketWorkspaceIdentity = {
  uuid: string;
  slug: string;
};

/** Bitbucket sends workspace UUIDs with braces; the broker takes the canonical form. */
export function canonicalizeBitbucketWorkspaceUuid(
  value: string | null | undefined
): string | null {
  if (!value) return null;
  const withoutBraces = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
  const parsed = CanonicalWorkspaceUuidSchema.safeParse(withoutBraces.toLowerCase());
  return parsed.success ? parsed.data : null;
}

export function parseBitbucketWorkspaceIdentity(
  integration: Pick<PlatformIntegration, 'platform_account_id' | 'platform_account_login'>
): BitbucketWorkspaceIdentity | null {
  const uuid = canonicalizeBitbucketWorkspaceUuid(integration.platform_account_id);
  const slug = BitbucketWorkspaceSlugSchema.safeParse(integration.platform_account_login);
  if (!uuid || !slug.success) return null;
  return { uuid, slug: slug.data };
}

export function isEligibleBitbucketWorkspaceIntegration(
  integration: Pick<
    PlatformIntegration,
    | 'platform'
    | 'integration_type'
    | 'owned_by_organization_id'
    | 'owned_by_user_id'
    | 'platform_installation_id'
    | 'integration_status'
    | 'suspended_at'
    | 'auth_invalid_at'
    | 'github_disconnected_at'
    | 'metadata'
  >,
  organizationId: string
): boolean {
  return (
    integration.platform === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM &&
    integration.integration_type === BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE &&
    integration.owned_by_organization_id === organizationId &&
    integration.owned_by_user_id === null &&
    integration.platform_installation_id === null &&
    integration.integration_status === 'active' &&
    integration.suspended_at === null &&
    integration.auth_invalid_at === null &&
    integration.github_disconnected_at === null &&
    !hasBitbucketWorkspaceDisconnectingMetadata(integration.metadata)
  );
}
