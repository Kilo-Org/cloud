import 'server-only';

import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  parseBitbucketWorkspaceIdentity,
  type BitbucketWorkspaceIdentity,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';

/**
 * The single predicate for whether an integration may serve as the
 * organization-owned Bitbucket Workspace Access Token integration. Health
 * (active status, no suspension, no invalid authorization) is delegated to
 * `isPlatformIntegrationHealthy` so every Bitbucket path enforces the same
 * rules.
 */
export function isEligibleBitbucketWorkspaceIntegration(
  integration: PlatformIntegration | null | undefined,
  organizationId: string
): integration is PlatformIntegration {
  return (
    integration != null &&
    integration.platform === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM &&
    integration.integration_type === BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE &&
    integration.owned_by_organization_id === organizationId &&
    integration.owned_by_user_id === null &&
    integration.platform_installation_id == null &&
    isPlatformIntegrationHealthy(integration)
  );
}

/** Parses the integration's canonical workspace UUID and slug, or null when malformed. */
export function getBitbucketWorkspaceIdentity(
  integration:
    | Pick<PlatformIntegration, 'platform_account_id' | 'platform_account_login'>
    | null
    | undefined
): BitbucketWorkspaceIdentity | null {
  return parseBitbucketWorkspaceIdentity({
    uuid: integration?.platform_account_id,
    slug: integration?.platform_account_login,
  });
}
