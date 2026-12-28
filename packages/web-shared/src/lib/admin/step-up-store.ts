import 'server-only';
import { createHash } from 'node:crypto';
import { and, desc, eq, gt, gte, inArray, isNull, sql } from 'drizzle-orm';
import {
  passkey_credentials,
  session_step_up_challenges,
  session_step_up_proofs,
  type SessionStepUpProof,
} from '@kilocode/db/schema';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import type {
  AdminStepUpState,
  PrivilegedActionClass,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  STEP_UP_RETENTION_AFTER_EXPIRY_MS,
  isOperationStepUpClass,
  stepUpPolicyFor,
} from '@kilocode/web-shared/lib/admin/step-up-policy';
import {
  stepUpBindingValue,
  type StepUpOperation,
} from '@kilocode/web-shared/lib/admin/step-up-binding';

/**
 * Read/write helpers for session-bound MFA step-up.
 *
 * Every write and guard proof read in this module must use the primary `db`:
 * a proof minted moments ago has to authorize the very next request, and a
 * revocation has to take effect immediately. Callers pass an existing primary
 * transaction when one is already open.
 */

export type StepUpEvaluationParams = {
  userId: string;
  webSessionId?: string | null;
  actionClass: PrivilegedActionClass;
  /**
   * The exact operation an operation-class proof must name. Required for those
   * classes; a session-class evaluation ignores it.
   */
  operation?: StepUpOperation;
  now?: Date;
};

export type StepUpEvaluation = {
  state: AdminStepUpState;
  proof: SessionStepUpProof | null;
  passkeyCount: number;
};

export function hashWebSessionId(webSessionId: string): string {
  return createHash('sha256').update(webSessionId).digest('hex');
}

/**
 * SHA-256 of the canonical operation text. Both the challenge and the proof
 * store this value; the operation itself is never stored.
 */
export function hashStepUpBinding(
  actionClass: PrivilegedActionClass,
  operation: StepUpOperation
): string {
  return createHash('sha256').update(stepUpBindingValue(actionClass, operation)).digest('hex');
}

/** The stored fields a refusal explanation reads. */
type StoredProofRefusal = {
  verified_at: string;
  revoked_at: string | null;
};

/**
 * How a stored proof that did not authorize this request explains itself when
 * it was revoked or has aged out. Both action classes share one projection, so
 * the two refusal explanations cannot drift apart.
 */
function storedProofRefusalState(proof: StoredProofRefusal): AdminStepUpState {
  const verifiedAt = new Date(proof.verified_at).toISOString();
  return proof.revoked_at ? { status: 'revoked', verifiedAt } : { status: 'expired', verifiedAt };
}

async function countPasskeys(userId: string, fromDb: DrizzleConnection): Promise<number> {
  const [row] = await fromDb
    .select({ count: sql<number>`count(*)::int` })
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, userId));
  return row?.count ?? 0;
}

/**
 * Read the live proof state for one browser session and action class.
 *
 * A session-class proof is only read. An operation-class proof is claimed by
 * the same conditional `UPDATE` that reads it: `consumed_at` is set only when a
 * proof exists whose stored binding equals the binding of this request, so one
 * proof authorizes one operation and two concurrent requests cannot both win.
 * A session proof never satisfies an operation-class request, because the two
 * purposes never match.
 */
export async function evaluateStepUp(
  params: StepUpEvaluationParams,
  fromDb: DrizzleConnection = db
): Promise<StepUpEvaluation> {
  if (!params.webSessionId) {
    return { state: { status: 'session_unbound' }, proof: null, passkeyCount: 0 };
  }

  const passkeyCount = await countPasskeys(params.userId, fromDb);
  // Read the clock after the passkey count: a slow count must not let a proof that expired
  // during it pass the expiry and recency checks below.
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const sessionIdHash = hashWebSessionId(params.webSessionId);
  const policy = stepUpPolicyFor(params.actionClass);
  const operationClass = isOperationStepUpClass(params.actionClass);

  // The three session-binding predicates every proof read shares. The
  // latestProof fallback below reuses them on purpose: it must see proofs in
  // any state (revoked, consumed, expired) to explain a refusal, so it omits
  // the freshness filters of proofFilters.
  const proofIdentity = [
    eq(session_step_up_proofs.kilo_user_id, params.userId),
    eq(session_step_up_proofs.session_id_hash, sessionIdHash),
    eq(session_step_up_proofs.purpose, policy.purpose),
  ];
  const proofFilters = [
    ...proofIdentity,
    isNull(session_step_up_proofs.revoked_at),
    isNull(session_step_up_proofs.consumed_at),
    gt(session_step_up_proofs.expires_at, nowIso),
    gte(
      session_step_up_proofs.verified_at,
      new Date(now.getTime() - policy.maxAgeMs).toISOString()
    ),
  ];

  let liveProof: SessionStepUpProof | undefined;

  if (operationClass) {
    if (!params.operation) {
      // Fail closed: an operation class cannot be evaluated without the
      // operation the proof must name.
      throw new Error('An operation step-up proof requires the operation it authorizes');
    }
    const bindingHash = hashStepUpBinding(params.actionClass, params.operation);
    const claimedFilters = [
      ...proofFilters,
      eq(session_step_up_proofs.action_binding_hash, bindingHash),
    ];
    // The subquery picks the newest matching proof; the outer predicate is
    // re-checked against the locked row, so exactly one concurrent caller wins.
    [liveProof] = await fromDb
      .update(session_step_up_proofs)
      .set({ consumed_at: nowIso })
      .where(
        and(
          ...claimedFilters,
          inArray(
            session_step_up_proofs.id,
            fromDb
              .select({ id: session_step_up_proofs.id })
              .from(session_step_up_proofs)
              .where(and(...claimedFilters))
              .orderBy(desc(session_step_up_proofs.verified_at))
              .limit(1)
          )
        )
      )
      .returning();
  } else {
    [liveProof] = await fromDb
      .select()
      .from(session_step_up_proofs)
      .where(and(...proofFilters, isNull(session_step_up_proofs.action_binding_hash)))
      .orderBy(desc(session_step_up_proofs.verified_at))
      .limit(1);
  }

  if (liveProof) {
    return {
      state: {
        status: 'fresh',
        method: 'webauthn_uv',
        verifiedAt: new Date(liveProof.verified_at).toISOString(),
        expiresAt: new Date(liveProof.expires_at).toISOString(),
      },
      proof: liveProof,
      passkeyCount,
    };
  }

  const [latestProof] = await fromDb
    .select({
      verified_at: session_step_up_proofs.verified_at,
      // `mode:'string'` hands back the Postgres text form, so staleness is
      // compared by the database, not by JavaScript string order.
      stale: sql<boolean>`${session_step_up_proofs.expires_at} <= ${nowIso}`,
      consumed_at: session_step_up_proofs.consumed_at,
      revoked_at: session_step_up_proofs.revoked_at,
    })
    .from(session_step_up_proofs)
    .where(and(...proofIdentity))
    .orderBy(desc(session_step_up_proofs.verified_at))
    .limit(1);

  if (latestProof) {
    // A spent proof, a fresh proof bound to a different operation, and a
    // missing binding all read as "verify for this operation now". Only an
    // operation-class proof gets that explanation, because only it is bound to
    // one operation; a session proof is refused for its own age. A revoked or
    // expired proof explains itself the same way for both classes.
    const verifyForOperation =
      operationClass &&
      latestProof.revoked_at === null &&
      (latestProof.consumed_at !== null || !latestProof.stale);
    return {
      state: verifyForOperation
        ? { status: passkeyCount === 0 ? 'not_enrolled' : 'required' }
        : storedProofRefusalState(latestProof),
      proof: null,
      passkeyCount,
    };
  }

  return {
    state: passkeyCount === 0 ? { status: 'not_enrolled' } : { status: 'required' },
    proof: null,
    passkeyCount,
  };
}

