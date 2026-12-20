import 'server-only';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { addDays } from 'date-fns';
import { and, eq, inArray, isNotNull, ne, notInArray, sql } from 'drizzle-orm';
import pLimit from 'p-limit';

import type { CodingPlanInventoryCredentialEnvelope } from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { getByokKmsContext } from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  createByokDataKey,
  encryptByokWithDataKey,
  type ByokDataKey,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import { codingPlanCredentialFingerprint } from '@/lib/coding-plans/credential-fingerprint';
import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import {
  CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
  createCodingPlanInventoryDataKey,
  openCodingPlanInventoryCredential,
  sealCodingPlanInventoryCredential,
} from '@/lib/coding-plans/inventory-credential-encryption';
import {
  getCodingPlanValidationResult,
  type CodingPlanCredentialValidationInput,
  type CodingPlanCredentialValidationResult,
  validateCodingPlanCredential,
} from '@/lib/coding-plans/inventory-validation';
import {
  getCodingPlanPrice,
  isCodingPlanDisabledForNewSignups,
  isCodingPlanId,
  type CodingPlanId,
} from '@/lib/coding-plans/pricing';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  byok_api_keys,
  coding_plan_availability_intents,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  coding_plan_terms,
  credit_transactions,
} from '@kilocode/db/schema';

const logInfo = sentryLogger('coding-plans', 'info');
const logError = sentryLogger('coding-plans', 'error');
const logWarning = sentryLogger('coding-plans', 'warning');

export class CodingPlanInventoryUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodingPlanInventoryUploadError';
  }
}

export class CodingPlanInventoryReplacementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodingPlanInventoryReplacementError';
  }
}

export class CodingPlanInventoryReductionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodingPlanInventoryReductionError';
  }
}

function inventoryReplacementError(message: string): CodingPlanInventoryReplacementError {
  return new CodingPlanInventoryReplacementError(message);
}

export class CodingPlanCredentialReassignmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodingPlanCredentialReassignmentError';
  }
}

function credentialReassignmentError(message: string): CodingPlanCredentialReassignmentError {
  return new CodingPlanCredentialReassignmentError(message);
}

function databaseConstraint(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    if ('constraint' in current && typeof current.constraint === 'string') {
      return current.constraint;
    }
    current = 'cause' in current ? current.cause : null;
  }
  return null;
}

// Credential validation calls the live provider API per key. Bound the fan-out so
// large inventory uploads finish within the request budget without overwhelming
// the upstream provider with one unbounded burst of requests.
const INVENTORY_VALIDATION_CONCURRENCY = 10;
const BYTEPLUS_INVENTORY_VALIDATION_CONCURRENCY = 2;
// Each uploaded credential gets its own KMS data key; bound the fan-out the same way.
const INVENTORY_DATA_KEY_CONCURRENCY = 10;

/** The credential columns a raw `RETURNING` clause yields for a claimed inventory row. */
type ClaimedInventoryCredential = {
  id: string;
  encrypted_api_key_envelope: CodingPlanInventoryCredentialEnvelope | null;
};

/**
 * Inventory a subscriber can be given: available, and holding a KMS envelope. A row without
 * one cannot be opened, so it is not stock for availability, the waitlist or a claim.
 */
const claimableInventory = and(
  eq(coding_plan_key_inventory.status, 'available'),
  isNotNull(coding_plan_key_inventory.encrypted_api_key_envelope)
);

/** An available inventory credential decrypted before the claiming transaction. */
type PreparedInventoryCredential = { row: ClaimedInventoryCredential; plaintext: string };

type PreparedInventoryClaim = {
  candidate: PreparedInventoryCredential | null;
  /** Rows whose credential did not open; the claim skips them so healthy stock is used. */
  unreadableIds: string[];
};

/** Rows tried before the claiming transaction when a credential does not open. */
const MAX_PREPARED_INVENTORY_CANDIDATES = 3;
/**
 * A refusal for one row's binding answers quickly, so trying the next row is cheap. A KMS
 * outage is slow to fail; once this much time has passed no further row is tried, and the
 * claim's own decrypt reports the outage.
 */
const PREPARED_INVENTORY_BUDGET_MS = 2_000;

/**
 * Decrypts one available credential of the plan before the claiming transaction, so the
 * KMS round trip does not run while the transaction holds the user, subscription and
 * inventory row locks. The claim prefers this row; when a concurrent claim took it, or it
 * changed, the claimed row is decrypted under the lock instead. A row whose credential
 * does not open is skipped, within a bound.
 */
async function prepareAvailableInventoryCredential(
  planId: string,
  providerId: string
): Promise<PreparedInventoryClaim> {
  const unreadableIds: string[] = [];
  const startedAt = Date.now();
  for (
    let attempt = 0;
    attempt < MAX_PREPARED_INVENTORY_CANDIDATES &&
    Date.now() - startedAt < PREPARED_INVENTORY_BUDGET_MS;
    attempt++
  ) {
    const [row] = await db
      .select({
        id: coding_plan_key_inventory.id,
        encrypted_api_key_envelope: coding_plan_key_inventory.encrypted_api_key_envelope,
      })
      .from(coding_plan_key_inventory)
      .where(
        and(
          eq(coding_plan_key_inventory.plan_id, planId),
          eq(coding_plan_key_inventory.provider_id, providerId),
          claimableInventory,
          unreadableIds.length > 0
            ? notInArray(coding_plan_key_inventory.id, unreadableIds)
            : undefined
        )
      )
      .limit(1);
    if (!row) break;
    try {
      const plaintext = await openCodingPlanInventoryCredential(row);
      if (plaintext !== null) return { candidate: { row, plaintext }, unreadableIds };
      logWarning('Coding plan inventory credential skipped: it does not decrypt', {
        inventoryKeyId: row.id,
      });
    } catch (error) {
      if (!(error instanceof CredentialKmsError)) throw error;
      logWarning('Coding plan inventory credential skipped: KMS did not open its envelope', {
        inventoryKeyId: row.id,
        error: error.causeName,
      });
    }
    unreadableIds.push(row.id);
  }
  return { candidate: null, unreadableIds };
}

/** Raw SQL that keeps a claim off the rows `prepareAvailableInventoryCredential` skipped. */
function excludeUnreadableInventory(unreadableIds: string[]) {
  return unreadableIds.length > 0
    ? sql`AND id NOT IN (${sql.join(
        unreadableIds.map(id => sql`${id}::uuid`),
        sql`, `
      )})`
    : sql``;
}

