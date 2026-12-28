import { runBatchedRetentionCron } from '@/lib/batched-retention-cron';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { organization_mcp_connect_events } from '@kilocode/db/schema';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  return runBatchedRetentionCron({
    jobName: 'web.cleanup_mcp_connect_events',
    targets: [
      {
        table: organization_mcp_connect_events,
        id: organization_mcp_connect_events.id,
        createdAt: organization_mcp_connect_events.created_at,
      },
    ],
    buildEventFields: (_results, summary) => ({
      deleted_mcp_connect_events_count: summary.deletedCount,
    }),
    buildResponseBody: () => ({}),
  });
}
