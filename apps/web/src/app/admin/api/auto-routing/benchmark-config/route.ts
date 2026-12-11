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
import {
  addAdminAuditMetadata,
  auditedAdminRoute,
  setAdminAuditActor,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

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

export const PUT = auditedAdminRoute(
  { kind: 'declarative', action: 'auto_routing.benchmark_config.update' },
  async (request: NextRequest) => {
    const { authFailedResponse, user } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;
    setAdminAuditActor(user);

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = BenchmarkConfigSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid benchmark config' }, { status: 400 });
    }
    addAdminAuditMetadata({ router: parsed.data.router });

    const result = await updateBenchmarkConfig(parsed.data, user.google_user_email);
    return NextResponse.json(result.body, workerAdminResponseInit(result));
  }
);
