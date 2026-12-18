import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';

import type { CodeReviewMemoryProposal } from '@kilocode/db/schema';
import {
  createTRPCRouter,
  baseProcedure,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { isSessionStartRateLimited } from '@/lib/code-reviews/core/session-start-rate-limit';
import { runReviewMemoryAnalysis } from '@/lib/code-reviews/review-memory/aggregation';
import {
  countActiveProposals,
  getProposal,
  listProposals,
  listProposalsPage,
  listRepositoriesWithRecentFeedback,
  rejectProposal,
  ReviewMemoryInvalidCursorError,
  ReviewMemoryProposalConflictError,
  EDITABLE_PROPOSAL_STATUSES,
  updateProposal,
  type ReviewMemoryOwner,
} from '@/lib/code-reviews/review-memory/db';
import {
  getReviewMemoryEnabledFromConfig,
  isReviewMemoryEnabled,
  setReviewMemoryEnabled,
} from '@/lib/code-reviews/review-memory/settings';
import {
  approveAndOpenReviewMemoryChangeRequest,
  previewReviewMemoryGuidance,
  ReviewMemoryChangeRequestError,
} from '@/lib/code-reviews/review-memory/change-request';
import { reviewMemoryProposalRevision } from '@/lib/code-reviews/review-memory/preview-token';
import { isReviewMemoryGuidancePreviewEnabled } from '@/lib/code-reviews/review-memory/guidance-preview-feature';
import {
  logReviewMemoryFunnelEvent,
  REVIEW_MEMORY_FUNNEL_EVENTS,
} from '@/lib/code-reviews/review-memory/funnel-telemetry';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY } from '@kilocode/app-shared/code-review';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { REVIEW_MEMORY_PROPOSAL_STATUSES } from '@kilocode/db/schema-types';
import { MAX_REVIEW_MD_CHARS } from '@/lib/code-reviews/review-memory/review-md-integration';

const OwnerInputSchema = z.object({ organizationId: z.uuid().optional() });
const PlatformOwnerInputSchema = OwnerInputSchema.extend({ platform: z.enum(['github']) });
const ProposalStatusSchema = z.enum(REVIEW_MEMORY_PROPOSAL_STATUSES);
const ProposalListInputSchema = PlatformOwnerInputSchema.extend({
  repoFullName: z.string().min(1).optional(),
  statuses: z.array(ProposalStatusSchema).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const ReviewMemoryPreviewInputSchema = z.object({
  token: z.string().min(1).max(4096),
  content: z.string().max(MAX_REVIEW_MD_CHARS),
});
const REVIEW_MEMORY_PREVIEW_RATE_LIMIT = {
  keyPrefix: 'review-memory-preview',
  limit: 5,
  windowSeconds: 5 * 60,
} as const;
const REVIEW_MEMORY_APPROVE_RATE_LIMIT = {
  keyPrefix: 'review-memory-approve',
  limit: 30,
  windowSeconds: 5 * 60,
} as const;
const REVIEW_MEMORY_PROPOSAL_VIEWED_RATE_LIMIT = {
  keyPrefix: 'review-memory-proposal-viewed',
  limit: 60,
  windowSeconds: 5 * 60,
} as const;
const REVIEW_MEMORY_PREVIEW_RATE_LIMIT_MESSAGE =
  'Review memory preview is rate limited. Try again in a few minutes.';
const REVIEW_MEMORY_APPROVE_RATE_LIMIT_MESSAGE =
  'Review memory approvals are rate limited. Try again in a few minutes.';
const REVIEW_MEMORY_PREVIEW_FAILED_MESSAGE =
  'Kilo could not generate the REVIEW.md preview. Try again in a moment.';
const REVIEW_MEMORY_GUIDANCE_PREVIEW_DISABLED_MESSAGE =
  'Review memory guidance preview is not enabled.';
const REVIEW_MEMORY_GUIDANCE_PREVIEW_DISABLED_REASON = 'guidance_preview_disabled';
type ReviewMemoryRateLimitReason = 'preview_rate_limited' | 'approve_rate_limited';

function logGuidancePreviewDisabled(input: {
  owner: ReviewMemoryOwner;
  platform: 'github';
  proposalId: string;
}): void {
  console.error('[review-memory] guidance preview disabled', {
    proposalId: input.proposalId,
    ownerType: input.owner.type,
    platform: input.platform,
    reason: REVIEW_MEMORY_GUIDANCE_PREVIEW_DISABLED_REASON,
  });
}

async function ownerFromInput(
  ctx: TRPCContext,
  input: { organizationId?: string },
  roles?: readonly OrganizationRole[]
): Promise<ReviewMemoryOwner> {
  if (input.organizationId) {
    await ensureOrganizationAccess(ctx, input.organizationId, roles);
    return { type: 'org', id: input.organizationId };
  }
  return { type: 'user', id: ctx.user.id };
}

async function assertEnabled(owner: ReviewMemoryOwner, platform: 'github') {
  if (!(await isReviewMemoryEnabled({ owner, platform }))) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.review_memory_disabled,
    });
  }
}

