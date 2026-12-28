import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import pLimit from 'p-limit';
import {
  createProjectWebhook,
  deleteProjectWebhook,
  findKiloWebhook,
  updateProjectWebhook,
  GitLabAuthenticationError,
  GitLabWebhookNotFoundError,
  GitLabWebhookPermissionError,
} from './adapter';
import {
  deriveGitLabProjectWebhookToken,
  readGitLabProjectWebhookSigningKey,
} from './project-webhook-auth';
import { DEFAULT_GITLAB_INSTANCE_URL } from './instance-url';

/** Upper bound on concurrent GitLab webhook requests during one sync. */
export const GITLAB_WEBHOOK_SYNC_CONCURRENCY = 5;

function isReusableRecordedHook(
  recorded: ConfiguredWebhook | undefined
): recorded is ConfiguredWebhook {
  return (
    recorded !== undefined &&
    Number.isInteger(recorded.hook_id) &&
    recorded.hook_id > 0 &&
    typeof recorded.signing_key_version === 'string' &&
    recorded.signing_key_version.length > 0
  );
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
  created_at?: string;
  updated_at?: string;
  signing_key_version?: string;
};

/**
 * Validates a stored `configured_webhooks` map. Non-object values and malformed entries (non-numeric
 * project keys, non-positive or non-integer hook IDs) are dropped so callers never issue provider
 * requests for unusable records. Entries with a valid hook ID are retained even when optional
 * metadata such as `created_at` is missing, so cleanup, rotation, and restore can still target
 * the live provider hook.
 */
export function parseConfiguredGitLabWebhooks(value: unknown): Record<string, ConfiguredWebhook> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, ConfiguredWebhook> = {};
  for (const [projectKey, rawEntry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[1-9][0-9]*$/.test(projectKey)) continue;
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    if (
      typeof entry.hook_id !== 'number' ||
      !Number.isInteger(entry.hook_id) ||
      entry.hook_id <= 0
    ) {
      continue;
    }
    const parsed: ConfiguredWebhook = {
      hook_id: entry.hook_id,
    };
    if (typeof entry.created_at === 'string') parsed.created_at = entry.created_at;
    if (typeof entry.updated_at === 'string') parsed.updated_at = entry.updated_at;
    if (typeof entry.signing_key_version === 'string') {
      parsed.signing_key_version = entry.signing_key_version;
    }
    result[projectKey] = parsed;
  }
  return result;
}

export type ParsedGitLabWebhookMetadata = {
  webhookSecret: string | undefined;
  instanceUrl: string;
  configuredWebhooks: Record<string, ConfiguredWebhook>;
};

/**
 * Canonical parser for stored GitLab integration webhook metadata. Non-object metadata normalizes
 * to empty defaults, and `gitlab_instance_url` falls back to gitlab.com when absent or empty.
 */
