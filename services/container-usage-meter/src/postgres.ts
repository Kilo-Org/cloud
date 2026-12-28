import {
  cloud_billing_sku,
  compute_usage_charge,
  container_usage_interval,
  container_usage_segment,
  getWorkerDb,
  kilocode_users,
  organization_paid_seat_coverage,
  organization_seats_purchases,
  organizations,
  type WorkerDb,
} from '@kilocode/db';

import { and, asc, desc, eq, gt, lt, lte, ne, sql } from 'drizzle-orm';
import type {
  RecordHeartbeatInput,
  RecordStartFailureCode,
  RecordStartInput,
  RecordStopInput,
  UsageContext,
  BillingSubject,
  BillingPolicyAdmission,
} from '@kilocode/container-usage';
import {
  DEFAULT_STALE_INTERVAL_GRACE_SECONDS,
  heartbeatIdempotencyKey,
} from '@kilocode/container-usage';
import { computeMemberId } from '@kilocode/worker-utils/compute-member';
import { isCloudAgentContainersService } from '@kilocode/worker-utils/cloud-agent-compute';
import { checkContainerCapacity } from './capacity';
import {
  findOrganizationMemberBalanceRow,
  organizationMemberBalance,
} from '@kilocode/worker-utils/account-access';
import { recordOrganizationConsumption } from '@kilocode/worker-utils/organization-consumption';
import {
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';
import {
  billingModeFor,
  isCloudAgentService,
  MINIMUM_REMAINING_MICRODOLLARS,
  SHADOW_ONLY_BILLING_CONFIG,
  type BillingConfig,
} from './billing-config';

const POSTGRES_TIMEOUT_MS = 2_500;
const STALE_INTERVAL_GRACE_MS = DEFAULT_STALE_INTERVAL_GRACE_SECONDS * 1_000;
const SINGLE_OPEN_INTERVAL_CONSTRAINT = 'UQ_container_usage_interval_single_open';

export class UsageMutationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageMutationConflictError';
  }
}

export class UsageIntervalNotFoundError extends Error {
  constructor(intervalId: string) {
    super(`Container usage interval not found: ${intervalId}`);
    this.name = 'UsageIntervalNotFoundError';
  }
}

export function getContainerUsageDb(env: Cloudflare.Env): WorkerDb {
  return getWorkerDb(env.HYPERDRIVE.connectionString, {
    connectionTimeoutMillis: POSTGRES_TIMEOUT_MS,
    statement_timeout: POSTGRES_TIMEOUT_MS,
  });
}

export type StartSkuAdmission =
  | { kind: 'applied'; dedup: boolean; billingMode: 'shadow' }
  | { kind: 'applied'; dedup: boolean; billingMode: 'paid'; remainingMicrodollars: number }
  | {
      kind: 'rejected';
      code: Exclude<RecordStartFailureCode, 'insufficient_credits'>;
      message: string;
    }
  | {
      kind: 'rejected';
      code: 'insufficient_credits';
      message: string;
      remainingMicrodollars: number;
      minimumRequiredMicrodollars: number;
    };

export type ApplyResult = {
  kind: 'applied';
  dedup: boolean;
  billingMode: 'shadow' | 'paid';
  organizationBalanceAlert?: string;
  budget:
    | { verdict: 'continue' }
    | {
        verdict: 'warn' | 'stop';
        remainingMicrodollars: number;
        minimumRequiredMicrodollars: number;
      };
};

function isPostgresConstraintError(error: unknown, code: string, constraint: string): boolean {
  if (!error || typeof error !== 'object') return false;
  if (
    'code' in error &&
    error.code === code &&
    'constraint' in error &&
    error.constraint === constraint
  ) {
    return true;
  }
  return 'cause' in error && isPostgresConstraintError(error.cause, code, constraint);
}

function mapSingleOpenIntervalConflict(error: unknown): never {
  if (isPostgresConstraintError(error, '23505', SINGLE_OPEN_INTERVAL_CONSTRAINT)) {
    throw new UsageMutationConflictError('Another usage interval is already open');
  }
  throw error;
}

function timestamp(receivedAtMs: number): string {
  return new Date(receivedAtMs).toISOString();
}

/** The interval metadata key that names the workspace a zero-chat interval belongs to. */
const WORKSPACE_METADATA_KEY = 'billingWorkspaceId';

function intervalMetadata(context: UsageContext): UsageContext['metadata'] {
  if (context.workspaceId !== undefined) {
    return { ...context.metadata, [WORKSPACE_METADATA_KEY]: context.workspaceId };
  }
  if (!context.metadata || !(WORKSPACE_METADATA_KEY in context.metadata)) {
    return context.metadata;
  }
  const { [WORKSPACE_METADATA_KEY]: _reserved, ...rest } = context.metadata;
  return rest;
}

