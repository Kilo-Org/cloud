import { user_feedback } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_user_feedback',
  deletedCountField: 'deleted_user_feedback_count',
  retentionDays: 90,
  source: {
    table: user_feedback,
    id: user_feedback.id,
    createdAt: user_feedback.created_at,
  },
});
