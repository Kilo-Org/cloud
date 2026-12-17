import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { timedUsageQuery } from '@/lib/usage-query';
import { microdollar_usage_view } from '@kilocode/db/schema';
import { count, desc, max, min, sql, sum } from 'drizzle-orm';
import type { HeuristicAnalysisResponse, SessionSummary } from '../types';
import { parseUsageFilters, usageFilterConditions } from '../filters';

// A long window can hold many sessions; the most recent ones are what a dispute needs.
const MAX_SESSIONS = 200;

function toIso(timestamp: string | null): string {
  return timestamp ? new Date(timestamp).toISOString() : '';
}

/**
 * Totals per session for one user, over the same filters as the raw view. The usage rollups
 * carry no session id, so this reads the usage view; like the raw view, it is scoped by user
 * and time window, which the (kilo_user_id, created_at) index serves.
 */
export async function GET(request: NextRequest): Promise<NextResponse<HeuristicAnalysisResponse>> {
  try {
    const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;

    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('userId');
    if (!userId) {
      return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    }

    const parsed = parseUsageFilters(searchParams);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const view = microdollar_usage_view;
    const lastAt = max(view.created_at);
    const rows = await timedUsageQuery(
      {
        db: readDb,
        route: 'admin/users/heuristic-analysis/sessions',
        queryLabel: 'admin_user_usage_sessions',
        scope: 'admin',
        period: null,
      },
      tx =>
        tx
          .select({
            sessionId: view.session_id,
            firstAt: min(view.created_at),
            lastAt,
            count: count(),
            cost: sum(view.cost).mapWith(Number),
            inputTokens: sum(view.input_tokens).mapWith(Number),
            outputTokens: sum(view.output_tokens).mapWith(Number),
            cacheHitTokens: sum(view.cache_hit_tokens).mapWith(Number),
            cacheWriteTokens: sum(view.cache_write_tokens).mapWith(Number),
            models: sql<
              string[] | null
            >`array_agg(DISTINCT ${view.model} ORDER BY ${view.model}) FILTER (WHERE ${view.model} IS NOT NULL)`,
            userAgents: sql<
              string[] | null
            >`array_agg(DISTINCT ${view.http_user_agent} ORDER BY ${view.http_user_agent}) FILTER (WHERE ${view.http_user_agent} IS NOT NULL)`,
          })
          .from(view)
          .where(usageFilterConditions(userId, parsed.filters))
          .groupBy(view.session_id)
          .orderBy(desc(lastAt))
          .limit(MAX_SESSIONS + 1)
    );

    const truncated = rows.length > MAX_SESSIONS;
    const data: SessionSummary[] = (truncated ? rows.slice(0, MAX_SESSIONS) : rows).map(row => ({
      sessionId: row.sessionId,
      firstAt: toIso(row.firstAt),
      lastAt: toIso(row.lastAt),
      count: row.count,
      costDollars: (row.cost ?? 0) / 1_000_000,
      inputTokens: row.inputTokens ?? 0,
      outputTokens: row.outputTokens ?? 0,
      cacheHitTokens: row.cacheHitTokens ?? 0,
      cacheWriteTokens: row.cacheWriteTokens ?? 0,
      models: row.models ?? [],
      userAgents: row.userAgents ?? [],
    }));
    return NextResponse.json({ data, truncated });
  } catch (error) {
    console.error('Error in session usage analysis:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
