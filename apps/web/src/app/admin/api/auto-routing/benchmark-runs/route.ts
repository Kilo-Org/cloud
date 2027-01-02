import {
  AutoRouterSchema,
  DEFAULT_AUTO_ROUTER,
  BenchmarkKindSchema,
  BenchmarkRunPurposeSchema,
  StartBenchmarkRunRequestSchema,
  resolveBenchmarkRunRouter,
} from '@kilocode/auto-routing-contracts';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  listBenchmarkRuns,
  startBenchmarkRun,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { workerAdminResponseInit } from '@kilocode/web-shared/lib/ai-gateway/worker-admin-fetch';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createAutoRoutingAdminMutationRoute } from '../mutation-route';

export async function GET(request: NextRequest) {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  // Classifier, platform-queue and user-queue runs share one table and the user
  // queue is by far the busiest, so the list filters server-side.
  const router = AutoRouterSchema.safeParse(
    request.nextUrl.searchParams.get('router') ?? DEFAULT_AUTO_ROUTER
  );
  if (!router.success) return NextResponse.json({ error: 'Invalid router' }, { status: 400 });
  const kind = BenchmarkKindSchema.safeParse(request.nextUrl.searchParams.get('kind'));
  const purpose = BenchmarkRunPurposeSchema.safeParse(request.nextUrl.searchParams.get('purpose'));
  const result = await listBenchmarkRuns({
    router: router.data,
    kind: kind.success ? kind.data : undefined,
    purpose: purpose.success ? purpose.data : undefined,
  });
  return NextResponse.json(result.body, workerAdminResponseInit(result));
}

export const POST = createAutoRoutingAdminMutationRoute({
  action: 'auto_routing.benchmark_run.start',
  schema: StartBenchmarkRunRequestSchema,
  invalidBodyError: 'Invalid start benchmark run request',
  async run(parsed) {
    const { kind, force, queue, router } = parsed;
    const effectiveRouter = resolveBenchmarkRunRouter(kind, router);
    addAdminAuditMetadata({ kind, force, queue, router: effectiveRouter });

    return startBenchmarkRun(kind, force, queue, effectiveRouter);
  },
});
