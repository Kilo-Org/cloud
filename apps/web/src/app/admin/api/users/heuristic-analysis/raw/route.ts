import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { microdollar_usage_view } from '@kilocode/db/schema';
import { eq, desc, and, gte, lte, lt, or, sql } from 'drizzle-orm';
import type { HeuristicAnalysisResponse } from '../types';
import { parseTimeWindow, timeWindowToInterval } from '../timeWindow';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '@/lib/timestamp-cursor';

const MAX_CURSOR_LENGTH = 256;

function parsePage(value: string | null): number | null {
  if (value === null) return 1;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const page = Number(value);
  return Number.isSafeInteger(page) ? page : null;
}

export async function GET(request: NextRequest): Promise<NextResponse<HeuristicAnalysisResponse>> {
  const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
  if (authFailedResponse) return authFailedResponse;

  const { searchParams } = new URL(request.url);
  const userId = searchParams.get('userId');
  const page = parsePage(searchParams.get('page'));
  const parsedLimit = Number.parseInt(searchParams.get('limit') || '100', 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 100;
  const cursorParam = searchParams.get('cursor');
  const cursor =
    cursorParam === null
      ? null
      : decodeTimestampIdCursor(cursorParam, { maxLength: MAX_CURSOR_LENGTH });
  const timeWindow = parseTimeWindow(searchParams.get('since'));
  const interval = timeWindowToInterval(timeWindow);

  if (!userId) {
    return NextResponse.json({ error: 'userId is required' }, { status: 400 });
  }
  if (page === null) {
    return NextResponse.json({ error: 'page must be a positive integer' }, { status: 400 });
  }
  if (cursorParam !== null && cursor === null) {
    return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 });
  }
  if (page > 1 && cursor === null) {
    return NextResponse.json(
      { error: 'A cursor is required for pages after the first' },
      { status: 400 }
    );
  }

  const conditions = [eq(microdollar_usage_view.kilo_user_id, userId)];
  if (interval) {
    conditions.push(
      gte(microdollar_usage_view.created_at, sql`NOW() - ${sql.raw(`INTERVAL '${interval}'`)}`)
    );
  }
  if (cursor) {
    const cursorCondition = and(
      lte(microdollar_usage_view.created_at, cursor.createdAt),
      or(
        lt(microdollar_usage_view.created_at, cursor.createdAt),
        lt(microdollar_usage_view.id, cursor.id)
      )
    );
    if (cursorCondition) conditions.push(cursorCondition);
  }
  const whereCondition = conditions.length === 1 ? conditions[0] : and(...conditions);

  // Keyset pagination over (created_at, id): seeking via the cursor avoids
  // OFFSET scans, and fetch limit + 1 to detect whether another page exists
  // without an unbounded COUNT(*) over the user's full history.
  const rawData = await readDb
    .select()
    .from(microdollar_usage_view)
    .where(whereCondition)
    .orderBy(desc(microdollar_usage_view.created_at), desc(microdollar_usage_view.id))
    .limit(limit + 1);

  const hasMore = rawData.length > limit;
  const pageRows = hasMore ? rawData.slice(0, limit) : rawData;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeTimestampIdCursor({ createdAt: lastRow.created_at, id: lastRow.id })
      : null;

  return NextResponse.json({
    data: pageRows.map(o => ({
      ...o,
      // TODO: Pull this from the abuse classification service
      is_ja4_whitelisted: false,
    })),
    pagination: { page, limit, hasMore, nextCursor },
  });
}
