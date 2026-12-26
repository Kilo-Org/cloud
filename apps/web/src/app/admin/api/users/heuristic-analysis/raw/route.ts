import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { microdollar_usage_view } from '@kilocode/db/schema';
import { and, asc, desc, gt, gte, lt, lte, or } from 'drizzle-orm';
import type { HeuristicAnalysisResponse } from '../types';
import { parseUsageFilters, usageFilterConditions } from '../filters';

type RawCursor = {
  createdAt: string;
  id: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](\d{2})(?::?(\d{2}))?)$/i;
const MAX_CURSOR_LENGTH = 256;

function isValidTimestamp(value: string): boolean {
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[7] ? Number(match[7]) : 0;
  const tzMinute = match[8] ? Number(match[8]) : 0;
  if (hour > 23 || minute > 59 || second > 59 || tzHour > 14 || tzMinute > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    !Number.isNaN(Date.parse(value))
  );
}

function encodeCursor(row: { created_at: string; id: string }): string {
  return Buffer.from(
    JSON.stringify({ createdAt: row.created_at, id: row.id } satisfies RawCursor)
  ).toString('base64url');
}

function decodeCursor(value: string): RawCursor | null {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) return null;
  try {
    const parsed: unknown = JSON.parse(decoded.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed);
    if (entries.length !== 2) return null;
    const { createdAt, id } = parsed as Record<string, unknown>;
    if (typeof createdAt !== 'string' || !isValidTimestamp(createdAt)) return null;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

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
  const cursor = cursorParam === null ? null : decodeCursor(cursorParam);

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

  const parsed = parseUsageFilters(searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const { filters } = parsed;
  const view = microdollar_usage_view;
  // One session reads as a conversation, so list its turns in order; otherwise newest first.
  const ascending = filters.sessionId != null;
  const conditions = [usageFilterConditions(userId, filters)];
  if (cursor) {
    const cursorCondition = ascending
      ? and(
          gte(view.created_at, cursor.createdAt),
          or(gt(view.created_at, cursor.createdAt), gt(view.id, cursor.id))
        )
      : and(
          lte(view.created_at, cursor.createdAt),
          or(lt(view.created_at, cursor.createdAt), lt(view.id, cursor.id))
        );
    if (cursorCondition) conditions.push(cursorCondition);
  }
  const whereCondition = conditions.length === 1 ? conditions[0] : and(...conditions);
  const order = ascending ? asc : desc;

  // Keyset pagination over (created_at, id): seeking via the cursor avoids
  // OFFSET scans, and fetch limit + 1 to detect whether another page exists
  // without an unbounded COUNT(*) over the user's full history.
  const rawData = await readDb
    .select()
    .from(microdollar_usage_view)
    .where(whereCondition)
    .orderBy(order(view.created_at), order(view.id))
    .limit(limit + 1);

  const hasMore = rawData.length > limit;
  const pageRows = hasMore ? rawData.slice(0, limit) : rawData;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow ? encodeCursor(lastRow) : null;

  return NextResponse.json({
    data: pageRows.map(o => ({
      ...o,
      // TODO: Pull this from the abuse classification service
      is_ja4_whitelisted: false,
    })),
    pagination: { page, limit, hasMore, nextCursor },
  });
}
