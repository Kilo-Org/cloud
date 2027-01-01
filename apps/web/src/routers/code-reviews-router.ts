import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  getGitHubConnectionStatusForOwner,
  getGitLabConnectionStatusRowForOwner,
  getIntegrationForOwner,
  updateIntegrationMetadataForOwner,
} from '@/lib/integrations/db/platform-integrations';
import {
  getAgentConfigForOwner,
  upsertAgentConfigForOwner,
} from '@/lib/agent-config/db/agent-configs';
import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import { StoredCodeReviewSandboxAllocationSchema } from '@kilocode/db/schema-types';
import { fetchGitHubRepositoriesForUser } from '@/lib/cloud-agent/github-integration-helpers';
import { fetchGitLabRepositoriesForUser } from '@/lib/cloud-agent/gitlab-integration-helpers';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import { parseGitLabWebhookMetadata } from '@/lib/integrations/platforms/gitlab/webhook-sync';
import { reconcileStoredGitLabWebhooks } from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import { isGitLabCredentialConnected } from '@/lib/integrations/gitlab-service';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { setCodeReviewEnabled } from '@/lib/code-reviews/enable-code-review';
import {
  discardUnclaimedPreEnrolledWorkGrants,
  preflightReviewWorkGrantEnable,
  reviewWorkGrantConsent,
  type PreEnrolledWorkGrantsBatch,
} from '@/lib/code-reviews/work-grant-consent';
import {
  createManualCodeReviewJob,
  ManualCodeReviewJobInputSchema,
} from '@/lib/code-reviews/manual-code-review-jobs';
import {
  PERSONAL_REVIEW_PLATFORMS,
  applyCodeReviewConfigPatch,
  type CodeReviewFieldMergePatch,
  type CodeReviewPlatform,
} from '@kilocode/app-shared/code-review';
import { repositoryModeForPlatform } from '@/lib/code-reviews/core/repository-mode';
import {
  settleGitLabReviewConfigWrite,
  synchronizeGitLabReviewWebhooks,
} from '@/lib/code-reviews/gitlab-post-write';
import {
  requireGitLabRepositorySelection,
  requireStoredGitLabReviewConfigScope,
} from '@/lib/code-reviews/gitlab-repository-scope';
import { storedExclusionFieldsForWrite } from '@/lib/code-reviews/core/branch-exclusion-config';
import {
  buildPatchReviewConfigInputSchema,
  buildSaveReviewConfigInputSchema,
  MAX_SELECTED_REPOSITORIES,
} from '@/routers/code-review-input-bounds';
import {
  applyPreservedReviewSelection,
  buildDefaultReviewConfig,
  buildStoredReviewConfig,
  buildStoredReviewConfigSnapshot,
  mapStoredReviewConfig,
} from '@/routers/code-review-config-mapping';

const PlatformSchema = z.enum(PERSONAL_REVIEW_PLATFORMS).default('github');

// Personal integrations are GitHub/GitLab only, so override repo IDs are numeric.
const SaveReviewConfigInputSchema = buildSaveReviewConfigInputSchema({
  platform: PlatformSchema,
  selectedRepositoryIds: z.array(z.number().int()).max(MAX_SELECTED_REPOSITORIES),
  repositoryId: z.number(),
  sandboxAllocation: StoredCodeReviewSandboxAllocationSchema,
});

// Field-merge PATCH schema for personal users. Strict subset of
// SaveReviewConfigInputSchema: every field is optional (omission = preserve
// stored value), no defaults. Mobile uses this for partial updates; web forms
// stay on the full save. Reuses the same per-field bounds as
// SaveReviewConfigInputSchema so a partial update can't smuggle in values
// that the full save would reject.
const PatchReviewConfigInputSchema = buildPatchReviewConfigInputSchema({
  platform: PlatformSchema,
  selectedRepositoryIds: z.array(z.number().int()).max(MAX_SELECTED_REPOSITORIES),
  selectedRepositoryDeltaId: z.number().int(),
  repositoryId: z.number(),
  sandboxAllocation: StoredCodeReviewSandboxAllocationSchema,
});

