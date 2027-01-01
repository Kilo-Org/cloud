import { ReadmitBenchmarkProfileRequestSchema } from '@kilocode/auto-routing-contracts';
import { readmitBenchmarkProfile } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { createAutoRoutingAdminMutationRoute } from '../../mutation-route';

/** Re-admit one failed registry pair, clearing its failure history. */
export const POST = createAutoRoutingAdminMutationRoute({
  action: 'auto_routing.benchmark_registry.readmit',
  schema: ReadmitBenchmarkProfileRequestSchema,
  invalidBodyError: 'Invalid re-admit request',
  async run(parsed) {
    const { entry, router } = parsed;
    addAdminAuditMetadata({ model: entry.model, variant: entry.variant, router });

    return readmitBenchmarkProfile(entry, router);
  },
});
