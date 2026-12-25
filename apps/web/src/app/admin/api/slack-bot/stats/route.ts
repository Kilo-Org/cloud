import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { slack_bot_requests, organizations } from '@kilocode/db/schema';
import { sql, desc, eq, and, gte, isNotNull } from 'drizzle-orm';
import { canCurrentUserViewSessions } from '@/lib/admin/admin-permissions';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import {
  adminActionContextFromHeaders,
  auditedAdminRoute,
  recordCoalescedAdminAction,
  setAdminAuditActor,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminSlackBotStatsViewAuditRedisKey } from '@kilocode/web-shared/lib/redis-keys';

type OverviewStats = {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  successRate: number;
  avgResponseTimeMs: number;
  uniqueTeams: number;
  uniqueUsers: number;
  cloudAgentSessions: number;
  requestsLast24h: number;
  requestsLast7d: number;
  weeklyActiveUsers: number;
};

type DailyStats = {
  date: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  avgResponseTimeMs: number;
};

type UsageByOrg = {
  organizationId: string;
  organizationName: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  uniqueUsers: number;
  lastRequestAt: string;
};

type UsageByUser = {
  slackUserId: string;
  slackTeamId: string;
  slackTeamName: string | null;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  lastRequestAt: string;
};

type RequestLog = {
  id: string;
  createdAt: string;
  slackTeamId: string;
  slackTeamName: string | null;
  slackChannelId: string;
  slackUserId: string;
  eventType: string;
  userMessageTruncated: string | null;
  status: string;
  errorMessage: string | null;
  responseTimeMs: number | null;
  modelUsed: string | null;
  toolCallsMade: string[] | null;
  cloudAgentSessionId: string | null;
  organizationName: string | null;
};

type ErrorSummary = {
  errorMessage: string;
  count: number;
  lastOccurrence: string;
};

type SlackBotStatsResponse = {
  overview: OverviewStats;
  dailyStats: DailyStats[];
  usageByOrg: UsageByOrg[];
  usageByUser: UsageByUser[];
  recentRequests: RequestLog[];
  errorSummary: ErrorSummary[];
};