/**
 * Claims one available inventory row for `userId`, preferring the pre-decrypted candidate when
 * there is one. The candidate is claimed with a primary-key lookup so PostgreSQL does not scan
 * and sort all available rows; when it is absent or no longer claimable (concurrently claimed,
 * locked, cleared, or moved to another plan/provider), an unsorted LIMIT 1 lookup backs off to
 * the next available row without blocking on the candidate.
 */
async function claimAvailableInventoryCredential(
  tx: DrizzleTransaction,
  input: { planId: string; providerId: string; userId: string },
  prepared: PreparedInventoryClaim
): Promise<ClaimedInventoryCredential | null> {
  const candidateId = prepared.candidate?.row.id;
  if (candidateId !== undefined) {
    const { rows } = await tx.execute<ClaimedInventoryCredential>(sql`
      UPDATE coding_plan_key_inventory
      SET status = 'assigned',
          assigned_to_user_id = ${input.userId},
          assigned_at = now(),
          updated_at = now()
      WHERE id = (
        SELECT id FROM coding_plan_key_inventory
        WHERE id = ${candidateId}::uuid
          AND plan_id = ${input.planId}
          AND provider_id = ${input.providerId}
          AND status = 'available'
          AND encrypted_api_key_envelope IS NOT NULL
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, encrypted_api_key_envelope
    `);
    if (rows[0]) return rows[0];
  }

  const { rows } = await tx.execute<ClaimedInventoryCredential>(sql`
    UPDATE coding_plan_key_inventory
    SET status = 'assigned',
        assigned_to_user_id = ${input.userId},
        assigned_at = now(),
        updated_at = now()
    WHERE id = (
      SELECT id FROM coding_plan_key_inventory
      WHERE plan_id = ${input.planId}
        AND provider_id = ${input.providerId}
        AND status = 'available'
        AND encrypted_api_key_envelope IS NOT NULL
        ${excludeUnreadableInventory(prepared.unreadableIds)}
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, encrypted_api_key_envelope
  `);
  return rows[0] ?? null;
}

/**
 * The plaintext of the row a claim locked: the prepared plaintext while the row still holds
 * the exact ciphertext it was decrypted from, and otherwise a decrypt under the lock.
 */
async function openClaimedInventoryCredential(
  claimed: ClaimedInventoryCredential,
  prepared: PreparedInventoryClaim
): Promise<string | null> {
  const candidate = prepared.candidate;
  if (
    candidate &&
    claimed.id === candidate.row.id &&
    isDeepStrictEqual(claimed.encrypted_api_key_envelope, candidate.row.encrypted_api_key_envelope)
  ) {
    return candidate.plaintext;
  }
  return await openCodingPlanInventoryCredential(claimed);
}

type CancellationReason =
  | 'user_canceled'
  | 'insufficient_credits'
  | 'account_deleted'
  | 'administrative_termination';

type SubscriptionOutcome = {
  subscriptionId: string;
  charged: boolean;
};

export type CodingPlanUsageAssignmentContext =
  | { providerId: 'minimax'; apiKey: string }
  | { providerId: 'byteplus-coding'; seatId: string };

export async function getAssignedCodingPlanUsageContext(input: {
  inventoryId: string;
  userId: string;
  planId: string;
  providerId: string;
}): Promise<CodingPlanUsageAssignmentContext | null> {
  const [assignment] = await db
    .select({
      id: coding_plan_key_inventory.id,
      planId: coding_plan_key_inventory.plan_id,
      providerId: coding_plan_key_inventory.provider_id,
      status: coding_plan_key_inventory.status,
      assignedToUserId: coding_plan_key_inventory.assigned_to_user_id,
      encryptedApiKeyEnvelope: coding_plan_key_inventory.encrypted_api_key_envelope,
      upstreamUsageId: coding_plan_key_inventory.upstream_usage_id,
    })
    .from(coding_plan_key_inventory)
    .where(eq(coding_plan_key_inventory.id, input.inventoryId))
    .limit(1);
  if (
    !assignment ||
    assignment.status !== 'assigned' ||
    assignment.assignedToUserId !== input.userId ||
    assignment.planId !== input.planId ||
    assignment.providerId !== input.providerId
  ) {
    return null;
  }

  if (assignment.providerId === 'byteplus-coding') {
    return assignment.upstreamUsageId
      ? { providerId: 'byteplus-coding', seatId: assignment.upstreamUsageId }
      : null;
  }

  if (assignment.providerId !== 'minimax' || !assignment.encryptedApiKeyEnvelope) return null;
  try {
    const apiKey = await openCodingPlanInventoryCredential({
      id: assignment.id,
      encrypted_api_key_envelope: assignment.encryptedApiKeyEnvelope,
    });
    return apiKey === null ? null : { providerId: 'minimax', apiKey };
  } catch (error) {
    logError('Coding plan usage credential could not be decrypted', {
      error: error instanceof Error ? error.name : 'UnknownError',
    });
    return null;
  }
}

// Kept for callers that need the direct MiniMax managed credential. BytePlus
// usage deliberately uses getAssignedCodingPlanUsageContext so its inference
// key is never decrypted for a quota request.
export async function getAssignedCodingPlanApiKey(input: {
  inventoryId: string;
  userId: string;
  planId: string;
  providerId: string;
}): Promise<string | null> {
  const context = await getAssignedCodingPlanUsageContext(input);
  return context?.providerId === 'minimax' ? context.apiKey : null;
}

function idempotencyFingerprint(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey).digest('hex');
}