export function parseGitLabWebhookMetadata(metadata: unknown): ParsedGitLabWebhookMetadata {
  const record =
    metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  const webhookSecret =
    typeof record.webhook_secret === 'string' && record.webhook_secret.length > 0
      ? record.webhook_secret
      : undefined;
  const instanceUrl =
    typeof record.gitlab_instance_url === 'string' && record.gitlab_instance_url.length > 0
      ? record.gitlab_instance_url
      : DEFAULT_GITLAB_INSTANCE_URL;
  return {
    webhookSecret,
    instanceUrl,
    configuredWebhooks: parseConfiguredGitLabWebhooks(record.configured_webhooks),
  };
}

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
  instanceUrl: string = DEFAULT_GITLAB_INSTANCE_URL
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
  const selectedIds = [...new Set(selectedRepositoryIds)];
  const selectedIdSet = new Set(selectedIds);

  type DeletionOutcome =
    | { ok: true; projectId: number; hookId: number }
    | { ok: false; projectId: number; hookId: number; error: string };

  const deletionLimit = pLimit(GITLAB_WEBHOOK_SYNC_CONCURRENCY);
  const deletions = Object.entries(configuredWebhooks).flatMap(([id, webhookInfo]) => {
    const projectId = Number(id);
    if (selectedIdSet.has(projectId)) return [];
    return [{ projectId, hookId: webhookInfo.hook_id }];
  });
  const deletionOutcomes = await Promise.all(
    deletions.map(({ projectId, hookId }) =>
      deletionLimit(async (): Promise<DeletionOutcome> => {
        try {
          await deleteProjectWebhook(accessToken, projectId, hookId, instanceUrl);
          return { ok: true, projectId, hookId };
        } catch (error) {
          return {
            ok: false,
            projectId,
            hookId,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      })
    )
  );

  for (const outcome of deletionOutcomes) {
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
        error: outcome.error,
        operation: 'delete',
      });

      logExceptInTest('[syncWebhooksForRepositories] Failed to delete webhook', {
        projectId: outcome.projectId,
        hookId: outcome.hookId,
        error: outcome.error,
      });
    }
  }

  // Retry missing hooks and upgrade recorded hooks that still use the shared token.
  // Rotation passes an empty previous selection to update every configured hook.
  const signing =
    webhook && selectedIds.length > 0
      ? await readGitLabProjectWebhookSigningKey().catch(() => {
          for (const projectId of selectedIds) {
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
  const previousIdSet = new Set(previousRepositoryIds);
  const addedRepos = selectedIds.filter(
    id =>
      !previousIdSet.has(id) ||
      configuredWebhooks[String(id)]?.signing_key_version !== signing?.version
  );

  type RepositorySyncOutcome =
    | {
        kind: 'updated';
        projectId: number;
        hookId: number;
        createdAt: string;
        signingKeyVersion: string;
      }
    | { kind: 'created'; projectId: number; hookId: number; signingKeyVersion: string }
    | {
        kind: 'error';
        projectId: number;
        errorMessage: string;
        isPermissionError: boolean;
        isAuthenticationError: boolean;
      };

  const syncLimit = pLimit(GITLAB_WEBHOOK_SYNC_CONCURRENCY);
  let syncOutcomes: RepositorySyncOutcome[] = [];
  if (webhook && signing) {
    const activeWebhook = webhook;
    const activeSigning = signing;
    syncOutcomes = await Promise.all(
      addedRepos.map(projectId =>
        syncLimit(async (): Promise<RepositorySyncOutcome> => {
          const webhookUrl = `${KILO_GITLAB_WEBHOOK_URL}?integration=${activeWebhook.integrationId}&project=${projectId}`;
          try {
            const webhookToken = deriveGitLabProjectWebhookToken(
              activeSigning,
              activeWebhook.secret,
              activeWebhook.integrationId,
              projectId,
              instanceUrl
            );
            const recorded = configuredWebhooks[String(projectId)];

            if (isReusableRecordedHook(recorded)) {
              try {
                const updated = await updateProjectWebhook(
                  accessToken,
                  projectId,
                  recorded.hook_id,
                  webhookUrl,
                  webhookToken,
                  instanceUrl
                );
                return {
                  kind: 'updated',
                  projectId,
                  hookId: updated.id,
                  createdAt: recorded.created_at ?? updated.created_at,
                  signingKeyVersion: activeSigning.version,
                };
              } catch (error) {
                if (!(error instanceof GitLabWebhookNotFoundError)) throw error;
              }
            }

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
                createdAt: existingWebhook.created_at,
                signingKeyVersion: activeSigning.version,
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
              signingKeyVersion: activeSigning.version,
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
              isPermissionError: error instanceof GitLabWebhookPermissionError,
              isAuthenticationError: error instanceof GitLabAuthenticationError,
            };
          }
        })
      )
    );
  }

  for (const outcome of syncOutcomes) {
    if (outcome.kind === 'updated') {
      result.updated.push({ projectId: outcome.projectId, hookId: outcome.hookId });
      updatedWebhooks[String(outcome.projectId)] = {
        hook_id: outcome.hookId,
        created_at: outcome.createdAt,
        updated_at: new Date().toISOString(),
        signing_key_version: outcome.signingKeyVersion,
      };

      logExceptInTest('[syncWebhooksForRepositories] Updated existing webhook', {
        projectId: outcome.projectId,
        hookId: outcome.hookId,
      });
    } else if (outcome.kind === 'created') {
      result.created.push({ projectId: outcome.projectId, hookId: outcome.hookId });
      updatedWebhooks[String(outcome.projectId)] = {
        hook_id: outcome.hookId,
        created_at: new Date().toISOString(),
        signing_key_version: outcome.signingKeyVersion,
      };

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
  instanceUrl: string = DEFAULT_GITLAB_INSTANCE_URL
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
