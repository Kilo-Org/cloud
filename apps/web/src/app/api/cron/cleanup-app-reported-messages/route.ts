import { app_reported_messages } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_app_reported_messages',
  deletedCountField: 'deleted_app_reported_messages_count',
  retentionDays: 90,
  source: {
    table: app_reported_messages,
    id: app_reported_messages.report_id,
    createdAt: app_reported_messages.created_at,
    // Legacy and rollout-window rows have no trusted owner, so they are discarded on
    // the next bounded sweep instead of waiting out the retention window.
    unownedColumn: app_reported_messages.kilo_user_id,
  },
});
