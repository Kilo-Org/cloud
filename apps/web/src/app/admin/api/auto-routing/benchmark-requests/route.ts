import { PaidBenchmarkAdminListQuerySchema } from '@kilocode/auto-routing-contracts';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { listPaidBenchmarkAdminRequests } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { workerAdminResponseInit } from '@kilocode/web-shared/lib/ai-gateway/worker-admin-fetch';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { withAdminLabels } from './labels';

export async function GET(request: NextRequest) {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const searchParams = request.nextUrl.searchParams;
  const query = PaidBenchmarkAdminListQuerySchema.safeParse({
    router: searchParams.get('router') ?? undefined,
    status: searchParams.get('status') ?? undefined,
    cursor: searchParams.get('cursor') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
  });
  if (!query.success) {
    const field = query.error.issues[0]?.path[0];
    const error =
      field === 'status'
        ? 'Unknown paid request status'
        : field === 'router'
          ? 'Invalid router'
          : field === 'limit'
            ? 'Invalid limit'
            : 'Invalid paid request query';
    return NextResponse.json({ error }, { status: 400 });
  }
  const result = await listPaidBenchmarkAdminRequests({
    router: query.data.router,
    statuses: query.data.status,
    cursor: query.data.cursor,
    limit: query.data.limit,
  });
  if (result.status !== 200 || !('requests' in result.body)) {
    return NextResponse.json(result.body, workerAdminResponseInit(result));
  }
  const requests = await withAdminLabels(result.body.requests);
  return NextResponse.json({ requests, nextCursor: result.body.nextCursor });
}
