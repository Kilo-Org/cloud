import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import type { DeferredWorkGrantSettlement } from '@/lib/agent-config/db/agent-configs';
import * as z from 'zod';
import {
  getGitHubConnectionStatusForOwner,
  getIntegrationForOwner,
  updateIntegrationMetadataForOwner,
} from '@/lib/integrations/db/platform-integrations';
import {
  getAgentConfigForOwner,
  upsertAgentConfigForOwner,
} from '@/lib/agent-config/db/agent-configs';
import type { CodeReviewAgentConfig, RepositoryModelOverride } from '@/lib/agent-config/core/types';
import { agentVariantSchema } from '@/routers/cloud-agent-next-schemas';
import {
  StoredCodeReviewSandboxAllocationSchema,
  ReviewGuidelineSourceRepositoriesSchema,
} from '@kilocode/db/schema-types';
import { fetchGitHubRepositoriesForUser } from '@/lib/cloud-agent/github-integration-helpers';
import { fetchGitLabRepositoriesForUser } from '@/lib/cloud-agent/gitlab-integration-helpers';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  syncWebhooksForRepositories,
  type ConfiguredWebhook,
} from '@/lib/integrations/platforms/gitlab/webhook-sync';
import { reconcileStoredGitLabWebhooks } from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import { settleFailedCodeReviewWrite } from '@/lib/code-reviews/settle-failed-selection';
import {
  enrollSelectedGitLabProjects,
  getValidGitLabToken,
  isGitLabCredentialConnected,
  repairGitLabForgeGrantEnrollment,
} from '@/lib/integrations/gitlab-service';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getCodeReviewActionRequiredState } from '@/lib/code-reviews/action-required';
import { setCodeReviewEnabled } from '@/lib/code-reviews/enable-code-review';
import { reviewWorkGrantConsent } from '@/lib/code-reviews/work-grant-consent';
import { getReviewMemoryEnabledFromConfig } from '@/lib/code-reviews/review-memory/settings';
import {
  createManualCodeReviewJob,
  ManualCodeReviewJobInputSchema,
} from '@/lib/code-reviews/manual-code-review-jobs';
import {
  GATE_THRESHOLDS,
  PERSONAL_REVIEW_PLATFORMS,
  REVIEW_STYLES,
  applyCodeReviewConfigPatch,
  type CodeReviewFieldMergePatch,
  type CodeReviewStoredConfig,
} from '@kilocode/app-shared/code-review';
import { repositoryModeForPlatform } from '@/lib/code-reviews/core/repository-mode';
import {
  requireGitLabRepositorySelection,
  requireStoredGitLabReviewConfigScope,
} from '@/lib/code-reviews/gitlab-repository-scope';
import {
  excludedBaseBranchesInputSchema,
  refineExclusionRepositoryIdsForPlatform,
  repositoryExcludedBaseBranchesFromStored,
  repositoryExcludedBaseBranchesInputSchema,
  storedExclusionFieldsForWrite,
} from '@/lib/code-reviews/core/branch-exclusion-config';

const PlatformSchema = z.enum(PERSONAL_REVIEW_PLATFORMS).default('github');

const ManuallyAddedRepositoryInputSchema = z.object({
  id: z.number(),
  name: z.string(),
  full_name: z.string(),
  private: z.boolean(),
});

// Personal integrations are GitHub/GitLab only, so override repo IDs are numeric.
const RepositoryModelOverrideInputSchema = z.object({
  repositoryId: z.number(),
  repoFullName: z.string().max(511),
  // Keep in sync with RepositoryModelOverrideSchema.model_slug (canonical storage),
  // so an over-long slug is rejected at save time rather than failing the config's
  // canonical parse on read.
  modelSlug: z.string().max(512),
  thinkingEffort: agentVariantSchema.nullable().optional(),
});

