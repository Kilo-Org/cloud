import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { microdollar_usage_view } from '@kilocode/db/schema';
import { asc, desc } from 'drizzle-orm';
import type { HeuristicAnalysisResponse } from '../types';
import { parseUsageFilters, usageFilterConditions } from '../filters';

export async function GET(request: NextRequest): Promise<NextResponse<HeuristicAnalysisResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const { searchParams } = new URL(request.url);
  const userId = searchParams.get('userId');
  const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '100')));

  if (!userId) {
    return NextResponse.json({ error: 'userId is required' }, { status: 400 });
  }

  const parsed = parseUsageFilters(searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const { filters } = parsed;
  const whereCondition = usageFilterConditions(userId, filters);
  // One session reads as a conversation, so list its turns in order; otherwise newest first.
  const order = filters.sessionId
    ? asc(microdollar_usage_view.created_at)
    : desc(microdollar_usage_view.created_at);

  // Fetch limit + 1 to detect whether another page exists, avoiding an
  // unbounded COUNT(*) over the user's full history.
  const rawData = await db
    .select()
    .from(microdollar_usage_view)
    .where(whereCondition)
    .orderBy(order, asc(microdollar_usage_view.id))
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
