import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  adminProcedure,
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  organizationMemberProcedure,
  organizationBillingMutationProcedure,
  organizationBillingMemberMutationProcedure,
  organizationMemberMutationProcedure,
  OrganizationIdInputSchema,
  ensureOrganizationAccess,
  signedOrganizationIdFromContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { inputFieldTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  getGitHubConnectionStatusForOwner,
  getGitLabConnectionStatusRowForOwner,
  getIntegrationForOrganization,
} from '@/lib/integrations/db/platform-integrations';
import {
  assertAgentConfigCanBeEnabled,
  getAgentConfig,
  upsertAgentConfig,
  setAgentEnabled,
} from '@/lib/agent-config/db/agent-configs';

import {
  CodeReviewAgentConfigSchema,
  type CodeReviewAgentConfig,
} from '@/lib/agent-config/core/types';
import { fetchAllGitHubRepositoriesForOrganization } from '@/lib/cloud-agent/github-integration-helpers';
import { fetchGitLabRepositoriesForOrganization } from '@/lib/cloud-agent/gitlab-integration-helpers';
import {
  setCodeReviewEnabled,
  type SkippedGitLabRepository,
} from '@/lib/code-reviews/enable-code-review';
import { reviewWorkGrantConsent } from '@/lib/code-reviews/work-grant-consent';
import { repositoryModeForPlatform } from '@/lib/code-reviews/core/repository-mode';
import {
  requireGitLabRepositorySelection,
  requireStoredGitLabReviewConfigScope,
} from '@/lib/code-reviews/gitlab-repository-scope';
import { isCouncilEntitledForOrganization } from '@/lib/code-reviews/core/council-entitlement';
import {
  CodeReviewCouncilConfigSchema,
  type CodeReviewCouncilConfig,
} from '@kilocode/db/schema-types';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  assertReviewAllocationOffered,
  loadSandboxCapabilities,
} from '@/lib/cloud-agent-next/sandbox-allocation-offers';
import { isCouncilActive } from '@kilocode/worker-utils/code-review-council';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import { parseGitLabWebhookMetadata } from '@/lib/integrations/platforms/gitlab/webhook-sync';
import {
  settleGitLabReviewConfigWrite,
  synchronizeGitLabReviewWebhooks,
} from '@/lib/code-reviews/gitlab-post-write';
import {
  reconcileStoredGitLabWebhooks,
  rotateGitLabWebhookSecretAndReconcile,
} from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import { mutateGitLabMetadata } from '@/lib/integrations/platforms/gitlab/metadata-mutation';
import { isGitLabCredentialConnected } from '@/lib/integrations/gitlab-service';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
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
  applyCodeReviewConfigPatch,
  type CodeReviewFieldMergePatch,
} from '@kilocode/app-shared/code-review';
import { storedExclusionFieldsForWrite } from '@/lib/code-reviews/core/branch-exclusion-config';
import {
  buildPatchReviewConfigInputSchema,
  buildSaveReviewConfigInputSchema,
  MAX_SELECTED_REPOSITORIES,
  organizationRepositoryIdField,
  organizationRepositoryIdsField,
} from '@/routers/code-review-input-bounds';
import {
  buildDefaultReviewConfig,
  buildStoredReviewConfig,
  buildStoredReviewConfigSnapshot,
  mapStoredReviewConfig,
} from '@/routers/code-review-config-mapping';

const PlatformSchema = z.enum(CODE_REVIEW_PLATFORMS).default('github');

// Repository IDs are numeric for GitHub/GitLab and UUID strings for Bitbucket, so
// the override ID is a union here; per-platform validation happens against the
// validated `selectedRepositoryIds` at save time.
const SaveReviewConfigInputSchema = buildSaveReviewConfigInputSchema({
  platform: PlatformSchema,
  selectedRepositoryIds: organizationRepositoryIdsField,
  repositoryId: organizationRepositoryIdField,
  sandboxAllocation: sandboxAllocationSchema,
  leadingShape: OrganizationIdInputSchema.shape,
  trailingShape: {
    // Org-level council config (specialists + governance), shared by every council-enabled repo.
    // `null`/absent leaves council unset. Persisted only for entitled orgs (checked in the handler).
    council: CodeReviewCouncilConfigSchema.nullable().optional(),
    // Per-repository council opt-in: repos (by platform id) that run council on automated reviews.
    councilEnabledRepositoryIds: organizationRepositoryIdsField.optional(),
  },
});

