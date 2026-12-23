import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  adminProcedure,
  baseProcedure,
  createTRPCRouter,
} from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import type { DeferredWorkGrantSettlement } from '@/lib/agent-config/db/agent-configs';
import * as z from 'zod';
import {
  organizationMemberProcedure,
  organizationBillingMutationProcedure,
  organizationBillingMemberMutationProcedure,
  organizationMemberMutationProcedure,
  OrganizationIdInputSchema,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { inputFieldTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  getGitHubConnectionStatusForOwner,
  getIntegrationForOrganization,
} from '@/lib/integrations/db/platform-integrations';
import {
  getAgentConfig,
  upsertAgentConfig,
  setAgentEnabled,
} from '@/lib/agent-config/db/agent-configs';

import {
  CodeReviewAgentConfigSchema,
  type CodeReviewAgentConfig,
  type RepositoryModelOverride,
} from '@/lib/agent-config/core/types';
import { agentVariantSchema } from '@/routers/cloud-agent-next-schemas';
import { fetchAllGitHubRepositoriesForOrganization } from '@/lib/cloud-agent/github-integration-helpers';
import { fetchGitLabRepositoriesForOrganization } from '@/lib/cloud-agent/gitlab-integration-helpers';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import {
  setCodeReviewEnabled,
  type SkippedGitLabRepository,
} from '@/lib/code-reviews/enable-code-review';
import { reviewWorkGrantConsent } from '@/lib/code-reviews/work-grant-consent';
import { repositoryModeForPlatform } from '@/lib/code-reviews/core/repository-mode';
import { repositorySelectionKey } from '@/lib/code-reviews/core/repository-selection';
import { isCouncilEntitledForOrganization } from '@/lib/code-reviews/core/council-entitlement';
import {
  CodeReviewCouncilConfigSchema,
  ReviewGuidelineSourceRepositoriesSchema,
  type CodeReviewCouncilConfig,
} from '@kilocode/db/schema-types';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  assertReviewAllocationOffered,
  loadSandboxCapabilities,
} from '@/lib/cloud-agent-next/sandbox-allocation-offers';
import { isCouncilActive } from '@kilocode/worker-utils/code-review-council';
import { settleFailedCodeReviewWrite } from '@/lib/code-reviews/settle-failed-selection';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import {
  syncWebhooksForRepositories,
  type ConfiguredWebhook,
} from '@/lib/integrations/platforms/gitlab/webhook-sync';
import { reconcileStoredGitLabWebhooks } from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import { mutateGitLabMetadata } from '@/lib/integrations/platforms/gitlab/metadata-mutation';
import {
  enrollSelectedGitLabProjects,
  getValidGitLabToken,
  isGitLabCredentialConnected,
  repairGitLabForgeGrantEnrollment,
} from '@/lib/integrations/gitlab-service';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getCodeReviewActionRequiredState } from '@/lib/code-reviews/action-required';
import { getReviewMemoryEnabledFromConfig } from '@/lib/code-reviews/review-memory/settings';
import { randomBytes } from 'node:crypto';
import {
  createManualCodeReviewJob,
  ManualCodeReviewJobInputSchema,
} from '@/lib/code-reviews/manual-code-review-jobs';
import { ensureBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { getBitbucketCodeReviewerReadiness } from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import {
  BitbucketCodeReviewWebhookConfigurationError,
  ensureBitbucketCodeReviewWorkspaceWebhook,
  type BitbucketCodeReviewWebhookWorkspace,
} from '@/lib/integrations/platforms/bitbucket/code-review-webhooks';
import { cleanupBitbucketCodeReviewerForIntegration } from '@/lib/integrations/platforms/bitbucket/code-review-cleanup';
import {
  enrollBitbucketCodeReviewGrant,
  revokeBitbucketCodeReviewGrants,
} from '@/lib/integrations/platforms/bitbucket/code-review-grant';
import type { BitbucketOrganizationManagerAuthority } from '@/lib/integrations/platforms/bitbucket/workspace-access-token-organization-authorization';
import {
  ManualBitbucketCodeReviewTriggerError,
  triggerManualBitbucketCodeReview,
} from '@/lib/integrations/platforms/bitbucket/manual-code-review-trigger';
import {
  CODE_REVIEW_PLATFORMS,
  CODE_REVIEW_PLATFORM_CAPABILITIES,
  GATE_THRESHOLDS,
  REVIEW_STYLES,
  applyCodeReviewConfigPatch,
  type CodeReviewFieldMergePatch,
  type CodeReviewStoredConfig,
} from '@kilocode/app-shared/code-review';
import {
  excludedBaseBranchesInputSchema,
  refineExclusionRepositoryIdsForPlatform,
  repositoryExcludedBaseBranchesFromStored,
  repositoryExcludedBaseBranchesInputSchema,
  storedExclusionFieldsForWrite,
} from '@/lib/code-reviews/core/branch-exclusion-config';

const PlatformSchema = z.enum(CODE_REVIEW_PLATFORMS).default('github');

const ManuallyAddedRepositoryInputSchema = z.object({
  id: z.number(),
  name: z.string(),
  full_name: z.string(),
  private: z.boolean(),
});

// Repository IDs are numeric for GitHub/GitLab and UUID strings for Bitbucket, so
// the override ID is a union here; per-platform validation happens against the
// validated `selectedRepositoryIds` at save time.
const RepositoryModelOverrideInputSchema = z.object({
  repositoryId: z.union([z.number(), z.string()]),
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

const SaveReviewConfigInputSchema = OrganizationIdInputSchema.extend({
  platform: PlatformSchema,
  reviewStyle: z.enum(REVIEW_STYLES),
  focusAreas: z.array(z.string()),
  customInstructions: z.string().optional(),
  modelSlug: z.string(),
  thinkingEffort: agentVariantSchema.nullable().optional(),
  repositorySelectionMode: z.enum(['all', 'selected']).optional(),
  selectedRepositoryIds: z.array(z.union([z.number(), z.string()])).optional(),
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
  // Feature-level guardrail: skip automated reviews of bot-authored PRs. Defaults to true.
  skipBotPullRequests: z.boolean().optional(),
  // Default off. Offered only on a platform whose adapter can prove ownership.
  autoResolveFixedThreads: z.boolean().optional(),
  gateThreshold: z.enum(GATE_THRESHOLDS).optional(),
  // Org-level council config (specialists + governance), shared by every council-enabled repo.
  // `null`/absent leaves council unset. Persisted only for entitled orgs (checked in the handler).
  council: CodeReviewCouncilConfigSchema.nullable().optional(),
  // Per-repository council opt-in: repos (by platform id) that run council on automated reviews.
  councilEnabledRepositoryIds: z.array(z.union([z.number(), z.string()])).optional(),
  // Compute allocation this platform's reviews run on. `null` clears to the
  // dedicated Kilo review container; omission preserves the stored value.
  sandboxAllocation: sandboxAllocationSchema.nullable().optional(),
  // GitLab-specific: auto-configure webhooks
  autoConfigureWebhooks: z.boolean().optional().default(true),
}).superRefine((value, ctx) => {
  refineExclusionRepositoryIdsForPlatform(
    value.platform,
    value.repositoryExcludedBaseBranches,
    ctx
  );
});

// Field-merge PATCH schema for organization review agent configurations.
// Strict subset of SaveReviewConfigInputSchema: every field is optional
// (omission = preserve stored value), no defaults, no Bitbucket-cache
// validation. Reuses the same per-field bounds as the full save so a
// partial update can't smuggle in values the full save would reject.
const PatchReviewConfigInputSchema = OrganizationIdInputSchema.extend({
  platform: PlatformSchema,
  reviewStyle: z.enum(REVIEW_STYLES).optional(),
  focusAreas: z.array(z.string()).optional(),
  customInstructions: z.string().optional(),
  modelSlug: z.string().optional(),
  thinkingEffort: agentVariantSchema.nullable().optional(),
  repositorySelectionMode: z.enum(['all', 'selected']).optional(),
  selectedRepositoryIds: z.array(z.union([z.number(), z.string()])).optional(),
  // Compatibility: selectedRepositoryIds full-array input kept for web save and mobile clients before delta support; remove when web and all shipped mobile clients send deltas.
  selectedRepositoryDelta: z
    .object({
      add: z.array(z.union([z.number(), z.string()])).max(500),
      remove: z.array(z.union([z.number(), z.string()])).max(500),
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
  council: CodeReviewCouncilConfigSchema.nullable().optional(),
  councilEnabledRepositoryIds: z.array(z.union([z.number(), z.string()])).optional(),
  // Compute allocation this platform's reviews run on. `null` clears to the
  // dedicated Kilo review container; omission preserves the stored value.
  // Every catalog key is accepted so a retired one is refused with the
  // picker's reason instead of a bare enum error.
  sandboxAllocation: sandboxAllocationSchema.nullable().optional(),
  // GitLab-specific: only consulted when `selectedRepositoryIds` or
  // `selectedRepositoryDelta` is also present in the patch.
  autoConfigureWebhooks: z.boolean().optional(),
}).superRefine((value, ctx) => {
  refineExclusionRepositoryIdsForPlatform(
    value.platform,
    value.repositoryExcludedBaseBranches,
    ctx
  );
});

const CreateManualReviewJobInputSchema = OrganizationIdInputSchema.extend(
  ManualCodeReviewJobInputSchema.shape
);

const TriggerBitbucketCodeReviewInputSchema = OrganizationIdInputSchema.extend({
  pullRequestUrl: z.string().trim().min(1).max(2048),
});

type ReviewPlatform = z.infer<typeof PlatformSchema>;
type BitbucketCodeReviewerReadiness = Awaited<ReturnType<typeof getBitbucketCodeReviewerReadiness>>;

function requireRepositoryIdsForPlatform(
  platform: ReviewPlatform,
  repositoryIds: Array<number | string> | undefined
): Array<number | string> {
  if (platform === PLATFORM.BITBUCKET) return repositoryIds ?? [];

  const numericRepositoryIds = z.array(z.number()).safeParse(repositoryIds ?? []);
  if (!numericRepositoryIds.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `${platform === PLATFORM.GITHUB ? 'GitHub' : 'GitLab'} repository IDs must be numbers`,
    });
  }
  return numericRepositoryIds.data;
}

async function requireGitLabRepositorySelection(
  organizationId: string,
  selectedRepositoryIds: readonly (number | string)[]
): Promise<number[]> {
  const numericIds = selectedRepositoryIds.filter(
    (repositoryId): repositoryId is number => typeof repositoryId === 'number'
  );
  if (numericIds.length === 0) return numericIds;

  const integration = await getIntegrationForOrganization(organizationId, PLATFORM.GITLAB);
  if (!integration) {
    return numericIds;
  }

  if (!integration.repositories) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Refresh the GitLab repository cache before configuring Code Reviewer',
    });
  }

  const cachedRepositoryIds = new Set(
    integration.repositories.flatMap(repo => {
      if (typeof repo !== 'object' || repo === null || !('id' in repo)) return [];
      const key = repositorySelectionKey(PLATFORM.GITLAB, repo.id);
      return key === null ? [] : [key];
    })
  );

  if (
    numericIds.some(repositoryId => {
      const key = repositorySelectionKey(PLATFORM.GITLAB, repositoryId);
      return key === null || !cachedRepositoryIds.has(key);
    })
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Every selected GitLab repository must exactly match the current repository cache',
    });
  }

  return numericIds;
}

