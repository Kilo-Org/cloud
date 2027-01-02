import 'server-only';

import { and, eq } from 'drizzle-orm';
import { buildOwnerCondition } from '@kilocode/cloud-agent-profile';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  BitbucketOrganizationRepositoryListResultSchema,
  type BitbucketOrganizationRepositoryListResult,
} from '@/lib/integrations/platforms/bitbucket/oauth-integration';
import { listBitbucketRepositories } from '@/lib/integrations/platforms/bitbucket/repository-cache';
import type { ForgeBrowserSession } from '@/lib/integrations/platforms/bitbucket/forge-token-mint';
import {
  readCachedBitbucketWorkspaceAccessTokenRepositories,
  refreshBitbucketWorkspaceAccessTokenRepositoriesForMember,
} from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import { platform_integrations } from '@kilocode/db/schema';

async function findBitbucketIntegrationType(organizationId: string) {
  const [integration] = await db
    .select({ integrationType: platform_integrations.integration_type })
    .from(platform_integrations)
    .where(
      and(
        buildOwnerCondition(platform_integrations, {
          type: 'organization',
          id: organizationId,
        }),
        eq(platform_integrations.platform, PLATFORM.BITBUCKET)
      )
    )
    .limit(1);
  return integration?.integrationType ?? null;
}

export async function fetchBitbucketRepositoriesForOrganization(
  organizationId: string,
  kiloUserId: string,
  forceRefresh = false,
  mint?: ForgeBrowserSession
): Promise<BitbucketOrganizationRepositoryListResult> {
  const canonicalOrganizationId = z.uuid().safeParse(organizationId);
  if (!canonicalOrganizationId.success) return { status: 'invalid_request' };
  // The organization reaches the token client verbatim; only the UTS mint canonicalizes it.
  const canonicalOrganization = canonicalOrganizationId.data;

  const integrationType = await findBitbucketIntegrationType(canonicalOrganization);
  if (integrationType === 'workspace_access_token') {
    if (forceRefresh) {
      return refreshBitbucketWorkspaceAccessTokenRepositoriesForMember({
        organizationId: canonicalOrganization,
        kiloUserId,
        mint,
      });
    }
    return readCachedBitbucketWorkspaceAccessTokenRepositories({
      organizationId: canonicalOrganization,
    });
  }
  if (integrationType === 'oauth') {
    return listBitbucketRepositories({
      owner: { type: 'org', id: canonicalOrganization },
      kiloUserId,
      forceRefresh,
      mint,
    });
  }
  if (integrationType) return { status: 'reconnect_required' };
  return { status: 'not_connected' };
}

export { BitbucketOrganizationRepositoryListResultSchema };
export type { BitbucketOrganizationRepositoryListResult };