// Field-merge PATCH schema for organization review agent configurations.
// Strict subset of SaveReviewConfigInputSchema: every field is optional
// (omission = preserve stored value), no defaults, no Bitbucket-cache
// validation. Reuses the same per-field bounds as the full save so a
// partial update can't smuggle in values the full save would reject.
const PatchReviewConfigInputSchema = buildPatchReviewConfigInputSchema({
  platform: PlatformSchema,
  selectedRepositoryIds: organizationRepositoryIdsField,
  selectedRepositoryDeltaId: organizationRepositoryIdField,
  repositoryId: organizationRepositoryIdField,
  sandboxAllocation: sandboxAllocationSchema,
  leadingShape: OrganizationIdInputSchema.shape,
  trailingShape: {
    council: CodeReviewCouncilConfigSchema.nullable().optional(),
    councilEnabledRepositoryIds: organizationRepositoryIdsField.optional(),
  },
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

// The billing procedure checks the target of any signed organization. A full save and
// every explicit compute change additionally require that binding on UTS bearers.
function requireReviewOrganizationGrant(ctx: TRPCContext): void {
  if (ctx.userBearerFamily === 'uts' && signedOrganizationIdFromContext(ctx) === undefined) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  }
}

type OrganizationReviewToggleOutcome = {
  didChange: boolean;
  skippedRepositories: SkippedGitLabRepository[];
  configRow: Awaited<ReturnType<typeof getAgentConfig>>;
};

type PreparedOrganizationReviewEnable = {
  bitbucketWorkspace?: BitbucketCodeReviewWebhookWorkspace;
};

/**
 * Validates the prerequisites for enabling an organization review agent and
 * performs the external Bitbucket setup required before the enabled flag can
 * be set. Patch callers run this against the effective merged config before
 * persisting it, so a refused enable never leaves the config or audit behind.
 */
async function prepareOrganizationReviewEnable(params: {
  organizationId: string;
  platform: ReviewPlatform;
  isEnabled: boolean;
  ctx: TRPCContext & { organizationAccess: NonNullable<TRPCContext['organizationAccess']> };
  configRow: { config: unknown } | null;
}): Promise<PreparedOrganizationReviewEnable> {
  const { organizationId, platform, isEnabled, ctx, configRow } = params;
  if (!isEnabled) return {};

  const owner = { type: 'org' as const, id: organizationId };
  await assertAgentConfigCanBeEnabled({
    owner,
    platform,
    agentType: 'code_review',
    enabled: true,
  });

  if (platform === PLATFORM.GITLAB && configRow) {
    await requireStoredGitLabReviewConfigScope(owner, configRow.config);
  }

  if (platform !== PLATFORM.BITBUCKET) return {};

  const parsedConfig = CodeReviewAgentConfigSchema.safeParse(configRow?.config);
  if (!configRow || !parsedConfig.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Save a valid Bitbucket Code Reviewer configuration before enabling it',
    });
  }

  const readiness = await getBitbucketCodeReviewerReadiness(organizationId);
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
    await ensureBotUserForOrg(organizationId, 'code-review');
  } catch {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Code Reviewer bot setup failed. Try enabling Code Reviewer again',
    });
  }
  await ensureBitbucketWorkspaceWebhook({
    organizationId,
    workspace,
    grant: {
      headers: ctx.headersList,
      userId: ctx.user.id,
      keepLive: false,
      authority: ctx.organizationAccess?.kind === 'member' ? 'member' : 'staff',
    },
  });

  return { bitbucketWorkspace: workspace };
}

async function recordOrganizationReviewToggleAudit(params: {
  organizationId: string;
  platform: ReviewPlatform;
  isEnabled: boolean;
  didChange: boolean;
  skippedRepositories: SkippedGitLabRepository[];
  ctx: TRPCContext & { organizationAccess: NonNullable<TRPCContext['organizationAccess']> };
}): Promise<void> {
  const { organizationId, platform, isEnabled, didChange, skippedRepositories, ctx } = params;
  // Only audit a real state transition. Disabling a platform that never
  // had a config row is a no-op and must not log a false "Disabled" event.
  if (!didChange) return;

  await createAuditLog({
    organization_id: organizationId,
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
        : `${isEnabled ? 'Enabled' : 'Disabled'} AI Code Review Agent for ${platform}`,
  });
}