/**
 * Revoke every live proof for a user. Used when the session that could use them
 * is invalidated: sign-out, role or permission change, block, and deletion
 * intake. Safe to call inside an existing transaction.
 */
export async function revokeStepUpProofs(
  users: string | readonly string[],
  reason: string,
  fromDb: DrizzleConnection = db,
  now: Date = new Date()
): Promise<number> {
  const revoked = await fromDb
    .update(session_step_up_proofs)
    .set({ revoked_at: now.toISOString(), revoked_reason: reason })
    .where(
      and(
        typeof users === 'string'
          ? eq(session_step_up_proofs.kilo_user_id, users)
          : inArray(session_step_up_proofs.kilo_user_id, users),
        isNull(session_step_up_proofs.revoked_at)
      )
    )
    .returning({ id: session_step_up_proofs.id });

  return revoked.length;
}

/**
 * Revoke every live proof bound to one web session. Used when only that
 * session ends (a local sign-out that must not touch the account's other
 * browsers): proofs minted under another session hash stay fresh. Safe to
 * call inside an existing transaction.
 */
export async function revokeStepUpProofsForSession(
  userId: string,
  webSessionId: string,
  reason: string,
  fromDb: DrizzleConnection = db,
  now: Date = new Date()
): Promise<number> {
  const revoked = await fromDb
    .update(session_step_up_proofs)
    .set({ revoked_at: now.toISOString(), revoked_reason: reason })
    .where(
      and(
        eq(session_step_up_proofs.kilo_user_id, userId),
        eq(session_step_up_proofs.session_id_hash, hashWebSessionId(webSessionId)),
        isNull(session_step_up_proofs.revoked_at)
      )
    )
    .returning({ id: session_step_up_proofs.id });

  return revoked.length;
}

/** Remove all step-up rows for a user as part of hard deletion/anonymization. */
export async function deleteStepUpRowsForUser(
  tx: DrizzleTransaction,
  userId: string
): Promise<void> {
  await tx.delete(session_step_up_proofs).where(eq(session_step_up_proofs.kilo_user_id, userId));
  await tx
    .delete(session_step_up_challenges)
    .where(eq(session_step_up_challenges.kilo_user_id, userId));
}

/** Rows one expired step-up delete statement removes at most. */
export const STEP_UP_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one expired step-up cleanup run issues at most per table. */
export const STEP_UP_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete challenges and proofs one day past expiry. A row past expiry can no
 * longer authorize anything; the extra day keeps a recent refusal explainable
 * while bounding the table.
 */
export async function cleanupExpiredSessionStepUpRows(
  now: Date = new Date()
): Promise<{ challenges: number; proofs: number }> {
  const cutoff = new Date(now.getTime() - STEP_UP_RETENTION_AFTER_EXPIRY_MS).toISOString();

  let challenges = 0;
  for (let batch = 0; batch < STEP_UP_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${session_step_up_challenges}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${session_step_up_challenges}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${STEP_UP_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    challenges += batchDeleted;
    if (batchDeleted < STEP_UP_CLEANUP_BATCH_SIZE) break;
  }

  let proofs = 0;
  for (let batch = 0; batch < STEP_UP_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${session_step_up_proofs}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${session_step_up_proofs}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${STEP_UP_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    proofs += batchDeleted;
    if (batchDeleted < STEP_UP_CLEANUP_BATCH_SIZE) break;
  }

  return { challenges, proofs };
}
