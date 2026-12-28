import 'server-only';

import { and, asc, desc, eq, inArray, isNotNull, max, sql } from 'drizzle-orm';

import type { ByokDataKey } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import {
  prepareCredentialReplacement,
  type InventoryCredentialValidator,
} from '@/lib/coding-plans/credential-replacement-preflight';
import {
  CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT,
  CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
  createCodingPlanInventoryDataKey,
  sealCodingPlanInventoryCredential,
} from '@/lib/coding-plans/inventory-credential-encryption';
import { type CodingPlanId } from '@/lib/coding-plans/pricing';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { coding_plan_key_inventory, coding_plan_subscriptions } from '@kilocode/db/schema';

const logError = sentryLogger('coding-plans', 'error');

export type ManualRevocationStatus = 'revocation_pending' | 'revocation_failed';

type ManualCredentialReplacementOptions = {
  validateCredential?: InventoryCredentialValidator;
};

export class ManualCredentialReplacementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManualCredentialReplacementError';
  }
}

function replacementError(message: string): ManualCredentialReplacementError {
  return new ManualCredentialReplacementError(message);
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

export async function listManualCredentialRevocations(input: {
  planId?: CodingPlanId;
  status?: ManualRevocationStatus;
}): Promise<
  Array<{
    inventoryKeyId: string;
    planId: string;
    providerId: string;
    upstreamPlanId: string | null;
    status: ManualRevocationStatus;
    revocationRequestedAt: string | null;
    subscriptionExpiresAt: string | null;
    revokedAt: string | null;
    revocationAttemptCount: number;
    lastRevocationError: string | null;
    updatedAt: string;
  }>
> {
  const latestSubscription = db
    .select({
      keyInventoryId: coding_plan_subscriptions.key_inventory_id,
      subscriptionExpiresAt: max(coding_plan_subscriptions.current_period_end).as(
        'subscription_expires_at'
      ),
    })
    .from(coding_plan_subscriptions)
    .where(isNotNull(coding_plan_subscriptions.key_inventory_id))
    .groupBy(coding_plan_subscriptions.key_inventory_id)
    .as('latest_subscription');

  const rows = await db
    .select({
      inventoryKeyId: coding_plan_key_inventory.id,
      planId: coding_plan_key_inventory.plan_id,
      providerId: coding_plan_key_inventory.provider_id,
      upstreamPlanId: coding_plan_key_inventory.upstream_plan_id,
      status: coding_plan_key_inventory.status,
      revocationRequestedAt: coding_plan_key_inventory.revocation_requested_at,
      subscriptionExpiresAt: latestSubscription.subscriptionExpiresAt,
      revokedAt: coding_plan_key_inventory.revoked_at,
      revocationAttemptCount: coding_plan_key_inventory.revocation_attempt_count,
      lastRevocationError: coding_plan_key_inventory.last_revocation_error,
      updatedAt: coding_plan_key_inventory.updated_at,
    })
    .from(coding_plan_key_inventory)
    .leftJoin(
      latestSubscription,
      eq(latestSubscription.keyInventoryId, coding_plan_key_inventory.id)
    )
    .where(
      and(
        input.status
          ? eq(coding_plan_key_inventory.status, input.status)
          : inArray(coding_plan_key_inventory.status, ['revocation_pending', 'revocation_failed']),
        input.planId ? eq(coding_plan_key_inventory.plan_id, input.planId) : undefined
      )
    )
    .orderBy(
      desc(coding_plan_key_inventory.revocation_requested_at),
      asc(coding_plan_key_inventory.id)
    );

  return rows.map(row => ({
    ...row,
    // The stored identifier (MiniMax Upstream Plan ID or BytePlus assigned
    // username) is surfaced to authorized admins for remediation and mapping.
    status: row.status === 'revocation_failed' ? 'revocation_failed' : 'revocation_pending',
  }));
}

export async function markCredentialManuallyRevoked(inventoryKeyId: string): Promise<void> {
  const result = await db
    .update(coding_plan_key_inventory)
    .set({
      status: 'revoked',
      ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
      ...CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT,
      revoked_at: sql`now()`,
      revocation_attempt_count: sql`${coding_plan_key_inventory.revocation_attempt_count} + 1`,
      last_revocation_error: null,
    })
    .where(
      and(
        eq(coding_plan_key_inventory.id, inventoryKeyId),
        inArray(coding_plan_key_inventory.status, ['revocation_pending', 'revocation_failed'])
      )
    );

  if ((result.rowCount ?? 0) === 0) {
    throw new Error('Credential is not eligible for manual revocation completion.');
  }
}

export async function replaceManualCredentialRevocation(
  inventoryKeyId: string,
  apiKey: string,
  adminUserId: string,
  options: ManualCredentialReplacementOptions = {}
): Promise<void> {
  const { normalizedApiKey, replacementFingerprint, nextUpstreamUsageId } =
    await prepareCredentialReplacement({
      inventoryKeyId,
      apiKey,
      allowedStatuses: ['revocation_pending', 'revocation_failed'],
      error: replacementError,
      validateCredential: options.validateCredential,
    });

  let dataKey: ByokDataKey;
  try {
    dataKey = await createCodingPlanInventoryDataKey(inventoryKeyId, adminUserId);
  } catch (error) {
    logError('Coding plan revocation replacement could not create a data key', {
      inventoryKeyId,
      error: error instanceof Error ? error.name : 'UnknownError',
    });
    throw replacementError('Unable to create an encryption key for the credential. Try again.');
  }

  let result: { rowCount?: number | null };
  try {
    result = await db
      .update(coding_plan_key_inventory)
      .set({
        status: 'available',
        ...sealCodingPlanInventoryCredential(normalizedApiKey, dataKey),
        credential_fingerprint: replacementFingerprint,
        upstream_usage_id: nextUpstreamUsageId,
        ...CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT,
        revocation_requested_at: null,
        revoked_at: null,
        revocation_attempt_count: sql`${coding_plan_key_inventory.revocation_attempt_count} + 1`,
        last_revocation_error: null,
      })
      .where(
        and(
          eq(coding_plan_key_inventory.id, inventoryKeyId),
          inArray(coding_plan_key_inventory.status, ['revocation_pending', 'revocation_failed'])
        )
      );
  } catch (error) {
    if (databaseConstraint(error) === 'UQ_coding_plan_key_inv_provider_usage_id') {
      throw replacementError('The resolved BytePlus seat is already attached to inventory.');
    }
    throw replacementError('Unable to replace the credential due to a database error.');
  }

  if ((result.rowCount ?? 0) === 0) {
    throw replacementError('Credential is not eligible for replacement.');
  }
}

export async function markCredentialManualRevocationFailed(
  inventoryKeyId: string,
  reason: string
): Promise<void> {
  const sanitizedReason = sanitizeManualFailureReason(reason);
  const result = await db
    .update(coding_plan_key_inventory)
    .set({
      status: 'revocation_failed',
      ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
      ...CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT,
      revocation_attempt_count: sql`${coding_plan_key_inventory.revocation_attempt_count} + 1`,
      last_revocation_error: sanitizedReason,
    })
    .where(
      and(
        eq(coding_plan_key_inventory.id, inventoryKeyId),
        inArray(coding_plan_key_inventory.status, ['revocation_pending', 'revocation_failed'])
      )
    );

  if ((result.rowCount ?? 0) === 0) {
    throw new Error('Credential is not eligible for manual revocation failure recording.');
  }
}

export async function requeueManualCredentialRevocation(inventoryKeyId: string): Promise<void> {
  const result = await db
    .update(coding_plan_key_inventory)
    .set({
      status: 'revocation_pending',
      ...CLEARED_CODING_PLAN_INVENTORY_CREDENTIAL,
      ...CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT,
      revocation_requested_at: sql`now()`,
      last_revocation_error: null,
    })
    .where(
      and(
        eq(coding_plan_key_inventory.id, inventoryKeyId),
        inArray(coding_plan_key_inventory.status, ['revocation_pending', 'revocation_failed'])
      )
    );

  if ((result.rowCount ?? 0) === 0) {
    throw new Error('Credential is not eligible for manual revocation requeue.');
  }
}

function sanitizeManualFailureReason(reason: string): string {
  const normalized = reason.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    throw new Error('A sanitized failure reason is required.');
  }

  return normalized
    .replace(/(bearer\s+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(api[_ -]?key\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[redacted]')
    .slice(0, 300);
}
