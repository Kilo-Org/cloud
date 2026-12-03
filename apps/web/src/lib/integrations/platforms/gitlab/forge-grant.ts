import 'server-only';

import { createHash } from 'node:crypto';
import { headers } from 'next/headers';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  agent_configs,
  platform_access_token_credentials,
  platform_integrations,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import {
  GITLAB_CREDENTIALS_READ_SCOPE,
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';
import { getUnblockedBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { createGitForgeGrant, endGitForgeGrant, gitForgeIssuer, mintGitForgeToken } from '../git-forge-grants';
import type { GitLabCredentialActor } from './credential-broker-client';

const selectionSchema = z.looseObject({
  repository_selection_mode: z.literal('selected'),
  selected_repository_ids: z.array(z.number().int().positive()),
});

export function gitLabCredentialIssuer() {
  return gitForgeIssuer('GITLAB_CREDENTIAL_TOKEN_ISSUER');
}

type GitLabForgeGrantEnrollment =
  | 'off'
  | 'enrolled'
  | 'not_eligible'
  | 'denied'
  | 'unavailable'
  | 'connection_changed'
  | 'retirement_failed';

/** The grant the integration metadata binds, even when the rest of its binding is malformed. */
const boundGrantSchema = z.object({
  [GITLAB_FORGE_GRANT_METADATA_KEY]: z.object({ grant_id: z.uuid() }),
});

function boundGrantId(metadata: unknown): string | null {
  const parsed = boundGrantSchema.safeParse(metadata);
  return parsed.success ? parsed.data[GITLAB_FORGE_GRANT_METADATA_KEY].grant_id : null;
}

/** Ends one grant of this integration; false when UTS did not acknowledge the retirement. */
async function retireGitLabForgeGrant(grantId: string, integrationId: string): Promise<boolean> {
  try {
    await endGitForgeGrant(grantId, `gitlab-credential:${integrationId}`);
    return true;
  } catch {
    return false;
  }
}

export async function enrollGitLabForgeGrant(
  owner: AgentConfigOwner,
  userId: string,
  prepareProject: (
    integration: PlatformIntegration,
    projectId: string,
    actor: GitLabCredentialActor
  ) => Promise<string>
): Promise<GitLabForgeGrantEnrollment> {
  if (gitLabCredentialIssuer() === 'legacy') return 'off';
  const organizationId = owner.type === 'org' ? owner.id : null;
  if (owner.type === 'user' && owner.id !== userId) return 'denied';
  const [snapshot, ambiguous] = await db
    .select({
      integration: platform_integrations,
      connectionVersion: sql<string>`${platform_integrations}.xmin::text`,
      config: agent_configs.config,
      configId: agent_configs.id,
      configRevision: agent_configs.config_revision,
    })
    .from(platform_integrations)
    .innerJoin(
      agent_configs,
      and(
        owner.type === 'org'
          ? eq(agent_configs.owned_by_organization_id, owner.id)
          : eq(agent_configs.owned_by_user_id, owner.id),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true)
      )
    )
    .where(
      and(
        eq(platform_integrations.platform, 'gitlab'),
        eq(platform_integrations.integration_status, 'active'),
        owner.type === 'org'
          ? eq(platform_integrations.owned_by_organization_id, owner.id)
          : eq(platform_integrations.owned_by_user_id, owner.id)
      )
    )
    .limit(2);
  if (!snapshot?.integration.platform_account_id) return 'not_eligible';
  if (ambiguous) return 'connection_changed';
  const selection = selectionSchema.safeParse(snapshot.config);
  if (!selection.success || selection.data.selected_repository_ids.length === 0)
    return 'not_eligible';

  const grant = await createGitForgeGrant(new Headers(await headers()), userId, {
    scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
    ...(organizationId === null ? {} : { org: organizationId }),
  });
  if (grant.kind !== 'created') return grant.kind;

  const retireCreated = () => retireGitLabForgeGrant(grant.grantId, snapshot.integration.id);
  const projectIds = [...new Set(selection.data.selected_repository_ids.map(String))];
  const actor = { userId, ...(organizationId === null ? {} : { organizationId }) };
  const digests = new Map<string, string>();
  // The grant is live from here on: every exit that does not bind it retires it first.
  let stored: boolean;
  try {
    for (const projectId of projectIds) {
      const token = await prepareProject(snapshot.integration, projectId, actor);
      digests.set(projectId, createHash('sha256').update(token).digest('hex'));
    }

    stored = await db.transaction(async tx => {
    const [live] = await tx
      .select({ version: sql<string>`${platform_integrations}.xmin::text` })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, snapshot.integration.id),
          eq(platform_integrations.integration_status, 'active'),
          eq(platform_integrations.updated_at, snapshot.integration.updated_at)
        )
      )
      .for('update');
    if (live?.version !== snapshot.connectionVersion) return false;
    const [config] = await tx
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.id, snapshot.configId),
          eq(agent_configs.config_revision, snapshot.configRevision),
          eq(agent_configs.is_enabled, true)
        )
      );
    if (!config) return false;
    const rows = await tx
      .select({
        id: platform_access_token_credentials.id,
        version: platform_access_token_credentials.credential_version,
        project: platform_access_token_credentials.provider_resource_id,
      })
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, snapshot.integration.id),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token'),
          inArray(platform_access_token_credentials.provider_resource_id, projectIds)
        )
      );
    const projects: GitLabForgeGrantBinding['projects'] = {};
    for (const row of rows) {
      if (row.project === null) return false;
      const tokenDigest = digests.get(row.project);
      if (tokenDigest === undefined) return false;
      projects[row.project] = {
        credential_id: row.id,
        credential_version: row.version,
        token_digest: tokenDigest,
      };
    }
    if (rows.length !== projectIds.length) return false;
    await tx
      .update(platform_integrations)
      .set({
        metadata: sql`COALESCE(${platform_integrations.metadata}, '{}'::jsonb) || ${JSON.stringify({
          [GITLAB_FORGE_GRANT_METADATA_KEY]: {
            grant_id: grant.grantId,
            subject_user_id: userId,
            organization_id: organizationId,
            provider_account_id: snapshot.integration.platform_account_id,
            config_id: snapshot.configId,
            config_revision: snapshot.configRevision,
            projects,
          },
        })}::jsonb`,
      })
      .where(eq(platform_integrations.id, snapshot.integration.id));
    return true;
    });
  } catch (error) {
    if (!(await retireCreated())) return 'retirement_failed';
    throw error;
  }
  if (!stored) return (await retireCreated()) ? 'connection_changed' : 'retirement_failed';

  // A successful re-enrollment replaces the binding: the grant it displaced must not stay live.
  const displaced = boundGrantId(snapshot.integration.metadata);
  if (
    displaced !== null &&
    displaced !== grant.grantId &&
    !(await retireGitLabForgeGrant(displaced, snapshot.integration.id))
  ) {
    return 'retirement_failed';
  }
  return 'enrolled';
}