function intervalValues(
  intervalId: string,
  startEpochMs: number,
  context: UsageContext,
  contextFingerprint: string,
  receivedAt: string,
  billingMode: 'shadow' | 'paid' = 'shadow',
  rateCentsPerUnit?: string
) {
  return {
    id: intervalId,
    service: context.service,
    instance_id: context.instanceId,
    start_epoch_ms: startEpochMs,
    cloud_billing_sku_id: context.sku,
    context_fingerprint: contextFingerprint,
    subject_type: context.subject.type,
    subject_id: context.subject.id,
    actor_type: context.actor.type,
    actor_id: context.actor.id,
    session_id: context.sessionId,
    metadata: intervalMetadata(context),
    started_at: receivedAt,
    last_seen_at: receivedAt,
    billing_mode: billingMode,
    ...(billingMode === 'paid' && rateCentsPerUnit
      ? { rate_cents_per_unit: rateCentsPerUnit }
      : {}),
  } as const;
}

type BillingAttribution = Pick<UsageContext, 'service' | 'subject' | 'actor' | 'metadata'>;

function isNativeOrganizationUsage(context: BillingAttribution): boolean {
  return context.subject.type === 'org' && isCloudAgentContainersService(context.service);
}

function organizationMemberId(context: BillingAttribution): string | undefined {
  return computeMemberId(context.actor, context.metadata);
}

function intervalAttribution(
  interval: typeof container_usage_interval.$inferSelect
): BillingAttribution {
  return {
    service: interval.service,
    subject: { type: interval.subject_type, id: interval.subject_id },
    actor: { type: interval.actor_type, id: interval.actor_id },
    ...(interval.metadata ? { metadata: interval.metadata } : {}),
  };
}

async function balanceForUsage(
  tx: Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  context: BillingAttribution
): Promise<number> {
  const subject = context.subject;
  const query =
    subject.type === 'user'
      ? tx
          .select({
            remaining: sql<number>`${kilocode_users.total_microdollars_acquired} - ${kilocode_users.microdollars_used}`,
          })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, subject.id))
          .limit(1)
      : tx
          .select({
            remaining: sql<number>`${organizations.total_microdollars_acquired} - ${organizations.microdollars_used}`,
          })
          .from(organizations)
          .where(eq(organizations.id, subject.id))
          .limit(1);
  const [row] = await query.for('update');
  if (!row) throw new UsageMutationConflictError('Billing subject not found');
  if (!isNativeOrganizationUsage(context)) return Number(row.remaining);
  const userId = organizationMemberId(context);
  if (!userId) return 0;
  const member = await findOrganizationMemberBalanceRow(tx, subject.id, userId);
  return member ? organizationMemberBalance(member).balanceMicrodollars : 0;
}

function budgetForRemaining(
  billingMode: 'shadow' | 'paid',
  remainingMicrodollars: number,
  warnRemainingMicrodollars: number
): ApplyResult['budget'] {
  if (billingMode === 'shadow') return { verdict: 'continue' };
  // The budget contract reports a nonnegative balance; the stored balance
  // stays exact even when a settlement overdraws it.
  const reportedMicrodollars = Math.max(0, remainingMicrodollars);
  if (remainingMicrodollars < MINIMUM_REMAINING_MICRODOLLARS) {
    return {
      verdict: 'stop',
      remainingMicrodollars: reportedMicrodollars,
      minimumRequiredMicrodollars: MINIMUM_REMAINING_MICRODOLLARS,
    };
  }
  if (remainingMicrodollars < warnRemainingMicrodollars) {
    return {
      verdict: 'warn',
      remainingMicrodollars: reportedMicrodollars,
      minimumRequiredMicrodollars: MINIMUM_REMAINING_MICRODOLLARS,
    };
  }
  return { verdict: 'continue' };
}

