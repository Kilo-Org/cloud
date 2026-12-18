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
export const GITLAB_WEBHOOK_SYNC_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const run = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, run));
  return results;
}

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

type WebhookCreateOutcome =
  | {
      kind: 'updated';
      projectId: number;
      hookId: number;
      entry: ConfiguredWebhook;
    }
  | {
      kind: 'created';
      projectId: number;
      hookId: number;
      entry: ConfiguredWebhook;
    }
  | {
      kind: 'error';
      projectId: number;
      errorMessage: string;
      isAuthenticationError: boolean;
      isPermissionError: boolean;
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
  const selectedSet = new Set(selectedRepositoryIds);
  const uniqueSelectedRepositoryIds = [...selectedSet];
  const previousSet = new Set(previousRepositoryIds);

  const webhookEntries = Object.entries(configuredWebhooks).filter(
    ([id]) => !selectedSet.has(Number(id))
  );
  const deleteOutcomes = await mapWithConcurrency(
    webhookEntries,
    GITLAB_WEBHOOK_SYNC_CONCURRENCY,
    async ([id, webhookInfo]) => {
      const projectId = Number(id);
      try {
        await deleteProjectWebhook(accessToken, projectId, webhookInfo.hook_id, instanceUrl);
        return { ok: true as const, projectId, hookId: webhookInfo.hook_id };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return { ok: false as const, projectId, hookId: webhookInfo.hook_id, errorMessage };
      }
    }
  );
  for (const outcome of deleteOutcomes) {
    if (outcome.ok) {
      result.deleted.push({ projectId: outcome.projectId, hookId: outcome.hookId });
      delete updatedWebhooks[String(outcome.projectId)];

      logExceptInTest('[syncWebhooksForRepositories] Deleted webhook', {
        projectId: outcome.projectId,
        hookId: outcome.hookId,
      });
    } else {
      result.errors.push({
        projectId: outcome.projectId,
        error: outcome.errorMessage,
        operation: 'delete',
      });

      logExceptInTest('[syncWebhooksForRepositories] Failed to delete webhook', {
        projectId: outcome.projectId,
        hookId: outcome.hookId,
        error: outcome.errorMessage,
      });
    }
  }

  // Retry missing hooks and upgrade recorded hooks that still use the shared token.
  // Rotation passes an empty previous selection to update every configured hook.
  const signing =
    webhook && uniqueSelectedRepositoryIds.length > 0
      ? await readGitLabProjectWebhookSigningKey().catch(() => {
          for (const projectId of uniqueSelectedRepositoryIds) {
            result.errors.push({
              projectId,
              operation: 'create',
              error: 'GitLab webhook signing key is unavailable',
            });
            const recorded = updatedWebhooks[String(projectId)];
            if (recorded)
              updatedWebhooks[String(projectId)] = { ...recorded, signing_key_version: undefined };
          }
          return null;
        })
      : null;
  let createOutcomes: WebhookCreateOutcome[] = [];
  if (webhook && signing) {
    const activeWebhook = webhook;
    const activeSigning = signing;
    const addedRepos = uniqueSelectedRepositoryIds.filter(
      id =>
        !previousSet.has(id) ||
        configuredWebhooks[String(id)]?.signing_key_version !== activeSigning.version
    );
    const createWebhook = async (projectId: number): Promise<WebhookCreateOutcome> => {
      const webhookUrl = `${KILO_GITLAB_WEBHOOK_URL}?integration=${activeWebhook.integrationId}&project=${projectId}`;
      try {
        const webhookToken = deriveGitLabProjectWebhookToken(
          activeSigning,
          activeWebhook.secret,
          activeWebhook.integrationId,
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

          return {
            kind: 'updated',
            projectId,
            hookId: updated.id,
            entry: {
              hook_id: updated.id,
              created_at: existingWebhook.created_at,
              updated_at: new Date().toISOString(),
              signing_key_version: activeSigning.version,
            },
          };
        }

        const created = await createProjectWebhook(
          accessToken,
          projectId,
          webhookUrl,
          webhookToken,
          instanceUrl
        );

        return {
          kind: 'created',
          projectId,
          hookId: created.id,
          entry: {
            hook_id: created.id,
            created_at: new Date().toISOString(),
            signing_key_version: activeSigning.version,
          },
        };
      } catch (error) {
        let errorMessage: string;
        if (error instanceof GitLabAuthenticationError) {
          errorMessage = `GitLab rejected the connected credential: reconnect the GitLab integration, then retry. You can still configure the webhook manually in GitLab.`;
        } else if (error instanceof GitLabWebhookPermissionError) {
          errorMessage = `Permission denied: You need Maintainer role or higher on this project to configure webhooks automatically. You can still configure the webhook manually in GitLab.`;
        } else {
          errorMessage = error instanceof Error ? error.message : String(error);
        }
        return {
          kind: 'error',
          projectId,
          errorMessage,
          isAuthenticationError: error instanceof GitLabAuthenticationError,
          isPermissionError: error instanceof GitLabWebhookPermissionError,
        };
      }
    };
    createOutcomes = await mapWithConcurrency(
      addedRepos,
      GITLAB_WEBHOOK_SYNC_CONCURRENCY,
      createWebhook
    );
  }
  for (const outcome of createOutcomes) {
    if (outcome.kind === 'updated') {
      result.updated.push({ projectId: outcome.projectId, hookId: outcome.hookId });
      updatedWebhooks[String(outcome.projectId)] = outcome.entry;

      logExceptInTest('[syncWebhooksForRepositories] Updated existing webhook', {
        projectId: outcome.projectId,
        hookId: outcome.hookId,
      });
    } else if (outcome.kind === 'created') {
      result.created.push({ projectId: outcome.projectId, hookId: outcome.hookId });
      updatedWebhooks[String(outcome.projectId)] = outcome.entry;

      logExceptInTest('[syncWebhooksForRepositories] Created new webhook', {
        projectId: outcome.projectId,
        hookId: outcome.hookId,
      });
    } else {
      const recorded = configuredWebhooks[String(outcome.projectId)];
      if (recorded?.signing_key_version) {
        updatedWebhooks[String(outcome.projectId)] = {
          ...recorded,
          signing_key_version: undefined,
        };
      }

      result.errors.push({
        projectId: outcome.projectId,
        error: outcome.errorMessage,
        operation: 'create',
      });

      logExceptInTest('[syncWebhooksForRepositories] Failed to create/update webhook', {
        projectId: outcome.projectId,
        error: outcome.errorMessage,
        isPermissionError: outcome.isPermissionError,
        isAuthenticationError: outcome.isAuthenticationError,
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
