import 'server-only';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getValidGitLabToken } from '@/lib/integrations/gitlab-service';
import { syncWebhooksForRepositories, type ConfiguredWebhook } from './webhook-sync';

export type GitLabWebhookSyncSummary = {
  created: number;
  updated: number;
  deleted: number;
  errors: Array<{
    projectId: number;
    error: string;
    operation: 'create' | 'update' | 'delete' | 'sync';
  }>;
};

type ReconcileStoredGitLabWebhooksInput = {
  integration: { id: string; metadata: unknown };
  userId: string;
  organizationId?: string;
  /** The repository selection already stored on the server. */
  storedSelectedRepositoryIds: readonly (number | string)[];
  /** Writes the new `configured_webhooks` map for this owner's integration. */
  persistConfiguredWebhooks: (webhooks: Record<string, ConfiguredWebhook>) => Promise<void>;
};

/**
 * Creates missing and removes stale GitLab webhooks for the repository
 * selection that is already stored. It never writes the agent config, so it
 * cannot change the review scope or a work grant, and it does not use a
 * browser-supplied selection that another tab may have replaced.
 */
export async function reconcileStoredGitLabWebhooks(
  input: ReconcileStoredGitLabWebhooksInput
): Promise<GitLabWebhookSyncSummary | null> {
  const selectedRepositoryIds = input.storedSelectedRepositoryIds.filter(
    (repositoryId): repositoryId is number => typeof repositoryId === 'number'
  );

  const metadata =
    input.integration.metadata !== null && typeof input.integration.metadata === 'object'
      ? (input.integration.metadata as Record<string, unknown>)
      : {};
  const webhookSecret = metadata.webhook_secret;
  if (typeof webhookSecret !== 'string' || webhookSecret.length === 0) {
    logExceptInTest('[reconcileStoredGitLabWebhooks] Setup skipped', {
      reason: 'missing_webhook_secret',
    });
    return null;
  }

  const instanceUrl =
    typeof metadata.gitlab_instance_url === 'string'
      ? metadata.gitlab_instance_url
      : 'https://gitlab.com';
  const configuredWebhooks =
    (metadata.configured_webhooks as Record<string, ConfiguredWebhook> | undefined) ?? {};

  try {
    const accessToken = await getValidGitLabToken(input.integration, {
      userId: input.userId,
      organizationId: input.organizationId,
    });

    // The same sync a save with an unchanged scope ran before this change: the
    // stored selection is both the next and the previous selection. A failed
    // hook has no signing-key version, so it is retried; a legacy bare-URL hook
    // has none either, so it is upgraded to the scoped URL in place.
    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      accessToken,
      { secret: webhookSecret, integrationId: input.integration.id },
      selectedRepositoryIds,
      selectedRepositoryIds,
      configuredWebhooks,
      instanceUrl
    );

    await input.persistConfiguredWebhooks(updatedWebhooks);

    const summary: GitLabWebhookSyncSummary = {
      created: result.created.length,
      updated: result.updated.length,
      deleted: result.deleted.length,
      errors: result.errors,
    };
    logExceptInTest('[reconcileStoredGitLabWebhooks] Webhook sync completed', summary);
    return summary;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logExceptInTest('[reconcileStoredGitLabWebhooks] Webhook sync failed', {
      error: errorMessage,
    });
    return {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [{ projectId: 0, error: errorMessage, operation: 'sync' }],
    };
  }
}