async function settleSegment(
  tx: Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  interval: typeof container_usage_interval.$inferSelect,
  usageSourceId: string,
  appliedSeconds: number,
  receivedAt: string,
  billingConfig: BillingConfig
): Promise<Pick<ApplyResult, 'budget' | 'organizationBalanceAlert'>> {
  if (interval.billing_mode === 'shadow') {
    await tx
      .update(container_usage_interval)
      .set({
        confirmed_seconds: sql`${container_usage_interval.confirmed_seconds} + ${appliedSeconds}`,
      })
      .where(eq(container_usage_interval.id, interval.id));
    return { budget: { verdict: 'continue' } };
  }
  if (!interval.rate_cents_per_unit) {
    throw new UsageMutationConflictError('Paid usage interval is missing its rate snapshot');
  }

  const settledAfter = interval.settled_billable_seconds + appliedSeconds;
  const [calculation] = await tx
    .select({
      amount: sql<number>`floor((${settledAfter}) * ${container_usage_interval.rate_cents_per_unit} * 10000) - floor(${interval.settled_billable_seconds} * ${container_usage_interval.rate_cents_per_unit} * 10000)`,
    })
    .from(container_usage_interval)
    .where(eq(container_usage_interval.id, interval.id))
    .limit(1);
  if (!calculation) throw new Error('Usage interval disappeared during settlement');
  const amountMicrodollars = Number(calculation.amount);

  await tx
    .update(container_usage_interval)
    .set({
      confirmed_seconds: sql`${container_usage_interval.confirmed_seconds} + ${appliedSeconds}`,
      settled_billable_seconds: settledAfter,
    })
    .where(eq(container_usage_interval.id, interval.id));

  let remainingMicrodollars: number;
  let organizationBalanceAlert: string | undefined;
  const attribution = intervalAttribution(interval);
  const nativeOrganization = isNativeOrganizationUsage(attribution);
  const memberId = nativeOrganization ? organizationMemberId(attribution) : undefined;
  if (amountMicrodollars > 0) {
    const charge: typeof compute_usage_charge.$inferInsert = {
      usage_source: 'container_usage_segment',
      usage_source_id: usageSourceId,
      user_id: interval.subject_type === 'user' ? interval.subject_id : undefined,
      organization_id: interval.subject_type === 'org' ? interval.subject_id : undefined,
      cloud_billing_sku_id: interval.cloud_billing_sku_id,
      quantity: String(appliedSeconds),
      settled_quantity_after: String(settledAfter),
      rate_cents_per_unit: interval.rate_cents_per_unit,
      amount_microdollars: amountMicrodollars,
      created_at: receivedAt,
    };
    await tx.insert(compute_usage_charge).values(charge);
    if (interval.subject_type === 'user') {
      const [payer] = await tx
        .update(kilocode_users)
        .set({
          microdollars_used: sql`${kilocode_users.microdollars_used} + ${amountMicrodollars}`,
        })
        .where(eq(kilocode_users.id, interval.subject_id))
        .returning({
          remaining: sql<number>`${kilocode_users.total_microdollars_acquired} - ${kilocode_users.microdollars_used}`,
        });
      if (!payer) throw new UsageMutationConflictError('Billing subject not found');
      remainingMicrodollars = Number(payer.remaining);
    } else if (memberId) {
      const result = await recordOrganizationConsumption(tx, {
        organizationId: interval.subject_id,
        kiloUserId: memberId,
        amountMicrodollars,
        occurredAt: receivedAt,
        source: 'compute',
        sourceId: usageSourceId,
      });
      if (!result.recorded)
        throw new UsageMutationConflictError(
          'Compute consumption was already recorded without its segment'
        );
      if (result.organizationUsage.crossedMinimumBalance)
        organizationBalanceAlert = interval.subject_id;
      remainingMicrodollars = await balanceForUsage(tx, attribution);
    } else {
      const [payer] = await tx
        .update(organizations)
        .set({
          microdollars_used: sql`${organizations.microdollars_used} + ${amountMicrodollars}`,
          // Keep the deprecated rollback column synchronized with aggregate usage.
          microdollars_balance: sql`${organizations.microdollars_balance} - ${amountMicrodollars}`,
        })
        .where(eq(organizations.id, interval.subject_id))
        .returning({
          remaining: sql<number>`${organizations.total_microdollars_acquired} - ${organizations.microdollars_used}`,
        });
      if (!payer) throw new UsageMutationConflictError('Billing subject not found');
      remainingMicrodollars = Number(payer.remaining);
    }
  } else {
    remainingMicrodollars = await balanceForUsage(tx, attribution);
  }
  if (nativeOrganization && !memberId) remainingMicrodollars = 0;
  return {
    budget: budgetForRemaining(
      'paid',
      remainingMicrodollars,
      billingConfig.warnRemainingMicrodollars
    ),
    ...(organizationBalanceAlert ? { organizationBalanceAlert } : {}),
  };
}

function assertMatchingContext(
  row: typeof container_usage_interval.$inferSelect,
  context: UsageContext,
  contextFingerprint: string
): void {
  // Intervals opened before the workspace was stored carry none, so only a stored one is compared.
  const workspaceId = row.metadata?.[WORKSPACE_METADATA_KEY];
  if (
    (workspaceId !== undefined && workspaceId !== context.workspaceId) ||
    row.service !== context.service ||
    row.instance_id !== context.instanceId ||
    row.cloud_billing_sku_id !== context.sku ||
    row.context_fingerprint !== contextFingerprint
  ) {
    throw new UsageMutationConflictError('Usage context does not match the interval');
  }
}

function appliedUsageSeconds(
  interval: typeof container_usage_interval.$inferSelect,
  reportedSeconds: number,
  receivedAtMs: number
): number {
  const confirmedEndMs = Math.max(new Date(interval.last_seen_at).getTime(), receivedAtMs);
  const maximumConfirmedSeconds = Math.max(
    0,
    Math.floor((confirmedEndMs - new Date(interval.started_at).getTime()) / 1_000)
  );
  return Math.min(
    reportedSeconds,
    Math.max(0, maximumConfirmedSeconds - interval.confirmed_seconds)
  );
}

