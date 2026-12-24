import { and, asc, eq, exists, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user_deletion_requests, user_deletion_steps } from '@kilocode/db/schema';
import { UserDeletionRequestStatus } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { claimableDeletionStepSql } from '@/lib/user/deletion-queue/deletion-task-selector';

export type SelectedDeletionRequest = {
  id: string;
  status: UserDeletionRequestStatus;
};

const deletionStep = alias(user_deletion_steps, 'deletion_step');

export async function selectEligibleDeletionRequest(params: {
  excludeRequestIds?: readonly string[];
}): Promise<SelectedDeletionRequest | null> {
  const exclude = params.excludeRequestIds ?? [];
  const [row] = await db
    .select({
      id: user_deletion_requests.id,
      status: user_deletion_requests.status,
    })
    .from(user_deletion_requests)
    .where(
      and(
        or(
          and(
            eq(user_deletion_requests.status, UserDeletionRequestStatus.Pending),
            isNull(user_deletion_requests.preflight_attention_code)
          ),
          and(
            inArray(user_deletion_requests.status, [
              UserDeletionRequestStatus.InProgress,
              UserDeletionRequestStatus.Finalizing,
            ]),
            exists(
              db
                .select({ id: deletionStep.id })
                .from(deletionStep)
                .where(
                  and(
                    eq(deletionStep.request_id, user_deletion_requests.id),
                    claimableDeletionStepSql({
                      status: deletionStep.status,
                      availableAt: deletionStep.available_at,
                      claimedUntil: deletionStep.claimed_until,
                    })
                  )
                )
            )
          )
        ),
        exclude.length > 0
          ? sql`${user_deletion_requests.id} NOT IN (${sql.join(
              exclude.map(id => sql`${id}::uuid`),
              sql`, `
            )})`
          : sql`true`
      )
    )
    .orderBy(
      asc(user_deletion_requests.last_progress_at),
      asc(user_deletion_requests.created_at),
      asc(user_deletion_requests.id)
    )
    .limit(1);

  return row ?? null;
}