async function assertReviewMemoryRateLimitNotExceeded(input: {
  ctx: TRPCContext;
  owner: ReviewMemoryOwner;
  platform: 'github';
  proposalId: string;
  reason: ReviewMemoryRateLimitReason;
  limitConfig: typeof REVIEW_MEMORY_PREVIEW_RATE_LIMIT | typeof REVIEW_MEMORY_APPROVE_RATE_LIMIT;
  message: string;
}): Promise<void> {
  const rateLimited = await isSessionStartRateLimited({
    ...input.limitConfig,
    ownerScope: input.owner.type === 'org' ? input.owner.id : 'personal',
    userId: input.ctx.user.id,
  });
  if (rateLimited) {
    console.error('[review-memory] rate limited', {
      proposalId: input.proposalId,
      ownerType: input.owner.type,
      platform: input.platform,
      reason: input.reason,
    });
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: input.message,
    });
  }
}

export const reviewMemoryRouter = createTRPCRouter({
  getDashboardSummary: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(PlatformOwnerInputSchema)
    .query(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input);
      const config = await getAgentConfigForOwner(owner, 'code_review', input.platform);
      const enabled = getReviewMemoryEnabledFromConfig(config?.config);
      const [repositories, openProposalCount, guidancePreviewEnabled] = await Promise.all([
        listRepositoriesWithRecentFeedback({ owner, platform: input.platform }),
        countActiveProposals({ owner, platform: input.platform }),
        isReviewMemoryGuidancePreviewEnabled(owner),
      ]);
      return { enabled, repositories, openProposalCount, guidancePreviewEnabled };
    }),

  listProposals: baseProcedure.input(ProposalListInputSchema).query(async ({ ctx, input }) => {
    const owner = await ownerFromInput(ctx, input);
    const proposals = await listProposals({
      owner,
      platform: input.platform,
      repoFullName: input.repoFullName,
      statuses: input.statuses,
      limit: input.limit,
    });
    return proposals.map(proposal => ({
      ...proposal,
      proposalRevision: reviewMemoryProposalRevision(proposal),
    }));
  }),

  // Compatibility: `listProposals` above keeps the deployed array shape for
  // the web panel and stale client bundles. The paginated shape is additive.
  listProposalsPage: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(ProposalListInputSchema.extend({ cursor: z.string().optional() }))
    .query(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input);
      try {
        return await listProposalsPage({
          owner,
          platform: input.platform,
          repoFullName: input.repoFullName,
          statuses: input.statuses,
          limit: input.limit,
          cursor: input.cursor,
        });
      } catch (error) {
        if (error instanceof ReviewMemoryInvalidCursorError) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
        }
        throw error;
      }
    }),

  recordProposalViewed: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PlatformOwnerInputSchema.extend({ proposalId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input);
      const proposal = await getProposal({ owner, proposalId: input.proposalId });
      if (!proposal) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_found,
        });
      }
      const rateLimited = await isSessionStartRateLimited({
        ...REVIEW_MEMORY_PROPOSAL_VIEWED_RATE_LIMIT,
        ownerScope: owner.type === 'org' ? owner.id : 'personal',
        userId: ctx.user.id,
      });
      if (rateLimited) {
        return { recorded: false };
      }
      logReviewMemoryFunnelEvent({
        event: REVIEW_MEMORY_FUNNEL_EVENTS.proposalViewed,
        ownerType: owner.type,
        platform: input.platform,
        proposalId: proposal.id,
      });
      return { recorded: true };
    }),

  setEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PlatformOwnerInputSchema.extend({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input, ORGANIZATION_BILLING_ROLES);
      const enabled = await setReviewMemoryEnabled({
        owner,
        platform: input.platform,
        enabled: input.enabled,
        createdBy: ctx.user.id,
      });
      return { enabled };
    }),

  triggerAnalysis: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PlatformOwnerInputSchema.extend({ repoFullName: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input, ORGANIZATION_BILLING_ROLES);
      await assertEnabled(owner, input.platform);
      return await runReviewMemoryAnalysis({
        owner,
        platform: input.platform,
        repoFullName: input.repoFullName,
      });
    }),

  updateProposal: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(
      OwnerInputSchema.extend({
        platform: z.enum(['github']),
        proposalId: z.uuid(),
        title: z.string().min(1).max(140),
        rationale: z.string().min(1).max(1_500),
        proposedMarkdown: z.string().min(1).max(4_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input, ORGANIZATION_BILLING_ROLES);
      await assertEnabled(owner, input.platform);
      let proposal: CodeReviewMemoryProposal | null;
      try {
        proposal = await updateProposal({
          owner,
          proposalId: input.proposalId,
          title: input.title,
          rationale: input.rationale,
          proposedMarkdown: input.proposedMarkdown,
        });
      } catch (error) {
        if (error instanceof ReviewMemoryProposalConflictError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        throw error;
      }
      if (!proposal) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_found,
        });
      }
      logReviewMemoryFunnelEvent({
        event: REVIEW_MEMORY_FUNNEL_EVENTS.proposalEdited,
        ownerType: owner.type,
        platform: input.platform,
        proposalId: proposal.id,
      });
      return proposal;
    }),

  rejectProposal: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PlatformOwnerInputSchema.extend({ proposalId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input, ORGANIZATION_BILLING_ROLES);
      await assertEnabled(owner, input.platform);
      const proposal = await rejectProposal({ owner, proposalId: input.proposalId });
      if (!proposal) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_found,
        });
      }
      logReviewMemoryFunnelEvent({
        event: REVIEW_MEMORY_FUNNEL_EVENTS.proposalRejected,
        ownerType: owner.type,
        platform: input.platform,
        proposalId: proposal.id,
      });
      return proposal;
    }),

  previewGuidance: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(PlatformOwnerInputSchema.extend({ proposalId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input, ORGANIZATION_BILLING_ROLES);
      await assertEnabled(owner, input.platform);
      if (!(await isReviewMemoryGuidancePreviewEnabled(owner))) {
        logGuidancePreviewDisabled({
          owner,
          platform: input.platform,
          proposalId: input.proposalId,
        });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: REVIEW_MEMORY_GUIDANCE_PREVIEW_DISABLED_MESSAGE,
        });
      }
      const proposal = await getProposal({ owner, proposalId: input.proposalId });
      if (!proposal) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_found,
        });
      }
      if (!(EDITABLE_PROPOSAL_STATUSES as readonly string[]).includes(proposal.status)) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_actionable,
        });
      }
      await assertReviewMemoryRateLimitNotExceeded({
        ctx,
        owner,
        platform: input.platform,
        proposalId: proposal.id,
        reason: 'preview_rate_limited',
        limitConfig: REVIEW_MEMORY_PREVIEW_RATE_LIMIT,
        message: REVIEW_MEMORY_PREVIEW_RATE_LIMIT_MESSAGE,
      });
      try {
        const preview = await previewReviewMemoryGuidance({
          owner,
          platform: input.platform,
          proposal,
        });
        logReviewMemoryFunnelEvent({
          event: REVIEW_MEMORY_FUNNEL_EVENTS.previewRequested,
          ownerType: owner.type,
          platform: input.platform,
          proposalId: proposal.id,
          outcome: preview.status,
        });
        return preview;
      } catch (error) {
        logReviewMemoryFunnelEvent({
          event: REVIEW_MEMORY_FUNNEL_EVENTS.previewRequested,
          ownerType: owner.type,
          platform: input.platform,
          proposalId: proposal.id,
          outcome: 'failed',
        });
        if (error instanceof ReviewMemoryChangeRequestError) {
          throw new TRPCError({ code: error.code, message: error.message });
        }
        console.error('[review-memory] previewGuidance failed', {
          proposalId: proposal.id,
          ownerType: owner.type,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: REVIEW_MEMORY_PREVIEW_FAILED_MESSAGE,
        });
      }
    }),

  approveAndOpenChangeRequest: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(
      PlatformOwnerInputSchema.extend({
        proposalId: z.uuid(),
        preview: ReviewMemoryPreviewInputSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = await ownerFromInput(ctx, input, ORGANIZATION_BILLING_ROLES);
      await assertEnabled(owner, input.platform);
      const guidancePreviewEnabled = await isReviewMemoryGuidancePreviewEnabled(owner);
      if (!guidancePreviewEnabled && input.preview !== undefined) {
        logGuidancePreviewDisabled({
          owner,
          platform: input.platform,
          proposalId: input.proposalId,
        });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: REVIEW_MEMORY_GUIDANCE_PREVIEW_DISABLED_MESSAGE,
        });
      }
      if (input.preview === undefined) {
        await assertReviewMemoryRateLimitNotExceeded({
          ctx,
          owner,
          platform: input.platform,
          proposalId: input.proposalId,
          reason: 'approve_rate_limited',
          limitConfig: REVIEW_MEMORY_PREVIEW_RATE_LIMIT,
          message: REVIEW_MEMORY_PREVIEW_RATE_LIMIT_MESSAGE,
        });
      } else {
        await assertReviewMemoryRateLimitNotExceeded({
          ctx,
          owner,
          platform: input.platform,
          proposalId: input.proposalId,
          reason: 'approve_rate_limited',
          limitConfig: REVIEW_MEMORY_APPROVE_RATE_LIMIT,
          message: REVIEW_MEMORY_APPROVE_RATE_LIMIT_MESSAGE,
        });
      }
      try {
        return await approveAndOpenReviewMemoryChangeRequest({
          owner,
          proposalId: input.proposalId,
          guidancePreviewEnabled,
          ...(input.preview === undefined ? {} : { preview: input.preview }),
        });
      } catch (error) {
        if (error instanceof ReviewMemoryChangeRequestError) {
          throw new TRPCError({ code: error.code, message: error.message });
        }
        throw error;
      }
    }),
});