async function evaluateUsageBonus(userId: string): Promise<void> {
  try {
    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: userId,
      nowIso: new Date().toISOString(),
    });
  } catch (error) {
    logError('Kilo Pass bonus evaluation failed after coding plan charge', {
      user_id: userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function subscribeToCodingPlan(
  userId: string,
  planId: string,
  idempotencyKey: string
): Promise<{ subscriptionId: string }> {
  const plan = getCodingPlanPrice(planId);
  if (!plan) {
    throw new Error(`Plan "${planId}" is not available as a coding plan.`);
  }

  const requestKey = idempotencyFingerprint(idempotencyKey);
  // The data key request carries no plaintext, so it is issued before the transaction to
  // keep the network call from holding the user's kilocode_users row lock. A purchase that
  // later fails or replays an idempotent request leaves this data key unused.
  const installedByokKeyId = crypto.randomUUID();
  const byokDataKey = await createByokDataKey({
    context: {
      key_id: installedByokKeyId,
      owner_type: 'user',
      owner_id: userId,
      provider_id: plan.providerId,
    },
    actorUserId: userId,
  });
  const prepared = await prepareAvailableInventoryCredential(plan.planId, plan.providerId);
  const outcome = await db.transaction(async tx => {
    await reconcileCreditExpirationsInTransaction({ type: 'user', id: userId }, tx, new Date(), {
      onlyIfDue: true,
    });
    const { rows: lockedUsers } = await tx.execute<{
      total_microdollars_acquired: string;
      microdollars_used: string;
    }>(sql`
      SELECT total_microdollars_acquired, microdollars_used
      FROM kilocode_users
      WHERE id = ${userId}
      FOR UPDATE
    `);
    const lockedUser = lockedUsers[0];
    if (!lockedUser) {
      throw new Error('User not found');
    }

    const [priorTerm] = await tx
      .select({ subscriptionId: coding_plan_terms.subscription_id })
      .from(coding_plan_terms)
      .where(
        and(
          eq(coding_plan_terms.user_id, userId),
          eq(coding_plan_terms.plan_id, plan.planId),
          eq(coding_plan_terms.idempotency_key, requestKey)
        )
      )
      .limit(1);
    if (priorTerm) {
      return {
        subscriptionId: priorTerm.subscriptionId,
        charged: false,
      } satisfies SubscriptionOutcome;
    }

    if (isCodingPlanDisabledForNewSignups(plan.planId)) {
      throw new Error(`${plan.providerName} ${plan.name} is not currently accepting new signups.`);
    }

    const [liveSubscription] = await tx
      .select()
      .from(coding_plan_subscriptions)
      .where(
        and(
          eq(coding_plan_subscriptions.user_id, userId),
          eq(coding_plan_subscriptions.provider_id, plan.providerId),
          inArray(coding_plan_subscriptions.status, ['active', 'past_due'])
        )
      )
      .limit(1);

    if (liveSubscription) {
      throw new Error(
        `${plan.providerName} Coding Plan already has a live subscription. Cancel the current plan and wait until access ends before subscribing to another ${plan.providerName} Coding Plan.`
      );
    }

    const [existingProviderKey] = await tx
      .select({ id: byok_api_keys.id })
      .from(byok_api_keys)
      .where(
        and(eq(byok_api_keys.kilo_user_id, userId), eq(byok_api_keys.provider_id, plan.providerId))
      )
      .limit(1);
    if (existingProviderKey) {
      throw new Error(
        `Remove your existing ${plan.providerName} BYOK key from /byok before subscribing to a ${plan.providerName} Coding Plan.`
      );
    }

    const periodStart = new Date();
    const periodEnd = addDays(periodStart, plan.billingPeriodDays);
    const periodStartIso = periodStart.toISOString();
    const periodEndIso = periodEnd.toISOString();
    const transactionId = crypto.randomUUID();

    const { rows: chargedUsers } = await tx.execute<{ microdollars_used: string }>(sql`
      UPDATE kilocode_users
      SET microdollars_used = microdollars_used + ${plan.costMicrodollars}
      WHERE id = ${userId}
        AND total_microdollars_acquired - microdollars_used >= ${plan.costMicrodollars}
      RETURNING microdollars_used
    `);
    if (chargedUsers.length === 0) {
      throw new Error('Insufficient credit balance for this coding plan purchase.');
    }

    await tx.insert(credit_transactions).values({
      id: transactionId,
      kilo_user_id: userId,
      amount_microdollars: -plan.costMicrodollars,
      is_free: false,
      description: `Coding plan: ${plan.providerName} ${plan.name}`,
      credit_category: `coding-plan:${plan.planId}:${requestKey}`,
      check_category_uniqueness: true,
      original_baseline_microdollars_used: Number(lockedUser.microdollars_used),
      created_at: periodStartIso,
    });
    const inventoryKey = await claimAvailableInventoryCredential(
      tx,
      { planId: plan.planId, providerId: plan.providerId, userId },
      prepared
    );
    // A KMS failure rolls the purchase back before anything is charged.
    const plaintext = inventoryKey
      ? await openClaimedInventoryCredential(inventoryKey, prepared)
      : null;
    if (!inventoryKey || plaintext === null) {
      throw new Error(`No managed credential is available for plan "${plan.planId}".`);
    }

    const [installedByok] = await tx
      .insert(byok_api_keys)
      .values({
        id: installedByokKeyId,
        kilo_user_id: userId,
        organization_id: null,
        provider_id: plan.providerId,
        encrypted_api_key_envelope: encryptByokWithDataKey(plaintext, byokDataKey),
        management_source: 'coding_plan',
        created_by: userId,
      })
      .onConflictDoNothing()
      .returning({ id: byok_api_keys.id });
    if (!installedByok) {
      throw new Error(
        `Remove your existing ${plan.providerName} BYOK key from /byok before subscribing to a ${plan.providerName} Coding Plan.`
      );
    }

    const subscriptionId = crypto.randomUUID();
    await tx.insert(coding_plan_subscriptions).values({
      id: subscriptionId,
      user_id: userId,
      plan_id: plan.planId,
      provider_id: plan.providerId,
      key_inventory_id: inventoryKey.id,
      installed_byok_key_id: installedByok.id,
      status: 'active',
      cost_microdollars: plan.costMicrodollars,
      billing_period_days: plan.billingPeriodDays,
      current_period_start: periodStartIso,
      current_period_end: periodEndIso,
      credit_renewal_at: periodEndIso,
    });
    await tx.insert(coding_plan_terms).values({
      subscription_id: subscriptionId,
      user_id: userId,
      plan_id: plan.planId,
      kind: 'activation',
      idempotency_key: requestKey,
      period_start: periodStartIso,
      period_end: periodEndIso,
      cost_microdollars: plan.costMicrodollars,
      credit_transaction_id: transactionId,
    });
    await tx
      .delete(coding_plan_availability_intents)
      .where(
        and(
          eq(coding_plan_availability_intents.user_id, userId),
          eq(coding_plan_availability_intents.plan_id, plan.planId)
        )
      );
    return { subscriptionId, charged: true } satisfies SubscriptionOutcome;
  });

  if (outcome.charged) {
    await evaluateUsageBonus(userId);
  }
  logInfo('Coding plan purchase processed', {
    user_id: userId,
    planId: plan.planId,
    subscriptionId: outcome.subscriptionId,
    charged: outcome.charged,
  });
  return { subscriptionId: outcome.subscriptionId };
}

export async function cancelCodingPlanSubscription(
  userId: string,
  subscriptionId: string
): Promise<void> {
  const result = await db
    .update(coding_plan_subscriptions)
    .set({ cancel_at_period_end: true })
    .where(
      and(
        eq(coding_plan_subscriptions.id, subscriptionId),
        eq(coding_plan_subscriptions.user_id, userId),
        eq(coding_plan_subscriptions.status, 'active')
      )
    );
  if ((result.rowCount ?? 0) === 0) {
    throw new Error('No active subscription found.');
  }
  logInfo('Coding plan cancellation scheduled', { user_id: userId, subscriptionId });
}

export async function terminateCodingPlanImmediately(
  subscriptionId: string,
  reason: CancellationReason = 'administrative_termination'
): Promise<void> {
  await db.transaction(async tx => {
    // Lock the subscription row before reading it so this can't act on a
    // stale installed_byok_key_id / key_inventory_id snapshot if it races
    // with a concurrent credential reassignment for the same subscription.
    const [subscription] = await tx
      .select({
        id: coding_plan_subscriptions.id,
        status: coding_plan_subscriptions.status,
        installed_byok_key_id: coding_plan_subscriptions.installed_byok_key_id,
        key_inventory_id: coding_plan_subscriptions.key_inventory_id,
      })
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, subscriptionId))
      .for('update');
    if (!subscription || (subscription.status !== 'active' && subscription.status !== 'past_due')) {
      throw new Error('No live subscription found.');
    }

    await tx
      .update(coding_plan_subscriptions)
      .set({
        status: 'canceled',
        canceled_at: sql`now()`,
        cancellation_reason: reason,
        installed_byok_key_id: null,
        cancel_at_period_end: false,
        past_due_started_at: null,
        payment_grace_expires_at: null,
        auto_top_up_attempted_for_due: null,
      })
      .where(eq(coding_plan_subscriptions.id, subscription.id));
    if (subscription.installed_byok_key_id) {
      await tx
        .delete(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.id, subscription.installed_byok_key_id),
            eq(byok_api_keys.management_source, 'coding_plan')
          )
        );
    }
    if (subscription.key_inventory_id) {
      await tx
        .update(coding_plan_key_inventory)
        .set({
          status: 'revocation_pending',
          ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
          revocation_requested_at: sql`now()`,
          last_revocation_error: null,
        })
        .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id));
    }
  });

  logInfo('Coding plan local access terminated; credential revocation pending', {
    subscriptionId,
    reason,
  });
}