function requireBitbucketWorkspace(
  readiness: BitbucketCodeReviewerReadiness
): BitbucketCodeReviewWebhookWorkspace {
  if (!readiness.connected || !readiness.integrationId || !readiness.workspace) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Connect an active Bitbucket Workspace Access Token before configuring Code Reviewer',
    });
  }

  return {
    integrationId: readiness.integrationId,
    workspaceUuid: readiness.workspace.uuid,
    workspaceSlug: readiness.workspace.slug,
  };
}

function requireBitbucketRepositorySelection(
  input: {
    repositorySelectionMode?: 'all' | 'selected';
    selectedRepositoryIds?: Array<number | string>;
  },
  readiness: BitbucketCodeReviewerReadiness
): string[] {
  if (input.repositorySelectionMode !== 'selected') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Bitbucket Code Reviewer requires selected-repository mode',
    });
  }

  const selectedRepositoryIds = z.array(z.uuid()).safeParse(input.selectedRepositoryIds);
  if (!selectedRepositoryIds.success || selectedRepositoryIds.data.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Select at least one cached Bitbucket repository',
    });
  }
  if (new Set(selectedRepositoryIds.data).size !== selectedRepositoryIds.data.length) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Bitbucket repository selections must be unique',
    });
  }
  if (readiness.repositoryCache.status !== 'available') {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Refresh the Bitbucket repository cache before configuring Code Reviewer',
    });
  }

  const cachedRepositoryIds = new Set(
    readiness.repositoryCache.repositories.map(repository => repository.id)
  );
  if (selectedRepositoryIds.data.some(repositoryId => !cachedRepositoryIds.has(repositoryId))) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Every selected Bitbucket repository must exactly match the current repository cache',
    });
  }

  return selectedRepositoryIds.data;
}

function requireBitbucketCodeReviewerScopes(readiness: BitbucketCodeReviewerReadiness): void {
  if (readiness.missingRequiredScopes.length > 0) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `Replace the Bitbucket Workspace Access Token with one that includes: ${readiness.missingRequiredScopes.join(', ')}`,
    });
  }
}

function bitbucketWebhookConfigurationErrorMessage(
  error: BitbucketCodeReviewWebhookConfigurationError
): string {
  if (error.code === 'callback_origin_invalid') {
    return 'Bitbucket webhook setup requires a public HTTPS BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL with no port. Point it at an HTTPS tunnel for this Next.js app, then restart Next.js.';
  }
  return 'Bitbucket webhook signing keys are not configured. Set BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS and restart Next.js.';
}

function bitbucketWebhookSetupFailureMessage(reason?: string): string {
  switch (reason) {
    case 'invalid_request':
      return 'Bitbucket webhook setup requires a public HTTPS BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL with no port. Point it at an HTTPS tunnel for this Next.js app, then restart Next.js.';
    case 'insufficient_permissions':
      return 'Replace the Bitbucket Workspace Access Token with one that includes the webhook scope, then try again';
    case 'not_connected':
    case 'reconnect_required':
      return 'Reconnect the Bitbucket Workspace Access Token and try again';
    case 'authorization_required':
      return 'Bitbucket Code Reviewer is no longer authorized. Disable and enable it again, then try again';
    case 'temporarily_unavailable':
      return 'Bitbucket webhook setup is temporarily unavailable. Check GIT_TOKEN_SERVICE_API_URL and the git-token-service, then try again';
    default:
      return 'Bitbucket workspace webhook setup failed. Verify the token and try again';
  }
}

