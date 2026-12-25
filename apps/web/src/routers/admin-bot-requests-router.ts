import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sessionViewerProcedure } from '@/lib/trpc/admin-procedures';
import {
  recordAdminAction,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  bot_request_cloud_agent_sessions,
  bot_requests,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import * as z from 'zod';
import { and, asc, desc, eq, gte, lt, lte, or, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS } from '@kilocode/web-shared/types/pagination';

const bigIntToNumber = (value: unknown): number => {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return Number(value) || 0;
};

const DaysInput = z.object({
  days: z.number().int().min(1).max(365).default(30),
});

function isPostgresSupportedOffset(value: string): boolean {
  const match = /([+-])(\d{2}):?(\d{2})?$/.exec(value);
  if (!match) return true;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? '0');
  return hours < 15 || (hours === 15 && minutes <= 59);
}

const BotRequestsCursorSchema = z.object({
  createdAt: z
    .string()
    .datetime({ offset: true })
    .refine(isPostgresSupportedOffset, 'Cursor timestamp offset must be within ±15:59'),
  id: z.string().uuid(),
});

export type BotRequestsCursor = z.infer<typeof BotRequestsCursorSchema>;

const PaginationInput = z.object({
  cursor: BotRequestsCursorSchema.optional(),
  limit: z.union(PAGE_SIZE_OPTIONS.map(size => z.literal(size))).default(DEFAULT_PAGE_SIZE),
});

function toIsoTimestamp(value: string): string {
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}(?::?\d{2})?)$/
  );
  if (!match) return value;
  const [, date, time, zone] = match;
  let offset = zone;
  if (offset !== 'Z') {
    if (offset.length === 3) offset = `${offset}:00`;
    else if (!offset.includes(':')) offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  }
  return `${date}T${time}${offset}`;
}

export function buildBotRequestsListQuery(input: { cursor?: BotRequestsCursor; limit: number }) {
  const cursorPredicate = input.cursor
    ? and(
        lte(bot_requests.created_at, input.cursor.createdAt),
        or(
          lt(bot_requests.created_at, input.cursor.createdAt),
          lt(bot_requests.id, input.cursor.id)
        )
      )
    : undefined;

  return db
    .select({
      id: bot_requests.id,
      userEmail: kilocode_users.google_user_email,
      userName: kilocode_users.google_user_name,
      organizationName: organizations.name,
      userMessage: bot_requests.user_message,
      platform: bot_requests.platform,
      status: bot_requests.status,
      createdAt: bot_requests.created_at,
    })
    .from(bot_requests)
    .innerJoin(kilocode_users, eq(bot_requests.created_by, kilocode_users.id))
    .leftJoin(organizations, eq(bot_requests.organization_id, organizations.id))
    .where(cursorPredicate)
    .orderBy(desc(bot_requests.created_at), desc(bot_requests.id))
    .limit(input.limit + 1);
}

export function buildNewUsersPerDayQuery(startDate: Date) {
  const windowStart = sql`DATE(${startDate.toISOString()})::timestamptz`;

  return db
    .select({
      date: sql<string>`first_request_date`,
      newUsers: sql<number>`COUNT(*)`,
    })
    .from(
      sql`(
        SELECT ${bot_requests.created_by} AS created_by,
               DATE(MIN(${bot_requests.created_at})) AS first_request_date
        FROM ${bot_requests}
        WHERE ${bot_requests.created_at} >= ${windowStart}
        GROUP BY ${bot_requests.created_by}
      ) AS window_users`
    )
    .where(
      sql`NOT EXISTS (
        SELECT 1
        FROM ${bot_requests} AS prior_requests
        WHERE prior_requests.created_by = window_users.created_by
          AND prior_requests.created_at < ${windowStart}
      )`
    )
    .groupBy(sql`first_request_date`)
    .orderBy(sql`first_request_date`);
}