// Moves a live subscription off its currently assigned credential onto the
// next available one from the pool for the same plan/provider, then queues
// the vacated credential for manual upstream revocation. Unlike
// replaceInventoryCredential, this never requires an admin to supply key
// material: the pooled credential is decrypted server-side and re-encrypted
// straight into the existing installed BYOK row, so plaintext never leaves
// the transaction. Nothing here touches billing fields (cost, period dates,
// renewal, status) on coding_plan_subscriptions.
export async function reassignSubscriptionCredential(
  subscriptionId: string,
  adminUserId: string
): Promise<{ inventoryKeyId: string }> {
  // The data key request carries no plaintext, so it is issued before the transaction to
  // keep the network call from holding the subscription and inventory row locks. The
  // identifiers it binds to are re-checked under the lock.
  const [preview] = await db
    .select({
      userId: coding_plan_subscriptions.user_id,
      planId: coding_plan_subscriptions.plan_id,
      providerId: coding_plan_subscriptions.provider_id,
      installedByokKeyId: coding_plan_subscriptions.installed_byok_key_id,
    })
    .from(coding_plan_subscriptions)
    .where(eq(coding_plan_subscriptions.id, subscriptionId))
    .limit(1);
  const prepared: PreparedInventoryClaim = preview
    ? await prepareAvailableInventoryCredential(preview.planId, preview.providerId)
    : { candidate: null, unreadableIds: [] };
  let byokDataKey: ByokDataKey | null = null;
  if (preview?.installedByokKeyId) {
    try {
      byokDataKey = await createByokDataKey({
        context: {
          key_id: preview.installedByokKeyId,
          owner_type: 'user',
          owner_id: preview.userId,
          provider_id: preview.providerId,
        },
        actorUserId: adminUserId,
      });
    } catch (error) {
      logError('Coding plan credential reassignment could not create a data key', {
        subscriptionId,
        message: error instanceof Error ? error.message : undefined,
      });
      throw credentialReassignmentError(
        'Unable to create an encryption key for the credential. Try again.'
      );
    }
  }

  try {
    const { newInventoryId, previousInventoryId } = await db.transaction(async tx => {
      // Lock the subscription row before reading it so a concurrent
      // cancellation/termination can't act on a stale key_inventory_id /
      // installed_byok_key_id snapshot while this reassignment is in
      // flight (and vice versa) - whichever transaction locks the row
      // first always sees, and leaves, consistent data for the other.
      const [subscription] = await tx
        .select({
          id: coding_plan_subscriptions.id,
          userId: coding_plan_subscriptions.user_id,
          status: coding_plan_subscriptions.status,
          planId: coding_plan_subscriptions.plan_id,
          providerId: coding_plan_subscriptions.provider_id,
          keyInventoryId: coding_plan_subscriptions.key_inventory_id,
          installedByokKeyId: coding_plan_subscriptions.installed_byok_key_id,
        })
        .from(coding_plan_subscriptions)
        .where(eq(coding_plan_subscriptions.id, subscriptionId))
        .for('update');
      if (
        !subscription ||
        (subscription.status !== 'active' && subscription.status !== 'past_due')
      ) {
        throw new Error('No live subscription found.');
      }
      const previousInventoryId = subscription.keyInventoryId;
      const installedByokKeyId = subscription.installedByokKeyId;
      if (!previousInventoryId || !installedByokKeyId) {
        throw credentialReassignmentError('Subscription has no assigned credential to reassign.');
      }
      if (
        !byokDataKey ||
        installedByokKeyId !== preview?.installedByokKeyId ||
        subscription.userId !== preview.userId ||
        subscription.providerId !== preview.providerId
      ) {
        throw credentialReassignmentError(
          'Subscription changed during reassignment. Refresh and try again.'
        );
      }

      const { rows: lockedRows } = await tx.execute<{ id: string; status: string }>(sql`
        SELECT id, status FROM coding_plan_key_inventory
        WHERE id = ${previousInventoryId}
        FOR UPDATE
      `);
      const locked = lockedRows[0];
      if (!locked || locked.status !== 'assigned') {
        throw credentialReassignmentError('Credential is not eligible for reassignment.');
      }

      const claimed = await claimAvailableInventoryCredential(
        tx,
        {
          planId: subscription.planId,
          providerId: subscription.providerId,
          userId: subscription.userId,
        },
        prepared
      );
      const plaintext = claimed ? await openClaimedInventoryCredential(claimed, prepared) : null;
      if (!claimed || plaintext === null) {
        throw credentialReassignmentError(
          `No available credential in the pool for plan "${subscription.planId}".`
        );
      }

      const byokUpdateResult = await tx
        .update(byok_api_keys)
        .set({ encrypted_api_key_envelope: encryptByokWithDataKey(plaintext, byokDataKey) })
        .where(
          and(
            eq(byok_api_keys.id, installedByokKeyId),
            eq(byok_api_keys.management_source, 'coding_plan')
          )
        );
      if ((byokUpdateResult.rowCount ?? 0) === 0) {
        throw credentialReassignmentError(
          'Subscription credential could not be updated; it may have just been removed.'
        );
      }

      await tx
        .update(coding_plan_subscriptions)
        .set({ key_inventory_id: claimed.id })
        .where(eq(coding_plan_subscriptions.id, subscription.id));

      await tx
        .update(coding_plan_key_inventory)
        .set({
          status: 'revocation_pending',
          ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
          revocation_requested_at: sql`now()`,
          last_revocation_error: null,
        })
        .where(eq(coding_plan_key_inventory.id, previousInventoryId));

      return { newInventoryId: claimed.id, previousInventoryId };
    });

    logInfo('Coding plan subscription credential reassigned from pool', {
      subscriptionId,
      previousInventoryId,
      newInventoryId,
      adminUserId,
    });

    return { inventoryKeyId: newInventoryId };
  } catch (error) {
    if (error instanceof CodingPlanCredentialReassignmentError) throw error;
    if (error instanceof Error && error.message === 'No live subscription found.') throw error;
    throw credentialReassignmentError(
      'Unable to reassign the subscription credential due to a database error.'
    );
  }
}

