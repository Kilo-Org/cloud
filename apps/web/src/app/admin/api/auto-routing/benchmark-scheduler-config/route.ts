import { BenchmarkSchedulerOverridesSchema } from '@kilocode/auto-routing-contracts';
import { NextResponse } from 'next/server';
import {
  getBenchmarkSchedulerConfig,
  updateBenchmarkSchedulerConfig,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { workerAdminResponseInit } from '@kilocode/web-shared/lib/ai-gateway/worker-admin-fetch';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createAutoRoutingAdminMutationRoute } from '../mutation-route';

export async function GET() {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const result = await getBenchmarkSchedulerConfig();
  return NextResponse.json(result.body, workerAdminResponseInit(result));
}

export const PUT = createAutoRoutingAdminMutationRoute({
  action: 'auto_routing.benchmark_scheduler_config.update',
  schema: BenchmarkSchedulerOverridesSchema,
  invalidBodyError: 'Invalid scheduler config',
  async run(parsed, { user }) {
    // The overrides are a closed set of numeric limits, so the row keeps them.
    addAdminAuditMetadata({ overrides: parsed });

    return updateBenchmarkSchedulerConfig(parsed, user.google_user_email);
  },
});
