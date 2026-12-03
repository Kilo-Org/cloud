import 'server-only';

import { headers } from 'next/headers';
import { and, eq, sql } from 'drizzle-orm';
import { platform_integrations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  GITLAB_CREDENTIALS_READ_SCOPE,
  GITLAB_FORGE_GRANT_METADATA_KEY,
  gitLabConfiguredWebhookProjectIds,
  readGitLabForgeGrantBinding,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { createGitForgeGrant, gitForgeIssuer, mintGitForgeToken } from '../git-forge-grants';
import {
  mutateGitLabMetadataInTransaction,
  readGitLabMetadataInTransaction,
} from './metadata-mutation';

/**
 * `GITLAB_CREDENTIAL_TOKEN_ISSUER` selects how the web app authenticates a GitLab project-exact
 * credential read at the token service (`gitForgeIssuer` modes): unset or `legacy` keeps today's
 * request, `enroll` also records grants while users enable projects, `uts` sends a workflow token
 * minted from the integration's `git-forge` grant and never falls back.
 */
export function gitLabCredentialIssuer() {
  return gitForgeIssuer('GITLAB_CREDENTIAL_TOKEN_ISSUER');
}

export type GitLabForgeGrantEnrollment =
  | 'off'
  | 'current'
  | 'enrolled'
  | 'not_eligible'
  | 'denied'
  | 'unavailable';

/**
 * Records the signed-in user's `git-forge` consent on a GitLab integration while they enable its
 * projects. The grant comes from the user's own live browser session, so neither a webhook nor a
 * stored actor id can create one. A personal integration accepts only its owner; an organization
 * integration accepts the member enabling it (UTS rechecks the membership at every mint). A new
 * grant replaces the stored one, which then authorizes nothing at the token service.
 */
export async function enrollGitLabForgeGrant(
  userId: string,
  integrationId: string
): Promise<GitLabForgeGrantEnrollment> {
  if (gitLabCredentialIssuer() === 'legacy') return 'off';
  const [integration] = await db
    .select({
      status: platform_integrations.integration_status,
      ownedByUserId: platform_integrations.owned_by_user_id,
      ownedByOrganizationId: platform_integrations.owned_by_organization_id,
      providerAccountId: platform_integrations.platform_account_id,
      updatedAt: platform_integrations.updated_at,
      rowVersion: sql<string>`${platform_integrations}.xmin::text`,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
    .where(
      and(eq(platform_integrations.id, integrationId), eq(platform_integrations.platform, 'gitlab'))
    )
    .limit(1);
  if (
    !integration ||
    integration.status !== 'active' ||
    !integration.providerAccountId ||
    gitLabConfiguredWebhookProjectIds(integration.metadata).size === 0 ||
    (integration.ownedByOrganizationId === null && integration.ownedByUserId !== userId)
  ) {
    return 'not_eligible';
  }
  const organizationId = integration.ownedByOrganizationId;
  const providerAccountId = integration.providerAccountId;
  const current = readGitLabForgeGrantBinding(integration.metadata);
  if (
    current?.subject_user_id === userId &&
    current.organization_id === organizationId &&
    current.provider_account_id === providerAccountId
  ) {
    return 'current';
  }

  const created = await createGitForgeGrant(new Headers(await headers()), userId, {
    scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
    ...(organizationId !== null ? { org: organizationId } : {}),
  });
  if (created.kind !== 'created') {
    logExceptInTest('[enrollGitLabForgeGrant] Grant not created', { outcome: created.kind });
    return created.kind;
  }

  const binding: GitLabForgeGrantBinding = {
    grant_id: created.grantId,
    subject_user_id: userId,
    organization_id: organizationId,
    provider_account_id: providerAccountId,
  };
  const stored = await db.transaction(async tx => {
    await readGitLabMetadataInTransaction(tx, integrationId);
    const [live] = await tx
      .select({
        status: platform_integrations.integration_status,
        ownedByOrganizationId: platform_integrations.owned_by_organization_id,
        providerAccountId: platform_integrations.platform_account_id,
        ownedByUserId: platform_integrations.owned_by_user_id,
        updatedAt: platform_integrations.updated_at,
        rowVersion: sql<string>`${platform_integrations}.xmin::text`,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId))
      .limit(1);
    // The integration must still be the one the user consented for.
    if (
      live?.status !== 'active' ||
      live.updatedAt !== integration.updatedAt ||
      live.rowVersion !== integration.rowVersion ||
      live.ownedByUserId !== integration.ownedByUserId ||
      live.ownedByOrganizationId !== organizationId ||
      live.providerAccountId !== providerAccountId
    ) {
      return false;
    }
    await mutateGitLabMetadataInTransaction(tx, integrationId, {
      set: { [GITLAB_FORGE_GRANT_METADATA_KEY]: binding },
    });
    return true;
  });
  return stored ? 'enrolled' : 'not_eligible';
}

export type GitLabForgeBearer =
  | { kind: 'token'; token: string; actor: { userId: string; organizationId?: string } }
  | { kind: 'refused' }
  | { kind: 'unavailable' };

/**
 * The workflow token for one project-exact credential read. The integration must carry a grant
 * for the calling tenant and its live GitLab account, the project must still be enabled, and a
 * personal integration's caller must be the grant's subject. The token acts as the subject.
 */
export async function gitLabForgeBearer(
  actor: { userId: string; organizationId?: string },
  integrationId: string,
  projectId: string
): Promise<GitLabForgeBearer> {
  let integration:
    | {
        status: string | null;
        ownedByUserId: string | null;
        ownedByOrganizationId: string | null;
        providerAccountId: string | null;
        metadata: unknown;
      }
    | undefined;
  try {
    [integration] = await db
      .select({
        status: platform_integrations.integration_status,
        ownedByUserId: platform_integrations.owned_by_user_id,
        ownedByOrganizationId: platform_integrations.owned_by_organization_id,
        providerAccountId: platform_integrations.platform_account_id,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          eq(platform_integrations.platform, 'gitlab')
        )
      )
      .limit(1);
  } catch {
    return { kind: 'unavailable' };
  }
  if (!integration || integration.status !== 'active') return { kind: 'refused' };
  const binding = readGitLabForgeGrantBinding(integration.metadata);
  const organizationId = actor.organizationId ?? null;
  if (
    !binding ||
    binding.organization_id !== organizationId ||
    integration.ownedByOrganizationId !== organizationId ||
    (organizationId === null &&
      (integration.ownedByUserId !== actor.userId || binding.subject_user_id !== actor.userId)) ||
    binding.provider_account_id !== integration.providerAccountId ||
    !gitLabConfiguredWebhookProjectIds(integration.metadata).has(projectId)
  ) {
    return { kind: 'refused' };
  }
  const minted = await mintGitForgeToken({
    grantId: binding.grant_id,
    scope: GITLAB_CREDENTIALS_READ_SCOPE,
    userId: binding.subject_user_id,
    org: binding.organization_id,
    destination: GIT_TOKEN_SERVICE_API_URL,
  });
  if (minted.kind !== 'ok') return { kind: minted.kind };
  return {
    kind: 'token',
    token: minted.token,
    actor: {
      userId: binding.subject_user_id,
      ...(binding.organization_id !== null ? { organizationId: binding.organization_id } : {}),
    },
  };
}