async function recoverMissingInterval(
  tx: Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  intervalId: string,
  startEpochMs: number,
  context: UsageContext,
  contextFingerprint: string,
  receivedAtMs: number
): Promise<typeof container_usage_interval.$inferSelect> {
  const [sku] = await tx
    .select({ unit: cloud_billing_sku.unit })
    .from(cloud_billing_sku)
    .where(eq(cloud_billing_sku.id, context.sku))
    .limit(1);
  if (!sku) throw new UsageMutationConflictError('Billing SKU not found during interval recovery');
  if (sku.unit !== 'second') {
    throw new UsageMutationConflictError('Billing SKU is not measured in seconds');
  }

  const receivedAt = timestamp(receivedAtMs);
  const [inserted] = await tx
    .insert(container_usage_interval)
    .values(intervalValues(intervalId, startEpochMs, context, contextFingerprint, receivedAt))
    .onConflictDoNothing({ target: container_usage_interval.id })
    .returning();
  if (inserted) return inserted;

  const [existing] = await tx
    .select()
    .from(container_usage_interval)
    .where(eq(container_usage_interval.id, intervalId))
    .for('update')
    .limit(1);
  if (!existing) throw new Error('Container usage interval recovery lost without a winner');
  assertMatchingContext(existing, context, contextFingerprint);
  return existing;
}

export type ActivePaidSeatCoverage = {
  organizationId: string;
  subscriptionStripeId: string;
  invoiceStripeId: string;
  periodStart: string;
  periodEnd: string;
  paidSeatQuantity: number;
  netPaidAmountCents: number;
};

/**
 * Returns the active paid-seat coverage for the billing owner's current seat
 * subscription when it covers `now`. The seat purchase rows identify the
 * current subscription and its status only; they are not payment evidence.
 *
 * One subscription can have several active rows covering `now`, for example a
 * full-cycle invoice and a mid-cycle proration invoice. The lookup combines
 * them deterministically: coverage period is the union of the covering rows,
 * net paid amounts are summed, and seat quantity comes from the row with the
 * largest paid seat quantity (the invoice that reflects the full current seat
 * count). Remaining ties break by period end, update time, and invoice ID.
 */
export async function getActivePaidSeatCoverage(
  database: WorkerDb | Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  billingOwnerOrganizationId: string,
  now: Date
): Promise<ActivePaidSeatCoverage | null> {
  const coverage = await readSeatEvidence(database, billingOwnerOrganizationId, now);
  return coverage === 'pending' ? null : coverage;
}

// Distinguish a delayed renewal from confirmed ineligibility.
async function readSeatEvidence(
  database: WorkerDb | Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  billingOwnerOrganizationId: string,
  now: Date
): Promise<ActivePaidSeatCoverage | null | 'pending'> {
  const [currentSubscription] = await database
    .select({
      subscriptionStripeId: organization_seats_purchases.subscription_stripe_id,
      status: organization_seats_purchases.subscription_status,
    })
    .from(organization_seats_purchases)
    .where(eq(organization_seats_purchases.organization_id, billingOwnerOrganizationId))
    .orderBy(desc(organization_seats_purchases.created_at), desc(organization_seats_purchases.id))
    .limit(1);
  if (!currentSubscription || currentSubscription.status !== 'active') return null;

  const nowIso = now.toISOString();
  const coverages = await database
    .select({
      organizationId: organization_paid_seat_coverage.organization_id,
      subscriptionStripeId: organization_paid_seat_coverage.subscription_stripe_id,
      invoiceStripeId: organization_paid_seat_coverage.invoice_stripe_id,
      periodStart: organization_paid_seat_coverage.period_start,
      periodEnd: organization_paid_seat_coverage.period_end,
      paidSeatQuantity: organization_paid_seat_coverage.paid_seat_quantity,
      netPaidAmountCents: organization_paid_seat_coverage.net_paid_amount_cents,
    })
    .from(organization_paid_seat_coverage)
    .where(
      and(
        eq(organization_paid_seat_coverage.organization_id, billingOwnerOrganizationId),
        eq(
          organization_paid_seat_coverage.subscription_stripe_id,
          currentSubscription.subscriptionStripeId
        ),
        eq(organization_paid_seat_coverage.subscription_status, 'active'),
        eq(organization_paid_seat_coverage.status, 'active'),
        gt(organization_paid_seat_coverage.paid_seat_quantity, 0),
        gt(organization_paid_seat_coverage.net_paid_amount_cents, 0),
        lte(organization_paid_seat_coverage.period_start, nowIso),
        gt(organization_paid_seat_coverage.period_end, nowIso)
      )
    )
    .orderBy(
      desc(organization_paid_seat_coverage.paid_seat_quantity),
      desc(organization_paid_seat_coverage.period_end),
      desc(organization_paid_seat_coverage.updated_at),
      asc(organization_paid_seat_coverage.invoice_stripe_id)
    );
  const primary = coverages[0];
  if (!primary) {
    if (!currentSubscription.subscriptionStripeId) return 'pending';
    const [reviewed] = await database
      .select({ status: organization_paid_seat_coverage.status })
      .from(organization_paid_seat_coverage)
      .where(
        and(
          eq(organization_paid_seat_coverage.organization_id, billingOwnerOrganizationId),
          eq(
            organization_paid_seat_coverage.subscription_stripe_id,
            currentSubscription.subscriptionStripeId
          ),
          lte(organization_paid_seat_coverage.period_start, nowIso),
          gt(organization_paid_seat_coverage.period_end, nowIso)
        )
      )
      .limit(1);
    return reviewed?.status === 'revoked' ? null : 'pending';
  }

  let periodStartMs = new Date(primary.periodStart).getTime();
  let periodEndMs = new Date(primary.periodEnd).getTime();
  let netPaidAmountCents = 0;
  for (const coverage of coverages) {
    netPaidAmountCents += coverage.netPaidAmountCents;
    const startMs = new Date(coverage.periodStart).getTime();
    const endMs = new Date(coverage.periodEnd).getTime();
    if (startMs < periodStartMs) periodStartMs = startMs;
    if (endMs > periodEndMs) periodEndMs = endMs;
  }
  return {
    organizationId: primary.organizationId,
    subscriptionStripeId: primary.subscriptionStripeId,
    invoiceStripeId: primary.invoiceStripeId,
    periodStart: new Date(periodStartMs).toISOString(),
    periodEnd: new Date(periodEndMs).toISOString(),
    paidSeatQuantity: primary.paidSeatQuantity,
    netPaidAmountCents,
  };
}

