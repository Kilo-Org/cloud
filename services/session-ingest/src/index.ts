export { SessionIngestDO } from './dos/SessionIngestDO';
export { SessionAccessCacheDO } from './dos/SessionAccessCacheDO';
export { UserConnectionDO } from './dos/UserConnectionDO';
export { TenantConnectionDO } from './dos/TenantConnectionDO';
export { ConnectionTicketDO } from './dos/connection-ticket-do';
export { SessionIngestRPC } from './session-ingest-rpc';
export { app } from './app';

import { app } from './app';
import { queue } from './queue-consumer';
import type { Env } from './env';
import { drainSessionErases } from './services/session-erasure';

export default {
  fetch: app.fetch,
  queue,
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await drainSessionErases(env, Date.now() + 20_000);
  },
};
