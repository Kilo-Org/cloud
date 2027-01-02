import 'server-only';
import {
  agent_configs,
  platform_integrations,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import { getValidGitLabToken } from '@/lib/integrations/gitlab-service';
import type { Owner } from '@/lib/integrations/core/types';
import {
  gitLabSelectionEntries,
  parseLegacyGitLabProjectId,
} from '@/lib/code-reviews/core/repository-selection';
import { deleteProjectWebhook } from './adapter';
import { mutateGitLabMetadata } from './metadata-mutation';
import {
  parseConfiguredGitLabWebhooks,
  parseGitLabWebhookMetadata,
  syncWebhooksForRepositories,
  type ConfiguredWebhook,
  type WebhookSyncResult,
} from './webhook-sync';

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

export type RotateGitLabWebhookSecretResult = {
  webhookSecret: string;
  webhookSync: GitLabWebhookSyncSummary;
  configuredWebhookCount: number;
};

/**
 * Generates a new GitLab webhook secret and re-syncs every Kilo-managed
 * webhook against it. The new secret is persisted even when token lookup or
 * webhook re-sync fails so the operator can recover manually. Reconciled
 * entries are merged under the GitLab metadata lifecycle lock against freshly
 * read `configured_webhooks`, preserving concurrent additions and never
 * resurrecting concurrent removals.
 */
export async function rotateGitLabWebhookSecretAndReconcile(input: {
  integration: { id: string; metadata: unknown };
  userId: string;
  organizationId?: string;
}): Promise<RotateGitLabWebhookSecretResult> {
  const newSecret = randomBytes(32).toString('hex');
  const { instanceUrl, configuredWebhooks } = parseGitLabWebhookMetadata(
    input.integration.metadata
  );
  const configuredRepoIds = Object.keys(configuredWebhooks)
    .map(id => Number.parseInt(id, 10))
    .filter(id => Number.isFinite(id));

  if (configuredRepoIds.length === 0) {
    let configuredWebhookCount = 0;
    await mutateGitLabMetadata(input.integration.id, currentMetadata => {
      const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
      configuredWebhookCount = Object.keys(currentWebhooks).length;
      const set: Record<string, unknown> = { webhook_secret: newSecret };
      if (configuredWebhookCount > 0) {
        // Concurrent additions were derived from the previous secret, so they
        // must be re-synced with the new one by a later reconcile.
        set.configured_webhooks = clearSigningKeyVersions(currentWebhooks);
      }
      return { set };
    });
    return {
      webhookSecret: newSecret,
      webhookSync: { created: 0, updated: 0, deleted: 0, errors: [] },
      configuredWebhookCount,
    };
  }

  let webhookSync: GitLabWebhookSyncSummary = { created: 0, updated: 0, deleted: 0, errors: [] };
  let reconciledWebhooks: Record<string, ConfiguredWebhook> = configuredWebhooks;
  let createdProjectIds = new Set<string>();
  let accessToken: string | null = null;

  try {
    const token = await getValidGitLabToken(input.integration, {
      userId: input.userId,
      organizationId: input.organizationId,
    });
    accessToken = token;
    // previous=[] makes every currently-configured repo an "added" repo, so
    // each existing Kilo webhook is UPDATED in place with the new secret.
    const syncOutcome = await syncWebhooksForRepositories(
      token,
      { secret: newSecret, integrationId: input.integration.id },
      configuredRepoIds,
      [],
      configuredWebhooks,
      instanceUrl
    );
    reconciledWebhooks = syncOutcome.updatedWebhooks;
    createdProjectIds = new Set(syncOutcome.result.created.map(entry => String(entry.projectId)));
    webhookSync = {
      created: syncOutcome.result.created.length,
      updated: syncOutcome.result.updated.length,
      deleted: syncOutcome.result.deleted.length,
      errors: syncOutcome.result.errors,
    };
    logExceptInTest('[rotateGitLabWebhookSecretAndReconcile] Webhook re-sync completed', {
      integrationId: input.integration.id,
      created: webhookSync.created,
      updated: webhookSync.updated,
      deleted: webhookSync.deleted,
      errorCount: webhookSync.errors.length,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logExceptInTest('[rotateGitLabWebhookSecretAndReconcile] Webhook re-sync failed', {
      integrationId: input.integration.id,
      error: errorMessage,
    });
    reconciledWebhooks = clearSigningKeyVersions(configuredWebhooks);
    webhookSync = {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [{ projectId: 0, error: errorMessage, operation: 'sync' }],
    };
  }

  const orphanedHooks: Array<{
    projectId: number;
    hookId: number;
    entry: ConfiguredWebhook;
  }> = [];
  let configuredWebhookCount = 0;
  await mutateGitLabMetadata(input.integration.id, currentMetadata => {
    const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
    const merged: Record<string, ConfiguredWebhook> = { ...currentWebhooks };
    for (const [projectId, entry] of Object.entries(reconciledWebhooks)) {
      // Only update entries that still exist: a concurrent addition is
      // preserved, and a concurrent removal is not resurrected. A hook the
      // sync created for a concurrently removed project is cleaned up below.
      if (projectId in currentWebhooks) {
        merged[projectId] = entry;
      } else if (createdProjectIds.has(projectId)) {
        orphanedHooks.push({
          projectId: Number(projectId),
          hookId: entry.hook_id,
          entry,
        });
      }
    }
    for (const [projectId, entry] of Object.entries(currentWebhooks)) {
      // Concurrent additions were derived from the previous secret, so clear
      // their signing key version to force a later reconcile to refresh them.
      if (!(projectId in reconciledWebhooks)) {
        merged[projectId] = { ...entry, signing_key_version: undefined };
      }
    }
    configuredWebhookCount = Object.keys(merged).length;
    return {
      set: {
        webhook_secret: newSecret,
        configured_webhooks: merged,
      },
    };
  });

  const adoptedProjectsDuringCleanup = new Map<number, number>();
  for (const orphan of orphanedHooks) {
    if (!accessToken) break;
    const projectKey = String(orphan.projectId);

    // Re-check under the metadata lock whether the project is still absent
    // before issuing the provider DELETE. If a concurrent selection save has
    // recorded it again, keep the hook it tracks but clear its signing-key
    // version because that entry may have been written using the previous
    // webhook secret, so a later reconcile refreshes its token.
    let shouldDelete = false;
    await mutateGitLabMetadata(input.integration.id, currentMetadata => {
      const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
      const existing = currentWebhooks[projectKey];
      shouldDelete = existing === undefined || existing.hook_id !== orphan.hookId;
      if (!shouldDelete && existing && existing.signing_key_version !== undefined) {
        return {
          set: {
            configured_webhooks: {
              ...currentWebhooks,
              [projectKey]: { ...existing, signing_key_version: undefined },
            },
          },
        };
      }
      return null;
    });
    if (!shouldDelete) {
      logExceptInTest('[rotateGitLabWebhookSecretAndReconcile] Skipped orphaned webhook cleanup', {
        integrationId: input.integration.id,
        projectId: orphan.projectId,
        hookId: orphan.hookId,
        reason: 'project_recorded_concurrently',
      });
      continue;
    }

    try {
      await deleteProjectWebhook(accessToken, orphan.projectId, orphan.hookId, instanceUrl);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      webhookSync.errors.push({
        projectId: orphan.projectId,
        error: errorMessage,
        operation: 'delete',
      });
      logExceptInTest('[rotateGitLabWebhookSecretAndReconcile] Failed to delete orphaned webhook', {
        integrationId: input.integration.id,
        projectId: orphan.projectId,
        hookId: orphan.hookId,
        error: errorMessage,
      });
      await recordOrphanedWebhookForRetry({
        integrationId: input.integration.id,
        projectId: orphan.projectId,
        hookId: orphan.hookId,
        entry: orphan.entry,
        logMessage:
          '[rotateGitLabWebhookSecretAndReconcile] Failed to record orphaned webhook for retry',
      });
      continue;
    }

    await mutateGitLabMetadata(input.integration.id, currentMetadata => {
      const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
      const existing = currentWebhooks[projectKey];
      if (!existing) {
        // No concurrent save recorded this hook; nothing to keep or restore.
        return null;
      }
      if (existing.hook_id !== orphan.hookId) {
        // A concurrent save installed a different hook for this project.
        // Leave that entry untouched, but clear its signing-key version
        // because it may have been written with the previous webhook secret.
        if (existing.signing_key_version === undefined) return null;
        return {
          set: {
            configured_webhooks: {
              ...currentWebhooks,
              [projectKey]: { ...existing, signing_key_version: undefined },
            },
          },
        };
      }
      if (existing.signing_key_version !== undefined) {
        // A concurrent save adopted this hook while the provider delete was
        // in flight. Clear its signing-key version so a later sync also
        // recreates it if the restore below fails, and recreate it below.
        adoptedProjectsDuringCleanup.set(orphan.projectId, orphan.hookId);
        return {
          set: {
            configured_webhooks: {
              ...currentWebhooks,
              [projectKey]: { ...existing, signing_key_version: undefined },
            },
          },
        };
      }
      const remaining = { ...currentWebhooks };
      delete remaining[projectKey];
      return { set: { configured_webhooks: remaining } };
    });
    logExceptInTest('[rotateGitLabWebhookSecretAndReconcile] Deleted orphaned webhook', {
      integrationId: input.integration.id,
      projectId: orphan.projectId,
      hookId: orphan.hookId,
    });
  }

  if (adoptedProjectsDuringCleanup.size > 0 && accessToken) {
    const adoptedProjectIds = [...adoptedProjectsDuringCleanup.keys()];
    try {
      const restoreErrors = await restoreDeletedGitLabWebhooks({
        integration: { id: input.integration.id, metadata: input.integration.metadata },
        userId: input.userId,
        organizationId: input.organizationId,
        projectIds: adoptedProjectIds,
        recreatedProjectIds: adoptedProjectIds,
        expectedHookIds: adoptedProjectsDuringCleanup,
        accessToken,
      });
      webhookSync.errors.push(...restoreErrors);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      for (const projectId of adoptedProjectIds) {
        webhookSync.errors.push({
          projectId,
          error: errorMessage,
          operation: 'create',
        });
      }
      logExceptInTest('[rotateGitLabWebhookSecretAndReconcile] Failed to restore adopted webhook', {
        integrationId: input.integration.id,
        projectIds: adoptedProjectIds,
        error: errorMessage,
      });
    }
  }

  return { webhookSecret: newSecret, webhookSync, configuredWebhookCount };
}

function clearSigningKeyVersions(
  webhooks: Record<string, ConfiguredWebhook>
): Record<string, ConfiguredWebhook> {
  return Object.fromEntries(
    Object.entries(webhooks).map(([id, hook]) => [id, { ...hook, signing_key_version: undefined }])
  );
}

async function recordOrphanedWebhookForRetry(input: {
  integrationId: string;
  projectId: number;
  hookId: number;
  entry: ConfiguredWebhook;
  logMessage: string;
}): Promise<void> {
  const projectKey = String(input.projectId);
  try {
    await mutateGitLabMetadata(input.integrationId, currentMetadata => {
      const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
      const existing = currentWebhooks[projectKey];
      if (existing) {
        // Preserve a concurrently recorded entry, but clear its
        // signing-key version so a later reconcile refreshes its token.
        if (existing.signing_key_version === undefined) return null;
        return {
          set: {
            configured_webhooks: {
              ...currentWebhooks,
              [projectKey]: { ...existing, signing_key_version: undefined },
            },
          },
        };
      }
      // Keep the orphan entry recorded so a later sync retries cleanup.
      return {
        set: {
          configured_webhooks: {
            ...currentWebhooks,
            [projectKey]: input.entry,
          },
        },
      };
    });
  } catch (recordError) {
    logExceptInTest(input.logMessage, {
      integrationId: input.integrationId,
      projectId: input.projectId,
      hookId: input.hookId,
      error: recordError instanceof Error ? recordError.message : String(recordError),
    });
  }
}

type SyncGitLabWebhooksForIntegrationInput = {
  integration: { id: string; metadata: unknown };
  userId: string;
  organizationId?: string;
  selectedRepositoryIds: readonly (number | string)[];
  previousRepositoryIds: readonly (number | string)[];
  persistConfiguredWebhooks: (webhooks: Record<string, ConfiguredWebhook>) => Promise<void>;
  logLabel: string;
  logSuffix?: string;
  /** Log the missing-secret skip instead of silently returning null. */
  logMissingSecret?: boolean;
  /** Summary error message for a non-Error thrown value; defaults to String(error). */
  nonErrorSummaryMessage?: string;
};

/**
 * Fetches the integration token, synchronizes webhooks for the selected
 * repositories, persists the updated map, and summarizes/logs the outcome.
 * Sync failures are logged and summarized instead of thrown.
 */
export async function syncGitLabWebhooksForIntegration(
  input: SyncGitLabWebhooksForIntegrationInput
): Promise<GitLabWebhookSyncSummary | null> {
  const { webhookSecret, instanceUrl, configuredWebhooks } = parseGitLabWebhookMetadata(
    input.integration.metadata
  );
  if (!webhookSecret) {
    if (input.logMissingSecret) {
      logExceptInTest(`[${input.logLabel}] Setup skipped`, {
        reason: 'missing_webhook_secret',
      });
    }
    return null;
  }

  const logSuffix = input.logSuffix ?? '';
  try {
    const accessToken = await getValidGitLabToken(
      input.integration,
      input.organizationId !== undefined
        ? { userId: input.userId, organizationId: input.organizationId }
        : { userId: input.userId }
    );

    const selectedRepositoryIds = input.selectedRepositoryIds.filter(
      (repositoryId): repositoryId is number => typeof repositoryId === 'number'
    );
    const previousSelectedRepositoryIds = input.previousRepositoryIds.filter(
      (repositoryId): repositoryId is number => typeof repositoryId === 'number'
    );
    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      accessToken,
      { secret: webhookSecret, integrationId: input.integration.id },
      selectedRepositoryIds,
      previousSelectedRepositoryIds,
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
    logExceptInTest(`[${input.logLabel}] Webhook sync completed${logSuffix}`, summary);
    return summary;
  } catch (error) {
    const logErrorMessage = error instanceof Error ? error.message : String(error);
    const summaryErrorMessage =
      error instanceof Error ? error.message : (input.nonErrorSummaryMessage ?? String(error));
    logExceptInTest(`[${input.logLabel}] Webhook sync failed${logSuffix}`, {
      error: logErrorMessage,
    });
    return {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [{ projectId: 0, error: summaryErrorMessage, operation: 'sync' }],
    };
  }
}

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
  // The same sync a save with an unchanged scope ran before this change: the
  // stored selection is both the next and the previous selection. A failed
  // hook has no signing-key version, so it is retried; a legacy bare-URL hook
  // has none either, so it is upgraded to the scoped URL in place.
  return syncGitLabWebhooksForIntegration({
    integration: input.integration,
    userId: input.userId,
    organizationId: input.organizationId,
    selectedRepositoryIds: input.storedSelectedRepositoryIds,
    previousRepositoryIds: input.storedSelectedRepositoryIds,
    persistConfiguredWebhooks: input.persistConfiguredWebhooks,
    logLabel: 'reconcileStoredGitLabWebhooks',
    logMissingSecret: true,
  });
}

export type ManagedGitLabWebhookCleanupResult = {
  deletedProjectIds: number[];
  failedProjectIds: number[];
};

export type DeletedManagedGitLabWebhook = {
  projectId: number;
  hookId: number;
};

type RemoveManagedGitLabWebhooksInput = {
  integration: { id: string; metadata: unknown };
  userId: string;
  organizationId?: string;
  projectIds: readonly number[];
  /**
   * Optional selection-epoch fence evaluated after reading `integration.metadata` and right before
   * each provider `DELETE`. Returning `false` stops cleanup without reporting failure, preventing
   * deletion of a hook installed or kept by a newer selection save.
   */
  shouldContinueCleanup?: () => Promise<boolean>;
  /**
   * Atomically removes deleted entries from `metadata.configured_webhooks`, fenced by the exact
   * `hook_id` deleted so a replacement hook written by a concurrent save is never removed.
   */
  removeConfiguredWebhookEntries: (
    deletedHooks: readonly DeletedManagedGitLabWebhook[]
  ) => Promise<void>;
};

/**
 * Deletes Kilo-managed GitLab webhooks for a specific set of removed project IDs without
 * touching any other selected project's webhook. Projects with no recorded managed webhook
 * perform zero provider calls. Failed deletions stay recorded in `configured_webhooks` so a
 * later webhook sync can retry cleanup, and their project IDs are returned to the caller.
 */
export async function removeManagedGitLabWebhooks(
  input: RemoveManagedGitLabWebhooksInput
): Promise<ManagedGitLabWebhookCleanupResult> {
  if (input.projectIds.length === 0) {
    return { deletedProjectIds: [], failedProjectIds: [] };
  }

  const { configuredWebhooks, instanceUrl } = parseGitLabWebhookMetadata(
    input.integration.metadata
  );

  const targets: Array<{ projectId: number; hookId: number }> = [];
  for (const projectId of new Set(input.projectIds)) {
    const entry = configuredWebhooks[String(projectId)];
    if (entry && typeof entry.hook_id === 'number') {
      targets.push({ projectId, hookId: entry.hook_id });
    }
  }
  if (targets.length === 0) {
    return { deletedProjectIds: [], failedProjectIds: [] };
  }

  if (input.shouldContinueCleanup) {
    try {
      if (!(await input.shouldContinueCleanup())) {
        return { deletedProjectIds: [], failedProjectIds: [] };
      }
    } catch (error) {
      logExceptInTest('[removeManagedGitLabWebhooks] Could not check cleanup revision fence', {
        integrationId: input.integration.id,
        projectIds: targets.map(target => target.projectId),
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        deletedProjectIds: [],
        failedProjectIds: targets.map(target => target.projectId),
      };
    }
  }

  let accessToken: string;
  try {
    accessToken = await getValidGitLabToken(input.integration, {
      userId: input.userId,
      organizationId: input.organizationId,
    });
  } catch (error) {
    logExceptInTest('[removeManagedGitLabWebhooks] Could not resolve GitLab token for cleanup', {
      integrationId: input.integration.id,
      projectIds: targets.map(target => target.projectId),
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      deletedProjectIds: [],
      failedProjectIds: targets.map(target => target.projectId),
    };
  }

  const deletedHooks: DeletedManagedGitLabWebhook[] = [];
  const failedProjectIds: number[] = [];
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index];
    if (input.shouldContinueCleanup) {
      let shouldContinue: boolean;
      try {
        shouldContinue = await input.shouldContinueCleanup();
      } catch (error) {
        logExceptInTest('[removeManagedGitLabWebhooks] Revision fence read failed mid-cleanup', {
          integrationId: input.integration.id,
          projectId: target.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        for (let remaining = index; remaining < targets.length; remaining++) {
          failedProjectIds.push(targets[remaining].projectId);
        }
        break;
      }
      if (!shouldContinue) {
        break;
      }
    }
    try {
      await deleteProjectWebhook(accessToken, target.projectId, target.hookId, instanceUrl);
      deletedHooks.push(target);
    } catch (error) {
      failedProjectIds.push(target.projectId);
      logExceptInTest('[removeManagedGitLabWebhooks] Failed to delete managed webhook', {
        integrationId: input.integration.id,
        projectId: target.projectId,
        hookId: target.hookId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const deletedProjectIds = deletedHooks.map(hook => hook.projectId);
  if (deletedHooks.length > 0) {
    try {
      await input.removeConfiguredWebhookEntries(deletedHooks);
    } catch (error) {
      logExceptInTest('[removeManagedGitLabWebhooks] Failed to remove webhook metadata entries', {
        integrationId: input.integration.id,
        deletedProjectIds,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { deletedProjectIds, failedProjectIds };
}

async function restoreDeletedGitLabWebhooks(input: {
  integration: { id: string; metadata: unknown };
  userId: string;
  organizationId?: string;
  projectIds: readonly number[];
  /** Projects whose recorded hooks were just deleted, so they must be recreated. */
  recreatedProjectIds?: readonly number[];
  /**
   * When provided, only projects whose recorded entry still matches the expected hook ID are
   * restored, and the final merge only writes keys that still point at that hook.
   */
  expectedHookIds?: ReadonlyMap<number, number>;
  accessToken?: string;
}): Promise<WebhookSyncResult['errors']> {
  const candidateProjectIds = [...new Set(input.projectIds)];
  if (candidateProjectIds.length === 0) return [];

  const freshMetadata = await mutateGitLabMetadata(input.integration.id, () => null);
  const {
    webhookSecret,
    instanceUrl,
    configuredWebhooks: existingWebhooks,
  } = parseGitLabWebhookMetadata(freshMetadata);
  if (!webhookSecret) return [];

  const expectedHookIds = input.expectedHookIds;
  const uniqueProjectIds = expectedHookIds
    ? candidateProjectIds.filter(projectId => {
        const expectedHookId = expectedHookIds.get(projectId);
        return (
          expectedHookId !== undefined &&
          existingWebhooks[String(projectId)]?.hook_id === expectedHookId
        );
      })
    : candidateProjectIds;
  if (uniqueProjectIds.length === 0) return [];

  // Pass only the affected project IDs as both current and previous selection and scoped
  // existing map: syncWebhooksForRepositories can then ONLY create/update these hooks and can
  // never delete an unrelated project's webhook added by a concurrent save.
  const recreatedProjectIds = new Set(input.recreatedProjectIds ?? []);
  const scopedExistingWebhooks: Record<string, ConfiguredWebhook> = {};
  for (const projectId of uniqueProjectIds) {
    const entry = existingWebhooks[String(projectId)];
    if (!entry) continue;
    scopedExistingWebhooks[String(projectId)] = recreatedProjectIds.has(projectId)
      ? { ...entry, signing_key_version: undefined }
      : entry;
  }

  const accessToken =
    input.accessToken ??
    (await getValidGitLabToken(
      { ...input.integration, metadata: freshMetadata },
      {
        userId: input.userId,
        organizationId: input.organizationId,
      }
    ));
  const { result, updatedWebhooks } = await syncWebhooksForRepositories(
    accessToken,
    { secret: webhookSecret, integrationId: input.integration.id },
    uniqueProjectIds,
    uniqueProjectIds,
    scopedExistingWebhooks,
    instanceUrl
  );

  const restoredEntries: Record<string, ConfiguredWebhook> = {};
  for (const projectId of uniqueProjectIds) {
    const entry = updatedWebhooks[String(projectId)];
    if (entry) restoredEntries[String(projectId)] = entry;
  }
  const providerTouchedHooks = new Map<number, number>();
  for (const touched of [...result.created, ...result.updated]) {
    providerTouchedHooks.set(touched.projectId, touched.hookId);
  }
  const discardedTouchedHooks: Array<{
    projectId: number;
    hookId: number;
    entry: ConfiguredWebhook;
  }> = [];
  if (Object.keys(restoredEntries).length > 0) {
    // Merge only the restored project keys under the integration metadata lock so unrelated
    // hooks recorded concurrently are never overwritten or dropped. When restoring specific
    // adopted hooks, re-verify each key still records that hook so a concurrent deselection
    // or replacement is never resurrected. A hook this restore created or updated for a key
    // that is discarded here is no longer tracked by metadata, so it is deleted after the
    // transaction commits to prevent leaving an undiscoverable provider webhook behind.
    await mutateGitLabMetadata(input.integration.id, currentMetadata => {
      const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
      const merged = { ...currentWebhooks };
      let changed = false;
      for (const [projectKey, entry] of Object.entries(restoredEntries)) {
        if (expectedHookIds) {
          const projectId = Number(projectKey);
          const expectedHookId = expectedHookIds.get(projectId);
          const currentEntry = currentWebhooks[projectKey];
          if (
            expectedHookId === undefined ||
            currentEntry === undefined ||
            currentEntry.hook_id !== expectedHookId
          ) {
            const touchedHookId = providerTouchedHooks.get(projectId);
            if (
              touchedHookId !== undefined &&
              entry.hook_id === touchedHookId &&
              currentEntry?.hook_id !== touchedHookId
            ) {
              discardedTouchedHooks.push({
                projectId,
                hookId: touchedHookId,
                entry,
              });
            }
            continue;
          }
        }
        merged[projectKey] = entry;
        changed = true;
      }
      if (!changed) return null;
      return { set: { configured_webhooks: merged } };
    });
  }
  for (const discarded of discardedTouchedHooks) {
    const projectKey = String(discarded.projectId);
    let shouldDelete = false;
    await mutateGitLabMetadata(input.integration.id, currentMetadata => {
      const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
      const existing = currentWebhooks[projectKey];
      shouldDelete = existing?.hook_id !== discarded.hookId;
      if (shouldDelete || !existing || existing.signing_key_version === undefined) return null;
      // Preserve a concurrently recorded entry, but clear its signing-key
      // version so a later reconcile refreshes its token.
      return {
        set: {
          configured_webhooks: {
            ...currentWebhooks,
            [projectKey]: { ...existing, signing_key_version: undefined },
          },
        },
      };
    });
    if (!shouldDelete) {
      logExceptInTest('[restoreDeletedGitLabWebhooks] Skipped discarded hook cleanup', {
        integrationId: input.integration.id,
        projectId: discarded.projectId,
        hookId: discarded.hookId,
        reason: 'hook_recorded_concurrently',
      });
      continue;
    }
    try {
      await deleteProjectWebhook(accessToken, discarded.projectId, discarded.hookId, instanceUrl);
      logExceptInTest('[restoreDeletedGitLabWebhooks] Deleted discarded restored hook', {
        integrationId: input.integration.id,
        projectId: discarded.projectId,
        hookId: discarded.hookId,
      });
      let adoptedDuringDelete = false;
      await mutateGitLabMetadata(input.integration.id, currentMetadata => {
        const currentWebhooks = parseConfiguredGitLabWebhooks(currentMetadata.configured_webhooks);
        const existing = currentWebhooks[projectKey];
        if (!existing) return null;
        if (existing.hook_id === discarded.hookId) adoptedDuringDelete = true;
        if (existing.signing_key_version === undefined) return null;
        // Clear the signing-key version whether this entry was adopted during
        // the delete or installed concurrently, so a later reconcile refreshes it.
        return {
          set: {
            configured_webhooks: {
              ...currentWebhooks,
              [projectKey]: { ...existing, signing_key_version: undefined },
            },
          },
        };
      });
      if (adoptedDuringDelete) {
        logExceptInTest(
          '[restoreDeletedGitLabWebhooks] Restoring discarded hook adopted during cleanup',
          {
            integrationId: input.integration.id,
            projectId: discarded.projectId,
            hookId: discarded.hookId,
          }
        );
        const restoreErrors = await restoreDeletedGitLabWebhooks({
          integration: input.integration,
          userId: input.userId,
          organizationId: input.organizationId,
          projectIds: [discarded.projectId],
          recreatedProjectIds: [discarded.projectId],
          expectedHookIds: new Map([[discarded.projectId, discarded.hookId]]),
          accessToken,
        });
        result.errors.push(...restoreErrors);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      result.errors.push({
        projectId: discarded.projectId,
        error: errorMessage,
        operation: 'delete',
      });
      logExceptInTest('[restoreDeletedGitLabWebhooks] Failed to delete discarded restored hook', {
        integrationId: input.integration.id,
        projectId: discarded.projectId,
        hookId: discarded.hookId,
        error: errorMessage,
      });
      await recordOrphanedWebhookForRetry({
        integrationId: input.integration.id,
        projectId: discarded.projectId,
        hookId: discarded.hookId,
        entry: discarded.entry,
        logMessage: '[restoreDeletedGitLabWebhooks] Failed to record discarded hook for retry',
      });
    }
  }
  return result.errors;
}

export async function cleanupManagedGitLabWebhooksForOwner(input: {
  owner: Owner;
  userId: string;
  agentConfigId: string;
  expectedConfigRevision: number;
  projectIds: readonly number[];
}): Promise<ManagedGitLabWebhookCleanupResult> {
  const uniqueProjectIds = [...new Set(input.projectIds)];
  if (uniqueProjectIds.length === 0) {
    return { deletedProjectIds: [], failedProjectIds: [] };
  }
  let integration: PlatformIntegration | undefined;
  try {
    integration = await getIntegrationForOwner(input.owner, 'gitlab', 'active');
  } catch (error) {
    logExceptInTest(
      '[cleanupManagedGitLabWebhooksForOwner] Failed to load active GitLab integration',
      {
        agentConfigId: input.agentConfigId,
        projectIds: uniqueProjectIds,
        error: error instanceof Error ? error.message : String(error),
      }
    );
    return { deletedProjectIds: [], failedProjectIds: uniqueProjectIds };
  }
  if (!integration) {
    return { deletedProjectIds: [], failedProjectIds: [] };
  }
  // `agent_configs.config_revision` increments on every GitLab repository-selection or enable-state
  // write before that write syncs webhooks. Checking it after reading `integration.metadata` and
  // before every provider DELETE avoids targeting hooks from newer saves, and the post-DELETE
  // revision check below restores only deleted projects that are now selected (create/update only,
  // merging only those keys, never deleting unrelated hooks).
  const isSelectionRevisionCurrent = async (): Promise<boolean> => {
    const [current] = await db
      .select({ configRevision: agent_configs.config_revision })
      .from(agent_configs)
      .where(eq(agent_configs.id, input.agentConfigId))
      .limit(1);
    return current?.configRevision === input.expectedConfigRevision;
  };
  const result = await removeManagedGitLabWebhooks({
    integration,
    userId: input.userId,
    organizationId: input.owner.type === 'org' ? input.owner.id : undefined,
    projectIds: uniqueProjectIds,
    shouldContinueCleanup: isSelectionRevisionCurrent,
    removeConfiguredWebhookEntries: async deletedHooks => {
      const matchClauses = sql.join(
        deletedHooks.map(
          hook =>
            sql`(entry.key = ${String(hook.projectId)} AND jsonb_typeof(entry.value) = 'object' AND entry.value->>'hook_id' = ${String(hook.hookId)})`
        ),
        sql` OR `
      );
      await db
        .update(platform_integrations)
        .set({
          metadata: sql`jsonb_set(
            ${platform_integrations.metadata},
            '{configured_webhooks}',
            COALESCE(
              (
                SELECT jsonb_object_agg(entry.key, entry.value)
                FROM jsonb_each(${platform_integrations.metadata}->'configured_webhooks') AS entry(key, value)
                WHERE NOT (${matchClauses})
              ),
              '{}'::jsonb
            )
          )`,
        })
        .where(
          and(
            eq(platform_integrations.id, integration.id),
            sql`jsonb_typeof(${platform_integrations.metadata}->'configured_webhooks') = 'object'`
          )
        );
    },
  });

  if (result.deletedProjectIds.length > 0) {
    try {
      const [liveConfig] = await db
        .select({
          configRevision: agent_configs.config_revision,
          config: agent_configs.config,
        })
        .from(agent_configs)
        .where(eq(agent_configs.id, input.agentConfigId))
        .limit(1);
      if (liveConfig && liveConfig.configRevision !== input.expectedConfigRevision) {
        const liveSelectedIds = gitLabSelectionEntries(liveConfig.config)
          .selected.map(parseLegacyGitLabProjectId)
          .filter((projectId): projectId is number => projectId !== null);
        const deletedSet = new Set(result.deletedProjectIds);
        const projectsToRestore = liveSelectedIds.filter(id => deletedSet.has(id));
        if (projectsToRestore.length > 0) {
          const liveIntegration = await getIntegrationForOwner(input.owner, 'gitlab', 'active');
          if (liveIntegration) {
            const restoreErrors = await restoreDeletedGitLabWebhooks({
              integration: liveIntegration,
              userId: input.userId,
              organizationId: input.owner.type === 'org' ? input.owner.id : undefined,
              projectIds: projectsToRestore,
            });
            if (restoreErrors.length > 0) {
              logExceptInTest(
                '[cleanupManagedGitLabWebhooksForOwner] Post-delete webhook restore failed',
                {
                  integrationId: liveIntegration.id,
                  agentConfigId: input.agentConfigId,
                  deletedProjectIds: result.deletedProjectIds,
                  errors: restoreErrors,
                }
              );
            }
          }
        }
      }
    } catch (error) {
      logExceptInTest('[cleanupManagedGitLabWebhooksForOwner] Post-delete webhook re-sync failed', {
        integrationId: integration.id,
        agentConfigId: input.agentConfigId,
        deletedProjectIds: result.deletedProjectIds,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}
