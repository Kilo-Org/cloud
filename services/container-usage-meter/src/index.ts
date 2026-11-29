export { ContainerUsageMeter } from './meter';

import { CONTAINER_USAGE_RECONCILIATION_CRON, runReconciliation } from './reconciliation';
import {
  isWorkerExportSchedule,
  runWorkerExporter,
} from '../../../scripts/secrets-migration/batch-copy/worker-exporter.mjs';

export default {
  async fetch(): Promise<Response> {
    return Response.json({ ok: true, service: 'container-usage-meter' });
  },

  async scheduled(controller, env): Promise<void> {
    if (isWorkerExportSchedule(controller)) {
      await runWorkerExporter(controller, env, 'container-usage-meter');
      return;
    }
    if (controller.cron !== CONTAINER_USAGE_RECONCILIATION_CRON) {
      console.warn(
        JSON.stringify({
          message: 'Ignoring unknown container usage cron trigger',
          event: 'reconciliation_skipped',
          cron: controller.cron,
        })
      );
      return;
    }
    await runReconciliation(env);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