/**
 * Personal Code Reviewer settings keep the dedicated Kilo review container.
 * The config schema is shared with organization settings, so the field is
 * accepted at the boundary only to refuse it explicitly.
 */
function refuseSandboxAllocation(allocation: string | null | undefined): void {
  if (allocation) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Compute selection is available only for organization Code Reviewer settings',
    });
  }
}

const personalReviewAgentProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

type PersonalReviewConfigWriteInput = {
  ctx: Parameters<typeof reviewWorkGrantConsent>[0];
  owner: { type: 'user'; id: string; userId: string };
  platform: string;
  previousConfig: Awaited<ReturnType<typeof getAgentConfigForOwner>>;
  config: CodeReviewAgentConfig;
  authorizesScope: boolean;
  gitlabSettlement: {
    enroll: boolean;
    repairUnchangedEnabledConnection: boolean;
  };
  webhookSync: {
    shouldSync: boolean;
    selectedRepositoryIds: Array<number | string>;
    previousRepositoryIds: Array<number | string>;
    logLabel: 'saveReviewConfig' | 'patchReviewConfig';
  };
};

async function writePersonalReviewConfig({
  ctx,
  owner,
  platform,
  previousConfig,
  config,
  authorizesScope,
  gitlabSettlement,
  webhookSync,
}: PersonalReviewConfigWriteInput) {
  const writtenConfigRow = await upsertAgentConfigForOwner({
    owner,
    agentType: 'code_review',
    platform,
    deferRetirements: platform === PLATFORM.GITLAB,
    workGrantConsent: authorizesScope
      ? reviewWorkGrantConsent(ctx, owner, platform, 'scope')
      : undefined,
    preserveCodeReviewRepositorySelection: !authorizesScope,
    config,
    preserveCodeReviewFeatureSettings: true,
    createdBy: ctx.user.id,
  });
  if (platform === PLATFORM.GITLAB) {
    await settleGitLabReviewConfigWrite({
      owner,
      userId: ctx.user.id,
      platform,
      previousConfig,
      writtenConfigRow,
      enroll: gitlabSettlement.enroll,
      repairUnchangedEnabledConnection: gitlabSettlement.repairUnchangedEnabledConnection,
      authorizesScope,
    });
  }

  const webhookSyncResult = await synchronizeGitLabReviewWebhooks({
    owner,
    userId: ctx.user.id,
    shouldSync: webhookSync.shouldSync,
    selectedRepositoryIds: webhookSync.selectedRepositoryIds,
    previousRepositoryIds: webhookSync.previousRepositoryIds,
    logLabel: webhookSync.logLabel,
  });

  return {
    success: true,
    webhookSync: webhookSyncResult,
  };
}

function rethrowReviewConfigWriteError(
  error: unknown,
  context: { logMessage: string; errorMessage: string }
): never {
  if (error instanceof TRPCError) throw error;
  console.error(context.logMessage, error);
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: context.errorMessage,
  });
}

async function setPersonalReviewAgentEnabled(params: {
  ctx: Parameters<typeof reviewWorkGrantConsent>[0];
  owner: { type: 'user'; id: string; userId: string };
  platform: CodeReviewPlatform;
  isEnabled: boolean;
  allowPartialEnable?: boolean;
  preEnrolledWorkGrants?: PreEnrolledWorkGrantsBatch;
}) {
  try {
    if (params.platform === PLATFORM.GITLAB && params.isEnabled) {
      const existingConfig = await getAgentConfigForOwner(
        params.owner,
        'code_review',
        params.platform
      );
      if (existingConfig) {
        await requireStoredGitLabReviewConfigScope(params.owner, existingConfig.config);
      }
    }

    const toggle = await setCodeReviewEnabled({
      owner: params.owner,
      platform: params.platform,
      isEnabled: params.isEnabled,
      createdBy: params.ctx.user.id,
      workGrantConsent: params.isEnabled
        ? reviewWorkGrantConsent(
            params.ctx,
            params.owner,
            params.platform,
            'enable',
            params.preEnrolledWorkGrants
          )
        : undefined,
      allowPartialEnable: params.allowPartialEnable === true,
    });

    const storedConfig = await getAgentConfigForOwner(params.owner, 'code_review', params.platform);
    const config = storedConfig
      ? mapStoredReviewConfig(params.platform, 'personal', storedConfig)
      : buildDefaultReviewConfig(params.platform, 'personal');

    const success: boolean = true;
    return {
      success,
      isEnabled: params.isEnabled,
      ...(toggle.skippedRepositories.length > 0
        ? { skippedRepositories: toggle.skippedRepositories }
        : {}),
      config,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    console.error('Error toggling review agent:', error);
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to toggle review agent',
    });
  } finally {
    await discardUnclaimedPreEnrolledWorkGrants(
      params.preEnrolledWorkGrants,
      'Failed to retire pre-enrolled review work grants:'
    );
  }
}