// Bound the overrides array so a caller cannot grow the JSONB config unbounded, and
// reject duplicate entries for the same repo (by id or full name) — dispatch resolves
// via first-match, so duplicates would silently pick one. Mirrors the duplicate
// rejection already applied to Bitbucket selectedRepositoryIds.
const MAX_REPOSITORY_MODEL_OVERRIDES = 1000;

// Bound the selected repository ids so a caller cannot grow the config JSONB
// or fan out unbounded GitLab webhook-sync requests.
const MAX_SELECTED_REPOSITORIES = 1000;

function rejectDuplicateRepositoryModelOverrides(
  overrides: Array<{ repositoryId: number | string; repoFullName: string }>,
  ctx: z.RefinementCtx
) {
  const seenIds = new Set<number | string>();
  const seenNames = new Set<string>();
  for (const override of overrides) {
    if (seenIds.has(override.repositoryId) || seenNames.has(override.repoFullName)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Duplicate repository model override for the same repository',
      });
      return;
    }
    seenIds.add(override.repositoryId);
    seenNames.add(override.repoFullName);
  }
}

const SaveReviewConfigInputSchema = z
  .object({
    platform: PlatformSchema,
    reviewStyle: z.enum(REVIEW_STYLES),
    focusAreas: z.array(z.string()),
    customInstructions: z.string().optional(),
    modelSlug: z.string(),
    thinkingEffort: agentVariantSchema.nullable().optional(),
    repositorySelectionMode: z.enum(['all', 'selected']).optional(),
    selectedRepositoryIds: z.array(z.number().int()).max(MAX_SELECTED_REPOSITORIES).optional(),
    manuallyAddedRepositories: z.array(ManuallyAddedRepositoryInputSchema).optional(),
    repositoryModelOverrides: z
      .array(RepositoryModelOverrideInputSchema)
      .max(MAX_REPOSITORY_MODEL_OVERRIDES)
      .superRefine(rejectDuplicateRepositoryModelOverrides)
      .optional(),
    excludedBaseBranches: excludedBaseBranchesInputSchema,
    repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesInputSchema,
    disableReviewMd: z.boolean().optional(),
    reviewGuidelineSourceRepositories: ReviewGuidelineSourceRepositoriesSchema.optional(),
    skipBotPullRequests: z.boolean().optional(),
    // Default off. Offered only on a platform whose adapter can prove ownership.
    autoResolveFixedThreads: z.boolean().optional(),
    gateThreshold: z.enum(GATE_THRESHOLDS).optional(),
    // Organization-only field. Accepted so a non-null value is refused with an
    // explicit reason instead of being silently dropped; personal review
    // settings never store a compute choice.
    sandboxAllocation: StoredCodeReviewSandboxAllocationSchema.nullable().optional(),
    // GitLab-specific: auto-configure webhooks
    autoConfigureWebhooks: z.boolean().optional().default(true),
  })
  .superRefine((value, ctx) => {
    refineExclusionRepositoryIdsForPlatform(
      value.platform,
      value.repositoryExcludedBaseBranches,
      ctx
    );
  });