type InventoryCredentialValidator = (
  input: CodingPlanCredentialValidationInput
) => Promise<CodingPlanCredentialValidationResult | boolean>;

type InventoryUploadOptions = {
  validateCredential?: InventoryCredentialValidator;
};

type InventoryCredentialEntry = {
  apiKey: string;
  upstreamPlanId: string;
};

function parseInventoryCredentialEntry(
  entry: string,
  providerId: string
): InventoryCredentialEntry {
  const identifierLabel =
    providerId === 'byteplus-coding' ? 'assigned BytePlus username' : 'upstream plan id';
  const format = `<api key>::<${identifierLabel}>`;
  const segments = entry.split('::');
  if (segments.length !== 2) {
    throw new Error(`Each inventory entry must use the format ${format}.`);
  }

  const [rawApiKey, rawUpstreamPlanId] = segments;
  const apiKey = rawApiKey?.trim();
  const upstreamPlanId = rawUpstreamPlanId?.trim();
  if (!apiKey || !upstreamPlanId) {
    throw new Error(`Each inventory entry must use the format ${format}.`);
  }

  return { apiKey, upstreamPlanId };
}

export async function uploadKeysToInventory(
  providerId: string,
  planId: CodingPlanId,
  rawEntries: string[],
  adminUserId: string,
  options: InventoryUploadOptions = {}
): Promise<{ inserted: number }> {
  const plan = getCodingPlanPrice(planId);
  if (!plan) {
    throw new Error(`Plan "${planId}" is not available as a coding plan.`);
  }
  if (plan.providerId !== providerId) {
    throw new Error(`Plan "${planId}" does not match provider "${providerId}".`);
  }
  const fingerprintKey = await readServerSecret('BYOK_ENCRYPTION_KEY');
  if (!fingerprintKey) {
    throw new Error('BYOK encryption is not configured');
  }

  const entries = rawEntries.map(entry => parseInventoryCredentialEntry(entry, providerId));
  const validateCredential = options.validateCredential ?? validateCodingPlanCredential;
  const limit = pLimit(
    providerId === 'byteplus-coding'
      ? BYTEPLUS_INVENTORY_VALIDATION_CONCURRENCY
      : INVENTORY_VALIDATION_CONCURRENCY
  );
  const validationResults = await Promise.all(
    entries.map(entry =>
      limit(() =>
        validateCredential({
          apiKey: entry.apiKey,
          planId: plan.planId,
          providerId: plan.providerId,
          upstreamPlanId: entry.upstreamPlanId,
        })
      )
    )
  );
  const normalizedResults = validationResults.map(getCodingPlanValidationResult);
  if (
    normalizedResults.some(
      result => !result.valid || (providerId === 'byteplus-coding' && !result.upstreamUsageId)
    )
  ) {
    throw new Error(
      `One or more ${plan.providerName} credentials failed validation. Confirm plan access and supported model behavior, then try again.`
    );
  }

  // Every row's data key is bound to its id, so the ids are chosen here and the keys are
  // created before the transaction.
  const inventoryIds = entries.map(() => crypto.randomUUID());
  const dataKeyLimit = pLimit(INVENTORY_DATA_KEY_CONCURRENCY);
  let dataKeys: ByokDataKey[];
  try {
    dataKeys = await Promise.all(
      inventoryIds.map(id => dataKeyLimit(() => createCodingPlanInventoryDataKey(id, adminUserId)))
    );
  } catch (error) {
    logError('Coding plan inventory upload could not create data keys', {
      planId,
      error: error instanceof Error ? error.name : 'UnknownError',
    });
    throw new CodingPlanInventoryUploadError(
      'Unable to create encryption keys for the credentials. Try again.'
    );
  }

  let inserted: number;
  try {
    inserted = await db.transaction(async tx => {
      const result = await tx
        .insert(coding_plan_key_inventory)
        .values(
          entries.map((entry, index) => ({
            id: inventoryIds[index],
            plan_id: plan.planId,
            provider_id: providerId,
            upstream_plan_id: entry.upstreamPlanId,
            upstream_usage_id: normalizedResults[index]?.upstreamUsageId ?? null,
            ...sealCodingPlanInventoryCredential(entry.apiKey, dataKeys[index]),
            credential_fingerprint: codingPlanCredentialFingerprint(fingerprintKey, entry.apiKey),
            status: 'available' as const,
          }))
        )
        .onConflictDoNothing({ target: coding_plan_key_inventory.credential_fingerprint });
      const insertedCount = result.rowCount ?? 0;
      if (insertedCount !== entries.length) {
        throw new Error('One or more managed credentials are already present in inventory.');
      }
      return insertedCount;
    });
  } catch (error) {
    if (error instanceof CodingPlanInventoryUploadError) throw error;
    if (error instanceof Error && error.message.includes('already present in inventory')) {
      throw new CodingPlanInventoryUploadError(error.message);
    }
    if (databaseConstraint(error) === 'UQ_coding_plan_key_inv_provider_usage_id') {
      throw new CodingPlanInventoryUploadError(
        'One or more BytePlus seats are already attached to inventory.'
      );
    }
    throw new CodingPlanInventoryUploadError(
      'Unable to store Coding Plan inventory due to a database error.'
    );
  }

  logInfo('Validated managed credentials uploaded to coding plan inventory', {
    planId,
    count: inserted,
  });
  return { inserted };
}

