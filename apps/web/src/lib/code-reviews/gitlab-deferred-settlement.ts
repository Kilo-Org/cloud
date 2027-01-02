import 'server-only';

import { TRPCError } from '@trpc/server';
import type {
  AgentConfigOwner,
  AgentConfigRow,
  DeferredWorkGrantSettlement,
  upsertAgentConfigForOwner,
} from '@/lib/agent-config/db/agent-configs';
import {
  settleFailedCodeReviewWrite,
  type SettleFailedCodeReviewWriteInput,
} from '@/lib/code-reviews/settle-failed-selection';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import {
  toGitLabEnrollmentTRPCError,
  type GitLabForgeGrantEnrollmentOptions,
  type SkippedGitLabRepository,
} from '@/lib/integrations/platforms/gitlab/forge-grant';

type UpsertedRow = Awaited<ReturnType<typeof upsertAgentConfigForOwner>>;
type WrittenRow = Omit<UpsertedRow, 'inserted'> & { inserted?: boolean };
type PreviousConfig = SettleFailedCodeReviewWriteInput['previousConfig'];
type SettlementOptions = { removeGitLabProjectIds?: readonly number[] };

type GitLabDeferredSettlementInput = {
  owner: AgentConfigOwner;
  userId: string;
  platform: string;
  previousConfig: PreviousConfig;
  written: WrittenRow;
  enroll: boolean;
  restore?: 'all' | 'is_enabled';
  failureMessage: string;
  enrollment?: {
    // This helper settles in enrollment's fenced transaction and publishes retirements
    // only after commit. Forward only partial enrollment: `throwOnEnrollmentFailure: false`
    // could return without committing settlement, and `signal` could abort after the
    // transaction staged retirements and rolled back.
    options?: Pick<GitLabForgeGrantEnrollmentOptions, 'partialEnrollment'>;
    settlementOptions?: (
      skippedProjects: readonly SkippedGitLabRepository[]
    ) => SettlementOptions | undefined;
  };
};

export async function settleGitLabDeferredWorkGrants(
  input: GitLabDeferredSettlementInput
): Promise<AgentConfigRow | null> {
  const { owner, userId, platform, previousConfig, written } = input;
  // Run settlement inside enrollment's final fenced transaction so the
  // runtime_state swap commits atomically with the forge binding; publish
  // retirements only after commit. On failure before commit, discard
  // pre-enrolled grants and roll this write back under its fence.
  let settlement: DeferredWorkGrantSettlement = { outcome: 'none', retirements: [] };
  const settleAndThrow = async (error: unknown): Promise<never> => {
    await written.discardPreEnrolledWorkGrants();
    await settleFailedCodeReviewWrite({
      owner,
      platform,
      previousConfig: written.predecessor ?? previousConfig,
      writtenConfigRevision: written.config_revision,
      writtenUpdatedAt: written.updated_at,
      inserted: written.inserted ?? false,
      ...(input.restore === undefined ? {} : { restore: input.restore }),
    });
    throw toGitLabEnrollmentTRPCError(error, input.failureMessage);
  };
  if (input.enroll) {
    try {
      await enrollSelectedGitLabProjects(
        owner,
        userId,
        async (tx, skippedProjects = []) => {
          settlement = await written.runDeferredSettlement(
            tx,
            input.enrollment?.settlementOptions?.(skippedProjects)
          );
          return settlement.outcome !== 'superseded';
        },
        {
          id: written.id,
          configRevision: written.config_revision,
          updatedAt: written.updated_at,
        },
        undefined,
        input.enrollment?.options
      );
    } catch (error) {
      await settleAndThrow(error);
    }
  }
  if (settlement.outcome === 'none') {
    try {
      settlement = await written.runDeferredSettlement();
    } catch (error) {
      await settleAndThrow(error);
    }
  }
  if (settlement.outcome === 'superseded') {
    await written.discardPreEnrolledWorkGrants();
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Code review settings were changed by a newer save. Reload and try again.',
    });
  }
  await written.publishStagedRetirements(settlement.retirements);
  return settlement.outcome === 'staged' ? settlement.row : null;
}
