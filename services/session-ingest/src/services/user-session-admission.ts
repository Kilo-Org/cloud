import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users } from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/worker-utils/account-access';
import { eq } from 'drizzle-orm';

type UserSessionAdmissionDb = Pick<WorkerDb, 'select'>;

// Coordinate session mutations with account-erasure access disabling via a shared row lock.
export async function canCreateCliSessionForUser(
  db: UserSessionAdmissionDb,
  kiloUserId: string
): Promise<boolean> {
  const [user] = await db
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1)
    .for('share');

  return user !== undefined && !isBlockedAccount(user);
}

export const USER_SESSION_ADMISSION_ERROR = 'User session creation is not allowed';