export async function getAvailableCodingPlanIds(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ planId: coding_plan_key_inventory.plan_id })
    .from(coding_plan_key_inventory)
    .where(claimableInventory);
  return rows.map(row => row.planId);
}

export async function getCodingPlanAvailabilityIntentPlanIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ planId: coding_plan_availability_intents.plan_id })
    .from(coding_plan_availability_intents)
    .where(eq(coding_plan_availability_intents.user_id, userId));
  return rows.map(row => row.planId);
}

export async function getCodingPlanAvailabilityIntentCounts(): Promise<
  Array<{ planId: string; count: number }>
> {
  const { rows } = await db.execute<{ plan_id: string; count: string }>(sql`
    SELECT intents.plan_id, COUNT(DISTINCT intents.user_id) AS count
    FROM coding_plan_availability_intents AS intents
    WHERE NOT EXISTS (
      SELECT 1
      FROM coding_plan_terms AS terms
      WHERE terms.user_id = intents.user_id
        AND terms.plan_id = intents.plan_id
        AND terms.kind = 'activation'
        AND terms.created_at >= intents.created_at
    )
    GROUP BY intents.plan_id
    ORDER BY intents.plan_id
  `);
  return rows.map(row => ({ planId: row.plan_id, count: Number.parseInt(row.count, 10) }));
}

export async function requestCodingPlanAvailabilityNotification(
  userId: string,
  planId: CodingPlanId
): Promise<{ requested: true }> {
  const plan = getCodingPlanPrice(planId);
  if (!plan) {
    throw new Error(`Plan "${planId}" is not available as a coding plan.`);
  }
  if (isCodingPlanDisabledForNewSignups(plan.planId)) {
    throw new Error(`${plan.providerName} ${plan.name} is not currently accepting new signups.`);
  }

  return db.transaction(async tx => {
    const [availableCredential] = await tx
      .select({ id: coding_plan_key_inventory.id })
      .from(coding_plan_key_inventory)
      .where(and(eq(coding_plan_key_inventory.plan_id, plan.planId), claimableInventory))
      .limit(1);
    if (availableCredential) {
      throw new Error(`${plan.providerName} ${plan.name} is currently available.`);
    }

    await tx
      .insert(coding_plan_availability_intents)
      .values({ user_id: userId, plan_id: plan.planId })
      .onConflictDoNothing();
    return { requested: true };
  });
}

export async function getKeyInventoryCounts(
  planId?: CodingPlanId
): Promise<Array<{ providerId: string; planId: string; status: string; count: number }>> {
  const { rows } = await db.execute<{
    provider_id: string;
    plan_id: string;
    status: string;
    count: string;
  }>(sql`
    SELECT provider_id, plan_id, status, COUNT(*) AS count
    FROM coding_plan_key_inventory
    ${planId ? sql`WHERE plan_id = ${planId}` : sql``}
    GROUP BY provider_id, plan_id, status
    ORDER BY provider_id, plan_id, status
  `);
  return rows.map(row => ({
    providerId: row.provider_id,
    planId: row.plan_id,
    status: row.status,
    count: Number.parseInt(row.count, 10),
  }));
}

export async function queueAvailableInventoryForRevocation(
  planId: CodingPlanId,
  count: number,
  adminUserId: string
): Promise<{ queued: Array<{ id: string; upstreamPlanId: string }> }> {
  const plan = getCodingPlanPrice(planId);
  if (!plan) {
    throw new CodingPlanInventoryReductionError(
      `Plan "${planId}" is not available as a coding plan.`
    );
  }

  // Claims up to `count` unassigned, never-issued rows the same way
  // subscribeToCodingPlan claims one: a raw UPDATE against a
  // WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) subquery, generalized
  // from LIMIT 1 to LIMIT count; SKIP LOCKED lets this run safely alongside
  // a concurrent subscribe claiming a row for the same plan. Claimed rows
  // move into the same revocation_pending state that
  // terminateCodingPlanImmediately and the billing-lifecycle-cron sweeps
  // use, so they surface in the existing Pending Key Rotation queue with
  // their retained upstream_plan_id for a human to deprovision in the
  // provider's own console and confirm with Revoke/Replace; no separate
  // admin queue is needed for this. Raw SQL bypasses Drizzle's
  // $onUpdateFn, so updated_at is set explicitly here, matching
  // subscribeToCodingPlan's claim query. assigned_to_user_id and
  // assigned_at exclude anything already assigned, and the NOT EXISTS check
  // only counts *live* (non-canceled) subscriptions, since a row recycled
  // back to "available" via replaceManualCredentialRevocation can still
  // carry a stale key_inventory_id pointer from its old, now-canceled
  // subscription. ORDER BY created_at ASC claims the oldest stock first.
  const { rows } = await db.execute<{ id: string; upstream_plan_id: string }>(sql`
    UPDATE coding_plan_key_inventory
    SET status = 'revocation_pending',
        encrypted_api_key_envelope = NULL,
        revocation_requested_at = now(),
        updated_at = now()
    WHERE id IN (
      SELECT id
      FROM coding_plan_key_inventory
      WHERE plan_id = ${plan.planId}
        AND status = 'available'
        AND assigned_to_user_id IS NULL
        AND assigned_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM coding_plan_subscriptions
          WHERE coding_plan_subscriptions.key_inventory_id = coding_plan_key_inventory.id
            AND coding_plan_subscriptions.status != 'canceled'
        )
      ORDER BY created_at ASC
      LIMIT ${count}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, upstream_plan_id
  `);

  const queued = rows.map(row => ({ id: row.id, upstreamPlanId: row.upstream_plan_id }));
  logInfo('Coding plan available inventory queued for manual revocation', {
    planId: plan.planId,
    requested: count,
    queued: queued.length,
    adminUserId,
  });
  return { queued };
}

