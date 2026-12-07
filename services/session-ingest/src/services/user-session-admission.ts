import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';

type UserSessionAdmissionDb = Pick<WorkerDb, 'select'>;

// Serialize session mutations with disabling account access for account erasure.
export async function canCreateCliSessionForUser(
  db: UserSessionAdmissionDb,
  kiloUserId: string,
  lock: 'update' | 'share' = 'update'
): Promise<boolean> {
  const [user] = await db
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1)
    .for(lock);

  return user !== undefined && user.blocked_at === null && user.blocked_reason === null;
}

export const USER_SESSION_ADMISSION_ERROR = 'User session creation is not allowed';