export async function resolveBillingPolicy(
  database: WorkerDb | Parameters<Parameters<WorkerDb['transaction']>[0]>[0],
  config: BillingConfig,
  service: string,
  subject: BillingSubject,
  now: Date
): Promise<BillingPolicyAdmission> {
  const managed = isCloudAgentService(service);
  if (managed && !config.cloudAgentConfigValid) return { policy: 'shadow', admitted: false };
  if (billingModeFor(config, service, subject) === 'shadow') {
    // Outside the pilot keep existing default sessions, builds and reviews uncharged.
    return { policy: 'shadow', admitted: managed };
  }
  if (managed && subject.type === 'org') {
    const [row] = await database
      .select({
        plan: organizations.plan,
        parentId: parentOrganizationsTable.id,
        parentPlan: parentOrganizationsTable.plan,
      })
      .from(organizations)
      .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
      .where(eq(organizations.id, subject.id))
      .limit(1);
    if (!row) throw new Error('Compute billing owner unavailable');
    const owner = row.parentId ?? subject.id;
    const plan = row.parentId ? row.parentPlan : row.plan;
    if (config.cloudAgentExemptOrgIds.has(owner)) return { policy: 'exempt', admitted: true };
    if (plan === 'enterprise' || plan === 'teams') {
      const coverage = await readSeatEvidence(database, owner, now);
      if (coverage === 'pending') throw new Error('Compute payment evidence pending');
      if (coverage) return { policy: 'exempt', admitted: true };
    }
  }
  return { policy: 'charged', admitted: true };
}

export async function applyStart(
  env: Cloudflare.Env,
  input: RecordStartInput,
  intervalId: string,
  contextFingerprint: string,
  receivedAtMs: number,
  billingConfig: BillingConfig
): Promise<StartSkuAdmission> {
  return applyStartWithDb(
    getContainerUsageDb(env),
    input,
    intervalId,
    contextFingerprint,
    receivedAtMs,
    billingConfig
  );
}