export async function adminCancelCodingPlanSubscription(subscriptionId: string): Promise<void> {
  const result = await db
    .update(coding_plan_subscriptions)
    .set({ cancel_at_period_end: true })
    .where(
      and(
        eq(coding_plan_subscriptions.id, subscriptionId),
        eq(coding_plan_subscriptions.status, 'active')
      )
    );
  if ((result.rowCount ?? 0) === 0) {
    throw new Error('No active subscription found.');
  }
  logInfo('Coding plan admin cancellation scheduled', { subscriptionId });
}

export async function extendCodingPlanSubscriptionPeriod(
  subscriptionId: string,
  days: number,
  adminUserId: string
): Promise<{ currentPeriodEnd: string; creditRenewalAt: string }> {
  const result = await db.transaction(async tx => {
    const { rows: lockedRows } = await tx.execute<{
      id: string;
      user_id: string;
      plan_id: string;
      current_period_end: string;
    }>(sql`
      SELECT id, user_id, plan_id, current_period_end
      FROM coding_plan_subscriptions
      WHERE id = ${subscriptionId}
        AND status = 'active'
      FOR UPDATE
    `);
    const locked = lockedRows[0];
    if (!locked) {
      throw new Error('No active subscription found.');
    }

    const [updated] = await tx
      .update(coding_plan_subscriptions)
      .set({
        current_period_end: sql`${coding_plan_subscriptions.current_period_end} + make_interval(days => ${days})`,
        credit_renewal_at: sql`${coding_plan_subscriptions.credit_renewal_at} + make_interval(days => ${days})`,
      })
      .where(
        and(
          eq(coding_plan_subscriptions.id, subscriptionId),
          eq(coding_plan_subscriptions.status, 'active')
        )
      )
      .returning({
        currentPeriodEnd: coding_plan_subscriptions.current_period_end,
        creditRenewalAt: coding_plan_subscriptions.credit_renewal_at,
      });
    if (!updated) {
      throw new Error('No active subscription found.');
    }

    const transactionId = crypto.randomUUID();
    const occurredAt = new Date().toISOString();
    const description = `Coding plan extension: ${days} additional day${days === 1 ? '' : 's'}`;
    await tx.insert(credit_transactions).values({
      id: transactionId,
      kilo_user_id: locked.user_id,
      amount_microdollars: 0,
      is_free: true,
      description,
      credit_category: `coding-plan:extension:${subscriptionId}:${transactionId}`,
      created_by_kilo_user_id: adminUserId,
      created_at: occurredAt,
    });
    await tx.insert(coding_plan_terms).values({
      subscription_id: subscriptionId,
      user_id: locked.user_id,
      plan_id: locked.plan_id,
      kind: 'extension',
      idempotency_key: `extension:${subscriptionId}:${transactionId}`,
      period_start: locked.current_period_end,
      period_end: updated.currentPeriodEnd,
      cost_microdollars: 0,
      credit_transaction_id: transactionId,
      created_at: occurredAt,
    });

    return {
      currentPeriodEnd: new Date(updated.currentPeriodEnd).toISOString(),
      creditRenewalAt: new Date(updated.creditRenewalAt).toISOString(),
    };
  });

  logInfo('Coding plan subscription period extended', { subscriptionId, days, adminUserId });
  return result;
}

type InventoryReplacementOptions = {
  validateCredential?: InventoryCredentialValidator;
};

