import type { ClassifierOutput } from '@kilocode/auto-routing-contracts';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  MANUAL_REQUEST_LABEL_STEP_KIND_CODES,
  kilocode_users,
  manual_request_label_attempts,
  manual_request_labels,
  manual_request_origins,
  type WorkerDb,
} from '@kilocode/db';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import {
  claimToBytes,
  usageIdTime,
  MANUAL_REQUEST_LABEL_MINT_SKEW_MS,
  MANUAL_REQUEST_LABEL_USAGE_LAG_MS,
} from '@kilocode/db/manual-request-label-time';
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
import { TransactionRollbackError, and, between, eq, sql } from 'drizzle-orm';

type ManualRequestLabelDb = Pick<WorkerDb, 'transaction'>;
type WorkerTx = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
type ManualRequestLabelTx = Pick<WorkerTx, 'execute' | 'insert' | 'select' | 'update'>;

/**
 * `requestClaim` identifies one logical request across its attempts. The caller derives it as an
 * HMAC with a server-only key over input that includes the user, so a claim is unique across users
 * and the store's conflicts on it never cross users.
 */
export type ManualRequestKey = {
  kiloUserId: string;
  requestClaim: string;
  /** The first eligible attempt durably registered by the gateway for this claim.
   * The Worker verifies this mapping for every classify request, including retries. */
  firstUsageId: string;
};