export async function applyStartWithDb(
  db: WorkerDb,
  input: RecordStartInput,
  intervalId: string,
  contextFingerprint: string,
  receivedAtMs: number,
  billingConfig: BillingConfig = SHADOW_ONLY_BILLING_CONFIG
): Promise<StartSkuAdmission> {
  const admit = async (
    tx: Parameters<Parameters<WorkerDb['transaction']>[0]>[0]
  ): Promise<StartSkuAdmission> => {
    const [existing] = await tx
      .select()
      .from(container_usage_interval)
      .where(eq(container_usage_interval.id, intervalId))
      .limit(1);
    if (existing) {
      assertMatchingContext(existing, input, contextFingerprint);
      if (existing.billing_mode === 'paid') {
        return {
          kind: 'applied',
          dedup: true,
          billingMode: 'paid',
          remainingMicrodollars: await balanceForUsage(tx, input),
        };
      }
      return { kind: 'applied', dedup: true, billingMode: 'shadow' };
    }

    const [sku] = await tx
      .select({
        unit: cloud_billing_sku.unit,
        acceptsNewUsage: cloud_billing_sku.accepts_new_usage,
        rateCentsPerUnit: cloud_billing_sku.rate_cents_per_unit,
      })
      .from(cloud_billing_sku)
      .where(eq(cloud_billing_sku.id, input.sku))
      .limit(1);
    if (!sku) return { kind: 'rejected', code: 'sku_not_found', message: 'Billing SKU not found' };
    if (sku.unit !== 'second') {
      return {
        kind: 'rejected',
        code: 'sku_unit_mismatch',
        message: 'Billing SKU is not measured in seconds',
      };
    }
    if (!sku.acceptsNewUsage) {
      return {
        kind: 'rejected',
        code: 'sku_not_accepting_new_usage',
        message: 'Billing SKU is not accepting new usage',
      };
    }

    const decision = await resolveBillingPolicy(
      tx,
      billingConfig,
      input.service,
      input.subject,
      new Date(receivedAtMs)
    );
    if (!decision.admitted && isCloudAgentService(input.service))
      return {
        kind: 'rejected',
        code: 'shadow_not_admitted',
        message: 'Managed compute billing configuration unavailable',
      };
    const billingMode = decision.policy === 'charged' ? 'paid' : 'shadow';
    const [open] = await tx
      .select()
      .from(container_usage_interval)
      .where(
        and(
          eq(container_usage_interval.service, input.service),
          eq(container_usage_interval.instance_id, input.instanceId),
          eq(container_usage_interval.status, 'open'),
          ne(container_usage_interval.id, intervalId)
        )
      )
      .for('update')
      .limit(1);
    if (open) {
      if (open.start_epoch_ms > input.startEpochMs) {
        throw new UsageMutationConflictError('Cannot supersede a newer usage interval');
      }
    }

    if (input.enforceCapacity) {
      const rejection = await checkContainerCapacity(tx, input);
      if (rejection) return rejection;
    }

    if (billingMode === 'paid') {
      if (isNativeOrganizationUsage(input) && !organizationMemberId(input)) {
        return {
          kind: 'rejected',
          code: 'invalid_billing_attribution',
          message: 'Native organization compute requires an acting member',
        };
      }
      const remaining = await balanceForUsage(tx, input);
      if (remaining < MINIMUM_REMAINING_MICRODOLLARS) {
        return {
          kind: 'rejected',
          code: 'insufficient_credits',
          message: 'Container billing requires at least $5.00 in remaining credits',
          // Reported balances are nonnegative even when the stored balance is overdrawn.
          remainingMicrodollars: Math.max(0, remaining),
          minimumRequiredMicrodollars: MINIMUM_REMAINING_MICRODOLLARS,
        };
      }
    }

    if (open) {
      await tx
        .update(container_usage_interval)
        .set({
          status: 'closed',
          close_reason: 'superseded',
          stopped_at: open.last_seen_at,
        })
        .where(eq(container_usage_interval.id, open.id));
    }

    const receivedAt = timestamp(receivedAtMs);
    const [inserted] = await tx
      .insert(container_usage_interval)
      .values(
        intervalValues(
          intervalId,
          input.startEpochMs,
          input,
          contextFingerprint,
          receivedAt,
          billingMode,
          billingMode === 'paid' ? sku.rateCentsPerUnit : undefined
        )
      )
      .onConflictDoNothing({ target: container_usage_interval.id })
      .returning({ id: container_usage_interval.id });
    if (!inserted) {
      const [winner] = await tx
        .select()
        .from(container_usage_interval)
        .where(eq(container_usage_interval.id, intervalId))
        .limit(1);
      if (!winner) throw new Error('Container usage interval insert lost without a winner');
      assertMatchingContext(winner, input, contextFingerprint);
      if (winner.billing_mode === 'paid') {
        return {
          kind: 'applied',
          dedup: true,
          billingMode: 'paid',
          remainingMicrodollars: await balanceForUsage(tx, input),
        };
      }
      return { kind: 'applied', dedup: true, billingMode: 'shadow' };
    }
    if (billingMode === 'paid') {
      return {
        kind: 'applied',
        dedup: false,
        billingMode: 'paid',
        remainingMicrodollars: await balanceForUsage(tx, input),
      };
    }
    return { kind: 'applied', dedup: false, billingMode: 'shadow' };
  };
  // Read committed: the capacity count after the lock must see intervals that
  // other admissions committed while this transaction waited.
  return db
    .transaction(admit, { isolationLevel: 'read committed' })
    .catch(mapSingleOpenIntervalConflict);
}

export async function applyHeartbeat(
  env: Cloudflare.Env,
  input: RecordHeartbeatInput,
  intervalId: string,
  contextFingerprint: string,
  receivedAtMs: number,
  billingConfig: BillingConfig
): Promise<ApplyResult> {
  return applyHeartbeatWithDb(
    getContainerUsageDb(env),
    input,
    intervalId,
    contextFingerprint,
    receivedAtMs,
    billingConfig
  );
}

