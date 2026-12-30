import { sql } from 'drizzle-orm';
import { USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS } from '@kilocode/uts-contracts';

type Execute = (query: ReturnType<typeof sql>) => Promise<{ rows: Array<{ id: string }> }>;

export async function markDelivery(
  execute: Execute,
  exportId: string,
  leaseToken: string,
  status: 'pending' | 'sent' | 'failed' | 'retryable'
): Promise<boolean> {
  const emailStatus =
    status === 'retryable'
      ? sql`CASE WHEN email_attempt_count >= ${USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS} THEN 'failed' ELSE 'pending' END`
      : sql`${status}`;
  const emailSentAt = status === 'sent' ? sql`, email_sent_at = now()` : sql``;
  const result = await execute(sql`
    UPDATE user_data_exports
    SET email_status = ${emailStatus},
      email_lease_token = NULL,
      email_lease_expires_at = NULL${emailSentAt},
      updated_at = now()
    WHERE id = ${exportId} AND email_status = 'sending' AND email_lease_token = ${leaseToken}
    RETURNING id
  `);
  return result.rows.length > 0;
}