export const adminBotRequestsRouter = createTRPCRouter({
  weeklyActiveUsers: adminProcedure.input(DaysInput).query(async ({ input }) => {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - input.days);

    const result = await db
      .select({
        week: sql<string>`DATE_TRUNC('week', ${bot_requests.created_at})::date`,
        activeUsers: sql<number>`COUNT(DISTINCT ${bot_requests.created_by})`,
      })
      .from(bot_requests)
      .where(gte(bot_requests.created_at, startDate.toISOString()))
      .groupBy(sql`DATE_TRUNC('week', ${bot_requests.created_at})`)
      .orderBy(sql`DATE_TRUNC('week', ${bot_requests.created_at})`);

    return result.map(row => ({
      week: String(row.week),
      activeUsers: bigIntToNumber(row.activeUsers),
    }));
  }),

  newUsersPerDay: adminProcedure.input(DaysInput).query(async ({ input }) => {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - input.days);

    const result = await buildNewUsersPerDayQuery(startDate);

    return result.map(row => ({
      date: String(row.date),
      newUsers: bigIntToNumber(row.newUsers),
    }));
  }),

  dailyUsage: adminProcedure.input(DaysInput).query(async ({ input }) => {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - input.days);

    const result = await db
      .select({
        date: sql<string>`DATE(${bot_requests.created_at})`,
        platform: bot_requests.platform,
        totalRequests: sql<number>`COUNT(*)`,
      })
      .from(bot_requests)
      .where(gte(bot_requests.created_at, startDate.toISOString()))
      .groupBy(sql`DATE(${bot_requests.created_at})`, bot_requests.platform)
      .orderBy(sql`DATE(${bot_requests.created_at})`, bot_requests.platform);

    return result.map(row => ({
      date: String(row.date),
      platform: row.platform,
      totalRequests: bigIntToNumber(row.totalRequests),
    }));
  }),

  list: sessionViewerProcedure.input(PaginationInput).query(async ({ input, ctx }) => {
    const { cursor, limit } = input;
    const rows = await buildBotRequestsListQuery({ cursor, limit });
    const hasNext = rows.length > limit;
    const pageRows = hasNext ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);

    await recordAdminAction(ctx, {
      action: 'bot_requests.list.view',
      target: null,
      message: 'Viewed bot requests list',
      metadata: { limit, hasCursor: cursor !== undefined, rowCount: pageRows.length },
    });

    return {
      requests: pageRows.map(row => ({
        id: row.id,
        userEmail: row.userEmail,
        userName: row.userName,
        organizationName: row.organizationName,
        userMessage: row.userMessage,
        platform: row.platform,
        status: row.status ?? 'pending',
        createdAt: row.createdAt,
      })),
      pagination: {
        limit,
        nextCursor:
          hasNext && last ? { createdAt: toIsoTimestamp(last.createdAt), id: last.id } : null,
      },
    };
  }),

  getById: sessionViewerProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      const result = await db
        .select({
          id: bot_requests.id,
          createdBy: bot_requests.created_by,
          userEmail: kilocode_users.google_user_email,
          userName: kilocode_users.google_user_name,
          organizationId: bot_requests.organization_id,
          organizationName: organizations.name,
          platform: bot_requests.platform,
          platformThreadId: bot_requests.platform_thread_id,
          platformMessageId: bot_requests.platform_message_id,
          userMessage: bot_requests.user_message,
          status: bot_requests.status,
          errorMessage: bot_requests.error_message,
          modelUsed: bot_requests.model_used,
          steps: bot_requests.steps,
          responseTimeMs: bot_requests.response_time_ms,
          createdAt: bot_requests.created_at,
          updatedAt: bot_requests.updated_at,
        })
        .from(bot_requests)
        .innerJoin(kilocode_users, eq(bot_requests.created_by, kilocode_users.id))
        .leftJoin(organizations, eq(bot_requests.organization_id, organizations.id))
        .where(eq(bot_requests.id, input.id))
        .limit(1);

      const row = result[0];
      if (!row) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Bot request not found',
        });
      }

      const cloudAgentSessions = await db
        .select({
          cloudAgentSessionId: bot_request_cloud_agent_sessions.cloud_agent_session_id,
          kiloSessionId: bot_request_cloud_agent_sessions.kilo_session_id,
          spawnGroupId: bot_request_cloud_agent_sessions.spawn_group_id,
          mode: bot_request_cloud_agent_sessions.mode,
          githubRepo: bot_request_cloud_agent_sessions.github_repo,
          gitlabProject: bot_request_cloud_agent_sessions.gitlab_project,
          status: bot_request_cloud_agent_sessions.status,
          callbackStep: bot_request_cloud_agent_sessions.callback_step,
          errorMessage: bot_request_cloud_agent_sessions.error_message,
          createdAt: bot_request_cloud_agent_sessions.created_at,
          updatedAt: bot_request_cloud_agent_sessions.updated_at,
        })
        .from(bot_request_cloud_agent_sessions)
        .where(eq(bot_request_cloud_agent_sessions.bot_request_id, input.id))
        .orderBy(
          asc(bot_request_cloud_agent_sessions.callback_step),
          asc(bot_request_cloud_agent_sessions.created_at),
          asc(bot_request_cloud_agent_sessions.cloud_agent_session_id)
        );

      await recordAdminAction(ctx, {
        action: 'bot_requests.detail.view',
        target: userActionTarget(row.createdBy),
        message: 'Viewed bot request details',
        metadata: { botRequestId: row.id, sessionCount: cloudAgentSessions.length },
      });

      return {
        id: row.id,
        userEmail: row.userEmail,
        userName: row.userName,
        userId: row.createdBy,
        organizationId: row.organizationId,
        organizationName: row.organizationName,
        platform: row.platform,
        platformThreadId: row.platformThreadId,
        platformMessageId: row.platformMessageId,
        userMessage: row.userMessage,
        status: row.status ?? 'pending',
        errorMessage: row.errorMessage,
        modelUsed: row.modelUsed,
        steps: row.steps,
        cloudAgentSessionId: cloudAgentSessions.at(-1)?.cloudAgentSessionId ?? null,
        cloudAgentSessions,
        responseTimeMs: row.responseTimeMs,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    }),
});