export async function applyHeartbeatWithDb(
  db: WorkerDb,
  input: RecordHeartbeatInput,
  intervalId: string,
  contextFingerprint: string,
  receivedAtMs: number,
  billingConfig: BillingConfig = SHADOW_ONLY_BILLING_CONFIG
): Promise<ApplyResult> {
  const operation: Promise<ApplyResult> = db.transaction(async tx => {
    const [existingInterval] = await tx
      .select()
      .from(container_usage_interval)
      .where(eq(container_usage_interval.id, intervalId))
      .for('update')
      .limit(1);
    const interval =
      existingInterval ??
      (await recoverMissingInterval(
        tx,
        intervalId,
        input.startEpochMs,
        input.context,
        contextFingerprint,
        receivedAtMs
      ));
    assertMatchingContext(interval, input.context, contextFingerprint);

    const [existingSegment] = await tx
      .select()
      .from(container_usage_segment)
      .where(
        and(
          eq(container_usage_segment.interval_id, intervalId),
          eq(container_usage_segment.seq, input.seq)
        )
      )
      .limit(1);
    if (existingSegment) {
      if (
        existingSegment.idempotency_key !== input.idempotencyKey ||
        existingSegment.reported_seconds !== (input.usageSinceLast ?? 0)
      ) {
        throw new UsageMutationConflictError('Heartbeat sequence has conflicting payload');
      }
      const remaining =
        interval.billing_mode === 'paid' ? await balanceForUsage(tx, input.context) : 0;
      return {
        kind: 'applied',
        dedup: true,
        billingMode: interval.billing_mode,
        budget: budgetForRemaining(
          interval.billing_mode,
          remaining,
          billingConfig.warnRemainingMicrodollars
        ),
      };
    }
    if (interval.status === 'closed' && interval.close_reason === 'unconfirmed') {
      const [newerGeneration] = await tx
        .select({ id: container_usage_interval.id })
        .from(container_usage_interval)
        .where(
          and(
            eq(container_usage_interval.service, interval.service),
            eq(container_usage_interval.instance_id, interval.instance_id),
            gt(container_usage_interval.start_epoch_ms, interval.start_epoch_ms)
          )
        )
        .limit(1);
      if (newerGeneration) {
        throw new UsageMutationConflictError('Cannot reopen a superseded usage interval');
      }
      await tx
        .update(container_usage_interval)
        .set({
          status: 'open',
          stopped_at: null,
          close_reason: null,
        })
        .where(eq(container_usage_interval.id, intervalId));
    } else if (interval.status !== 'open') {
      throw new UsageMutationConflictError('Cannot heartbeat a closed usage interval');
    }

    const receivedAt = timestamp(receivedAtMs);
    const reportedSeconds = input.usageSinceLast ?? 0;
    const appliedSeconds = appliedUsageSeconds(interval, reportedSeconds, receivedAtMs);
    await tx.insert(container_usage_segment).values({
      interval_id: intervalId,
      seq: input.seq,
      idempotency_key: input.idempotencyKey,
      reported_seconds: reportedSeconds,
      usage_seconds: appliedSeconds,
      received_at: receivedAt,
    });
    const settlement = await settleSegment(
      tx,
      interval,
      input.idempotencyKey,
      appliedSeconds,
      receivedAt,
      billingConfig
    );
    await tx
      .update(container_usage_interval)
      .set({
        last_seen_at: sql`GREATEST(${container_usage_interval.last_seen_at}, ${receivedAt})`,
        last_heartbeat_seq: sql`GREATEST(${container_usage_interval.last_heartbeat_seq}, ${input.seq})`,
      })
      .where(eq(container_usage_interval.id, intervalId));
    return { kind: 'applied', dedup: false, billingMode: interval.billing_mode, ...settlement };
  });
  return operation.catch(mapSingleOpenIntervalConflict);
}

export async function applyStop(
  env: Cloudflare.Env,
  input: RecordStopInput,
  intervalId: string,
  contextFingerprint: string,
  receivedAtMs: number,
  billingConfig: BillingConfig = SHADOW_ONLY_BILLING_CONFIG
): Promise<ApplyResult> {
  return applyStopWithDb(
    getContainerUsageDb(env),
    input,
    intervalId,
    contextFingerprint,
    receivedAtMs,
    billingConfig
  );
}

