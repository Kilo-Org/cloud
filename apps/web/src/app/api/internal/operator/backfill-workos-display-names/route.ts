import {
  BackfillWorkosDisplayNamesArgsSchema,
  runWorkosDisplayNameBackfillBatch,
} from '@/lib/operator/backfill-workos-display-names';
import { createOperatorRouteHandler } from '@/lib/operator/operator-route';

export const maxDuration = 60;
export const preferredRegion = 'fra1';

/**
 * Paginated operator backfill upgrading `kilocode_users.google_user_name` from WorkOS Directory Sync
 * for active members of one organization whose stored name is empty, contains `@`, or is an email
 * local-part fallback. Never overwrites existing real display names.
 */
export const POST = createOperatorRouteHandler({
  op: 'backfill-workos-display-names',
  allowApply: true,
  argsSchema: BackfillWorkosDisplayNamesArgsSchema,
  run: context => runWorkosDisplayNameBackfillBatch(context),
});
