import { captureException } from '@sentry/nextjs';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { user_deletion_requests } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import {
  hmacDeletionEmail,
  isDeletionHmacParseError,
} from '@/lib/user/deletion-queue/deletion-hmac';
import { normalizeDeletionEmail } from '@/lib/user/deletion-queue/deletion-intake';
import { ACTIVE_REQUEST_STATUSES } from '@/lib/user/deletion-queue/deletion-types';

export type ActiveDeletionFenceHit = {
  requestId: string;
  userId: string | null;
};

type FenceExecutor = Pick<typeof db, 'select'> | DrizzleTransaction;

async function findActiveDeletionByEmailHmac(
  hmac: string,
  executor: FenceExecutor
): Promise<ActiveDeletionFenceHit | null> {
  const [row] = await executor
    .select({
      id: user_deletion_requests.id,
      user_id: user_deletion_requests.user_id,
    })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.target_email_hmac, hmac),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    )
    .limit(1);

  return row ? { requestId: row.id, userId: row.user_id } : null;
}

export async function findActiveDeletionByUserId(params: {
  userId: string;
  executor?: FenceExecutor;
}): Promise<ActiveDeletionFenceHit | null> {
  const executor = params.executor ?? db;
  const [row] = await executor
    .select({
      id: user_deletion_requests.id,
      user_id: user_deletion_requests.user_id,
    })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.user_id, params.userId),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES),
        isNotNull(user_deletion_requests.user_id)
      )
    )
    .limit(1);

  return row ? { requestId: row.id, userId: row.user_id } : null;
}

export async function assertNoActiveDeletionFence(params: {
  email: string;
  userId?: string;
  executor?: FenceExecutor;
}): Promise<void> {
  const hmac = await hmacDeletionEmail(normalizeDeletionEmail(params.email));
  await assertNoActiveDeletionFenceForHmac(hmac, params);
}

async function assertNoActiveDeletionFenceForHmac(
  hmac: string,
  params: { userId?: string; executor?: FenceExecutor }
): Promise<void> {
  const executor = params.executor ?? db;
  const byEmail = await findActiveDeletionByEmailHmac(hmac, executor);
  if (byEmail) {
    throw new ActiveDeletionFenceError(byEmail.requestId);
  }
  if (params.userId) {
    const byUser = await findActiveDeletionByUserId({
      userId: params.userId,
      executor,
    });
    if (byUser) {
      throw new ActiveDeletionFenceError(byUser.requestId);
    }
  }
}

/**
 * The fence answer a caller needs to distinguish: `active` is a deletion that covers the
 * identity, while `unavailable` is a fence that could not be evaluated (a missing credential)
 * and must be retried rather than reported as a deletion.
 */
export type DeletionFenceVerdict = 'clear' | 'active' | 'unavailable';

export async function deletionFenceVerdict(params: {
  email: string;
  userId?: string;
  executor?: FenceExecutor;
}): Promise<DeletionFenceVerdict> {
  let hmac: string;
  try {
    hmac = await hmacDeletionEmail(normalizeDeletionEmail(params.email));
  } catch (error) {
    const unavailable =
      serverSecretFromSts('USER_DELETION_AUDIT_HMAC_KEY') || !isDeletionHmacParseError(error);
    captureException(unavailable ? new Error('Deletion fence credential unavailable') : error, {
      tags: { source: 'deletion-identity-fence' },
    });
    // Env parse failures retain the legacy result; a missing credential never opens the fence.
    return unavailable ? 'unavailable' : 'clear';
  }

  try {
    await assertNoActiveDeletionFenceForHmac(hmac, params);
    return 'clear';
  } catch (error) {
    if (error instanceof ActiveDeletionFenceError) return 'active';
    captureException(error, { tags: { source: 'deletion-identity-fence' } });
    return 'clear';
  }
}

export async function authPassesDeletionFence(params: {
  email: string;
  userId?: string;
  executor?: FenceExecutor;
}): Promise<boolean> {
  return (await deletionFenceVerdict(params)) === 'clear';
}

export class ActiveDeletionFenceError extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super('An active user deletion request already covers this identity');
    this.name = 'ActiveDeletionFenceError';
    this.requestId = requestId;
  }
}