// Field-merge PATCH schema for personal users. Strict subset of
// SaveReviewConfigInputSchema: every field is optional (omission = preserve
// stored value), no defaults. Mobile uses this for partial updates; web forms
// stay on the full save. Reuses the same per-field bounds as
// SaveReviewConfigInputSchema so a partial update can't smuggle in values
// that the full save would reject.
const PatchReviewConfigInputSchema = z
  .object({
    platform: PlatformSchema,
    reviewStyle: z.enum(REVIEW_STYLES).optional(),
    focusAreas: z.array(z.string()).optional(),
    customInstructions: z.string().optional(),
    modelSlug: z.string().optional(),
    thinkingEffort: agentVariantSchema.nullable().optional(),
    repositorySelectionMode: z.enum(['all', 'selected']).optional(),
    selectedRepositoryIds: z.array(z.number().int()).max(MAX_SELECTED_REPOSITORIES).optional(),
    // Compatibility: selectedRepositoryIds full-array input kept for web save and mobile clients before delta support; remove when web and all shipped mobile clients send deltas.
    selectedRepositoryDelta: z
      .object({
        add: z.array(z.number().int()).max(500),
        remove: z.array(z.number().int()).max(500),
      })
      .optional(),
    manuallyAddedRepositories: z.array(ManuallyAddedRepositoryInputSchema).optional(),
    repositoryModelOverrides: z
      .array(RepositoryModelOverrideInputSchema)
      .max(MAX_REPOSITORY_MODEL_OVERRIDES)
      .superRefine(rejectDuplicateRepositoryModelOverrides)
      .optional(),
    excludedBaseBranches: excludedBaseBranchesInputSchema,
    repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesInputSchema,
    disableReviewMd: z.boolean().optional(),
    reviewGuidelineSourceRepositories: ReviewGuidelineSourceRepositoriesSchema.optional(),
    // GitHub only: skip automated reviews of bot-authored PRs. Omission preserves
    // the stored value (field-merge); mobile exposes this toggle.
    skipBotPullRequests: z.boolean().optional(),
    // Default off. Omission preserves the stored value (field-merge).
    autoResolveFixedThreads: z.boolean().optional(),
    gateThreshold: z.enum(GATE_THRESHOLDS).optional(),
    // Organization-only field. Accepted so a non-null value is refused with an
    // explicit reason instead of being silently dropped.
    sandboxAllocation: StoredCodeReviewSandboxAllocationSchema.nullable().optional(),
    // GitLab-specific: auto-configure webhooks. Only consulted when
    // `selectedRepositoryIds` or `selectedRepositoryDelta` is also present in
    // the patch (we only re-sync webhooks in that case, matching the
    // full-save gating).
    autoConfigureWebhooks: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    refineExclusionRepositoryIdsForPlatform(
      value.platform,
      value.repositoryExcludedBaseBranches,
      ctx
    );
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
      const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
      const integration = await getIntegrationForOwner(owner, PLATFORM.GITLAB);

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

      if (integration.integration_status !== 'active') {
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
      const metadata = integration.metadata as Record<string, unknown> | null;

      return {
        connected: true,
        reconnectRequired: false,
        integration: {
          accountLogin: integration.platform_account_login,
          repositorySelection: integration.repository_access,
          installedAt: integration.installed_at,
          instanceUrl: (metadata?.gitlab_instance_url as string) || 'https://gitlab.com',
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
      // GitLab code review has no 'all' repository mode: the webhook handler
      // reviews only selected or manually added projects, so the reported mode
      // must not promise 'all' for a stored row or for the default config.
      const isGitLab = platform === PLATFORM.GITLAB;

      if (!config) {
        return {
          isEnabled: false,
          reviewStyle: 'balanced' as const,
          focusAreas: [],
          customInstructions: null,
          modelSlug: PRIMARY_DEFAULT_MODEL,
          thinkingEffort: null satisfies string | null,
          gateThreshold: 'off' as const,
          repositorySelectionMode: isGitLab ? ('selected' as const) : ('all' as const),
          selectedRepositoryIds: [],
          manuallyAddedRepositories: [],
          repositoryModelOverrides: [],
          excludedBaseBranches: [],
          repositoryExcludedBaseBranches: [],
          council: null,
          councilEnabledRepositoryIds: [],
          disableReviewMd: true,
          reviewGuidelineSourceRepositories: [],
          skipBotPullRequests: true,
          autoResolveFixedThreads: false,
          reviewMemoryEnabled: false,
          // Personal settings never carry a compute choice; the key keeps the
          // query shape equal to the organization query.
          sandboxAllocation: null,
          actionRequired: null,
        };
      }

      const cfg = config.config as CodeReviewAgentConfig;
      return {
        isEnabled: config.is_enabled,
        reviewStyle: cfg.review_style || 'balanced',
        focusAreas: cfg.focus_areas || [],
        customInstructions: cfg.custom_instructions || null,
        modelSlug: cfg.model_slug || PRIMARY_DEFAULT_MODEL,
        thinkingEffort: cfg.thinking_effort ?? null,
        gateThreshold: cfg.gate_threshold ?? 'off',
        repositorySelectionMode: isGitLab
          ? ('selected' as const)
          : cfg.repository_selection_mode || 'all',
        selectedRepositoryIds: (cfg.selected_repository_ids ?? []).filter(
          (repositoryId): repositoryId is number => typeof repositoryId === 'number'
        ),
        manuallyAddedRepositories: cfg.manually_added_repositories || [],
        repositoryModelOverrides: (cfg.repository_model_overrides ?? [])
          .filter(
            (override): override is typeof override & { repository_id: number } =>
              typeof override.repository_id === 'number'
          )
          .map(override => ({
            repositoryId: override.repository_id,
            repoFullName: override.repo_full_name,
            modelSlug: override.model_slug,
            thinkingEffort: override.thinking_effort ?? null,
          })),
        excludedBaseBranches: cfg.excluded_base_branches ?? [],
        repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesFromStored(
          cfg.repository_excluded_base_branches
        ),
        disableReviewMd: cfg.disable_review_md ?? true,
        reviewGuidelineSourceRepositories: cfg.review_guideline_source_repositories ?? [],
        skipBotPullRequests: cfg.skip_bot_pull_requests ?? true,
        autoResolveFixedThreads:
          typeof cfg.auto_resolve_fixed_threads === 'boolean'
            ? cfg.auto_resolve_fixed_threads
            : false,
        // Council is org-only; personal configs never set it, but expose it so the query shape
        // matches the org query (the form's `configData` is a union of the two).
        council: cfg.council ?? null,
        councilEnabledRepositoryIds: cfg.council_enabled_repository_ids ?? [],
        reviewMemoryEnabled: getReviewMemoryEnabledFromConfig(config.config),
        sandboxAllocation: null,
        actionRequired: getCodeReviewActionRequiredState(config),
      };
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

        // Per-repository model overrides are independent of the trigger selection —
        // they apply in both 'all' and 'selected' modes. IDs are numeric for personal
        // (GitHub/GitLab) integrations, enforced by the input schema.
        const repositoryModelOverrides: RepositoryModelOverride[] = (
          input.repositoryModelOverrides ?? []
        ).map(override => ({
          repository_id: override.repositoryId,
          repo_full_name: override.repoFullName,
          model_slug: override.modelSlug,
          thinking_effort: override.thinkingEffort ?? null,
        }));

        const authorizesScope =
          input.repositorySelectionMode !== undefined ||
          input.selectedRepositoryIds !== undefined ||
          input.manuallyAddedRepositories !== undefined;
        const writtenConfigRow = await upsertAgentConfigForOwner({
          owner,
          agentType: 'code_review',
          platform,
          deferRetirements: platform === PLATFORM.GITLAB,
          workGrantConsent: authorizesScope
            ? reviewWorkGrantConsent(ctx, owner, platform, 'scope')
            : undefined,
          preserveCodeReviewRepositorySelection: !authorizesScope,
          config: {
            review_style: input.reviewStyle,
            focus_areas: input.focusAreas,
            custom_instructions: input.customInstructions || null,
            model_slug: input.modelSlug,
            thinking_effort: input.thinkingEffort ?? null,
            gate_threshold: input.gateThreshold ?? 'off',
            repository_selection_mode: repositorySelectionMode,
            selected_repository_ids: deduplicatedSelectedRepositoryIds,
            manually_added_repositories: input.manuallyAddedRepositories || [],
            repository_model_overrides: repositoryModelOverrides,
            ...storedExclusionFieldsForWrite(input),
            disable_review_md: input.disableReviewMd ?? true,
            review_guideline_source_repositories: input.reviewGuidelineSourceRepositories ?? [],
            skip_bot_pull_requests: input.skipBotPullRequests ?? true,
            // A client that does not know this setting must not reset it. The
            // upsert preserves the stored value when the key is absent.
            ...(input.autoResolveFixedThreads !== undefined
              ? { auto_resolve_fixed_threads: input.autoResolveFixedThreads }
              : {}),
            review_memory_enabled: false,
            review_analytics_enabled: false,
          },
          preserveCodeReviewFeatureSettings: true,
          createdBy: ctx.user.id,
        });
        if (platform === PLATFORM.GITLAB) {
          // Run the reviewer work-grant settlement inside enrolment's final fenced
          // transaction, so the `runtime_state` swap and outbox retirements commit
          // atomically with the forge binding; publish the retirements only after that
          // commit. When enrolment never reaches its binding write, settle standalone
          // instead. Any failure before the atomic commit leaves the previous config,
          // binding and grants in step: roll this write back under its fence and fail
          // retryably — a repeat save of a half-settled selection would short-circuit
          // consent and never recompute it.
          let settlement: DeferredWorkGrantSettlement = { outcome: 'none', retirements: [] };
          const settleAndThrow = async (error: unknown): Promise<never> => {
            await writtenConfigRow?.discardPreEnrolledWorkGrants();
            await settleFailedCodeReviewWrite({
              owner,
              platform,
              previousConfig: writtenConfigRow?.predecessor ?? previousConfig,
              writtenConfigRevision: writtenConfigRow?.config_revision,
              writtenUpdatedAt: writtenConfigRow?.updated_at,
              inserted: writtenConfigRow?.inserted ?? false,
            });
            throw error instanceof TRPCError
              ? error
              : new TRPCError({
                  code: 'INTERNAL_SERVER_ERROR',
                  message: 'Code review settings could not finish applying. Try saving again.',
                  cause: error,
                });
          };
          try {
            await enrollSelectedGitLabProjects(
              owner,
              ctx.user.id,
              async tx => {
                settlement = await writtenConfigRow.runDeferredSettlement(tx);
                return settlement.outcome !== 'superseded';
              },
              {
                id: writtenConfigRow.id,
                configRevision: writtenConfigRow.config_revision,
                updatedAt: writtenConfigRow.updated_at,
              }
            );
          } catch (error) {
            await settleAndThrow(error);
          }
          if (settlement.outcome === 'none') {
            try {
              settlement = await writtenConfigRow.runDeferredSettlement();
            } catch (error) {
              await settleAndThrow(error);
            }
          }
          if (settlement.outcome === 'superseded') {
            await writtenConfigRow?.discardPreEnrolledWorkGrants();
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Code review settings were changed by a newer save. Reload and try again.',
            });
          }
          await writtenConfigRow.publishStagedRetirements(settlement.retirements);
        }

        let webhookSyncResult = null;
        if (
          platform === PLATFORM.GITLAB &&
          authorizesScope &&
          input.autoConfigureWebhooks !== false &&
          repositorySelectionMode === 'selected'
        ) {
          const integration = await getIntegrationForOwner(owner, PLATFORM.GITLAB);
          if (integration) {
            const metadata = integration.metadata as Record<string, unknown> | null;
            const webhookSecret = metadata?.webhook_secret as string | undefined;
            const instanceUrl =
              (metadata?.gitlab_instance_url as string | undefined) || 'https://gitlab.com';
            const configuredWebhooks =
              (metadata?.configured_webhooks as Record<string, ConfiguredWebhook>) || {};

            if (webhookSecret) {
              try {
                const accessToken = await getValidGitLabToken(integration, {
                  userId: ctx.user.id,
                });

                const selectedRepositoryIds = deduplicatedSelectedRepositoryIds.filter(
                  (repositoryId): repositoryId is number => typeof repositoryId === 'number'
                );
                const previousSelectedRepositoryIds = previousRepoIds.filter(
                  (repositoryId): repositoryId is number => typeof repositoryId === 'number'
                );
                const { result, updatedWebhooks } = await syncWebhooksForRepositories(
                  accessToken,
                  { secret: webhookSecret, integrationId: integration.id },
                  selectedRepositoryIds,
                  previousSelectedRepositoryIds,
                  configuredWebhooks,
                  instanceUrl
                );

                await updateIntegrationMetadataForOwner(
                  owner,
                  PLATFORM.GITLAB,
                  {
                    configured_webhooks: updatedWebhooks,
                  },
                  integration.id
                );
                webhookSyncResult = {
                  created: result.created.length,
                  updated: result.updated.length,
                  deleted: result.deleted.length,
                  errors: result.errors,
                };

                logExceptInTest('[saveReviewConfig] Webhook sync completed', webhookSyncResult);
              } catch (webhookError) {
                // Log but don't fail the config save
                logExceptInTest('[saveReviewConfig] Webhook sync failed', {
                  error:
                    webhookError instanceof Error ? webhookError.message : String(webhookError),
                });
                webhookSyncResult = {
                  created: 0,
                  updated: 0,
                  deleted: 0,
                  errors: [
                    {
                      projectId: 0,
                      error: webhookError instanceof Error ? webhookError.message : 'Unknown error',
                      operation: 'sync' as const,
                    },
                  ],
                };
              }
            }
          }
        }

        return {
          success: true,
          webhookSync: webhookSyncResult,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error('Error saving review config:', error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to save review configuration',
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
        // the merge helper. Mirrors the field mapping used in
        // `getReviewConfig` so a round-trip PATCH is a no-op on the read
        // shape.
        const stored: CodeReviewStoredConfig = {
          reviewStyle: prevCfg.review_style || 'balanced',
          focusAreas: prevCfg.focus_areas || [],
          customInstructions: prevCfg.custom_instructions ?? null,
          modelSlug: prevCfg.model_slug || PRIMARY_DEFAULT_MODEL,
          thinkingEffort: prevCfg.thinking_effort ?? null,
          gateThreshold: prevCfg.gate_threshold ?? 'off',
          repositorySelectionMode: prevCfg.repository_selection_mode || 'all',
          selectedRepositoryIds: prevCfg.selected_repository_ids ?? [],
          repositoryModelOverrides: (prevCfg.repository_model_overrides ?? []).map(o => ({
            repositoryId: o.repository_id,
            repoFullName: o.repo_full_name,
            modelSlug: o.model_slug,
            thinkingEffort: o.thinking_effort ?? null,
          })),
          disableReviewMd: prevCfg.disable_review_md ?? true,
          reviewGuidelineSourceRepositories: prevCfg.review_guideline_source_repositories ?? [],
          skipBotPullRequests: prevCfg.skip_bot_pull_requests ?? true,
          autoResolveFixedThreads: prevCfg.auto_resolve_fixed_threads ?? false,
          manuallyAddedRepositories: prevCfg.manually_added_repositories || [],
        };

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

        const repositoryModelOverrides: RepositoryModelOverride[] = (
          merged.repositoryModelOverrides ?? []
        ).map(override => ({
          repository_id: override.repositoryId,
          repo_full_name: override.repoFullName,
          model_slug: override.modelSlug,
          thinking_effort: override.thinkingEffort ?? null,
        }));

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

        const writtenConfigRow = await upsertAgentConfigForOwner({
          owner,
          agentType: 'code_review',
          platform,
          deferRetirements: platform === PLATFORM.GITLAB,
          workGrantConsent: authorizesScope
            ? reviewWorkGrantConsent(ctx, owner, platform, 'scope')
            : undefined,
          preserveCodeReviewRepositorySelection: !authorizesScope,
          config: {
            review_style: merged.reviewStyle ?? 'balanced',
            focus_areas: merged.focusAreas ?? [],
            custom_instructions: merged.customInstructions ?? null,
            model_slug: merged.modelSlug ?? PRIMARY_DEFAULT_MODEL,
            thinking_effort: merged.thinkingEffort ?? null,
            gate_threshold: merged.gateThreshold ?? 'off',
            repository_selection_mode: repositorySelectionMode,
            selected_repository_ids: deduplicatedEffectiveSelectedRepositoryIds.filter(
              (repositoryId): repositoryId is number => typeof repositoryId === 'number'
            ),
            manually_added_repositories: merged.manuallyAddedRepositories ?? [],
            repository_model_overrides: repositoryModelOverrides,
            ...storedExclusionFieldsForWrite(input),
            disable_review_md: merged.disableReviewMd ?? true,
            review_guideline_source_repositories: merged.reviewGuidelineSourceRepositories ?? [],
            // `skipBotPullRequests` is GitHub-only. Mobile exposes it, so the
            // patch schema accepts it; a patch that omits it keeps the stored
            // value (field-merge), never the bare default.
            skip_bot_pull_requests: merged.skipBotPullRequests ?? true,
            // Omission preserves the stored value atomically in the upsert, so a
            // PATCH built from an earlier read cannot turn the setting back on.
            ...(input.autoResolveFixedThreads !== undefined
              ? { auto_resolve_fixed_threads: merged.autoResolveFixedThreads ?? false }
              : {}),
            review_memory_enabled: false,
            review_analytics_enabled: false,
          },
          preserveCodeReviewFeatureSettings: true,
          createdBy: ctx.user.id,
        });
        if (isGitLab) {
          // Run the reviewer work-grant settlement inside enrolment's final fenced
          // transaction, so the `runtime_state` swap and outbox retirements commit
          // atomically with the forge binding; publish the retirements only after that
          // commit. When enrolment never runs or never reaches its binding write, settle
          // standalone instead. Any failure before the atomic commit leaves the previous
          // config, binding and grants in step: roll this write back under its fence and
          // fail retryably — a repeat save of a half-settled selection would
          // short-circuit consent and never recompute it.
          let settlement: DeferredWorkGrantSettlement = { outcome: 'none', retirements: [] };
          const settleAndThrow = async (error: unknown): Promise<never> => {
            await writtenConfigRow?.discardPreEnrolledWorkGrants();
            await settleFailedCodeReviewWrite({
              owner,
              platform,
              previousConfig: writtenConfigRow?.predecessor ?? previousConfig,
              writtenConfigRevision: writtenConfigRow?.config_revision,
              writtenUpdatedAt: writtenConfigRow?.updated_at,
              inserted: writtenConfigRow?.inserted ?? false,
            });
            throw error instanceof TRPCError
              ? error
              : new TRPCError({
                  code: 'INTERNAL_SERVER_ERROR',
                  message: 'Code review settings could not finish applying. Try saving again.',
                  cause: error,
                });
          };
          if (
            input.selectedRepositoryIds !== undefined ||
            input.selectedRepositoryDelta !== undefined ||
            input.manuallyAddedRepositories !== undefined
          ) {
            try {
              await enrollSelectedGitLabProjects(
                owner,
                ctx.user.id,
                async tx => {
                  settlement = await writtenConfigRow.runDeferredSettlement(tx);
                  return settlement.outcome !== 'superseded';
                },
                {
                  id: writtenConfigRow.id,
                  configRevision: writtenConfigRow.config_revision,
                  updatedAt: writtenConfigRow.updated_at,
                }
              );
            } catch (error) {
              await settleAndThrow(error);
            }
          }
          if (settlement.outcome === 'none') {
            try {
              settlement = await writtenConfigRow.runDeferredSettlement();
            } catch (error) {
              await settleAndThrow(error);
            }
          }
          if (settlement.outcome === 'superseded') {
            await writtenConfigRow?.discardPreEnrolledWorkGrants();
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Code review settings were changed by a newer save. Reload and try again.',
            });
          }
          await writtenConfigRow.publishStagedRetirements(settlement.retirements);
          if (!authorizesScope && writtenConfigRow.is_enabled) {
            // The save changed no selection, but an enabled connection whose binding the
            // cutover left missing still needs one; the repair never fails the save.
            await repairGitLabForgeGrantEnrollment(owner, ctx.user.id);
          }
        }

        // GitLab webhook sync runs ONLY when the patch actually carries
        // `selectedRepositoryIds` or `selectedRepositoryDelta`. A patch that
        // doesn't touch selection (e.g. mobile updating `focusAreas`) must
        // not mutate integration metadata. Auto-configure is honored when
        // present, defaulting to true to match the full-save default.
        let webhookSyncResult = null;
        if (
          isGitLab &&
          (input.selectedRepositoryIds !== undefined ||
            input.selectedRepositoryDelta !== undefined) &&
          (input.autoConfigureWebhooks ?? true) &&
          repositorySelectionMode === 'selected'
        ) {
          const integration = await getIntegrationForOwner(owner, PLATFORM.GITLAB);
          if (integration) {
            const metadata = integration.metadata as Record<string, unknown> | null;
            const webhookSecret = metadata?.webhook_secret as string | undefined;
            const instanceUrl =
              (metadata?.gitlab_instance_url as string | undefined) || 'https://gitlab.com';
            const configuredWebhooks =
              (metadata?.configured_webhooks as Record<string, ConfiguredWebhook>) || {};

            if (webhookSecret) {
              try {
                const accessToken = await getValidGitLabToken(integration, {
                  userId: ctx.user.id,
                });

                const selectedRepositoryIds = deduplicatedEffectiveSelectedRepositoryIds.filter(
                  (repositoryId): repositoryId is number => typeof repositoryId === 'number'
                );
                const previousSelectedRepositoryIds = previousRepoIds.filter(
                  (repositoryId): repositoryId is number => typeof repositoryId === 'number'
                );
                const { result, updatedWebhooks } = await syncWebhooksForRepositories(
                  accessToken,
                  { secret: webhookSecret, integrationId: integration.id },
                  selectedRepositoryIds,
                  previousSelectedRepositoryIds,
                  configuredWebhooks,
                  instanceUrl
                );

                await updateIntegrationMetadataForOwner(
                  owner,
                  PLATFORM.GITLAB,
                  {
                    configured_webhooks: updatedWebhooks,
                  },
                  integration.id
                );
                webhookSyncResult = {
                  created: result.created.length,
                  updated: result.updated.length,
                  deleted: result.deleted.length,
                  errors: result.errors,
                };

                logExceptInTest('[patchReviewConfig] Webhook sync completed', webhookSyncResult);
              } catch (webhookError) {
                logExceptInTest('[patchReviewConfig] Webhook sync failed', {
                  error:
                    webhookError instanceof Error ? webhookError.message : String(webhookError),
                });
                webhookSyncResult = {
                  created: 0,
                  updated: 0,
                  deleted: 0,
                  errors: [
                    {
                      projectId: 0,
                      error: webhookError instanceof Error ? webhookError.message : 'Unknown error',
                      operation: 'sync' as const,
                    },
                  ],
                };
              }
            }
          }
        }

        return {
          success: true,
          webhookSync: webhookSyncResult,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error('Error patching review config:', error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to patch review configuration',
        });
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
      try {
        const owner = { type: 'user' as const, id: ctx.user.id, userId: ctx.user.id };
        const platform = input.platform ?? 'github';

        if (platform === PLATFORM.GITLAB && input.isEnabled) {
          const existingConfig = await getAgentConfigForOwner(owner, 'code_review', platform);
          if (existingConfig) {
            await requireStoredGitLabReviewConfigScope(owner, existingConfig.config);
          }
        }

        const toggle = await setCodeReviewEnabled({
          owner,
          platform,
          isEnabled: input.isEnabled,
          createdBy: ctx.user.id,
          workGrantConsent: input.isEnabled
            ? reviewWorkGrantConsent(ctx, owner, platform, 'enable')
            : undefined,
          allowPartialEnable: input.allowPartialEnable === true,
        });

        return {
          success: true,
          isEnabled: input.isEnabled,
          ...(toggle.skippedRepositories.length > 0
            ? { skippedRepositories: toggle.skippedRepositories }
            : {}),
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error('Error toggling review agent:', error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to toggle review agent',
        });
      }
    }),
});