function manualBitbucketCodeReviewErrorCode(error: ManualBitbucketCodeReviewTriggerError) {
  switch (error.code) {
    case 'invalid_url':
    case 'repository_not_selected':
      return 'BAD_REQUEST' as const;
    case 'lifecycle_changed':
      return 'CONFLICT' as const;
    case 'processing_failed':
      return 'INTERNAL_SERVER_ERROR' as const;
    default:
      return 'PRECONDITION_FAILED' as const;
  }
}

/**
 * Ensures the workspace webhook. Under the `enroll` and `uts` issuers the signed-in manager first
 * gives the organization's Code Reviewer grant from their own browser session (`keepLive` keeps a
 * live grant for the same integration and workspace).
 */
async function ensureBitbucketWorkspaceWebhook(input: {
  organizationId: string;
  workspace: BitbucketCodeReviewWebhookWorkspace;
  grant: {
    headers: Headers | undefined;
    userId: string;
    keepLive: boolean;
    authority: BitbucketOrganizationManagerAuthority;
  };
}): Promise<void> {
  {
    const enrollment = await enrollBitbucketCodeReviewGrant({
      headers: input.grant.headers ?? new Headers(),
      userId: input.grant.userId,
      organizationId: input.organizationId,
      workspace: input.workspace,
      keepLive: input.grant.keepLive,
      authority: input.grant.authority,
    });
    if (enrollment.kind === 'denied') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Sign in to Kilo again, then enable Bitbucket Code Reviewer',
      });
    }
    if (enrollment.kind === 'unavailable') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Bitbucket Code Reviewer authorization is temporarily unavailable. Try again',
      });
    }
  }
  let result;
  try {
    result = await ensureBitbucketCodeReviewWorkspaceWebhook(input);
  } catch (error) {
    if (error instanceof BitbucketCodeReviewWebhookConfigurationError) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: bitbucketWebhookConfigurationErrorMessage(error),
      });
    }
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: bitbucketWebhookSetupFailureMessage(),
    });
  }
  if (!result.success) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: bitbucketWebhookSetupFailureMessage(result.reason),
    });
  }
}

