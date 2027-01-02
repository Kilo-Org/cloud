import { auditLogRetentionCron } from '@/lib/audit-log-retention';
import { organization_mcp_connect_events } from '@kilocode/db/schema';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_mcp_connect_events',
  retentionDays: 90,
  maxBatches: 10,
  sources: [
    {
      table: organization_mcp_connect_events,
      id: organization_mcp_connect_events.id,
      createdAt: organization_mcp_connect_events.created_at,
      deletedCountField: 'deleted_mcp_connect_events_count',
    },
  ],
});
