import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { microdollar_usage_view } from '@kilocode/db/schema';
import { eq, desc, and, gte, sql, getViewSelectedFields } from 'drizzle-orm';
import type { HeuristicAnalysisResponse } from '../types';
import { parseTimeWindow, timeWindowToInterval } from '../timeWindow';

// A later migration drops these view columns, so this route must not select them.
const {
  http_x_vercel_ip_latitude: _latitude,
  http_x_vercel_ip_longitude: _longitude,
  cache_discount: _cacheDiscount,
  has_middle_out_transform: _hasMiddleOutTransform,
  abuse_classification: _abuseClassification,
  upstream_id: _upstreamId,
  moderation_latency: _moderationLatency,
  ...selectedUsageColumns
} = getViewSelectedFields(microdollar_usage_view);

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

  const conditions = [eq(microdollar_usage_view.kilo_user_id, userId)];
  if (interval) {
    conditions.push(
      gte(microdollar_usage_view.created_at, sql`NOW() - ${sql.raw(`INTERVAL '${interval}'`)}`)
    );
  }
  const whereCondition = conditions.length === 1 ? conditions[0] : and(...conditions);

  // Fetch limit + 1 to detect whether another page exists, avoiding an
  // unbounded COUNT(*) over the user's full history.
  const rawData = await db
    .select(selectedUsageColumns)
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
