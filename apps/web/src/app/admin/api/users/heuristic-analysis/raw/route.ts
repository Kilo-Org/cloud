import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { microdollar_usage_view } from '@kilocode/db/schema';
import { eq, desc, and, gte, isNull, sql } from 'drizzle-orm';
import type { HeuristicAnalysisResponse } from '../types';
import { parseTimeWindow, timeWindowToInterval } from '../timeWindow';
import { parseUsageScope } from '../usageScope';

export async function GET(request: NextRequest): Promise<NextResponse<HeuristicAnalysisResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const { searchParams } = new URL(request.url);
  const userId = searchParams.get('userId');
  const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '100')));
  const timeWindow = parseTimeWindow(searchParams.get('since'));
  const interval = timeWindowToInterval(timeWindow);

  if (!userId) {
    return NextResponse.json({ error: 'userId is required' }, { status: 400 });
  }

  const scope = parseUsageScope(searchParams.get('scope'));
  if (!scope) {
    return NextResponse.json({ error: 'Invalid usage scope' }, { status: 400 });
  }

  const conditions = [eq(microdollar_usage_view.kilo_user_id, userId)];
  if (scope.kind === 'personal') conditions.push(isNull(microdollar_usage_view.organization_id));
  if (scope.kind === 'organization') {
    conditions.push(eq(microdollar_usage_view.organization_id, scope.organizationId));
  }
  if (interval) {
    conditions.push(
      gte(microdollar_usage_view.created_at, sql`NOW() - ${sql.raw(`INTERVAL '${interval}'`)}`)
    );
  }
  const whereCondition = conditions.length === 1 ? conditions[0] : and(...conditions);

  // Fetch limit + 1 to detect whether another page exists, avoiding an
  // unbounded COUNT(*) over the user's full history.
  const rawData = await db
    .select()
    .from(microdollar_usage_view)
    .where(whereCondition)
    .orderBy(desc(microdollar_usage_view.created_at))
    .limit(limit + 1)
    .offset((page - 1) * limit);

  const hasMore = rawData.length > limit;
  const pageRows = hasMore ? rawData.slice(0, limit) : rawData;

  return NextResponse.json({
    data: pageRows.map(o => ({
      ...o,
      // TODO: Pull this from the abuse classification service
      is_ja4_whitelisted: false,
    })),
    pagination: { page, limit, hasMore },
  });
}
