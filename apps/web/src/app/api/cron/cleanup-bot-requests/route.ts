import { auditLogRetentionCron } from '@/lib/audit-log-retention';
import { bot_requests, slack_bot_requests } from '@kilocode/db/schema';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_bot_requests',
  retentionDays: 90,
  maxBatches: 10,
  sources: [
    {
      table: bot_requests,
      id: bot_requests.id,
      createdAt: bot_requests.created_at,
      deletedCountField: 'deleted_bot_requests_count',
      responseCountField: 'deletedBotRequestsCount',
    },
    {
      table: slack_bot_requests,
      id: slack_bot_requests.id,
      createdAt: slack_bot_requests.created_at,
      deletedCountField: 'deleted_slack_bot_requests_count',
      responseCountField: 'deletedSlackBotRequestsCount',
    },
  ],
});