export async function replaceInventoryCredential(
  inventoryKeyId: string,
  apiKey: string,
  adminUserId: string,
  options: InventoryReplacementOptions = {}
): Promise<void> {
  const fingerprintKey = await readServerSecret('BYOK_ENCRYPTION_KEY');
  if (!fingerprintKey) {
    throw inventoryReplacementError('BYOK encryption is not configured');
  }

  const [credential] = await db
    .select({
      planId: coding_plan_key_inventory.plan_id,
      providerId: coding_plan_key_inventory.provider_id,
      upstreamPlanId: coding_plan_key_inventory.upstream_plan_id,
      upstreamUsageId: coding_plan_key_inventory.upstream_usage_id,
      credentialFingerprint: coding_plan_key_inventory.credential_fingerprint,
      status: coding_plan_key_inventory.status,
    })
    .from(coding_plan_key_inventory)
    .where(
      and(
        eq(coding_plan_key_inventory.id, inventoryKeyId),
        inArray(coding_plan_key_inventory.status, ['available', 'assigned'])
      )
    )
    .limit(1);
  if (!credential) {
    throw inventoryReplacementError('Credential is not eligible for replacement.');
  }
  if (!isCodingPlanId(credential.planId)) {
    throw inventoryReplacementError('Credential has an unsupported Coding Plan ID.');
  }
  const plan = getCodingPlanPrice(credential.planId);
  if (!plan || plan.providerId !== credential.providerId) {
    throw inventoryReplacementError('Credential has an unsupported Coding Plan provider.');
  }
  const normalizedApiKey = apiKey.trim();
  if (!normalizedApiKey) {
    throw inventoryReplacementError(`A replacement ${plan.providerName} API key is required.`);
  }
  const replacementFingerprint = codingPlanCredentialFingerprint(fingerprintKey, normalizedApiKey);
  if (replacementFingerprint === credential.credentialFingerprint) {
    throw inventoryReplacementError(
      `Replacement ${plan.providerName} credential must be different from the current credential.`
    );
  }

  const [duplicateCredential] = await db
    .select({ id: coding_plan_key_inventory.id })
    .from(coding_plan_key_inventory)
    .where(
      and(
        eq(coding_plan_key_inventory.credential_fingerprint, replacementFingerprint),
        ne(coding_plan_key_inventory.id, inventoryKeyId)
      )
    )
    .limit(1);
  if (duplicateCredential) {
    throw inventoryReplacementError(
      `Replacement ${plan.providerName} credential is already present in inventory.`
    );
  }

  const validateCredential = options.validateCredential ?? validateCodingPlanCredential;
  const validationResult = getCodingPlanValidationResult(
    await validateCredential({
      apiKey: normalizedApiKey,
      planId: credential.planId,
      providerId: plan.providerId,
      upstreamPlanId: credential.upstreamPlanId,
    })
  );
  if (
    !validationResult.valid ||
    (plan.providerId === 'byteplus-coding' && !validationResult.upstreamUsageId)
  ) {
    throw inventoryReplacementError(
      `Replacement ${plan.providerName} credential failed validation. Confirm plan access and supported model behavior, then try again.`
    );
  }

  const nextUpstreamUsageId =
    plan.providerId === 'byteplus-coding'
      ? validationResult.upstreamUsageId
      : credential.upstreamUsageId;

  // Each installed key binds its data key to its own row id. The requests carry no
  // plaintext, so they are issued before the transaction to keep the network calls from
  // holding the inventory row lock. The set of installed keys is re-checked under the lock.
  const previewKeys = await db
    .select({
      id: byok_api_keys.id,
      organization_id: byok_api_keys.organization_id,
      kilo_user_id: byok_api_keys.kilo_user_id,
      provider_id: byok_api_keys.provider_id,
    })
    .from(coding_plan_subscriptions)
    .innerJoin(
      byok_api_keys,
      and(
        eq(byok_api_keys.id, coding_plan_subscriptions.installed_byok_key_id),
        eq(byok_api_keys.management_source, 'coding_plan')
      )
    )
    .where(
      and(
        eq(coding_plan_subscriptions.key_inventory_id, inventoryKeyId),
        inArray(coding_plan_subscriptions.status, ['active', 'past_due'])
      )
    );
  const dataKeys = new Map<string, ByokDataKey>();
  let inventoryDataKey: ByokDataKey;
  try {
    inventoryDataKey = await createCodingPlanInventoryDataKey(inventoryKeyId, adminUserId);
    await Promise.all(
      previewKeys.map(async installedKey => {
        dataKeys.set(
          installedKey.id,
          await createByokDataKey({
            context: getByokKmsContext(installedKey),
            actorUserId: adminUserId,
          })
        );
      })
    );
  } catch (error) {
    logError('Coding plan credential replacement could not create data keys', {
      inventoryKeyId,
      message: error instanceof Error ? error.message : undefined,
    });
    throw inventoryReplacementError(
      'Unable to create encryption keys for the installed credentials. Try again.'
    );
  }

  try {
    await db.transaction(async tx => {
      const { rows: lockedRows } = await tx.execute<{
        plan_id: string;
        provider_id: string;
        upstream_plan_id: string;
        credential_fingerprint: string;
        status: string;
      }>(sql`
        SELECT plan_id, provider_id, upstream_plan_id, credential_fingerprint, status
        FROM coding_plan_key_inventory
        WHERE id = ${inventoryKeyId}
        FOR UPDATE
      `);
      const locked = lockedRows[0];
      if (!locked || (locked.status !== 'available' && locked.status !== 'assigned')) {
        throw inventoryReplacementError('Credential is not eligible for replacement.');
      }
      if (
        locked.plan_id !== credential.planId ||
        locked.provider_id !== credential.providerId ||
        locked.upstream_plan_id !== credential.upstreamPlanId ||
        locked.credential_fingerprint !== credential.credentialFingerprint
      ) {
        throw inventoryReplacementError(
          'Credential changed during replacement. Refresh and try again.'
        );
      }

      const result = await tx
        .update(coding_plan_key_inventory)
        .set({
          ...sealCodingPlanInventoryCredential(normalizedApiKey, inventoryDataKey),
          credential_fingerprint: replacementFingerprint,
          upstream_usage_id: nextUpstreamUsageId,
        })
        .where(
          and(
            eq(coding_plan_key_inventory.id, inventoryKeyId),
            eq(coding_plan_key_inventory.plan_id, credential.planId),
            eq(coding_plan_key_inventory.provider_id, credential.providerId),
            eq(coding_plan_key_inventory.upstream_plan_id, credential.upstreamPlanId),
            eq(coding_plan_key_inventory.credential_fingerprint, credential.credentialFingerprint),
            inArray(coding_plan_key_inventory.status, ['available', 'assigned'])
          )
        );
      if ((result.rowCount ?? 0) === 0) {
        throw inventoryReplacementError('Credential is not eligible for replacement.');
      }

      if (locked.status === 'assigned') {
        const liveInstalledKeys = await tx
          .select({ id: coding_plan_subscriptions.installed_byok_key_id })
          .from(coding_plan_subscriptions)
          .where(
            and(
              eq(coding_plan_subscriptions.key_inventory_id, inventoryKeyId),
              isNotNull(coding_plan_subscriptions.installed_byok_key_id),
              inArray(coding_plan_subscriptions.status, ['active', 'past_due'])
            )
          );
        const installedKeyIds = liveInstalledKeys.flatMap(row => (row.id ? [row.id] : []));
        if (installedKeyIds.length > 0) {
          const installedKeys = await tx
            .select({
              id: byok_api_keys.id,
              organization_id: byok_api_keys.organization_id,
              kilo_user_id: byok_api_keys.kilo_user_id,
              provider_id: byok_api_keys.provider_id,
            })
            .from(byok_api_keys)
            .where(
              and(
                eq(byok_api_keys.management_source, 'coding_plan'),
                inArray(byok_api_keys.id, installedKeyIds)
              )
            );
          // The envelope's KMS context binds to each row's id, so every installed
          // key needs its own envelope rather than one shared value.
          for (const installedKey of installedKeys) {
            const dataKey = dataKeys.get(installedKey.id);
            if (!dataKey) {
              throw inventoryReplacementError(
                'Assigned subscriptions changed during replacement. Refresh and try again.'
              );
            }
            await tx
              .update(byok_api_keys)
              .set({
                encrypted_api_key_envelope: encryptByokWithDataKey(normalizedApiKey, dataKey),
              })
              .where(eq(byok_api_keys.id, installedKey.id));
          }
        }
      }
    });
  } catch (error) {
    if (error instanceof CodingPlanInventoryReplacementError) throw error;
    if (databaseConstraint(error) === 'UQ_coding_plan_key_inv_provider_usage_id') {
      throw inventoryReplacementError(
        'The resolved BytePlus seat is already attached to inventory.'
      );
    }
    throw inventoryReplacementError('Unable to replace the credential due to a database error.');
  }

  logInfo('Coding plan inventory credential replaced', {
    inventoryKeyId,
    planId: credential.planId,
  });
}
