import { runStoreExporter } from './worker-exporter.mjs';

// Temporary Store exporter Worker. Export mode deploys it with a rendered config that binds every
// exportable Secrets Store entry; clean mode deletes it. No route, no fetch handler.
export default {
  async scheduled(controller, env) {
    await runStoreExporter(controller, env);
  },
};
