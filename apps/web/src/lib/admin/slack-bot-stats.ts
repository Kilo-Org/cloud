import * as z from 'zod';

export const overviewStatsSchema = z.object({
  totalRequests: z.number(),
  successfulRequests: z.number(),
  failedRequests: z.number(),
  successRate: z.number(),
  avgResponseTimeMs: z.number(),
  uniqueTeams: z.number(),
  uniqueUsers: z.number(),
  cloudAgentSessions: z.number(),
  requestsLast24h: z.number(),
  requestsLast7d: z.number(),
  weeklyActiveUsers: z.number(),
});

export const dailyStatsSchema = z.object({
  date: z.string(),
  totalRequests: z.number(),
  successfulRequests: z.number(),
  failedRequests: z.number(),
  avgResponseTimeMs: z.number(),
});

export const usageByOrgSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  totalRequests: z.number(),
  successfulRequests: z.number(),
  failedRequests: z.number(),
  uniqueUsers: z.number(),
  lastRequestAt: z.string(),
});

export const usageByUserSchema = z.object({
  slackUserId: z.string(),
  slackTeamId: z.string(),
  slackTeamName: z.string().nullable(),
  totalRequests: z.number(),
  successfulRequests: z.number(),
  failedRequests: z.number(),
  lastRequestAt: z.string(),
});

export const requestLogSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  slackTeamId: z.string(),
  slackTeamName: z.string().nullable(),
  slackChannelId: z.string(),
  slackUserId: z.string(),
  eventType: z.string(),
  userMessageTruncated: z.string().nullable(),
  status: z.string(),
  errorMessage: z.string().nullable(),
  responseTimeMs: z.number().nullable(),
  modelUsed: z.string().nullable(),
  toolCallsMade: z.array(z.string()).nullable(),
  cloudAgentSessionId: z.string().nullable(),
  organizationName: z.string().nullable(),
});

export const errorSummarySchema = z.object({
  errorMessage: z.string(),
  count: z.number(),
  lastOccurrence: z.string(),
});

export const slackBotStatsResponseSchema = z.object({
  overview: overviewStatsSchema,
  dailyStats: z.array(dailyStatsSchema),
  usageByOrg: z.array(usageByOrgSchema),
  usageByUser: z.array(usageByUserSchema),
  recentRequests: z.array(requestLogSchema),
  errorSummary: z.array(errorSummarySchema),
});

export type OverviewStats = z.infer<typeof overviewStatsSchema>;
export type DailyStats = z.infer<typeof dailyStatsSchema>;
export type UsageByOrg = z.infer<typeof usageByOrgSchema>;
export type UsageByUser = z.infer<typeof usageByUserSchema>;
export type RequestLog = z.infer<typeof requestLogSchema>;
export type ErrorSummary = z.infer<typeof errorSummarySchema>;
export type SlackBotStatsResponse = z.infer<typeof slackBotStatsResponseSchema>;