export const personalReviewAgentRouter = createTRPCRouter({
  createManualReviewJob: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(ManualCodeReviewJobInputSchema)
    .mutation(async ({ ctx, input }) => {
      const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
      return await createManualCodeReviewJob({ owner, input });
    }),

  getGitHubStatus: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .query(async ({ ctx }) => {
      const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
      return await getGitHubConnectionStatusForOwner(owner);
    }),

  listGitHubRepositories: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(z.object({ forceRefresh: z.boolean().optional().default(false) }).optional())
    .query(async ({ ctx, input }) => {
      return await fetchGitHubRepositoriesForUser(ctx.user.id, input?.forceRefresh ?? false);
    }),

  getGitLabStatus: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .query(async ({ ctx }) => {
      const owner = { type: 'user' as const, id: ctx.user.id };
      const integration = await getGitLabConnectionStatusRowForOwner(owner);

      // An existing row that cannot serve a review is a different state from
      // "never connected": the account already authorized this integration, so
      // the connect gate must explain that the connection has to be
      // re-authorized instead of asking for a first-time connect that the user
      // already completed.
      if (!integration) {
        return {
          connected: false,
          reconnectRequired: false,
          integration: null,
        };
      }

      if (!isPlatformIntegrationHealthy(integration)) {
        return {
          connected: false,
          reconnectRequired: true,
          integration: null,
        };
      }

      // The row being active says nothing about the stored credential. Ask the
      // token service to resolve it, exactly as a review read would, so an
      // expired or revoked credential reports as not connected instead of
      // sending the settings surface into review-only content.
      if (
        !(await isGitLabCredentialConnected(integration, {
          userId: ctx.user.id,
        }))
      ) {
        return {
          connected: false,
          reconnectRequired: true,
          integration: null,
        };
      }

      // NOTE: The webhook secret is intentionally NOT returned here. The
      // previous shape leaked it on every status read (self-only, but still
      // a status-read leak). The secret is now surfaced only via the
      // self-gated `gitlab.regenerateWebhookSecret` mutation (returned
      // once, on demand). See P1-D-32.
      return {
        connected: true,
        reconnectRequired: false,
        integration: {
          accountLogin: integration.platform_account_login,
          repositorySelection: integration.repository_access,
          installedAt: integration.installed_at,
          instanceUrl: parseGitLabWebhookMetadata({
            gitlab_instance_url: integration.gitlab_instance_url,
          }).instanceUrl,
        },
      };
    }),

  listGitLabRepositories: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(z.object({ forceRefresh: z.boolean().optional().default(false) }).optional())
    .query(async ({ ctx, input }) => {
      return await fetchGitLabRepositoriesForUser(ctx.user.id, input?.forceRefresh ?? false);
    }),

  getReviewConfig: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(z.object({ platform: PlatformSchema }).optional())
    .query(async ({ ctx, input }) => {
      const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
      const platform = input?.platform ?? 'github';
      const config = await getAgentConfigForOwner(owner, 'code_review', platform);
      if (!config) {
        return buildDefaultReviewConfig(platform, 'personal');
      }
      return mapStoredReviewConfig(platform, 'personal', config);
    }),

  saveReviewConfig: personalReviewAgentProcedure
    .input(SaveReviewConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        refuseSandboxAllocation(input.sandboxAllocation);
        const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
        const platform = input.platform ?? 'github';

        // GitLab code review has no 'all' repository mode: the webhook handler
        // reviews only selected or manually added projects. The same rule settles
        // the stored mode and the GitLab hook-sync decision below.
        const repositorySelectionMode = repositoryModeForPlatform(
          platform,
          input.repositorySelectionMode
        );

        const previousConfig = await getAgentConfigForOwner(owner, 'code_review', platform);
        const previousRepoIds =
          (previousConfig?.config as CodeReviewAgentConfig | undefined)?.selected_repository_ids ||
          [];
        const deduplicatedSelectedRepositoryIds = [...new Set(input.selectedRepositoryIds ?? [])];

        if (platform === PLATFORM.GITLAB) {
          await requireGitLabRepositorySelection(owner, {
            selectedRepositoryIds: deduplicatedSelectedRepositoryIds,
            manuallyAddedRepositories: input.manuallyAddedRepositories ?? [],
          });
        }

        const authorizesScope =
          input.repositorySelectionMode !== undefined ||
          input.selectedRepositoryIds !== undefined ||
          input.manuallyAddedRepositories !== undefined;
        return await writePersonalReviewConfig({
          ctx,
          owner,
          platform,
          previousConfig,
          // Per-repository model overrides are independent of the trigger selection —
          // they apply in both 'all' and 'selected' modes.
          config: buildStoredReviewConfig({
            platform,
            scope: 'personal',
            reviewStyle: input.reviewStyle,
            focusAreas: input.focusAreas,
            customInstructions: input.customInstructions,
            modelSlug: input.modelSlug,
            thinkingEffort: input.thinkingEffort,
            gateThreshold: input.gateThreshold,
            repositorySelectionMode,
            selectedRepositoryIds: deduplicatedSelectedRepositoryIds,
            manuallyAddedRepositories: input.manuallyAddedRepositories,
            repositoryModelOverrides: input.repositoryModelOverrides,
            disableReviewMd: input.disableReviewMd,
            reviewGuidelineSourceRepositories: input.reviewGuidelineSourceRepositories,
            skipBotPullRequests: input.skipBotPullRequests,
            // A client that does not know this setting must not reset it. The
            // upsert preserves the stored value when the key is absent.
            autoResolveFixedThreads: input.autoResolveFixedThreads,
            exclusionFields: storedExclusionFieldsForWrite(input),
          }),
          authorizesScope,
          gitlabSettlement: {
            enroll: true,
            repairUnchangedEnabledConnection: false,
          },
          webhookSync: {
            shouldSync:
              platform === PLATFORM.GITLAB &&
              authorizesScope &&
              input.autoConfigureWebhooks !== false &&
              repositorySelectionMode === 'selected',
            selectedRepositoryIds: deduplicatedSelectedRepositoryIds,
            previousRepositoryIds: previousRepoIds,
            logLabel: 'saveReviewConfig',
          },
        });
      } catch (error) {
        rethrowReviewConfigWriteError(error, {
          logMessage: 'Error saving review config:',
          errorMessage: 'Failed to save review configuration',
        });
      }
    }),

  /**
   * Field-merge PATCH for the personal user's review agent configuration.
   *
   * Unlike `saveReviewConfig` (full-document overwrite), this procedure READS
   * the current stored config and applies ONLY the fields present in the
   * patch — every unlisted field is preserved verbatim. Designed for the
   * mobile app, which edits one or two settings at a time and must not
   * clobber `manuallyAddedRepositories`, `repositoryModelOverrides`, or
   * feature flags the mobile UI doesn't surface.
   *
   * Platform forcing from the full save is re-applied post-merge (GitLab
   * forces `repository_selection_mode = 'selected'`). GitLab webhook sync
   * runs ONLY when `selectedRepositoryIds` or `selectedRepositoryDelta` is
   * present in the patch, so an unrelated edit (e.g. `modelSlug` only)
   * never touches integration metadata.
   *
   * `preserveCodeReviewFeatureSettings: true` keeps `review_memory_enabled`
   * and `review_analytics_enabled` on the row even when the patch supplies
   * neither, matching the full-save contract.
   *
   * With no stored config, the patch applies to the defaults that
   * `getReviewConfig` returns and creates the row (disabled).
   */
  patchReviewConfig: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PatchReviewConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      let preEnrolledWorkGrants: PreEnrolledWorkGrantsBatch | undefined;
      try {
        refuseSandboxAllocation(input.sandboxAllocation);
        const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
        const platform = input.platform;

        if (
          input.selectedRepositoryIds !== undefined &&
          input.selectedRepositoryDelta !== undefined
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Send either selectedRepositoryIds or selectedRepositoryDelta, not both.',
          });
        }

        const previousConfig = await getAgentConfigForOwner(owner, 'code_review', platform);
        const prevCfg: Partial<CodeReviewAgentConfig> = previousConfig
          ? (previousConfig.config as CodeReviewAgentConfig)
          : {};
        const previousRepoIds = prevCfg.selected_repository_ids ?? [];

        // Delta repository selection: `selectedRepositoryDelta` computes
        // next = (stored ∪ add) \ remove, with remove winning on overlap.
        // The full-array `selectedRepositoryIds` input is kept for
        // compatibility and flows through the merge helper unchanged.
        let selectedRepositoryIdsFromDelta: Array<number | string> | undefined;
        if (input.selectedRepositoryDelta !== undefined) {
          const remove = new Set<number | string>(input.selectedRepositoryDelta.remove);
          selectedRepositoryIdsFromDelta = [
            ...new Set([...previousRepoIds, ...input.selectedRepositoryDelta.add]),
          ].filter(repositoryId => !remove.has(repositoryId));
        }

        // Convert the stored snake_case config to a camelCase snapshot for
        // the merge helper. Kept in lockstep with `getReviewConfig` through
        // the shared mapping helper.
        const stored = buildStoredReviewConfigSnapshot({
          platform,
          scope: 'personal',
          cfg: prevCfg,
        });

        // Field-merge: every key absent from `input` is preserved from
        // `stored`. `null` is an explicit "clear" (e.g. customInstructions).
        // Council-related keys aren't accepted by the personal input schema
        // so they can never reach this handler. `selectedRepositoryDelta` is
        // stripped — the patch helper only accepts known config keys; the
        // delta is applied separately above.
        const {
          platform: _ignored,
          selectedRepositoryDelta: _delta,
          sandboxAllocation: _sandboxAllocation,
          isEnabled: _isEnabled,
          allowPartialEnable: _allowPartialEnable,
          ...rest
        } = input;
        const patch: CodeReviewFieldMergePatch = rest;
        const merged = applyCodeReviewConfigPatch(stored, patch);

        // Effective selected repository ids: a delta input computes the next
        // array above; a full-array input flows through the merge helper.
        const effectiveSelectedRepositoryIds: Array<number | string> =
          selectedRepositoryIdsFromDelta ?? merged.selectedRepositoryIds ?? [];
        const deduplicatedEffectiveSelectedRepositoryIds = [
          ...new Set(effectiveSelectedRepositoryIds),
        ];
        if (
          (input.selectedRepositoryDelta !== undefined ||
            input.selectedRepositoryIds !== undefined) &&
          deduplicatedEffectiveSelectedRepositoryIds.length > MAX_SELECTED_REPOSITORIES
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `At most ${MAX_SELECTED_REPOSITORIES} repositories can be selected.`,
          });
        }

        // Re-apply platform forcing post-merge. GitLab only supports
        // 'selected' repo mode server-side, so an omitted or 'all'
        // repositorySelectionMode is clamped to 'selected' here. The full
        // save applies the same clamp; the PATCH must too or a save→patch
        // round-trip could land on an invalid mode.
        const isGitLab = platform === PLATFORM.GITLAB;
        const repositorySelectionMode: 'all' | 'selected' = isGitLab
          ? 'selected'
          : (merged.repositorySelectionMode ?? 'all');

        const patchesSelection =
          input.selectedRepositoryIds !== undefined || input.selectedRepositoryDelta !== undefined;
        if (isGitLab && (patchesSelection || input.manuallyAddedRepositories !== undefined)) {
          await requireGitLabRepositorySelection(owner, {
            selectedRepositoryIds: deduplicatedEffectiveSelectedRepositoryIds,
            manuallyAddedRepositories: merged.manuallyAddedRepositories ?? [],
          });
        }

        const authorizesScope =
          input.repositorySelectionMode !== undefined ||
          patchesSelection ||
          input.manuallyAddedRepositories !== undefined;

        const storedConfigForWrite = buildStoredReviewConfig({
          platform,
          scope: 'personal',
          reviewStyle: merged.reviewStyle,
          focusAreas: merged.focusAreas,
          customInstructions: merged.customInstructions,
          modelSlug: merged.modelSlug,
          thinkingEffort: merged.thinkingEffort,
          gateThreshold: merged.gateThreshold,
          repositorySelectionMode,
          selectedRepositoryIds: deduplicatedEffectiveSelectedRepositoryIds,
          manuallyAddedRepositories: merged.manuallyAddedRepositories,
          repositoryModelOverrides: merged.repositoryModelOverrides,
          disableReviewMd: merged.disableReviewMd,
          reviewGuidelineSourceRepositories: merged.reviewGuidelineSourceRepositories,
          skipBotPullRequests: merged.skipBotPullRequests,
          // Omission preserves the stored value atomically in the upsert, so a
          // PATCH built from an earlier read cannot turn the setting back on.
          autoResolveFixedThreads:
            input.autoResolveFixedThreads !== undefined
              ? merged.autoResolveFixedThreads
              : undefined,
          exclusionFields: storedExclusionFieldsForWrite(input),
        });

        // The upsert preserves the stored selection verbatim when the patch does
        // not authorize selection changes, so validate that effective config rather
        // than the filtered snapshot we derived from the read.
        const effectiveConfigForEnable = authorizesScope
          ? storedConfigForWrite
          : applyPreservedReviewSelection({
              platform,
              config: storedConfigForWrite,
              previousConfig: previousConfig?.config,
            });

        // Validate enable preconditions before committing the config write so a
        // rejected enable cannot leave a saved config behind with a failed response.
        if (input.isEnabled === true) {
          if (isGitLab) {
            await requireStoredGitLabReviewConfigScope(owner, effectiveConfigForEnable);
          }
          preEnrolledWorkGrants = await preflightReviewWorkGrantEnable({
            ctx,
            owner,
            platform,
            config: effectiveConfigForEnable,
          });
        }

        // GitLab webhook sync runs ONLY when the patch actually carries
        // `selectedRepositoryIds` or `selectedRepositoryDelta`. A patch that
        // doesn't touch selection (e.g. mobile updating `focusAreas`) must
        // not mutate integration metadata. Auto-configure is honored when
        // present, defaulting to true to match the full-save default.
        const writeResult = await writePersonalReviewConfig({
          ctx,
          owner,
          platform,
          previousConfig,
          config: storedConfigForWrite,
          authorizesScope,
          gitlabSettlement: {
            enroll:
              input.selectedRepositoryIds !== undefined ||
              input.selectedRepositoryDelta !== undefined ||
              input.manuallyAddedRepositories !== undefined,
            repairUnchangedEnabledConnection: true,
          },
          webhookSync: {
            shouldSync:
              isGitLab &&
              (input.selectedRepositoryIds !== undefined ||
                input.selectedRepositoryDelta !== undefined) &&
              (input.autoConfigureWebhooks ?? true) &&
              repositorySelectionMode === 'selected',
            selectedRepositoryIds: deduplicatedEffectiveSelectedRepositoryIds,
            previousRepositoryIds: previousRepoIds,
            logLabel: 'patchReviewConfig',
          },
        });

        if (input.isEnabled === undefined) {
          const storedConfig = await getAgentConfigForOwner(owner, 'code_review', platform);
          const config = storedConfig
            ? mapStoredReviewConfig(platform, 'personal', storedConfig)
            : buildDefaultReviewConfig(platform, 'personal');
          return { ...writeResult, config };
        }

        let toggleResult: Awaited<ReturnType<typeof setPersonalReviewAgentEnabled>> | undefined;
        let enableError: { code: TRPCError['code']; message: string } | undefined;
        try {
          toggleResult = await setPersonalReviewAgentEnabled({
            ctx,
            owner,
            platform,
            isEnabled: input.isEnabled,
            allowPartialEnable: input.allowPartialEnable,
            preEnrolledWorkGrants,
          });
        } catch (error) {
          enableError =
            error instanceof TRPCError
              ? { code: error.code, message: error.message }
              : { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to toggle review agent' };
        }

        if (toggleResult) {
          return { ...writeResult, ...toggleResult };
        }

        const storedConfig = await getAgentConfigForOwner(owner, 'code_review', platform);
        const config = storedConfig
          ? mapStoredReviewConfig(platform, 'personal', storedConfig)
          : buildDefaultReviewConfig(platform, 'personal');
        return {
          ...writeResult,
          isEnabled: config.isEnabled,
          config,
          ...(enableError ? { enableError } : {}),
        };
      } catch (error) {
        rethrowReviewConfigWriteError(error, {
          logMessage: 'Error patching review config:',
          errorMessage: 'Failed to patch review configuration',
        });
      } finally {
        await discardUnclaimedPreEnrolledWorkGrants(
          preEnrolledWorkGrants,
          'Failed to retire pre-enrolled review work grants:'
        );
      }
    }),

  /**
   * Sets up or repairs the GitLab webhooks for the repository selection that is
   * already stored. It accepts no selection, so it cannot change the review
   * scope or a work grant, and it is available without changing repositories.
   */
  reconcileGitLabWebhooks: personalReviewAgentProcedure.mutation(async ({ ctx }) => {
    const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
    const config = await getAgentConfigForOwner(owner, 'code_review', PLATFORM.GITLAB);
    if (!config) {
      logExceptInTest('[reconcileGitLabWebhooks] Setup skipped', {
        reason: 'no_config',
        owner: 'personal',
      });
      return { success: true, webhookSync: null };
    }
    const configData = config.config as CodeReviewAgentConfig;
    // GitLab rows always read as `selected`, including legacy rows stored as
    // `all`, exactly like getReviewConfig.
    if (
      repositoryModeForPlatform(PLATFORM.GITLAB, configData.repository_selection_mode) !==
      'selected'
    ) {
      logExceptInTest('[reconcileGitLabWebhooks] Setup skipped', {
        reason: 'mode_not_selected',
        owner: 'personal',
      });
      return { success: true, webhookSync: null };
    }
    const integration = await getIntegrationForOwner(owner, PLATFORM.GITLAB);
    if (!integration) {
      logExceptInTest('[reconcileGitLabWebhooks] Setup skipped', {
        reason: 'no_integration',
        owner: 'personal',
      });
      return { success: true, webhookSync: null };
    }

    await requireStoredGitLabReviewConfigScope(owner, config.config);

    const webhookSync = await reconcileStoredGitLabWebhooks({
      integration,
      userId: ctx.user.id,
      storedSelectedRepositoryIds: configData.selected_repository_ids ?? [],
      persistConfiguredWebhooks: updated =>
        updateIntegrationMetadataForOwner(
          owner,
          PLATFORM.GITLAB,
          { configured_webhooks: updated },
          integration.id
        ),
    });

    return { success: true, webhookSync };
  }),

  toggleReviewAgent: personalReviewAgentProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(
      z.object({
        platform: PlatformSchema,
        isEnabled: z.boolean(),
        allowPartialEnable: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
      const platform = input.platform ?? 'github';
      return setPersonalReviewAgentEnabled({
        ctx,
        owner,
        platform,
        isEnabled: input.isEnabled,
        allowPartialEnable: input.allowPartialEnable,
      });
    }),
});
