export { SessionIngestDO } from './dos/SessionIngestDO';
export { SessionAccessCacheDO } from './dos/SessionAccessCacheDO';
export { UserConnectionDO } from './dos/UserConnectionDO';
export { TenantConnectionDO } from './dos/TenantConnectionDO';
export { ConnectionTicketDO } from './dos/connection-ticket-do';
export { SessionIngestRPC } from './session-ingest-rpc';
export { UserDataExportRPC } from './user-data-export-rpc';
export { app } from './app';

import { app } from './app';
import { queue } from './queue-consumer';
import type { Env } from './env';
import {
  drainSessionErases,
  logSessionErasePending,
  sessionEraseFailureReason,
} from './services/session-erasure';
import { replayHostedDeletes } from './services/hosted-delete-ledger';

export default {
  fetch: app.fetch,
  queue,
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      await drainSessionErases(env, 'scheduled_sweep', Date.now() + 20_000);
    } catch (error) {
      // A scheduled handler must never pass an erase failure to the runtime; the next sweep
      // retries the worklist.
      logSessionErasePending('scheduled_sweep', sessionEraseFailureReason(error));
    }
    await replayHostedDeletes(env, Date.now() + 20_000);
  },
};
