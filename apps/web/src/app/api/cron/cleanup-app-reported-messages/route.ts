import { app_reported_messages } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

const RETENTION_DAYS = 90;

const cleanup = auditLogRetentionCron({
  jobName: 'web.cleanup_app_reported_messages',
  deletedCountField: 'deleted_app_reported_messages_count',
  retentionDays: RETENTION_DAYS,
  source: {
    table: app_reported_messages,
    id: app_reported_messages.report_id,
    createdAt: app_reported_messages.created_at,
  },
});

export async function GET(request: Request): Promise<Response> {
  try {
    return await cleanup(request);
  } catch {
    // The failure event was already emitted with sanitized metadata by the
    // shared cron handler; never propagate a driver error that may embed row
    // values into the route error payload or platform logs.
    throw new Error('Failed to clean up expired app reported messages');
  }
}