export async function applyStopWithDb(
  db: WorkerDb,
  input: RecordStopInput,
  intervalId: string,
  contextFingerprint: string,
  receivedAtMs: number,
  billingConfig: BillingConfig = SHADOW_ONLY_BILLING_CONFIG
): Promise<ApplyResult> {
  const finalSegmentKey = heartbeatIdempotencyKey(
    input.service,
    input.instanceId,
    input.startEpochMs,
    input.seq
  );
  const operation: Promise<ApplyResult> = db.transaction(async tx => {
    const [existingInterval] = await tx
      .select()
      .from(container_usage_interval)
      .where(eq(container_usage_interval.id, intervalId))
      .for('update')
      .limit(1);
    const interval =
      existingInterval ??
      (await recoverMissingInterval(
        tx,
        intervalId,
        input.startEpochMs,
        input.context,
        contextFingerprint,
        receivedAtMs
      ));
    assertMatchingContext(interval, input.context, contextFingerprint);
    const [existingSegment] = await tx
      .select()
      .from(container_usage_segment)
      .where(
        and(
          eq(container_usage_segment.interval_id, intervalId),
          eq(container_usage_segment.seq, input.seq)
        )
      )
      .limit(1);
    if (interval.status !== 'open' && interval.close_reason !== 'unconfirmed') {
      if (
        interval.close_reason !== input.reason ||
        interval.exit_code !== (input.exitCode ?? null) ||
        interval.final_stop_seq !== input.seq ||
        !existingSegment ||
        existingSegment.idempotency_key !== finalSegmentKey ||
        existingSegment.reported_seconds !== input.usageSinceLast
      ) {
        throw new UsageMutationConflictError('Closed interval has conflicting stop details');
      }
      const remaining =
        interval.billing_mode === 'paid' ? await balanceForUsage(tx, input.context) : 0;
      return {
        kind: 'applied',
        dedup: true,
        billingMode: interval.billing_mode,
        budget: budgetForRemaining(
          interval.billing_mode,
          remaining,
          billingConfig.warnRemainingMicrodollars
        ),
      };
    }
    let finalSeconds = 0;
    const receivedAt = timestamp(receivedAtMs);
    if (existingSegment) {
      if (
        existingSegment.idempotency_key !== finalSegmentKey ||
        existingSegment.reported_seconds !== input.usageSinceLast
      ) {
        throw new UsageMutationConflictError('Final usage segment has conflicting payload');
      }
    } else {
      finalSeconds =
        interval.status === 'closed' && interval.close_reason === 'unconfirmed'
          ? 0
          : appliedUsageSeconds(interval, input.usageSinceLast, receivedAtMs);
      await tx.insert(container_usage_segment).values({
        interval_id: intervalId,
        seq: input.seq,
        idempotency_key: finalSegmentKey,
        reported_seconds: input.usageSinceLast,
        usage_seconds: finalSeconds,
        received_at: receivedAt,
      });
    }

    const wasReconciled = interval.status === 'closed' && interval.close_reason === 'unconfirmed';
    const stopAt = wasReconciled
      ? (interval.stopped_at ?? interval.last_seen_at)
      : timestamp(Math.max(new Date(interval.last_seen_at).getTime(), receivedAtMs));

    const settlement = wasReconciled
      ? interval.billing_mode === 'paid'
        ? {
            budget: budgetForRemaining(
              'paid',
              await balanceForUsage(tx, input.context),
              billingConfig.warnRemainingMicrodollars
            ),
          }
        : { budget: { verdict: 'continue' as const } }
      : await settleSegment(tx, interval, finalSegmentKey, finalSeconds, receivedAt, billingConfig);

    await tx
      .update(container_usage_interval)
      .set({
        status: 'closed',
        close_reason: input.reason,
        exit_code: input.exitCode,
        final_stop_seq: input.seq,
        last_seen_at: wasReconciled ? interval.last_seen_at : stopAt,
        stopped_at: stopAt,
        last_heartbeat_seq: sql`GREATEST(${container_usage_interval.last_heartbeat_seq}, ${input.seq})`,
        confirmed_seconds: wasReconciled
          ? interval.confirmed_seconds
          : interval.confirmed_seconds + finalSeconds,
      })
      .where(eq(container_usage_interval.id, intervalId));
    return { kind: 'applied', dedup: false, billingMode: interval.billing_mode, ...settlement };
  });
  return operation.catch(mapSingleOpenIntervalConflict);
}

export async function reconcileStaleIntervals(
  env: Cloudflare.Env,
  nowMs = Date.now()
): Promise<number> {
  return reconcileStaleIntervalsWithDb(getContainerUsageDb(env), nowMs);
}

export async function reconcileStaleIntervalsWithDb(
  db: WorkerDb,
  nowMs = Date.now()
): Promise<number> {
  const cutoff = timestamp(nowMs - STALE_INTERVAL_GRACE_MS);
  const rows = await db
    .update(container_usage_interval)
    .set({
      status: 'closed',
      close_reason: 'unconfirmed',
      stopped_at: sql`${container_usage_interval.last_seen_at}`,
    })
    .where(
      and(
        eq(container_usage_interval.status, 'open'),
        lt(container_usage_interval.last_seen_at, cutoff)
      )
    )
    .returning({ id: container_usage_interval.id });
  return rows.length;
}
