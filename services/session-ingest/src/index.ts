export { SessionIngestDO } from './dos/SessionIngestDO';
export { SessionAccessCacheDO } from './dos/SessionAccessCacheDO';
export { UserConnectionDO } from './dos/UserConnectionDO';
export { ConnectionTicketDO } from './dos/connection-ticket-do';
export { SessionIngestRPC } from './session-ingest-rpc';
export { app } from './app';

import { app } from './app';
import { queue } from './queue-consumer';
import type { Env } from './env';
import {
  isWorkerExportSchedule,
  runWorkerExporter,
} from '../../../scripts/secrets-migration/batch-copy/worker-exporter.mjs';

export default {
  fetch: app.fetch,
  queue,
  async scheduled(controller: ScheduledController, env: Env) {
    if (isWorkerExportSchedule(controller)) {
      await runWorkerExporter(controller, env, 'session-ingest');
    }
  },
};
