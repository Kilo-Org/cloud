import {
  RepairSecurityFindingsArgsSchema,
  runRepairSecurityFindingsBatch,
} from '@/lib/operator/repair-security-findings';
import { createOperatorRouteHandler } from '@/lib/operator/operator-route';

export const maxDuration = 60;
export const preferredRegion = 'fra1';

/**
 * Bounded operator route for closing withdrawn Dependabot findings (HTTP 410) and updating stale
 * repository names / immutable repository IDs for one explicit owner.
 */
export const POST = createOperatorRouteHandler({
  op: 'repair-security-findings',
  allowApply: true,
  argsSchema: RepairSecurityFindingsArgsSchema,
  run: context => runRepairSecurityFindingsBatch(context),
});
