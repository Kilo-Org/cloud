import { impact_attribution_touches } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_impact_attribution_touches',
  deletedCountField: 'deleted_impact_attribution_touches_count',
  retentionDays: 0,
  source: {
    table: impact_attribution_touches,
    id: impact_attribution_touches.id,
    createdAt: impact_attribution_touches.expires_at,
  },
});
