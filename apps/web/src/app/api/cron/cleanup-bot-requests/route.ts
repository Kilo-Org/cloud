import { runBatchedRetentionCron } from '@/lib/batched-retention-cron';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { bot_requests, slack_bot_requests } from '@kilocode/db/schema';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  return runBatchedRetentionCron({
    jobName: 'web.cleanup_bot_requests',
    targets: [
      {
        table: bot_requests,
        id: bot_requests.id,
        createdAt: bot_requests.created_at,
      },
      {
        table: slack_bot_requests,
        id: slack_bot_requests.id,
        createdAt: slack_bot_requests.created_at,
      },
    ],
    buildEventFields: results => {
      const [botRequests, slackBotRequests] = results;
      return {
        deleted_bot_requests_count: botRequests?.deletedCount ?? 0,
        deleted_slack_bot_requests_count: slackBotRequests?.deletedCount ?? 0,
      };
    },
    buildResponseBody: results => {
      const [botRequests, slackBotRequests] = results;
      return {
        deletedBotRequestsCount: botRequests?.deletedCount ?? 0,
        deletedSlackBotRequestsCount: slackBotRequests?.deletedCount ?? 0,
      };
    },
  });
}