function clampQueryInt(value: string | null, fallback: number, min: number, max: number): number {
  const parsed = value === null ? Number.NaN : Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const SLACK_BOT_STATS_VIEW_AUDIT_WINDOW_MS = 5 * 60_000;

// The page polls this endpoint every 60 seconds; coalescing repeated views of
// the same window keeps one open tab from writing an audit row and feed post
// on every poll.
export const GET = auditedAdminRoute(
  { kind: 'handler', actions: ['slack_bot.stats.view'] },
  async (
    request: NextRequest
  ): Promise<NextResponse<{ error: string } | SlackBotStatsResponse>> => {
    if (!isAppOriginRequest(request.headers)) {
      return NextResponse.json({ error: 'Cross-origin request refused' }, { status: 403 });
    }
    const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) {
      return authFailedResponse;
    }
    if (!(await canCurrentUserViewSessions(user.id))) {
      return NextResponse.json({ error: 'Session viewing access required' }, { status: 403 });
    }
    setAdminAuditActor(user);

    const searchParams = request.nextUrl.searchParams;
    const days = clampQueryInt(searchParams.get('days'), 30, 1, 365);
    const limit = clampQueryInt(searchParams.get('limit'), 100, 1, 500);

    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    const startDateIso = startDate.toISOString();

    const bigIntToNumber = (value: unknown): number => {
      if (value === null || value === undefined) return 0;
      if (typeof value === 'bigint') return Number(value);
      if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
      return Number(value) || 0;
    };

    const [
      overviewResult,
      rollingResult,
      dailyStatsResult,
      usageByOrgResult,
      usageByUserResult,
      recentRequestsResult,
      errorSummaryResult,
    ] = await Promise.all([
      readDb
        .select({
          total_requests: sql<number>`COUNT(*)`,
          successful_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'success' THEN 1 END)`,
          failed_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'error' THEN 1 END)`,
          avg_response_time_ms: sql<number>`AVG(${slack_bot_requests.response_time_ms})`,
          unique_teams: sql<number>`COUNT(DISTINCT ${slack_bot_requests.slack_team_id})`,
          unique_users: sql<number>`COUNT(DISTINCT ${slack_bot_requests.slack_user_id})`,
          cloud_agent_sessions: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.cloud_agent_session_id} IS NOT NULL THEN 1 END)`,
        })
        .from(slack_bot_requests)
        .where(gte(slack_bot_requests.created_at, startDateIso)),

      readDb
        .select({
          requests_last_24h: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.created_at} >= NOW() - INTERVAL '24 hours' THEN 1 END)`,
          requests_last_7d: sql<number>`COUNT(*)`,
          weekly_active_users: sql<number>`COUNT(DISTINCT ${slack_bot_requests.slack_user_id})`,
        })
        .from(slack_bot_requests)
        .where(sql`${slack_bot_requests.created_at} >= NOW() - INTERVAL '7 days'`),

      readDb
        .select({
          date: sql<string>`DATE(${slack_bot_requests.created_at})`,
          total_requests: sql<number>`COUNT(*)`,
          successful_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'success' THEN 1 END)`,
          failed_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'error' THEN 1 END)`,
          avg_response_time_ms: sql<number>`AVG(${slack_bot_requests.response_time_ms})`,
        })
        .from(slack_bot_requests)
        .where(gte(slack_bot_requests.created_at, startDateIso))
        .groupBy(sql`DATE(${slack_bot_requests.created_at})`)
        .orderBy(sql`DATE(${slack_bot_requests.created_at})`),

      readDb
        .select({
          organization_id: slack_bot_requests.owned_by_organization_id,
          organization_name: organizations.name,
          total_requests: sql<number>`COUNT(*)`,
          successful_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'success' THEN 1 END)`,
          failed_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'error' THEN 1 END)`,
          unique_users: sql<number>`COUNT(DISTINCT ${slack_bot_requests.slack_user_id})`,
          last_request_at: sql<string>`MAX(${slack_bot_requests.created_at})`,
        })
        .from(slack_bot_requests)
        .leftJoin(organizations, eq(slack_bot_requests.owned_by_organization_id, organizations.id))
        .where(
          and(
            isNotNull(slack_bot_requests.owned_by_organization_id),
            gte(slack_bot_requests.created_at, startDateIso)
          )
        )
        .groupBy(slack_bot_requests.owned_by_organization_id, organizations.name)
        .orderBy(desc(sql`COUNT(*)`))
        .limit(50),

      readDb
        .select({
          slack_user_id: slack_bot_requests.slack_user_id,
          slack_team_id: slack_bot_requests.slack_team_id,
          slack_team_name: slack_bot_requests.slack_team_name,
          total_requests: sql<number>`COUNT(*)`,
          successful_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'success' THEN 1 END)`,
          failed_requests: sql<number>`COUNT(CASE WHEN ${slack_bot_requests.status} = 'error' THEN 1 END)`,
          last_request_at: sql<string>`MAX(${slack_bot_requests.created_at})`,
        })
        .from(slack_bot_requests)
        .where(gte(slack_bot_requests.created_at, startDateIso))
        .groupBy(
          slack_bot_requests.slack_user_id,
          slack_bot_requests.slack_team_id,
          slack_bot_requests.slack_team_name
        )
        .orderBy(desc(sql`COUNT(*)`))
        .limit(50),

      readDb
        .select({
          id: slack_bot_requests.id,
          created_at: slack_bot_requests.created_at,
          slack_team_id: slack_bot_requests.slack_team_id,
          slack_team_name: slack_bot_requests.slack_team_name,
          slack_channel_id: slack_bot_requests.slack_channel_id,
          slack_user_id: slack_bot_requests.slack_user_id,
          event_type: slack_bot_requests.event_type,
          user_message_truncated: slack_bot_requests.user_message_truncated,
          status: slack_bot_requests.status,
          error_message: slack_bot_requests.error_message,
          response_time_ms: slack_bot_requests.response_time_ms,
          model_used: slack_bot_requests.model_used,
          tool_calls_made: slack_bot_requests.tool_calls_made,
          cloud_agent_session_id: slack_bot_requests.cloud_agent_session_id,
          organization_name: organizations.name,
        })
        .from(slack_bot_requests)
        .leftJoin(organizations, eq(slack_bot_requests.owned_by_organization_id, organizations.id))
        .orderBy(desc(slack_bot_requests.created_at))
        .limit(limit),

      readDb
        .select({
          error_message: slack_bot_requests.error_message,
          count: sql<number>`COUNT(*)`,
          last_occurrence: sql<string>`MAX(${slack_bot_requests.created_at})`,
        })
        .from(slack_bot_requests)
        .where(
          and(
            eq(slack_bot_requests.status, 'error'),
            isNotNull(slack_bot_requests.error_message),
            gte(slack_bot_requests.created_at, startDateIso)
          )
        )
        .groupBy(slack_bot_requests.error_message)
        .orderBy(desc(sql`COUNT(*)`))
        .limit(20),
    ]);

    const overviewStats = overviewResult[0];
    const rollingStats = rollingResult[0];

    const totalRequests = bigIntToNumber(overviewStats.total_requests);
    const successfulRequests = bigIntToNumber(overviewStats.successful_requests);

    const overview: OverviewStats = {
      totalRequests,
      successfulRequests,
      failedRequests: bigIntToNumber(overviewStats.failed_requests),
      successRate:
        totalRequests > 0 ? Math.round((successfulRequests / totalRequests) * 10000) / 100 : 0,
      avgResponseTimeMs: Math.round(bigIntToNumber(overviewStats.avg_response_time_ms)),
      uniqueTeams: bigIntToNumber(overviewStats.unique_teams),
      uniqueUsers: bigIntToNumber(overviewStats.unique_users),
      cloudAgentSessions: bigIntToNumber(overviewStats.cloud_agent_sessions),
      requestsLast24h: bigIntToNumber(rollingStats?.requests_last_24h),
      requestsLast7d: bigIntToNumber(rollingStats?.requests_last_7d),
      weeklyActiveUsers: bigIntToNumber(rollingStats?.weekly_active_users),
    };

    const dailyStats: DailyStats[] = dailyStatsResult.map(row => ({
      date: String(row.date),
      totalRequests: bigIntToNumber(row.total_requests),
      successfulRequests: bigIntToNumber(row.successful_requests),
      failedRequests: bigIntToNumber(row.failed_requests),
      avgResponseTimeMs: Math.round(bigIntToNumber(row.avg_response_time_ms)),
    }));

    const usageByOrg: UsageByOrg[] = usageByOrgResult.map(row => ({
      organizationId: row.organization_id || '',
      organizationName: row.organization_name || 'Unknown',
      totalRequests: bigIntToNumber(row.total_requests),
      successfulRequests: bigIntToNumber(row.successful_requests),
      failedRequests: bigIntToNumber(row.failed_requests),
      uniqueUsers: bigIntToNumber(row.unique_users),
      lastRequestAt: row.last_request_at || '',
    }));

    const usageByUser: UsageByUser[] = usageByUserResult.map(row => ({
      slackUserId: row.slack_user_id,
      slackTeamId: row.slack_team_id,
      slackTeamName: row.slack_team_name,
      totalRequests: bigIntToNumber(row.total_requests),
      successfulRequests: bigIntToNumber(row.successful_requests),
      failedRequests: bigIntToNumber(row.failed_requests),
      lastRequestAt: row.last_request_at || '',
    }));

    const recentRequests: RequestLog[] = recentRequestsResult.map(row => ({
      id: row.id,
      createdAt: row.created_at,
      slackTeamId: row.slack_team_id,
      slackTeamName: row.slack_team_name,
      slackChannelId: row.slack_channel_id,
      slackUserId: row.slack_user_id,
      eventType: row.event_type,
      userMessageTruncated: row.user_message_truncated,
      status: row.status,
      errorMessage: row.error_message,
      responseTimeMs: row.response_time_ms,
      modelUsed: row.model_used,
      toolCallsMade: row.tool_calls_made,
      cloudAgentSessionId: row.cloud_agent_session_id,
      organizationName: row.organization_name,
    }));

    const errorSummary: ErrorSummary[] = errorSummaryResult.map(row => ({
      errorMessage: row.error_message || 'Unknown error',
      count: bigIntToNumber(row.count),
      lastOccurrence: row.last_occurrence || '',
    }));

    await recordCoalescedAdminAction(
      {
        ...adminActionContextFromHeaders(user, request.headers),
        trpcPath: '/admin/api/slack-bot/stats',
      },
      {
        action: 'slack_bot.stats.view',
        target: null,
        message: 'Viewed Slack bot stats',
        metadata: { days, limit },
      },
      {
        windowKey: adminSlackBotStatsViewAuditRedisKey({
          adminUserId: user.id,
          days,
          limit,
        }),
        windowMs: SLACK_BOT_STATS_VIEW_AUDIT_WINDOW_MS,
      }
    );

    return NextResponse.json({
      overview,
      dailyStats,
      usageByOrg,
      usageByUser,
      recentRequests,
      errorSummary,
    });
  }
);
