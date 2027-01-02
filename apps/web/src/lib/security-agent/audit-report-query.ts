import type { QueryClient } from '@tanstack/react-query';

const AUDIT_REPORT_QUERY_PATHS = [
  ['securityAgent', 'getAuditReport'],
  ['organizations', 'securityAgent', 'getAuditReport'],
] as const;

/**
 * Cancel and drop every cached audit report for both the personal and organization
 * procedures. The query keys are tRPC keys whose first entry is the procedure path, so
 * a path-only prefix matches every cached input.
 */
export function clearAuditReportQueries(queryClient: QueryClient): void {
  for (const path of AUDIT_REPORT_QUERY_PATHS) {
    const queryKey = [path];
    void queryClient.cancelQueries({ queryKey });
    queryClient.removeQueries({ queryKey });
  }
}
