import {
  BackfillOrgBotKeysArgsSchema,
  runBackfillOrgBotKeysBatch,
} from '@/lib/operator/backfill-org-bot-keys';
import { createOperatorRouteHandler } from '@/lib/operator/operator-route';

export const maxDuration = 60;
export const preferredRegion = 'fra1';

/**
 * Paginated operator backfill migrating legacy unbound `uts.org_bot_keys` (`bot_user_id IS NULL`)
 * to a per-org "Default Service Account" (`bot-sa-<uuid>`). Never overwrites keys already bound.
 */
export const POST = createOperatorRouteHandler({
  op: 'backfill-org-bot-keys',
  allowApply: true,
  argsSchema: BackfillOrgBotKeysArgsSchema,
  run: context => runBackfillOrgBotKeysBatch(context),
});
