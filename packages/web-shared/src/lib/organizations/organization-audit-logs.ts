import type { AuditLog } from '@kilocode/db/schema';
import { organization_audit_logs } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { AuditDetail } from '@kilocode/app-shared/organizations';

// Re-export from base file that doesn't depend on schema.ts
export { AuditLogAction } from './audit-log-actions';
import type { AuditLogAction } from './audit-log-actions';

type AuditLogEntry = Omit<AuditLog, 'action' | 'created_at' | 'id' | 'details'> & {
  action: AuditLogAction;
  /** The same event as values, for readers that translate it. See `AuditDetail`. */
  details?: AuditDetail;
};

export async function createAuditLog({
  tx,
  ...entry
}: AuditLogEntry & { tx?: DrizzleTransaction }): Promise<AuditLog> {
  const [auditLog] = await createAuditLogs([entry], tx);
  return auditLog;
}

export async function createAuditLogs(
  entries: AuditLogEntry[],
  tx?: DrizzleTransaction
): Promise<AuditLog[]> {
  if (entries.length === 0) return [];
  return await (tx ?? db).insert(organization_audit_logs).values(entries).returning();
}
