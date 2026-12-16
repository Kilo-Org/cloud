import type { ClassifierOutput } from '@kilocode/auto-routing-contracts';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  MANUAL_REQUEST_LABEL_STEP_KIND_CODES,
  kilocode_users,
  manual_request_label_attempts,
  manual_request_labels,
  type WorkerDb,
} from '@kilocode/db';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import {
  LOOKUP_VALUE_MAX_LENGTH,
  USAGE_SESSION_MAX_LENGTH,
  resolveLookupIds,
  resolveUsageSessionId,
} from '@kilocode/db/lookup-ids';
import {
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { TransactionRollbackError, and, eq, sql } from 'drizzle-orm';

type ManualRequestLabelDb = Pick<WorkerDb, 'transaction'>;
type WorkerTx = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
type ManualRequestLabelTx = Pick<WorkerTx, 'execute' | 'insert' | 'select' | 'update'>;

/**
 * `requestClaim` identifies one logical request across its attempts. The caller derives it as an
 * HMAC with a server-only key over input that includes the user, so a claim is unique across users
 * and the store's conflicts on it never cross users.
 */
export type ManualRequestKey = { kiloUserId: string; requestClaim: string };

type ClaimBase = ManualRequestKey & {
  sessionId: string;
  /** The first attempt's usage id. */
  usageId: string;
  requestedModel: string;
};

/** A first step is claimable only with the client's request id, which anchors its claim. */
export type ManualRequestClaim =
  | (ClaimBase & { stepKind: 'first_step'; turnMessageId: string })
  | (ClaimBase & { stepKind: 'tool_follow_up'; turnMessageId?: string | null });

export type ManualRequestAttempt = ManualRequestKey & { usageId: string };

export type ManualRequestLabel = ManualRequestKey & {
  classification: ClassifierOutput;
  classifierModel: string;
};

export type ManualRequestFailure = ManualRequestKey & { classifierModel?: string | null };

/** Unpadded base64url of a 32-byte HMAC. */
const REQUEST_CLAIM_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function assertRequestClaim(requestClaim: string) {
  if (!REQUEST_CLAIM_PATTERN.test(requestClaim)) {
    throw new Error('Manual request claim must be 43 base64url characters');
  }
}

/** The model's `usage_model` id, inserting the model when it is new. */
async function usageModelId(db: ManualRequestLabelTx, model: string): Promise<number> {
  // Code points, like the rollups' SQL left(), so an astral character is never split.
  const value = Array.from(model).slice(0, LOOKUP_VALUE_MAX_LENGTH).join('');
  const id = (await resolveLookupIds(db, 'usage_model', [value])).get(value);
  if (id === undefined) throw new Error('usage_model lookup resolution failed');
  return id;
}

/** The session's `usage_session` id, capped like Enkrypt's; null when the capped id is empty. */
async function usageSessionId(db: ManualRequestLabelTx, sessionId: string): Promise<number | null> {
  const value = sessionId.slice(0, USAGE_SESSION_MAX_LENGTH);
  return value ? resolveUsageSessionId(db, value) : null;
}

// Serialize label writes with account erasure, which holds this advisory lock exclusively while it
// soft-deletes the user and deletes their rows. Holding it shared means an erasure in progress finishes first, so the
// read below sees the erased user, and an erasure that starts later waits for this write and then
// deletes its rows. The user row is read FOR SHARE and held to commit, as session ingest does, so
// an ordinary block that is updating the row finishes first and one that starts later waits for
// this write. Returns the user's numeric id, read in the same transaction, or null.
async function writableUserNumericId(
  tx: ManualRequestLabelTx,
  kiloUserId: string
): Promise<number | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`);
  const [user] = await tx
    .select({
      user_numeric_id: kilocode_users.user_numeric_id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1)
    .for('share');

  // The same condition as session ingest's canCreateCliSessionForUser.
  return user !== undefined && user.blocked_at === null && user.blocked_reason === null
    ? user.user_numeric_id
    : null;
}

/**
 * Runs the write under the shared erasure lock; a blocked or erased user is not written. The write
 * runs in a savepoint that is rolled back when it returns false, so the `usage_model` and
 * `usage_session` rows it resolved commit only with a claim or update that took effect.
 */
function writeForUser(
  db: ManualRequestLabelDb,
  kiloUserId: string,
  write: (tx: ManualRequestLabelTx, userNumericId: number) => Promise<boolean>
): Promise<boolean> {
  return db.transaction(async tx => {
    const userNumericId = await writableUserNumericId(tx, kiloUserId);
    if (userNumericId === null) return false;
    try {
      return await tx.transaction(async savepoint => {
        if (await write(savepoint, userNumericId)) return true;
        return savepoint.rollback();
      });
    } catch (error) {
      if (error instanceof TransactionRollbackError) return false;
      throw error;
    }
  });
}

function requestWhere(userNumericId: number, requestClaim: string) {
  return and(
    eq(manual_request_labels.user_numeric_id, userNumericId),
    eq(manual_request_labels.request_claim, requestClaim),
    eq(manual_request_labels.status, MANUAL_REQUEST_LABEL_STATUS_CODES.claimed)
  );
}

/** Claims the request; true only for the first attempt, which then labels it. */
export async function claimManualRequestLabel(
  db: ManualRequestLabelDb,
  claim: ManualRequestClaim
): Promise<boolean> {
  assertRequestClaim(claim.requestClaim);
  return writeForUser(db, claim.kiloUserId, async (tx, userNumericId) => {
    const requestedModelId = await usageModelId(tx, claim.requestedModel);
    const sessionNumericId = await usageSessionId(tx, claim.sessionId);
    const rows = await tx
      .insert(manual_request_labels)
      .values({
        request_claim: claim.requestClaim,
        user_numeric_id: userNumericId,
        session_numeric_id: sessionNumericId,
        step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES[claim.stepKind],
        turn_message_id: claim.turnMessageId ?? null,
        first_usage_id: claim.usageId,
        requested_model_id: requestedModelId,
        status: MANUAL_REQUEST_LABEL_STATUS_CODES.claimed,
      })
      .onConflictDoNothing({ target: manual_request_labels.request_claim })
      .returning({ requestClaim: manual_request_labels.request_claim });
    return rows.length > 0;
  });
}

/** Links one gateway attempt to its request; a repeated usage id keeps its first link. */
export async function recordManualRequestLabelAttempt(
  db: ManualRequestLabelDb,
  attempt: ManualRequestAttempt
): Promise<boolean> {
  assertRequestClaim(attempt.requestClaim);
  return writeForUser(db, attempt.kiloUserId, async (tx, userNumericId) => {
    const rows = await tx
      .insert(manual_request_label_attempts)
      .values({
        usage_id: attempt.usageId,
        user_numeric_id: userNumericId,
        request_claim: attempt.requestClaim,
      })
      .onConflictDoNothing({ target: manual_request_label_attempts.usage_id })
      .returning({ usageId: manual_request_label_attempts.usage_id });
    return rows.length > 0;
  });
}

/** Writes the label of a claimed request; false when it is missing or already settled. */
export async function writeManualRequestLabel(
  db: ManualRequestLabelDb,
  label: ManualRequestLabel
): Promise<boolean> {
  assertRequestClaim(label.requestClaim);
  return writeForUser(db, label.kiloUserId, async (tx, userNumericId) => {
    const classifierModelId = await usageModelId(tx, label.classifierModel);
    const { classification } = label;
    const rows = await tx
      .update(manual_request_labels)
      .set({
        task_type: TASK_TYPE_CODES[classification.taskType],
        subtask_type: SUBTASK_TYPE_CODES[classification.subtaskType],
        context_complexity: CONTEXT_COMPLEXITY_CODES[classification.contextComplexity],
        reasoning_complexity: REASONING_COMPLEXITY_CODES[classification.reasoningComplexity],
        risk_level: RISK_LEVEL_CODES[classification.riskLevel],
        execution_mode: EXECUTION_MODE_CODES[classification.executionMode],
        requires_tools: classification.requiresTools,
        confidence: classification.confidence,
        classifier_model_id: classifierModelId,
        status: MANUAL_REQUEST_LABEL_STATUS_CODES.labelled,
        labelled_at: sql`now()`,
      })
      .where(requestWhere(userNumericId, label.requestClaim))
      .returning({ requestClaim: manual_request_labels.request_claim });
    return rows.length > 0;
  });
}

/** Marks a claimed request failed; it keeps the claim, so a retry does not classify again. */
export async function markManualRequestLabelFailed(
  db: ManualRequestLabelDb,
  failure: ManualRequestFailure
): Promise<boolean> {
  assertRequestClaim(failure.requestClaim);
  return writeForUser(db, failure.kiloUserId, async (tx, userNumericId) => {
    const classifierModelId = failure.classifierModel
      ? await usageModelId(tx, failure.classifierModel)
      : null;
    const rows = await tx
      .update(manual_request_labels)
      .set({
        classifier_model_id: classifierModelId,
        status: MANUAL_REQUEST_LABEL_STATUS_CODES.failed,
      })
      .where(requestWhere(userNumericId, failure.requestClaim))
      .returning({ requestClaim: manual_request_labels.request_claim });
    return rows.length > 0;
  });
}
