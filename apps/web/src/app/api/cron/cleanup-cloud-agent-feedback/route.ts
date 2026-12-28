import { cloud_agent_feedback } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_cloud_agent_feedback',
  deletedCountField: 'deleted_cloud_agent_feedback_count',
  retentionDays: 90,
  source: {
    table: cloud_agent_feedback,
    id: cloud_agent_feedback.id,
    createdAt: cloud_agent_feedback.created_at,
  },
});
