import { code_indexing_search } from '@kilocode/db/schema';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_code_indexing_search',
  deletedCountField: 'deleted_code_indexing_search_count',
  retentionDays: 30,
  source: {
    table: code_indexing_search,
    id: code_indexing_search.id,
    createdAt: code_indexing_search.created_at,
  },
});
