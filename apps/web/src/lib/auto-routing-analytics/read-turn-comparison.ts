import 'server-only';

import {
  canonicalOrganizationIdSchema,
  ORGANIZATION_BILLING_ROLES,
} from '@kilocode/app-shared/organizations';
import { TASK_TYPE_LABELS } from '@kilocode/usage-contracts';
import { z } from 'zod';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { bindManualLabelsToBillingUser } from './bind-manual-labels';
import { buildTurnComparison, type TurnComparisonDisplay } from './turn-comparison';
import {
  canonicalOrganizationId,
  readTurnRows,
  turnReadWindow,
  TURN_COMPARISON_MAX_PERIOD_MS,
  TURN_USAGE_LOOKBACK_MS,
  type TurnRowsInput,
} from './turn-row-source';

export const TurnComparisonInputSchema = z.strictObject({
  organizationId: canonicalOrganizationIdSchema,
  period: z
    .strictObject({ start: z.iso.datetime(), end: z.iso.datetime() })
    .refine(({ start, end }) => Date.parse(start) < Date.parse(end), {
      message: 'period start must be before its end',
    })
    .refine(
      ({ start, end }) => Date.parse(end) - Date.parse(start) <= TURN_COMPARISON_MAX_PERIOD_MS,
      {
        message: 'period must not be longer than 7 days',
      }
    ),
});

export const TurnComparisonOutputSchema = z.strictObject({
  groups: z.array(
    z.strictObject({
      selection: z.enum(['autoEfficient', 'autoFrontier', 'manual', 'unknown']),
      taskType: z.enum([...TASK_TYPE_LABELS, 'mixed', 'partial', 'unknown']),
      closedTurns: z.number(),
      completedTurns: z.number(),
      answerRequests: z.number(),
      costMicrodollars: z.number(),
      costPerClosedTurnMicrodollars: z.number(),
      errorRequests: z.number(),
      errorCostMicrodollars: z.number(),
    })
  ),
});

/** Reads a comparison after the caller establishes transport admission and rollout policy. */
export async function readTurnComparison(
  ctx: TRPCContext,
  input: Pick<TurnRowsInput, 'organizationId' | 'period'>
): Promise<TurnComparisonDisplay> {
  const organizationId = canonicalOrganizationId(input.organizationId);
  turnReadWindow(input.period);
  await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
  const rows = bindManualLabelsToBillingUser(
    await readTurnRows(
      { organizationId, period: input.period },
      'autoRoutingAnalytics.getTurnComparison'
    )
  );
  const { display } = buildTurnComparison({
    organizationId,
    period: input.period,
    usageLookbackMs: TURN_USAGE_LOOKBACK_MS,
    closedTurns: rows.closedTurns,
    usage: rows.usage,
    labelAttempts: rows.labelAttempts,
    requestLabels: rows.requestLabels,
  });
  return {
    groups: display.groups.map(group => ({
      selection: group.selection,
      taskType: group.taskType,
      closedTurns: group.closedTurns,
      completedTurns: group.completedTurns,
      answerRequests: group.answerRequests,
      costMicrodollars: group.costMicrodollars,
      costPerClosedTurnMicrodollars: group.costPerClosedTurnMicrodollars,
      errorRequests: group.errorRequests,
      errorCostMicrodollars: group.errorCostMicrodollars,
    })),
  };
}
