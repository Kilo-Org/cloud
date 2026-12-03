import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  createProjectWebhook,
  deleteProjectWebhook,
  findKiloWebhook,
  updateProjectWebhook,
  GitLabAuthenticationError,
  GitLabWebhookPermissionError,
} from './adapter';
import {
  deriveGitLabProjectWebhookToken,
  readGitLabProjectWebhookSigningKey,
} from './project-webhook-auth';

const DEFAULT_GITLAB_URL = 'https://gitlab.com';

/**
 * GitLab requires special characters like colons to be percent-encoded.
 */
function encodeWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // GitLab requires the colon in "localhost:3000" to be encoded as %3A
    const encodedHost = encodeURIComponent(parsed.host);
    return `${parsed.protocol}//${encodedHost}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

export const KILO_GITLAB_WEBHOOK_URL = encodeWebhookUrl(`${APP_URL}/api/webhooks/gitlab`);

export type ConfiguredWebhook = {
  hook_id: number;
  created_at: string;
  updated_at?: string;
  signing_key_version?: string;
};

export type WebhookSyncResult = {
  created: Array<{ projectId: number; hookId: number }>;
  updated: Array<{ projectId: number; hookId: number }>;
  deleted: Array<{ projectId: number; hookId: number }>;
  errors: Array<{ projectId: number; error: string; operation: 'create' | 'update' | 'delete' }>;
};

export async function syncWebhooksForRepositories(
  accessToken: string,
  webhook: { secret: string; integrationId: string } | null,
  selectedRepositoryIds: number[],
  previousRepositoryIds: number[],
  configuredWebhooks: Record<string, ConfiguredWebhook>,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<{
  result: WebhookSyncResult;
  updatedWebhooks: Record<string, ConfiguredWebhook>;
}> {
  const result: WebhookSyncResult = {
    created: [],
    updated: [],
    deleted: [],
    errors: [],
  };

  const updatedWebhooks: Record<string, ConfiguredWebhook> = { ...configuredWebhooks };

  // Retry missing hooks and upgrade recorded hooks that still use the shared token.
  // Rotation passes an empty previous selection to update every configured hook.
  const signing =
    webhook && selectedRepositoryIds.length > 0 ? await readGitLabProjectWebhookSigningKey() : null;
  const addedRepos = selectedRepositoryIds.filter(
    id =>
      !previousRepositoryIds.includes(id) ||
      configuredWebhooks[String(id)]?.signing_key_version !== signing?.version
  );

  const removedRepos = previousRepositoryIds.filter(id => !selectedRepositoryIds.includes(id));

  logExceptInTest('[syncWebhooksForRepositories] Starting sync', {
    selectedCount: selectedRepositoryIds.length,
    previousCount: previousRepositoryIds.length,
    addedCount: addedRepos.length,
    removedCount: removedRepos.length,
    webhookUrl: KILO_GITLAB_WEBHOOK_URL,
  });

  for (const projectId of addedRepos) {
    if (!webhook || !signing) break;
    const webhookUrl = `${KILO_GITLAB_WEBHOOK_URL}?integration=${webhook.integrationId}&project=${projectId}`;
    try {
      const webhookToken = deriveGitLabProjectWebhookToken(
        signing,
        webhook.secret,
        webhook.integrationId,
        projectId,
        instanceUrl
      );
      const existingWebhook = await findKiloWebhook(
        accessToken,
        projectId,
        webhookUrl,
        instanceUrl,
        KILO_GITLAB_WEBHOOK_URL
      );

      if (existingWebhook) {
        const updated = await updateProjectWebhook(
          accessToken,
          projectId,
          existingWebhook.id,
          webhookUrl,
          webhookToken,
          instanceUrl
        );

        result.updated.push({ projectId, hookId: updated.id });
        updatedWebhooks[String(projectId)] = {
          hook_id: updated.id,
          created_at: existingWebhook.created_at,
          updated_at: new Date().toISOString(),
          signing_key_version: signing.version,
        };

        logExceptInTest('[syncWebhooksForRepositories] Updated existing webhook', {
          projectId,
          hookId: updated.id,
        });
      } else {
        const created = await createProjectWebhook(
          accessToken,
          projectId,
          webhookUrl,
          webhookToken,
          instanceUrl
        );

        result.created.push({ projectId, hookId: created.id });
        updatedWebhooks[String(projectId)] = {
          hook_id: created.id,
          created_at: new Date().toISOString(),
          signing_key_version: signing.version,
        };

        logExceptInTest('[syncWebhooksForRepositories] Created new webhook', {
          projectId,
          hookId: created.id,
        });
      }
    } catch (error) {
      const recorded = configuredWebhooks[String(projectId)];
      if (recorded?.signing_key_version) {
        updatedWebhooks[String(projectId)] = { ...recorded, signing_key_version: undefined };
      }
      let errorMessage: string;
      if (error instanceof GitLabAuthenticationError) {
        errorMessage = `GitLab rejected the connected credential: reconnect the GitLab integration, then retry. You can still configure the webhook manually in GitLab.`;
      } else if (error instanceof GitLabWebhookPermissionError) {
        errorMessage = `Permission denied: You need Maintainer role or higher on this project to configure webhooks automatically. You can still configure the webhook manually in GitLab.`;
      } else {
        errorMessage = error instanceof Error ? error.message : String(error);
      }

      result.errors.push({
        projectId,
        error: errorMessage,
        operation: 'create',
      });

      logExceptInTest('[syncWebhooksForRepositories] Failed to create/update webhook', {
        projectId,
        error: errorMessage,
        isPermissionError: error instanceof GitLabWebhookPermissionError,
        isAuthenticationError: error instanceof GitLabAuthenticationError,
      });
    }
  }

  for (const projectId of removedRepos) {
    const webhookInfo = configuredWebhooks[String(projectId)];

    if (!webhookInfo) {
      logExceptInTest('[syncWebhooksForRepositories] No webhook to delete', { projectId });
      continue;
    }

    try {
      await deleteProjectWebhook(accessToken, projectId, webhookInfo.hook_id, instanceUrl);

      result.deleted.push({ projectId, hookId: webhookInfo.hook_id });
      delete updatedWebhooks[String(projectId)];

      logExceptInTest('[syncWebhooksForRepositories] Deleted webhook', {
        projectId,
        hookId: webhookInfo.hook_id,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      result.errors.push({
        projectId,
        error: errorMessage,
        operation: 'delete',
      });

      delete updatedWebhooks[String(projectId)];

      logExceptInTest('[syncWebhooksForRepositories] Failed to delete webhook', {
        projectId,
        hookId: webhookInfo.hook_id,
        error: errorMessage,
      });
    }
  }

  logExceptInTest('[syncWebhooksForRepositories] Sync complete', {
    created: result.created.length,
    updated: result.updated.length,
    deleted: result.deleted.length,
    errors: result.errors.length,
  });

  return { result, updatedWebhooks };
}

export async function deleteAllWebhooks(
  accessToken: string,
  configuredWebhooks: Record<string, ConfiguredWebhook>,
  instanceUrl: string = DEFAULT_GITLAB_URL
): Promise<WebhookSyncResult> {
  const projectIds = Object.keys(configuredWebhooks).map(id => parseInt(id, 10));

  const { result } = await syncWebhooksForRepositories(
    accessToken,
    null,
    [], // No selected repos (delete all)
    projectIds, // All previous repos
    configuredWebhooks,
    instanceUrl
  );

  return result;
}