export async function gitLabForgeBearer(
  actor: GitLabCredentialActor,
  integrationId: string,
  projectId: string
) {
  const organizationId = actor.organizationId ?? null;
  const [integration] = await db
    .select({
      account: platform_integrations.platform_account_id,
      metadata: platform_integrations.metadata,
      configId: agent_configs.id,
      configRevision: agent_configs.config_revision,
    })
    .from(platform_integrations)
    .innerJoin(
      agent_configs,
      and(
        organizationId === null
          ? eq(agent_configs.owned_by_user_id, actor.userId)
          : eq(agent_configs.owned_by_organization_id, organizationId),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true)
      )
    )
    .where(
      and(
        eq(platform_integrations.id, integrationId),
        eq(platform_integrations.platform, 'gitlab'),
        eq(platform_integrations.integration_status, 'active'),
        organizationId === null
          ? eq(platform_integrations.owned_by_user_id, actor.userId)
          : eq(platform_integrations.owned_by_organization_id, organizationId)
      )
    );
  if (!integration) return { kind: 'refused' } as const;
  const binding = readGitLabForgeGrantBinding(integration.metadata);
  if (
    !binding ||
    binding.organization_id !== organizationId ||
    binding.provider_account_id !== integration.account ||
    binding.config_id !== integration.configId ||
    binding.config_revision !== integration.configRevision ||
    !Object.hasOwn(binding.projects, projectId)
  )
    return { kind: 'refused' } as const;
  if (
    binding.subject_user_id !== actor.userId &&
    (organizationId === null ||
      (await getUnblockedBotUserForOrg(organizationId, 'code-review'))?.id !== actor.userId)
  ) {
    return { kind: 'refused' } as const;
  }
  const minted = await mintGitForgeToken({
    grantId: binding.grant_id,
    scope: GITLAB_CREDENTIALS_READ_SCOPE,
    userId: binding.subject_user_id,
    org: organizationId,
    destination: GIT_TOKEN_SERVICE_API_URL,
  });
  return minted.kind === 'ok'
    ? ({
        kind: 'token',
        token: minted.token,
        actor: {
          userId: binding.subject_user_id,
          ...(organizationId === null ? {} : { organizationId }),
        },
      } as const)
    : minted;
}
