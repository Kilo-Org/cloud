import {
  AutoRouterSchema,
  DEFAULT_AUTO_ROUTER,
  RequeueBenchmarkRegistryRequestSchema,
} from '@kilocode/auto-routing-contracts';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  getBenchmarkRegistry,
  requeueBenchmarkRegistry,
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
  const result = await getBenchmarkRegistry(router.data);
  return NextResponse.json(result.body, workerAdminResponseInit(result));
}

/** Requeue failed registry rows of the selected queue(s). */
export const POST = createAutoRoutingAdminMutationRoute({
  action: 'auto_routing.benchmark_registry.requeue',
  schema: RequeueBenchmarkRegistryRequestSchema,
  invalidBodyError: 'Invalid requeue request',
  async run(parsed) {
    const { scope, router, ignoreBackoff } = parsed;
    addAdminAuditMetadata({ scope, router, ignoreBackoff });

    return requeueBenchmarkRegistry(scope, router, { ignoreBackoff });
  },
});