type ClaimBase = ManualRequestKey & {
  sessionId: string;
  /** This delivery's gateway attempt. */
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

const WINDOW_MS = 35 * 24 * 60 * 60 * 1000;

// Raw UTF-16 code units inspected before the code-point cap. A model identity still undetermined
// at this bound is skipped rather than truncated.
const MODEL_RAW_SCAN_MAX_LENGTH = 1024;

function attemptTimes(attempt: ManualRequestAttempt) {
  const first = usageIdTime(attempt.firstUsageId);
  const current = usageIdTime(attempt.usageId);
  if (current < first || current - first > WINDOW_MS) return null;
  return {
    first: new Date(first).toISOString(),
    current: new Date(current).toISOString(),
    start: new Date(current - WINDOW_MS).toISOString(),
  };
}

function validId(id: string) {
  return id.isWellFormed() && !id.includes('\0');
}

function validClaimIds(claim: ManualRequestClaim) {
  if (!validId(claim.sessionId)) return false;
  const turn = claim.turnMessageId;
  if (turn == null) return claim.stepKind === 'tool_follow_up';
  return turn.length <= 500 && validId(turn) && turn.trim().length > 0;
}

// Stop at the capped output before the lock. Strip NUL before the cap and preserve whole code
// points, including astral characters, so the dictionary identity matches usage.
function modelName(model: string): string | null {
  const points: string[] = [];
  let scanned = 0;
  let index = 0;
  while (index < model.length) {
    if (scanned === MODEL_RAW_SCAN_MAX_LENGTH) return null;
    const unit = model.charCodeAt(index);
    const highSurrogate = unit >= 0xd800 && unit <= 0xdbff;
    if (highSurrogate && scanned === MODEL_RAW_SCAN_MAX_LENGTH - 1 && index + 1 < model.length) {
      return null;
    }
    const codePoint = model.codePointAt(index);
    if (codePoint === undefined) break;
    const width = codePoint > 0xffff ? 2 : 1;
    if (scanned + width > MODEL_RAW_SCAN_MAX_LENGTH) return null;
    scanned += width;
    index += width;
    const point = String.fromCodePoint(codePoint);
    if (point !== '\0') points.push(point.toWellFormed());
    if (points.length === LOOKUP_VALUE_MAX_LENGTH) break;
  }
  return points.join('');
}

async function usageModelId(db: ManualRequestLabelTx, value: string): Promise<number> {
  const id = (await resolveLookupIds(db, 'usage_model', [value])).get(value);
  if (id === undefined) throw new Error('usage_model lookup resolution failed');
  return id;
}

// Serialize label writes with account erasure, which holds this advisory lock exclusively while it
// soft-deletes the user and removes their rows. An earlier erasure completes before this read.
// A later erasure waits for our commit and then removes our rows. FOR SHARE also serializes
// ordinary account blocks. The worker needs UPDATE(id) with a trigger denying actual changes.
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
  if (!validId(kiloUserId)) return Promise.resolve(false);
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

function requestWhere(userNumericId: number, key: ManualRequestKey) {
  return and(
    eq(manual_request_labels.user_numeric_id, userNumericId),
    eq(manual_request_labels.request_claim, claimToBytes(key.requestClaim)),
    eq(manual_request_labels.created_at, new Date(usageIdTime(key.firstUsageId)).toISOString()),
    eq(manual_request_labels.first_usage_id, key.firstUsageId)
  );
}

// The two-int advisory namespace cannot overlap the bigint account-erasure key.
// Read in a separate statement after acquiring the lock so a wait sees the winner.
async function lockClaim(tx: ManualRequestLabelTx, claim: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('manual_request_labels'), hashtext(${claim}))`
  );
}

function validateClaim(claim: ManualRequestClaim) {
  const bytes = claimToBytes(claim.requestClaim);
  const times = attemptTimes(claim);
  if (!times || !validId(claim.kiloUserId) || !validClaimIds(claim)) return null;
  const session = claim.sessionId.slice(0, USAGE_SESSION_MAX_LENGTH);
  if (!validId(session)) return null;
  const model = modelName(claim.requestedModel);
  if (model === null) return null;
  return { bytes, times, session, model };
}

/** Only enter with a proven origin. Retries share the registered first_usage_id. */
export async function claimManualRequestLabel(
  db: ManualRequestLabelDb,
  claim: ManualRequestClaim
): Promise<boolean> {
  const validated = validateClaim(claim);
  if (!validated) return false;
  return claimValidatedRequestLabel(db, claim, validated);
}

function claimValidatedRequestLabel(
  db: ManualRequestLabelDb,
  claim: ManualRequestClaim,
  { bytes, times, session, model }: NonNullable<ReturnType<typeof validateClaim>>
): Promise<boolean> {
  return writeForUser(db, claim.kiloUserId, async (tx, userNumericId) => {
    await lockClaim(tx, claim.requestClaim);
    const [existing] = await tx
      .select({ createdAt: manual_request_labels.created_at })
      .from(manual_request_labels)
      .where(
        and(
          eq(manual_request_labels.request_claim, bytes),
          eq(manual_request_labels.user_numeric_id, userNumericId),
          between(manual_request_labels.created_at, times.start, times.current)
        )
      )
      .limit(1);
    if (existing) return false;
    const requestedModelId = await usageModelId(tx, model);
    const sessionNumericId = session ? await resolveUsageSessionId(tx, session) : null;
    const rows = await tx
      .insert(manual_request_labels)
      .values({
        request_claim: bytes,
        user_numeric_id: userNumericId,
        session_numeric_id: sessionNumericId,
        step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES[claim.stepKind],
        first_usage_id: claim.firstUsageId,
        created_at: times.first,
        requested_model_id: requestedModelId,
        status: MANUAL_REQUEST_LABEL_STATUS_CODES.claimed,
      })
      .onConflictDoNothing({
        target: [manual_request_labels.request_claim, manual_request_labels.created_at],
      })
      .returning({ requestClaim: manual_request_labels.request_claim });
    return rows.length > 0;
  });
}

/** Links one gateway attempt to its request; a repeated usage id keeps its first link. */
export async function recordManualRequestLabelAttempt(
  db: ManualRequestLabelDb,
  attempt: ManualRequestAttempt
): Promise<boolean> {
  const bytes = claimToBytes(attempt.requestClaim);
  const times = attemptTimes(attempt);
  if (!times) return false;
  return writeForUser(db, attempt.kiloUserId, async (tx, userNumericId) => {
    await lockClaim(tx, attempt.requestClaim);
    const [winner] = await tx
      .select({ createdAt: manual_request_labels.created_at })
      .from(manual_request_labels)
      .where(requestWhere(userNumericId, attempt))
      .limit(1);
    if (!winner) return false;
    const rows = await tx
      .insert(manual_request_label_attempts)
      .values({
        usage_id: attempt.usageId,
        user_numeric_id: userNumericId,
        request_claim: bytes,
        created_at: times.current,
        label_created_at: winner.createdAt,
      })
      .onConflictDoNothing({
        target: [manual_request_label_attempts.usage_id, manual_request_label_attempts.created_at],
      })
      .returning({ usageId: manual_request_label_attempts.usage_id });
    return rows.length > 0;
  });
}

/** Writes the label of a claimed request; false when it is missing or already settled. */
export async function writeManualRequestLabel(
  db: ManualRequestLabelDb,
  label: ManualRequestLabel
): Promise<boolean> {
  claimToBytes(label.requestClaim);
  usageIdTime(label.firstUsageId);
  const model = modelName(label.classifierModel);
  if (model === null) return false;
  return writeForUser(db, label.kiloUserId, async (tx, userNumericId) => {
    const classifierModelId = await usageModelId(tx, model);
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
      .where(
        and(
          requestWhere(userNumericId, label),
          eq(manual_request_labels.status, MANUAL_REQUEST_LABEL_STATUS_CODES.claimed)
        )
      )
      .returning({ requestClaim: manual_request_labels.request_claim });
    return rows.length > 0;
  });
}

/** Marks a claimed request failed; it keeps the claim, so a retry does not classify again. */
export async function markManualRequestLabelFailed(
  db: ManualRequestLabelDb,
  failure: ManualRequestFailure
): Promise<boolean> {
  claimToBytes(failure.requestClaim);
  usageIdTime(failure.firstUsageId);
  let model: string | null = null;
  if (failure.classifierModel) {
    const normalized = modelName(failure.classifierModel);
    if (normalized === null) return false;
    model = normalized;
  }
  return writeForUser(db, failure.kiloUserId, async (tx, userNumericId) => {
    const classifierModelId = model === null ? null : await usageModelId(tx, model);
    const rows = await tx
      .update(manual_request_labels)
      .set({
        classifier_model_id: classifierModelId,
        status: MANUAL_REQUEST_LABEL_STATUS_CODES.failed,
      })
      .where(
        and(
          requestWhere(userNumericId, failure),
          eq(manual_request_labels.status, MANUAL_REQUEST_LABEL_STATUS_CODES.claimed)
        )
      )
      .returning({ requestClaim: manual_request_labels.request_claim });
    return rows.length > 0;
  });
}

// A retry still records its attempt. A conflicting attempt must never leave a new
// orphan claim that prevents a later legitimate delivery from classifying.
export async function beginManualRequest(
  db: ManualRequestLabelDb,
  claim: ManualRequestClaim
): Promise<boolean> {
  const validated = validateClaim(claim);
  if (!validated) return false;
  // The signed attempt time determines the 35-day eligibility boundary. Bound delivery
  // separately so an old, valid proof cannot open a new write window when replayed.
  const deliveryLag = Date.now() - usageIdTime(claim.usageId);
  if (
    deliveryLag < -MANUAL_REQUEST_LABEL_MINT_SKEW_MS ||
    deliveryLag > MANUAL_REQUEST_LABEL_USAGE_LAG_MS
  )
    return false;
  try {
    return await db.transaction(async tx => {
      const userNumericId = await writableUserNumericId(tx, claim.kiloUserId);
      if (userNumericId === null) return false;
      const origins = manual_request_origins;
      const [origin] = await tx
        .select({ id: origins.first_usage_id })
        .from(origins)
        .where(
          and(
            eq(origins.request_claim, validated.bytes),
            eq(origins.user_numeric_id, userNumericId),
            eq(origins.first_usage_id, claim.firstUsageId)
          )
        );
      if (!origin) return false;
      const won = await claimValidatedRequestLabel(tx, claim, validated);
      const linked = await recordManualRequestLabelAttempt(tx, claim);
      if (won && !linked) return tx.rollback();
      return won;
    });
  } catch (error) {
    if (error instanceof TransactionRollbackError) return false;
    throw error;
  }
}
