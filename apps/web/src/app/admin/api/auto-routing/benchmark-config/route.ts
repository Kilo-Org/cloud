import {
  AutoRouterSchema,
  BenchmarkConfigSchema,
  DEFAULT_AUTO_ROUTER,
} from '@kilocode/auto-routing-contracts';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  getBenchmarkConfig,
  updateBenchmarkConfig,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { workerAdminResponseInit } from '@kilocode/web-shared/lib/ai-gateway/worker-admin-fetch';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createAutoRoutingAdminMutationRoute } from '../mutation-route';

export async function GET(request?: NextRequest) {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const router = AutoRouterSchema.safeParse(
    request?.nextUrl.searchParams.get('router') ?? DEFAULT_AUTO_ROUTER
  );
  if (!router.success) return NextResponse.json({ error: 'Invalid router' }, { status: 400 });
  const result = await getBenchmarkConfig(router.data);
  return NextResponse.json(result.body, workerAdminResponseInit(result));
}

export const PUT = createAutoRoutingAdminMutationRoute({
  action: 'auto_routing.benchmark_config.update',
  schema: BenchmarkConfigSchema,
  invalidBodyError: 'Invalid benchmark config',
  async run(parsed, { user }) {
    addAdminAuditMetadata({ router: parsed.router });

    return updateBenchmarkConfig(parsed, user.google_user_email);
  },
});
