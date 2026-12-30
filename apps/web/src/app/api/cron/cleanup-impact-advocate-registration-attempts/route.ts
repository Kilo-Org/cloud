import { impact_advocate_registration_attempts } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_impact_advocate_registration_attempts',
  deletedCountField: 'deleted_impact_advocate_registration_attempts_count',
  retentionDays: 90,
  source: {
    table: impact_advocate_registration_attempts,
    id: impact_advocate_registration_attempts.id,
    createdAt: impact_advocate_registration_attempts.created_at,
  },
});