export const organizationReviewAgentRouter = createTRPCRouter({
  createManualReviewJob: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(CreateManualReviewJobInputSchema)
    .mutation(async ({ input }) => {
      const botUser = await ensureBotUserForOrg(input.organizationId, 'code-review');
      const owner = { type: 'org' as const, id: input.organizationId, userId: botUser.id };
      return await createManualCodeReviewJob({
        owner,
        input: {
          platform: input.platform,
          url: input.url,
          modelSlug: input.modelSlug,
          thinkingEffort: input.thinkingEffort,
          instructions: input.instructions,
          council: input.council,
          operationKey: input.operationKey,
        },
      });
    }),

  getCouncilEntitlement: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(OrganizationIdInputSchema)
    .query(async ({ input, ctx }) => {
      await ensureOrganizationAccess(ctx, input.organizationId);
      return { entitled: await isCouncilEntitledForOrganization(input.organizationId) };
    }),

  getBitbucketReadiness: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(OrganizationIdInputSchema)
    .query(async ({ input, ctx }) => {
      const role = await ensureOrganizationAccess(ctx, input.organizationId);
      const readiness = await getBitbucketCodeReviewerReadiness(input.organizationId);
      return {
        ...readiness,
        canManage: role === 'owner' || role === 'billing_manager',
        canTriggerManualReview: ctx.user.is_admin,
      };
    }),

  // Kilo admins only: the admin guard checks the role, the network and step-up;
  // the organization check below still applies.
  triggerBitbucketCodeReview: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.bitbucket.code_review.trigger',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(TriggerBitbucketCodeReviewInputSchema)
    .mutation(async ({ input, ctx }) => {
      await ensureOrganizationAccess(ctx, input.organizationId);

      try {
        const result = await triggerManualBitbucketCodeReview({
          organizationId: input.organizationId,
          pullRequestUrl: input.pullRequestUrl,
        });
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'reviewAgent.platform', platform: 'bitbucket' },
          message: `Manually requested Bitbucket Code Reviewer for ${input.pullRequestUrl}`,
        });
        return result;
      } catch (error) {
        if (error instanceof ManualBitbucketCodeReviewTriggerError) {
          throw new TRPCError({
            code: manualBitbucketCodeReviewErrorCode(error),
            message: error.message,
          });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to start Bitbucket Code Reviewer',
        });
      }
    }),

  getGitHubStatus: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .query(async ({ input }) => {
      return await getGitHubConnectionStatusForOwner({
        type: 'org',
        id: input.organizationId,
      });
    }),

  listGitHubRepositories: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(
      OrganizationIdInputSchema.extend({
        forceRefresh: z.boolean().optional().default(false),
      })
    )
    .query(async ({ input }) => {
      return await fetchAllGitHubRepositoriesForOrganization(
        input.organizationId,
        input.forceRefresh,
        'code_review'
      );
    }),

  getGitLabStatus: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .query(async ({ input, ctx }) => {
      const integration = await getIntegrationForOrganization(
        input.organizationId,
        PLATFORM.GITLAB
      );

      // An existing row that cannot serve a review is a different state from
      // "never connected": the organization already authorized this integration,
      // so the connect gate must explain that the connection has to be
      // re-authorized instead of asking for a first-time connect that was
      // already completed. Mirrors the personal read.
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

      // The row being healthy says nothing about the stored credential. Ask the
      // token service to resolve it, exactly as a review read would, so an
      // expired or revoked credential reports as not connected instead of
      // sending the settings surface into review-only content.
      //
      // The broker authorizes only a direct member of the integration's
      // organization, so this consult runs for direct members only. Kilo admins
      // and parent-organization role holders (no membership row) keep the
      // row-based answer — the broker would refuse them as not_connected and
      // fake a broken connection for a healthy organization.
      const isDirectMember = await isOrganizationMember(db, input.organizationId, ctx.user.id);
      if (
        isDirectMember &&
        !(await isGitLabCredentialConnected(integration, {
          userId: ctx.user.id,
          organizationId: input.organizationId,
        }))
      ) {
        return {
          connected: false,
          reconnectRequired: true,
          integration: null,
        };
      }

      // NOTE: The webhook secret is intentionally NOT returned here. The
      // previous shape leaked it to every org member. The secret is now
      // surfaced only via the billing-gated `rotateGitLabWebhookSecret`
      // mutation (returned once, on demand) and the manual webhook setup
      // instructions in the UI. See P1-D-32.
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

  listGitLabRepositories: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(
      OrganizationIdInputSchema.extend({
        forceRefresh: z.boolean().optional().default(false),
      })
    )
    .query(async ({ ctx, input }) => {
      return await fetchGitLabRepositoriesForOrganization(
        input.organizationId,
        ctx.user.id,
        input.forceRefresh
      );
    }),

  getReviewConfig: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(OrganizationIdInputSchema.extend({ platform: PlatformSchema }))
    .query(async ({ input }) => {
      const platform = input.platform ?? 'github';
      const config = await getAgentConfig(input.organizationId, 'code_review', platform);
      // GitLab has no 'all' repository mode either: the webhook handler reviews
      // only selected or manually added projects, so neither the stored value
      // nor the default may report 'all' for it.
      const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
      const isBitbucket = platform === PLATFORM.BITBUCKET;

      if (!config) {
        return {
          isEnabled: false,
          reviewStyle: 'balanced' as const,
          focusAreas: [],
          customInstructions: null,
          modelSlug: PRIMARY_DEFAULT_MODEL,
          thinkingEffort: null satisfies string | null,
          gateThreshold: 'off' as const,
          repositorySelectionMode: capabilities.selectionModePicker
            ? ('all' as const)
            : ('selected' as const),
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
          sandboxAllocation: null,
          actionRequired: null,
        };
      }

      const cfg = config.config as CodeReviewAgentConfig;
      const selectedRepositoryIds = isBitbucket
        ? (cfg.selected_repository_ids ?? []).filter(
            (repositoryId): repositoryId is string => typeof repositoryId === 'string'
          )
        : (cfg.selected_repository_ids ?? []).filter(
            (repositoryId): repositoryId is number => typeof repositoryId === 'number'
          );
      return {
        isEnabled: config.is_enabled,
        reviewStyle: cfg.review_style || 'balanced',
        focusAreas: cfg.focus_areas || [],
        customInstructions: cfg.custom_instructions || null,
        modelSlug: cfg.model_slug || PRIMARY_DEFAULT_MODEL,
        thinkingEffort: cfg.thinking_effort ?? null,
        gateThreshold: capabilities.gateRow ? (cfg.gate_threshold ?? 'off') : ('off' as const),
        repositorySelectionMode: capabilities.selectionModePicker
          ? cfg.repository_selection_mode || 'all'
          : ('selected' as const),
        selectedRepositoryIds,
        manuallyAddedRepositories: isBitbucket ? [] : cfg.manually_added_repositories || [],
        repositoryModelOverrides: (cfg.repository_model_overrides ?? [])
          .filter(override =>
            isBitbucket
              ? typeof override.repository_id === 'string'
              : typeof override.repository_id === 'number'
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
        disableReviewMd: capabilities.reviewMd ? (cfg.disable_review_md ?? true) : true,
        reviewGuidelineSourceRepositories: cfg.review_guideline_source_repositories ?? [],
        skipBotPullRequests: cfg.skip_bot_pull_requests ?? true,
        autoResolveFixedThreads: isBitbucket
          ? false
          : typeof cfg.auto_resolve_fixed_threads === 'boolean'
            ? cfg.auto_resolve_fixed_threads
            : false,
        council: cfg.council ?? null,
        councilEnabledRepositoryIds: cfg.council_enabled_repository_ids ?? [],
        reviewMemoryEnabled: isBitbucket ? false : getReviewMemoryEnabledFromConfig(config.config),
        sandboxAllocation: cfg.sandbox_allocation ?? null,
        actionRequired: getCodeReviewActionRequiredState(config),
      };
    }),

  saveReviewConfig: organizationBillingMutationProcedure
    .input(SaveReviewConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        const platform = input.platform ?? 'github';
        const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
        const isBitbucket = platform === PLATFORM.BITBUCKET;

        // Platforms without the all-vs-selected picker (GitLab/Bitbucket) have
        // no 'all' repository mode: the webhook handler reviews only selected or
        // manually added repositories. The same rule settles the stored mode and
        // the GitLab hook-sync decision below.
        const repositorySelectionMode = capabilities.selectionModePicker
          ? repositoryModeForPlatform(platform, input.repositorySelectionMode)
          : 'selected';

        const previousConfig = await getAgentConfig(input.organizationId, 'code_review', platform);
        const previousConfigValues = previousConfig?.config as CodeReviewAgentConfig | undefined;
        const previousRepoIds = previousConfigValues?.selected_repository_ids || [];
        // A full save carries the compute field only when the client changed it;
        // otherwise the stored choice must survive. `null` clears it. A carried
        // value is validated against the same review offers the picker shows.
        if (input.sandboxAllocation) {
          const capabilities = await loadSandboxCapabilities(
            ctx,
            input.organizationId,
            platform,
            'review'
          );
          assertReviewAllocationOffered(capabilities, input.sandboxAllocation);
        }
        const sandboxAllocation =
          input.sandboxAllocation !== undefined
            ? input.sandboxAllocation
            : (previousConfigValues?.sandbox_allocation ?? null);
        let selectedRepositoryIds = requireRepositoryIdsForPlatform(
          platform,
          input.selectedRepositoryIds
        );

        if (platform === PLATFORM.GITLAB) {
          selectedRepositoryIds = await requireGitLabRepositorySelection(
            input.organizationId,
            selectedRepositoryIds
          );
        }

        if (isBitbucket) {
          const readiness = await getBitbucketCodeReviewerReadiness(input.organizationId);
          const workspace = requireBitbucketWorkspace(readiness);
          selectedRepositoryIds = requireBitbucketRepositorySelection(input, readiness);
          if (previousConfig?.is_enabled) {
            await ensureBitbucketWorkspaceWebhook({
              organizationId: input.organizationId,
              workspace,
              grant: {
                headers: ctx.headersList,
                userId: ctx.user.id,
                keepLive: true,
                authority: ctx.organizationAccess.kind === 'member' ? 'member' : 'staff',
              },
            });
          }
        }

        // Per-repository model overrides are independent of the trigger selection —
        // they apply in both 'all' and 'selected' modes. Keep only overrides whose id
        // type matches the platform (numeric for GitHub/GitLab, UUID string for
        // Bitbucket), mirroring how selected repository ids are validated.
        const repositoryModelOverrides: RepositoryModelOverride[] = (
          input.repositoryModelOverrides ?? []
        )
          .filter(override =>
            isBitbucket
              ? typeof override.repositoryId === 'string'
              : typeof override.repositoryId === 'number'
          )
          .map(override => ({
            repository_id: override.repositoryId,
            repo_full_name: override.repoFullName,
            model_slug: override.modelSlug,
            thinking_effort: override.thinkingEffort ?? null,
          }));

        // Council config may only be SAVED by council-entitled orgs. This is the authoritative
        // save-time gate (the UI also hides the section); without it a non-entitled org could
        // persist an active council that the automated trigger would then honor.
        const council = capabilities.council ? (input.council ?? undefined) : undefined;
        if (council && isCouncilActive(council)) {
          const entitled = await isCouncilEntitledForOrganization(input.organizationId);
          if (!entitled) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Council review requires an enterprise plan with an active subscription.',
            });
          }
        }

        const authorizesScope =
          input.repositorySelectionMode !== undefined ||
          input.selectedRepositoryIds !== undefined ||
          input.manuallyAddedRepositories !== undefined;
        const writtenConfigRow = await upsertAgentConfig({
          organizationId: input.organizationId,
          agentType: 'code_review',
          platform,
          deferRetirements: platform === PLATFORM.GITLAB,
          workGrantConsent: authorizesScope
            ? reviewWorkGrantConsent(
                ctx,
                { type: 'org', id: input.organizationId },
                platform,
                'scope'
              )
            : undefined,
          preserveCodeReviewRepositorySelection: !authorizesScope,
          config: {
            review_style: input.reviewStyle,
            focus_areas: input.focusAreas,
            custom_instructions: input.customInstructions || null,
            model_slug: input.modelSlug,
            thinking_effort: input.thinkingEffort ?? null,
            gate_threshold: capabilities.gateRow ? (input.gateThreshold ?? 'off') : 'off',
            repository_selection_mode: repositorySelectionMode,
            selected_repository_ids: selectedRepositoryIds,
            manually_added_repositories: isBitbucket ? [] : input.manuallyAddedRepositories || [],
            repository_model_overrides: repositoryModelOverrides,
            ...storedExclusionFieldsForWrite(input),
            council,
            council_enabled_repository_ids: capabilities.council
              ? (input.councilEnabledRepositoryIds ?? [])
              : [],
            disable_review_md: capabilities.reviewMd ? (input.disableReviewMd ?? true) : true,
            review_guideline_source_repositories: input.reviewGuidelineSourceRepositories ?? [],
            skip_bot_pull_requests: capabilities.skipBotPullRequests
              ? (input.skipBotPullRequests ?? true)
              : true,
            // A client that does not know this setting must not reset it. The
            // upsert preserves the stored value when the key is absent.
            ...(input.autoResolveFixedThreads !== undefined
              ? { auto_resolve_fixed_threads: input.autoResolveFixedThreads }
              : {}),
            review_memory_enabled: false,
            review_analytics_enabled: false,
            sandbox_allocation: sandboxAllocation,
          },
          preserveCodeReviewFeatureSettings: !isBitbucket,
          isEnabled: isBitbucket && !previousConfig ? false : undefined,
          createdBy: ctx.user.id,
        });
        if (platform === PLATFORM.GITLAB) {
          // Run the reviewer work-grant settlement inside enrolment's final fenced
          // transaction, so the `runtime_state` swap and outbox retirements commit
          // atomically with the forge binding; the previous reviewer grants stay active
          // until the staged retirements publish after that commit. When enrolment never
          // reaches its binding write (not eligible), settle standalone instead. Any
          // failure before the atomic commit leaves the previous config, binding and
          // grants in step: roll this write back and fail retryably — a repeat save of a
          // half-settled selection would short-circuit consent and never recompute it.
          let settlement: DeferredWorkGrantSettlement = { outcome: 'none', retirements: [] };
          const settleAndThrow = async (error: unknown): Promise<never> => {
            await writtenConfigRow?.discardPreEnrolledWorkGrants();
            await settleFailedCodeReviewWrite({
              owner: { type: 'org', id: input.organizationId },
              platform,
              previousConfig: writtenConfigRow?.predecessor ?? null,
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
              { type: 'org', id: input.organizationId },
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
          const integration = await getIntegrationForOrganization(
            input.organizationId,
            PLATFORM.GITLAB
          );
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
                  organizationId: input.organizationId,
                });

                const selectedRepositoryIds = (input.selectedRepositoryIds ?? []).filter(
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

                // Merge the new webhook configuration, so a writer that changed
                // another metadata key meanwhile keeps its value.
                await mutateGitLabMetadata(integration.id, {
                  set: { configured_webhooks: updatedWebhooks },
                });
                webhookSyncResult = {
                  created: result.created.length,
                  updated: result.updated.length,
                  deleted: result.deleted.length,
                  errors: result.errors,
                };

                logExceptInTest(
                  '[saveReviewConfig] Webhook sync completed for organization',
                  webhookSyncResult
                );
              } catch (webhookError) {
                // Log but don't fail the config save
                logExceptInTest('[saveReviewConfig] Webhook sync failed for organization', {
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

        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'reviewAgent.config',
            platform,
            style: input.reviewStyle,
          },
          message: `Updated Review Agent configuration for ${platform} (style: ${input.reviewStyle})${webhookSyncResult ? `, webhooks: ${webhookSyncResult.created} created, ${webhookSyncResult.deleted} deleted` : ''}`,
        });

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
   * Field-merge PATCH for the organization's review agent configuration.
   *
   * Unlike `saveReviewConfig` (full-document overwrite), this procedure READS
   * the current stored config and applies ONLY the fields present in the
   * patch — every unlisted field is preserved verbatim. Designed for the
   * mobile app, which edits one or two settings at a time and must not
   * clobber `council`, `councilEnabledRepositoryIds`, `manuallyAddedRepositories`,
   * `repositoryModelOverrides`, or feature flags the mobile UI doesn't surface.
   *
   * Platform forcing from the full save is re-applied post-merge:
   *   - GitLab forces `repository_selection_mode = 'selected'`
   *   - Bitbucket forces 'selected' + `gate_threshold = 'off'` +
   *     `disable_review_md = true` + `manually_added_repositories = []`
   * The PATCH re-validates Bitbucket selections against the workspace
   * repository cache whenever the patch carries `selectedRepositoryIds` or
   * `selectedRepositoryDelta`, mirroring the full save. It does NOT ensure
   * the Bitbucket workspace webhook (that stays save-level).
   *
   * GitLab webhook sync runs ONLY when `selectedRepositoryIds` or
   * `selectedRepositoryDelta` is present in the patch, so an unrelated edit
   * (e.g. `focusAreas` only) never touches integration metadata.
   *
   * The council entitlement gate (`isCouncilActive + isCouncilEntitledForOrganization`)
   * fires ONLY when the patch actually carries a `council` key. An omitted
   * council must not re-trigger the gate, matching the full-save
   * `council ?? undefined` behavior — a non-entitled org can keep its
   * existing council config untouched.
   *
   * With no stored config, the patch applies to the defaults that
   * `getReviewConfig` returns and creates the row (disabled).
   */
  patchReviewConfig: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PatchReviewConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        const platform = input.platform;
        const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
        const isBitbucket = platform === PLATFORM.BITBUCKET;
        const isGitLab = platform === PLATFORM.GITLAB;

        if (
          input.selectedRepositoryIds !== undefined &&
          input.selectedRepositoryDelta !== undefined
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Send either selectedRepositoryIds or selectedRepositoryDelta, not both.',
          });
        }

        // A newly chosen compute allocation is validated against the same live
        // review offers the settings picker shows. `null` only clears, so it needs
        // no check. Retired or unoffered keys are refused with the picker's reason.
        if (input.sandboxAllocation) {
          const capabilities = await loadSandboxCapabilities(
            ctx,
            input.organizationId,
            platform,
            'review'
          );
          assertReviewAllocationOffered(capabilities, input.sandboxAllocation);
        }

        const previousConfig = await getAgentConfig(input.organizationId, 'code_review', platform);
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
          const remove = new Set(input.selectedRepositoryDelta.remove);
          selectedRepositoryIdsFromDelta = [
            ...new Set([...previousRepoIds, ...input.selectedRepositoryDelta.add]),
          ].filter(repositoryId => !remove.has(repositoryId));
        }

        const stored: CodeReviewStoredConfig = {
          reviewStyle: prevCfg.review_style || 'balanced',
          focusAreas: prevCfg.focus_areas || [],
          customInstructions: prevCfg.custom_instructions ?? null,
          modelSlug: prevCfg.model_slug || PRIMARY_DEFAULT_MODEL,
          thinkingEffort: prevCfg.thinking_effort ?? null,
          gateThreshold: capabilities.gateRow ? (prevCfg.gate_threshold ?? 'off') : 'off',
          repositorySelectionMode: capabilities.selectionModePicker
            ? prevCfg.repository_selection_mode || 'all'
            : 'selected',
          selectedRepositoryIds: prevCfg.selected_repository_ids ?? [],
          repositoryModelOverrides: (prevCfg.repository_model_overrides ?? []).map(o => ({
            repositoryId: o.repository_id,
            repoFullName: o.repo_full_name,
            modelSlug: o.model_slug,
            thinkingEffort: o.thinking_effort ?? null,
          })),
          disableReviewMd: capabilities.reviewMd ? (prevCfg.disable_review_md ?? true) : true,
          reviewGuidelineSourceRepositories: prevCfg.review_guideline_source_repositories ?? [],
          skipBotPullRequests: capabilities.skipBotPullRequests
            ? (prevCfg.skip_bot_pull_requests ?? true)
            : true,
          autoResolveFixedThreads: prevCfg.auto_resolve_fixed_threads ?? false,
          manuallyAddedRepositories: isBitbucket ? [] : prevCfg.manually_added_repositories || [],
          // Council is org-only and unsupported platforms (Bitbucket) never carry
          // one; preserve as-is otherwise. The patch input accepts `null` to clear
          // and an object to replace — both are handled by the merge helper.
          council: capabilities.council
            ? ((prevCfg.council ?? null) as CodeReviewCouncilConfig | null)
            : null,
          councilEnabledRepositoryIds: capabilities.council
            ? (prevCfg.council_enabled_repository_ids ?? [])
            : [],
          sandboxAllocation: prevCfg.sandbox_allocation ?? null,
        };

        // Field-merge: every key absent from `input` is preserved from
        // `stored`. `null` is an explicit "clear" (e.g. `council: null`).
        // `selectedRepositoryDelta` is stripped — the patch helper only
        // accepts known config keys; the delta is applied separately above.
        const {
          organizationId: _orgId,
          platform: _platform,
          selectedRepositoryDelta: _delta,
          ...rest
        } = input;
        const patch: CodeReviewFieldMergePatch = rest;
        const merged = applyCodeReviewConfigPatch(stored, patch);

        // Effective selected repository ids: a delta input computes the next
        // array above; a full-array input flows through the merge helper.
        // A patch that supplies a selection (full array or delta) is validated
        // against the platform's id type, exactly like the full save — without
        // it a GitHub/GitLab PATCH could persist string ids the trigger can
        // never match. A patch that touches no selection skips the check so an
        // unrelated edit cannot fail on an already-stored value.
        const patchesSelection =
          input.selectedRepositoryIds !== undefined || input.selectedRepositoryDelta !== undefined;
        const mergedSelectedRepositoryIds: Array<number | string> =
          selectedRepositoryIdsFromDelta ?? merged.selectedRepositoryIds ?? [];
        const effectiveSelectedRepositoryIds: Array<number | string> = patchesSelection
          ? requireRepositoryIdsForPlatform(platform, mergedSelectedRepositoryIds)
          : mergedSelectedRepositoryIds;

        // Council entitlement gate: ONLY when the patch actually carries a
        // `council` key. An omitted council must not re-trigger the gate —
        // a non-entitled org keeps its existing (un)set council untouched.
        // `Object.prototype.hasOwnProperty` distinguishes a real patch key
        // (including `null`) from a missing one, which `Object.keys` already
        // filters but we re-check explicitly for the gate decision.
        if (
          capabilities.council &&
          Object.prototype.hasOwnProperty.call(patch, 'council') &&
          patch.council &&
          isCouncilActive(patch.council as CodeReviewCouncilConfig | null)
        ) {
          const entitled = await isCouncilEntitledForOrganization(input.organizationId);
          if (!entitled) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Council review requires an enterprise plan with an active subscription.',
            });
          }
        }

        // Re-apply platform forcing post-merge. Mirrors the full save
        // exactly so a save→patch round-trip preserves the same invariant:
        //   - GitLab: 'selected' only
        //   - Bitbucket: 'selected' + gateThreshold='off' +
        //     disableReviewMd=true + manuallyAddedRepositories=[]
        // repositoryModelOverrides are pruned to the platform's id type, same
        // as the full save.
        const repositorySelectionMode: 'all' | 'selected' = capabilities.selectionModePicker
          ? (merged.repositorySelectionMode ?? 'all')
          : 'selected';
        const gateThreshold = capabilities.gateRow ? (merged.gateThreshold ?? 'off') : 'off';
        const disableReviewMd = capabilities.reviewMd ? (merged.disableReviewMd ?? true) : true;
        const skipBotPullRequests = capabilities.skipBotPullRequests
          ? (merged.skipBotPullRequests ?? true)
          : true;
        const manuallyAddedRepositories: typeof merged.manuallyAddedRepositories = isBitbucket
          ? []
          : (merged.manuallyAddedRepositories ?? []);
        // `merged.council` is statically typed as the loose shared-helper
        // shape (`CodeReviewCouncilConfigInput | null | undefined`). At
        // runtime it is always the canonical `CodeReviewCouncilConfig` —
        // the stored config is validated by `CodeReviewAgentConfigSchema`
        // on read, and the patch input is validated by
        // `CodeReviewCouncilConfigSchema` at the route boundary, so the
        // merge helper can only ever produce the strict shape. Cast to
        // satisfy `upsertAgentConfig`'s strict config type.
        const council = capabilities.council
          ? Object.prototype.hasOwnProperty.call(patch, 'council')
            ? ((patch.council as CodeReviewCouncilConfig | null) ?? undefined)
            : ((merged.council as CodeReviewCouncilConfig | null | undefined) ?? undefined)
          : undefined;
        const councilEnabledRepositoryIds: Array<number | string> = capabilities.council
          ? (merged.councilEnabledRepositoryIds ?? [])
          : [];

        const repositoryModelOverrides: RepositoryModelOverride[] = (
          merged.repositoryModelOverrides ?? []
        )
          .filter(override =>
            isBitbucket
              ? typeof override.repositoryId === 'string'
              : typeof override.repositoryId === 'number'
          )
          .map(override => ({
            repository_id: override.repositoryId,
            repo_full_name: override.repoFullName,
            model_slug: override.modelSlug,
            thinking_effort: override.thinkingEffort ?? null,
          }));

        // Bitbucket selections must be re-validated against the workspace
        // repository cache before persisting, exactly like the full save. A
        // delta (or full-array) input that would leave an invalid selection —
        // unknown UUIDs, an empty result after removal, duplicates, or an
        // unavailable cache — is rejected here rather than persisted.
        if (isGitLab && patchesSelection) {
          await requireGitLabRepositorySelection(
            input.organizationId,
            effectiveSelectedRepositoryIds
          );
        }

        if (isBitbucket && patchesSelection) {
          const readiness = await getBitbucketCodeReviewerReadiness(input.organizationId);
          requireBitbucketRepositorySelection(
            {
              repositorySelectionMode,
              selectedRepositoryIds: effectiveSelectedRepositoryIds,
            },
            readiness
          );
        }

        const authorizesScope =
          patchesSelection ||
          input.repositorySelectionMode !== undefined ||
          input.manuallyAddedRepositories !== undefined;
        const writtenConfigRow = await upsertAgentConfig({
          organizationId: input.organizationId,
          agentType: 'code_review',
          platform,
          deferRetirements: platform === PLATFORM.GITLAB,
          workGrantConsent: authorizesScope
            ? reviewWorkGrantConsent(
                ctx,
                { type: 'org', id: input.organizationId },
                platform,
                'scope'
              )
            : undefined,
          preserveCodeReviewRepositorySelection: !authorizesScope,
          config: {
            review_style: merged.reviewStyle ?? 'balanced',
            focus_areas: merged.focusAreas ?? [],
            custom_instructions: merged.customInstructions ?? null,
            model_slug: merged.modelSlug ?? PRIMARY_DEFAULT_MODEL,
            thinking_effort: merged.thinkingEffort ?? null,
            gate_threshold: gateThreshold,
            repository_selection_mode: repositorySelectionMode,
            selected_repository_ids: effectiveSelectedRepositoryIds as Array<number | string>,
            manually_added_repositories: manuallyAddedRepositories,
            repository_model_overrides: repositoryModelOverrides,
            ...storedExclusionFieldsForWrite(input),
            council,
            council_enabled_repository_ids: councilEnabledRepositoryIds,
            disable_review_md: disableReviewMd,
            review_guideline_source_repositories: merged.reviewGuidelineSourceRepositories ?? [],
            // `skipBotPullRequests` is GitHub-only; capability normalization
            // above forces unsupported platforms to the default.
            skip_bot_pull_requests: skipBotPullRequests,
            // Omission preserves the stored value atomically in the upsert, so a
            // PATCH built from an earlier read cannot turn the setting back on.
            ...(input.autoResolveFixedThreads !== undefined
              ? { auto_resolve_fixed_threads: merged.autoResolveFixedThreads ?? false }
              : {}),
            review_memory_enabled: false,
            review_analytics_enabled: false,
            // Omission preserves the stored choice; `null` clears it, so the
            // dedicated Kilo review container is used again.
            sandbox_allocation: (merged.sandboxAllocation ??
              null) as CodeReviewAgentConfig['sandbox_allocation'],
          },
          preserveCodeReviewFeatureSettings: !isBitbucket,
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
              owner: { type: 'org', id: input.organizationId },
              platform,
              previousConfig: writtenConfigRow?.predecessor ?? null,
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
          if (patchesSelection || input.manuallyAddedRepositories !== undefined) {
            try {
              await enrollSelectedGitLabProjects(
                { type: 'org', id: input.organizationId },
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
          if (
            !patchesSelection &&
            input.manuallyAddedRepositories === undefined &&
            writtenConfigRow.is_enabled
          ) {
            // The save changed no selection, but an enabled connection whose binding the
            // cutover left missing still needs one; the repair never fails the save.
            await repairGitLabForgeGrantEnrollment(
              { type: 'org', id: input.organizationId },
              ctx.user.id
            );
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
          patchesSelection &&
          (input.autoConfigureWebhooks ?? true) &&
          repositorySelectionMode === 'selected'
        ) {
          const integration = await getIntegrationForOrganization(
            input.organizationId,
            PLATFORM.GITLAB
          );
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
                  organizationId: input.organizationId,
                });

                const selectedRepositoryIds = effectiveSelectedRepositoryIds.filter(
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

                await mutateGitLabMetadata(integration.id, {
                  set: { configured_webhooks: updatedWebhooks },
                });
                webhookSyncResult = {
                  created: result.created.length,
                  updated: result.updated.length,
                  deleted: result.deleted.length,
                  errors: result.errors,
                };

                logExceptInTest(
                  '[patchReviewConfig] Webhook sync completed for organization',
                  webhookSyncResult
                );
              } catch (webhookError) {
                logExceptInTest('[patchReviewConfig] Webhook sync failed for organization', {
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

        // Audit log identifies this as a PATCH action so reviewers can tell
        // it apart from the full-save audit message.
        await createAuditLog({
          organization_id: input.organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'reviewAgent.config',
            platform,
            ...(merged.reviewStyle === undefined ? {} : { style: merged.reviewStyle }),
          },
          message: `Patched Review Agent configuration for ${platform} (style: ${merged.reviewStyle ?? 'unknown'})${webhookSyncResult ? `, webhooks: ${webhookSyncResult.created} created, ${webhookSyncResult.deleted} deleted` : ''}`,
        });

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
  reconcileGitLabWebhooks: organizationBillingMutationProcedure
    .input(OrganizationIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      const config = await getAgentConfig(input.organizationId, 'code_review', PLATFORM.GITLAB);
      if (!config) {
        logExceptInTest('[reconcileGitLabWebhooks] Setup skipped', {
          reason: 'no_config',
          owner: 'organization',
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
          owner: 'organization',
        });
        return { success: true, webhookSync: null };
      }
      const integration = await getIntegrationForOrganization(
        input.organizationId,
        PLATFORM.GITLAB
      );
      if (!integration) {
        logExceptInTest('[reconcileGitLabWebhooks] Setup skipped', {
          reason: 'no_integration',
          owner: 'organization',
        });
        return { success: true, webhookSync: null };
      }

      await requireGitLabRepositorySelection(
        input.organizationId,
        configData.selected_repository_ids ?? []
      );

      const webhookSync = await reconcileStoredGitLabWebhooks({
        integration,
        userId: ctx.user.id,
        organizationId: input.organizationId,
        storedSelectedRepositoryIds: configData.selected_repository_ids ?? [],
        persistConfiguredWebhooks: async updated => {
          await mutateGitLabMetadata(integration.id, {
            set: { configured_webhooks: updated },
          });
        },
      });

      return { success: true, webhookSync };
    }),

  /**
   * Toggles the review agent on/off
   */
  toggleReviewAgent: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(
      OrganizationIdInputSchema.extend({
        platform: PlatformSchema,
        isEnabled: z.boolean(),
        allowPartialEnable: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const platform = input.platform ?? 'github';
        const owner = {
          type: 'org' as const,
          id: input.organizationId,
          userId: ctx.user.id,
        };

        const existingConfig = await getAgentConfig(input.organizationId, 'code_review', platform);
        let didChange = false;
        let skippedRepositories: SkippedGitLabRepository[] = [];

        if (platform === PLATFORM.GITLAB && input.isEnabled && existingConfig) {
          const parsedGitLabConfig = CodeReviewAgentConfigSchema.safeParse(existingConfig.config);
          if (parsedGitLabConfig.success) {
            await requireGitLabRepositorySelection(
              input.organizationId,
              parsedGitLabConfig.data.selected_repository_ids ?? []
            );
          }
        }

        if (platform === PLATFORM.BITBUCKET && input.isEnabled) {
          const config = existingConfig;
          const parsedConfig = CodeReviewAgentConfigSchema.safeParse(config?.config);
          if (!config || !parsedConfig.success) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Save a valid Bitbucket Code Reviewer configuration before enabling it',
            });
          }

          const readiness = await getBitbucketCodeReviewerReadiness(input.organizationId);
          const workspace = requireBitbucketWorkspace(readiness);
          requireBitbucketRepositorySelection(
            {
              repositorySelectionMode: parsedConfig.data.repository_selection_mode,
              selectedRepositoryIds: parsedConfig.data.selected_repository_ids,
            },
            readiness
          );
          requireBitbucketCodeReviewerScopes(readiness);

          try {
            await ensureBotUserForOrg(input.organizationId, 'code-review');
          } catch {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Code Reviewer bot setup failed. Try enabling Code Reviewer again',
            });
          }
          await ensureBitbucketWorkspaceWebhook({
            organizationId: input.organizationId,
            workspace,
            grant: {
              headers: ctx.headersList,
              userId: ctx.user.id,
              keepLive: false,
              authority: ctx.organizationAccess.kind === 'member' ? 'member' : 'staff',
            },
          });

          const [freshConfig, freshReadiness] = await Promise.all([
            getAgentConfig(input.organizationId, 'code_review', platform),
            getBitbucketCodeReviewerReadiness(input.organizationId),
          ]);
          const freshWorkspace = requireBitbucketWorkspace(freshReadiness);
          if (
            freshWorkspace.integrationId !== workspace.integrationId ||
            freshWorkspace.workspaceUuid !== workspace.workspaceUuid ||
            freshWorkspace.workspaceSlug !== workspace.workspaceSlug
          ) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'The Bitbucket integration changed during enablement. Try again',
            });
          }
          requireBitbucketCodeReviewerScopes(freshReadiness);

          const freshParsedConfig = CodeReviewAgentConfigSchema.safeParse(freshConfig?.config);
          if (!freshConfig || !freshParsedConfig.success) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Save a valid Bitbucket Code Reviewer configuration before enabling it',
            });
          }
          requireBitbucketRepositorySelection(
            {
              repositorySelectionMode: freshParsedConfig.data.repository_selection_mode,
              selectedRepositoryIds: freshParsedConfig.data.selected_repository_ids,
            },
            freshReadiness
          );

          await setAgentEnabled(
            input.organizationId,
            'code_review',
            platform,
            true,
            reviewWorkGrantConsent(ctx, owner, platform, 'enable')
          );
          didChange = config.is_enabled !== true;
        } else if (platform === PLATFORM.BITBUCKET) {
          const readiness = await getBitbucketCodeReviewerReadiness(input.organizationId);
          didChange = existingConfig?.is_enabled === true;
          if (readiness.integrationId) {
            await cleanupBitbucketCodeReviewerForIntegration({
              organizationId: input.organizationId,
              integrationId: readiness.integrationId,
              workspace: readiness.workspace,
            });
          } else if (existingConfig) {
            await setAgentEnabled(input.organizationId, 'code_review', platform, false);
            await revokeBitbucketCodeReviewGrants(input.organizationId);
          } else {
            didChange = false;
          }
        } else {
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
          // Re-toggling to the same value is a no-op and must not be audited.
          didChange = toggle.changed;
          skippedRepositories = toggle.skippedRepositories;
        }

        // Only audit a real state transition. Disabling a platform that never
        // had a config row is a no-op and must not log a false "Disabled" event.
        if (didChange) {
          await createAuditLog({
            organization_id: input.organizationId,
            action: 'organization.settings.change',
            actor_id: ctx.user.id,
            actor_email: ctx.user.google_user_email,
            actor_name: ctx.user.google_user_name,
            details: {
              id: 'reviewAgent.platform',
              platform,
              ...(skippedRepositories.length > 0
                ? { skippedProjectIds: skippedRepositories.map(repo => repo.projectId) }
                : {}),
            },
            message:
              skippedRepositories.length > 0
                ? `Enabled AI Code Review Agent for ${platform} (turned off ${skippedRepositories.length} failing ${skippedRepositories.length === 1 ? 'repository' : 'repositories'})`
                : `${input.isEnabled ? 'Enabled' : 'Disabled'} AI Code Review Agent for ${platform}`,
          });
        }

        return {
          success: true,
          isEnabled: input.isEnabled,
          ...(skippedRepositories.length > 0 ? { skippedRepositories } : {}),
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

  /**
   * Rotate the GitLab webhook secret for the org integration and re-sync
   * the Kilo-managed webhooks so they keep validating with the new secret.
   *
   * Admin-gated (owner or billing_manager) — the previous shape leaked the
   * secret to every org member via `getGitLabStatus`. The new secret is
   * returned ONCE, only to the caller, for manual reconfiguration. When
   * Kilo-managed webhooks exist they are all UPDATED in place (the
   * `previous = []` trick makes every currently-configured repo an
   * "added" repo, which the sync helper handles as an update of the
   * existing webhook). When no webhooks are configured (manual-only
   * setup) the sync is skipped and the secret is still returned once.
   *
   * Scope is per-org: only this integration's metadata is touched. See
   * P1-D-32.
   */
  rotateGitLabWebhookSecret: organizationBillingMemberMutationProcedure
    .input(OrganizationIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      const organizationId = input.organizationId;
      const integration = await getIntegrationForOrganization(organizationId, PLATFORM.GITLAB);

      if (!integration) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'GitLab integration not found for this organization',
        });
      }

      const existingMetadata = (integration.metadata || {}) as Record<string, unknown>;
      const configuredWebhooks =
        (existingMetadata.configured_webhooks as Record<string, ConfiguredWebhook> | undefined) ??
        {};
      const instanceUrl =
        (existingMetadata.gitlab_instance_url as string | undefined) || 'https://gitlab.com';

      // Persist a brand-new secret. We generate it here (rather than via
      // gitlab-service.regenerateWebhookSecret) so the re-sync and the
      // metadata write happen against a single secret in a single
      // operation. Never log the secret or the full metadata.
      const newSecret = randomBytes(32).toString('hex');

      // If no Kilo-managed webhooks are configured, skip the network
      // round-trip entirely and just persist + return the new secret.
      if (Object.keys(configuredWebhooks).length === 0) {
        await mutateGitLabMetadata(integration.id, {
          set: { webhook_secret: newSecret },
        });
        await createAuditLog({
          organization_id: organizationId,
          action: 'organization.settings.change',
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          details: { id: 'reviewAgent.secretRotated', updated: 0, errors: 0 },
          message: 'Rotated GitLab webhook secret (no Kilo-managed webhooks to re-sync)',
        });
        return {
          webhookSecret: newSecret,
          webhookSync: {
            created: 0,
            updated: 0,
            deleted: 0,
            errors: [] as Array<{ projectId: number; error: string; operation: string }>,
          },
          configuredWebhookCount: 0,
        };
      }

      let webhookSyncResult: {
        created: number;
        updated: number;
        deleted: number;
        errors: Array<{ projectId: number; error: string; operation: string }>;
      } = { created: 0, updated: 0, deleted: 0, errors: [] };
      let updatedWebhooks: Record<string, ConfiguredWebhook> = configuredWebhooks;

      try {
        const accessToken = await getValidGitLabToken(integration, {
          userId: ctx.user.id,
          organizationId,
        });
        const configuredRepoIds = Object.keys(configuredWebhooks)
          .map(id => Number.parseInt(id, 10))
          .filter(id => Number.isFinite(id));

        // Pass `previous = []` so the sync helper treats every currently
        // configured repo as newly added and UPDATES its existing Kilo
        // webhook in place with the new secret — nothing is deleted.
        const syncOutcome = await syncWebhooksForRepositories(
          accessToken,
          { secret: newSecret, integrationId: integration.id },
          configuredRepoIds,
          [],
          configuredWebhooks,
          instanceUrl
        );
        updatedWebhooks = syncOutcome.updatedWebhooks;
        webhookSyncResult = {
          created: syncOutcome.result.created.length,
          updated: syncOutcome.result.updated.length,
          deleted: syncOutcome.result.deleted.length,
          errors: syncOutcome.result.errors,
        };
        logExceptInTest('[rotateGitLabWebhookSecret] Webhook re-sync completed for organization', {
          created: webhookSyncResult.created,
          updated: webhookSyncResult.updated,
          deleted: webhookSyncResult.deleted,
          errorCount: webhookSyncResult.errors.length,
        });
      } catch (webhookError) {
        updatedWebhooks = Object.fromEntries(
          Object.entries(configuredWebhooks).map(([id, hook]) => [
            id,
            { ...hook, signing_key_version: undefined },
          ])
        );
        // Re-sync failure MUST NOT lose the new secret: persist it
        // anyway so the operator can recover via manual reconfiguration.
        logExceptInTest('[rotateGitLabWebhookSecret] Webhook re-sync failed for organization', {
          error: webhookError instanceof Error ? webhookError.message : String(webhookError),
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

      await mutateGitLabMetadata(integration.id, {
        set: { webhook_secret: newSecret, configured_webhooks: updatedWebhooks },
      });

      await createAuditLog({
        organization_id: organizationId,
        action: 'organization.settings.change',
        actor_id: ctx.user.id,
        actor_email: ctx.user.google_user_email,
        actor_name: ctx.user.google_user_name,
        details: {
          id: 'reviewAgent.secretRotated',
          updated: webhookSyncResult.updated,
          errors: webhookSyncResult.errors.length,
        },
        message: `Rotated GitLab webhook secret (webhooks: ${webhookSyncResult.updated} updated, ${webhookSyncResult.errors.length} errors)`,
      });

      return {
        webhookSecret: newSecret,
        webhookSync: webhookSyncResult,
        configuredWebhookCount: Object.keys(updatedWebhooks).length,
      };
    }),
});