/**
 * Applies an explicit enable/disable transition for an organization review
 * agent and records the transition audit entry. Shared by toggleReviewAgent and
 * patchReviewConfig so an enable bundled with a config edit has identical
 * validation, enrollment, pruning, and audit behavior.
 */
async function setOrganizationCodeReviewEnabled(params: {
  organizationId: string;
  platform: ReviewPlatform;
  isEnabled: boolean;
  allowPartialEnable?: boolean;
  ctx: TRPCContext & { organizationAccess: NonNullable<TRPCContext['organizationAccess']> };
  /** Pre-run enable validation/setup against an effective config not yet written. */
  prepared?: PreparedOrganizationReviewEnable;
  /** Let the caller record the transition audit after its own audit entry. */
  deferAudit?: boolean;
}): Promise<OrganizationReviewToggleOutcome> {
  const { organizationId, platform, isEnabled, allowPartialEnable, ctx } = params;
  const owner = {
    type: 'org' as const,
    id: organizationId,
    userId: ctx.user.id,
  };
  const existingConfig = await getAgentConfig(organizationId, 'code_review', platform);
  const prepared =
    params.prepared ??
    (await prepareOrganizationReviewEnable({
      organizationId,
      platform,
      isEnabled,
      ctx,
      configRow: existingConfig,
    }));
  // A prepared enable was validated against the intended write (or the
  // pre-write snapshot). Re-validate the fresh row read here for GitLab so a
  // concurrent selection change or preserved stored value cannot enable a row
  // that no longer satisfies the scope requirement.
  if (params.prepared && platform === PLATFORM.GITLAB && isEnabled && existingConfig) {
    await requireStoredGitLabReviewConfigScope(owner, existingConfig.config);
  }
  let didChange = false;
  let skippedRepositories: SkippedGitLabRepository[] = [];
  let configRow = existingConfig;

  if (platform === PLATFORM.BITBUCKET && isEnabled) {
    const workspace = prepared.bitbucketWorkspace;
    if (!workspace) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Save a valid Bitbucket Code Reviewer configuration before enabling it',
      });
    }

    const [freshConfig, freshReadiness] = await Promise.all([
      getAgentConfig(organizationId, 'code_review', platform),
      getBitbucketCodeReviewerReadiness(organizationId),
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
      organizationId,
      'code_review',
      platform,
      true,
      reviewWorkGrantConsent(ctx, owner, platform, 'enable')
    );
    didChange = existingConfig?.is_enabled !== true;
    configRow = await getAgentConfig(organizationId, 'code_review', platform);
  } else if (platform === PLATFORM.BITBUCKET) {
    const readiness = await getBitbucketCodeReviewerReadiness(organizationId);
    didChange = existingConfig?.is_enabled === true;
    if (readiness.integrationId) {
      await cleanupBitbucketCodeReviewerForIntegration({
        organizationId,
        integrationId: readiness.integrationId,
        workspace: readiness.workspace,
      });
    } else if (existingConfig) {
      await setAgentEnabled(organizationId, 'code_review', platform, false);
      await revokeBitbucketCodeReviewGrants(organizationId);
    } else {
      didChange = false;
    }
    configRow = await getAgentConfig(organizationId, 'code_review', platform);
  } else {
    const toggle = await setCodeReviewEnabled({
      owner,
      platform,
      isEnabled,
      createdBy: ctx.user.id,
      workGrantConsent: isEnabled
        ? reviewWorkGrantConsent(ctx, owner, platform, 'enable')
        : undefined,
      allowPartialEnable: allowPartialEnable === true,
    });
    // Re-toggling to the same value is a no-op and must not be audited.
    didChange = toggle.changed;
    skippedRepositories = toggle.skippedRepositories;
    configRow = toggle.configRow ?? (await getAgentConfig(organizationId, 'code_review', platform));
  }

  if (!params.deferAudit) {
    await recordOrganizationReviewToggleAudit({
      organizationId,
      platform,
      isEnabled,
      didChange,
      skippedRepositories,
      ctx,
    });
  }

  return { didChange, skippedRepositories, configRow };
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
      const integration = await getGitLabConnectionStatusRowForOwner({
        type: 'org',
        id: input.organizationId,
      });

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
      if (!config) {
        return buildDefaultReviewConfig(platform, 'organization');
      }
      return mapStoredReviewConfig(platform, 'organization', config);
    }),

  saveReviewConfig: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite, utsOrganizationBound: true })
    .input(SaveReviewConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      requireReviewOrganizationGrant(ctx);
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
        let selectedRepositoryIds = requireRepositoryIdsForPlatform(
          platform,
          input.selectedRepositoryIds
        );

        if (platform === PLATFORM.GITLAB) {
          await requireGitLabRepositorySelection(
            { type: 'org', id: input.organizationId },
            {
              selectedRepositoryIds,
              manuallyAddedRepositories: input.manuallyAddedRepositories ?? [],
            }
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
          // Per-repository model overrides are independent of the trigger selection —
          // they apply in both 'all' and 'selected' modes.
          config: buildStoredReviewConfig({
            platform,
            scope: 'organization',
            reviewStyle: input.reviewStyle,
            focusAreas: input.focusAreas,
            customInstructions: input.customInstructions,
            modelSlug: input.modelSlug,
            thinkingEffort: input.thinkingEffort,
            gateThreshold: input.gateThreshold,
            repositorySelectionMode,
            selectedRepositoryIds,
            manuallyAddedRepositories: input.manuallyAddedRepositories,
            repositoryModelOverrides: input.repositoryModelOverrides,
            disableReviewMd: input.disableReviewMd,
            reviewGuidelineSourceRepositories: input.reviewGuidelineSourceRepositories,
            skipBotPullRequests: input.skipBotPullRequests,
            // A client that does not know this setting must not reset it. The
            // upsert preserves the stored value when the key is absent.
            autoResolveFixedThreads: input.autoResolveFixedThreads,
            council,
            councilEnabledRepositoryIds: input.councilEnabledRepositoryIds,
            sandboxAllocation: input.sandboxAllocation,
            exclusionFields: storedExclusionFieldsForWrite(input),
          }),
          preserveCodeReviewFeatureSettings: !isBitbucket,
          isEnabled: isBitbucket && !previousConfig ? false : undefined,
          createdBy: ctx.user.id,
        });
        if (platform === PLATFORM.GITLAB) {
          await settleGitLabReviewConfigWrite({
            owner: { type: 'org', id: input.organizationId },
            userId: ctx.user.id,
            platform,
            previousConfig: null,
            writtenConfigRow,
            enroll: true,
            repairUnchangedEnabledConnection: false,
            authorizesScope,
          });
        }

        const webhookSyncResult = await synchronizeGitLabReviewWebhooks({
          owner: { type: 'org', id: input.organizationId },
          userId: ctx.user.id,
          shouldSync:
            platform === PLATFORM.GITLAB &&
            authorizesScope &&
            input.autoConfigureWebhooks !== false &&
            repositorySelectionMode === 'selected',
          selectedRepositoryIds: input.selectedRepositoryIds ?? [],
          previousRepositoryIds: previousRepoIds,
          logLabel: 'saveReviewConfig',
        });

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
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite, utsOrganizationBound: true })
    .input(PatchReviewConfigInputSchema)
    .mutation(async ({ input, ctx }) => {
      // Existing mobile patches use personal grants for non-compute settings.
      if (input.sandboxAllocation !== undefined) requireReviewOrganizationGrant(ctx);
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

        const stored = buildStoredReviewConfigSnapshot({
          platform,
          scope: 'organization',
          cfg: prevCfg,
        });

        // Field-merge: every key absent from `input` is preserved from
        // `stored`. `null` is an explicit "clear" (e.g. `council: null`).
        // `selectedRepositoryDelta` is stripped — the patch helper only
        // accepts known config keys; the delta is applied separately above.
        const {
          organizationId: _orgId,
          platform: _platform,
          selectedRepositoryDelta: _delta,
          isEnabled,
          allowPartialEnable,
          autoConfigureWebhooks: _autoConfigureWebhooks,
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
        if (
          patchesSelection &&
          new Set(mergedSelectedRepositoryIds).size > MAX_SELECTED_REPOSITORIES
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `At most ${MAX_SELECTED_REPOSITORIES} repositories can be selected.`,
          });
        }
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

        const repositorySelectionMode: 'all' | 'selected' = capabilities.selectionModePicker
          ? (merged.repositorySelectionMode ?? 'all')
          : 'selected';
        const manuallyAddedRepositories: typeof merged.manuallyAddedRepositories = isBitbucket
          ? []
          : (merged.manuallyAddedRepositories ?? []);

        // Bitbucket selections must be re-validated against the workspace
        // repository cache before persisting, exactly like the full save. A
        // delta (or full-array) input that would leave an invalid selection —
        // unknown UUIDs, an empty result after removal, duplicates, or an
        // unavailable cache — is rejected here rather than persisted.
        if (isGitLab && (patchesSelection || input.manuallyAddedRepositories !== undefined)) {
          await requireGitLabRepositorySelection(
            { type: 'org', id: input.organizationId },
            {
              selectedRepositoryIds: effectiveSelectedRepositoryIds,
              manuallyAddedRepositories,
            }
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
        const nextConfig = buildStoredReviewConfig({
          platform,
          scope: 'organization',
          reviewStyle: merged.reviewStyle,
          focusAreas: merged.focusAreas,
          customInstructions: merged.customInstructions,
          modelSlug: merged.modelSlug,
          thinkingEffort: merged.thinkingEffort,
          gateThreshold: merged.gateThreshold,
          repositorySelectionMode,
          selectedRepositoryIds: effectiveSelectedRepositoryIds,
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
          council: merged.council as CodeReviewCouncilConfig | null | undefined,
          councilEnabledRepositoryIds: merged.councilEnabledRepositoryIds,
          // Never replay a stale allocation from the read before this patch.
          sandboxAllocation: input.sandboxAllocation,
          exclusionFields: storedExclusionFieldsForWrite(input),
        });
        const hasConfigChanges =
          patchesSelection || Object.values(rest).some(value => value !== undefined);

        // Validate the effective enable against the merged config before
        // persisting anything, and complete Bitbucket's external setup up
        // front, so a refused enable never leaves a config write behind. A
        // patch that does not authorize a scope change preserves the stored
        // repository selection, so validate that selection as well.
        let effectiveEnableConfig: unknown = nextConfig;
        if (!hasConfigChanges && previousConfig) {
          effectiveEnableConfig = previousConfig.config;
        } else if (!authorizesScope && previousConfig) {
          effectiveEnableConfig = {
            ...nextConfig,
            selected_repository_ids:
              prevCfg.selected_repository_ids ?? nextConfig.selected_repository_ids,
            manually_added_repositories:
              prevCfg.manually_added_repositories ?? nextConfig.manually_added_repositories,
          };
        }
        const preparedEnable =
          isEnabled === true
            ? await prepareOrganizationReviewEnable({
                organizationId: input.organizationId,
                platform,
                isEnabled: true,
                ctx,
                configRow: { config: effectiveEnableConfig },
              })
            : {};

        let configRow: Awaited<ReturnType<typeof getAgentConfig>> = previousConfig;
        if (hasConfigChanges) {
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
            config: nextConfig,
            preserveCodeReviewFeatureSettings: !isBitbucket,
            createdBy: ctx.user.id,
            validateWrittenConfig:
              isEnabled === true && isGitLab
                ? async (row, tx) => {
                    await requireStoredGitLabReviewConfigScope(
                      { type: 'org', id: input.organizationId },
                      row.config,
                      tx
                    );
                  }
                : undefined,
          });
          configRow = writtenConfigRow;
          if (isGitLab) {
            await settleGitLabReviewConfigWrite({
              owner: { type: 'org', id: input.organizationId },
              userId: ctx.user.id,
              platform,
              previousConfig: null,
              writtenConfigRow,
              enroll: patchesSelection || input.manuallyAddedRepositories !== undefined,
              repairUnchangedEnabledConnection: true,
              authorizesScope,
              repairGuard: 'no_enroll',
            });
          }
        }

        // GitLab webhook sync runs ONLY when the patch actually carries
        // `selectedRepositoryIds` or `selectedRepositoryDelta`. A patch that
        // doesn't touch selection (e.g. mobile updating `focusAreas`) must
        // not mutate integration metadata. Auto-configure is honored when
        // present, defaulting to true to match the full-save default.
        const webhookSyncResult = hasConfigChanges
          ? await synchronizeGitLabReviewWebhooks({
              owner: { type: 'org', id: input.organizationId },
              userId: ctx.user.id,
              shouldSync:
                isGitLab &&
                patchesSelection &&
                (input.autoConfigureWebhooks ?? true) &&
                repositorySelectionMode === 'selected',
              selectedRepositoryIds: effectiveSelectedRepositoryIds,
              previousRepositoryIds: previousRepoIds,
              logLabel: 'patchReviewConfig',
            })
          : null;

        // Record the patch audit before the bundled toggle runs so a toggle
        // failure cannot leave the persisted patch un-audited. Only the toggle
        // transition audit is deferred until its outcome is known.
        if (hasConfigChanges) {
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
        }

        let skippedRepositories: SkippedGitLabRepository[] = [];
        let toggleOutcome: OrganizationReviewToggleOutcome | undefined;
        if (isEnabled !== undefined) {
          toggleOutcome = await setOrganizationCodeReviewEnabled({
            organizationId: input.organizationId,
            platform,
            isEnabled,
            allowPartialEnable,
            ctx,
            prepared: preparedEnable,
            deferAudit: true,
          });
          configRow = toggleOutcome.configRow;
          skippedRepositories = toggleOutcome.skippedRepositories;
        }

        if (toggleOutcome) {
          await recordOrganizationReviewToggleAudit({
            organizationId: input.organizationId,
            platform,
            isEnabled: isEnabled === true,
            didChange: toggleOutcome.didChange,
            skippedRepositories: toggleOutcome.skippedRepositories,
            ctx,
          });
        }

        const config = configRow
          ? mapStoredReviewConfig(platform, 'organization', configRow)
          : buildDefaultReviewConfig(platform, 'organization');

        return {
          success: true,
          webhookSync: webhookSyncResult,
          config,
          isEnabled: config.isEnabled,
          ...(skippedRepositories.length > 0 ? { skippedRepositories } : {}),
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

      await requireStoredGitLabReviewConfigScope(
        { type: 'org', id: input.organizationId },
        config.config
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
        const outcome = await setOrganizationCodeReviewEnabled({
          organizationId: input.organizationId,
          platform,
          isEnabled: input.isEnabled,
          allowPartialEnable: input.allowPartialEnable,
          ctx,
        });
        const config = outcome.configRow
          ? mapStoredReviewConfig(platform, 'organization', outcome.configRow)
          : buildDefaultReviewConfig(platform, 'organization');

        return {
          success: true,
          isEnabled: input.isEnabled,
          config,
          ...(outcome.skippedRepositories.length > 0
            ? { skippedRepositories: outcome.skippedRepositories }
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

      const result = await rotateGitLabWebhookSecretAndReconcile({
        integration,
        userId: ctx.user.id,
        organizationId,
      });
      const hadNoManagedWebhooks =
        result.configuredWebhookCount === 0 &&
        result.webhookSync.updated === 0 &&
        result.webhookSync.errors.length === 0;

      await createAuditLog({
        organization_id: organizationId,
        action: 'organization.settings.change',
        actor_id: ctx.user.id,
        actor_email: ctx.user.google_user_email,
        actor_name: ctx.user.google_user_name,
        details: {
          id: 'reviewAgent.secretRotated',
          updated: result.webhookSync.updated,
          errors: result.webhookSync.errors.length,
        },
        message: hadNoManagedWebhooks
          ? 'Rotated GitLab webhook secret (no Kilo-managed webhooks to re-sync)'
          : `Rotated GitLab webhook secret (webhooks: ${result.webhookSync.updated} updated, ${result.webhookSync.errors.length} errors)`,
      });

      return result;
    }),
});
