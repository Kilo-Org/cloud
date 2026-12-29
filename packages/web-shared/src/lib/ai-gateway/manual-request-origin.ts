import { createHmac } from 'node:crypto';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { claimToText, usageIdTime } from '@kilocode/db/manual-request-label-time';
import { kilocode_users, manual_request_origins } from '@kilocode/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DrizzleClient } from '@kilocode/db/client';

const windowMs = 35 * 24 * 60 * 60 * 1000;

export type ManualStep =
  | { stepKind: 'first_step'; clientRequestId: string }
  | { stepKind: 'tool_follow_up'; api: string; assistantIndex: number; ids: string[] };

type OriginInput = {
  userId: string;
  organizationId: string | null;
  sessionId: string;
  usageId: string;
  step: ManualStep;
};

function validId(id: string) {
  return (
    id.length > 0 && id.length <= 500 && id === id.trim() && id.isWellFormed() && !id.includes('\0')
  );
}

// This key must remain stable across proof signing key rotations.
export async function issueManualOrigin(
  database: Pick<DrizzleClient['db'], 'transaction'>,
  key: string,
  input: OriginInput
) {
  const { userId, organizationId, sessionId, usageId, step } = input;
  if (Buffer.byteLength(key) < 32 || !validId(userId) || !validId(sessionId)) return null;
  if (organizationId !== null && !validId(organizationId)) return null;
  if (step.stepKind === 'first_step' && !validId(step.clientRequestId)) return null;
  const current = usageIdTime(usageId);
  const anchor =
    step.stepKind === 'first_step'
      ? ['u', step.clientRequestId]
      : ['t', step.api, step.assistantIndex, [...step.ids].sort()];
  const digest = createHmac('sha256', key)
    .update(
      JSON.stringify(['kilo/manual-request-claim/v1', userId, organizationId, sessionId, ...anchor])
    )
    .digest();
  return database.transaction(
    async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`
      );
      const [user] = await tx
        .select({ id: kilocode_users.user_numeric_id })
        .from(kilocode_users)
        .where(
          and(
            eq(kilocode_users.id, userId),
            isNull(kilocode_users.blocked_at),
            isNull(kilocode_users.blocked_reason)
          )
        )
        .for('share');
      if (!user) return null;

      // The first eligible attempt to commit this mapping defines the classification origin.
      // A retry can win before an initial arrival registers. READ COMMITTED lets the lookup
      // see the winner after a conflict, while the age check skips any earlier attempt.
      const origins = manual_request_origins;
      await tx
        .insert(origins)
        .values({ request_claim: digest, user_numeric_id: user.id, first_usage_id: usageId })
        .onConflictDoNothing({ target: origins.request_claim });
      const [row] = await tx
        .select({ firstUsageId: origins.first_usage_id })
        .from(origins)
        .where(and(eq(origins.request_claim, digest), eq(origins.user_numeric_id, user.id)));
      if (!row) return null;
      const age = current - usageIdTime(row.firstUsageId);
      if (age < 0 || age > windowMs) return null;
      return {
        requestClaim: claimToText(digest),
        firstUsageId: row.firstUsageId,
        usageId,
        stepKind: step.stepKind,
      };
    },
    { isolationLevel: 'read committed' }
  );
}
