import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cloud_billing_sku,
  compute_usage_charge,
  container_usage_interval,
  credit_transactions,
  kilo_pass_org_agreements,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_qualifying_spend_events,
  kilo_pass_org_term_versions,
  kilocode_users,
  organization_memberships,
  organization_seats_purchases,
  organization_paid_seat_coverage,
  organization_user_limits,
  organization_user_usage,
  organizations,
} from '@kilocode/db/schema';
import {
  KiloPassOrgAgreementState,
  KiloPassOrgBonusMode,
  KiloPassOrgIssuanceKind,
  KiloPassOrgPurchaseChannel,
} from '@kilocode/db/schema-types';
import {
  heartbeatIdempotencyKey,
  startIdempotencyKey,
  usageContextFingerprint,
  type UsageContext,
} from '@kilocode/container-usage';
import { recordOrganizationConsumption } from '@kilocode/worker-utils/organization-consumption';
import { and, eq, sql } from 'drizzle-orm';
import { resolveBillingPolicy, applyHeartbeatWithDb, applyStartWithDb } from '../src/postgres';
import { type BillingConfig } from '../src/billing-config';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      public ctx: ExecutionContext,
      public env: Cloudflare.Env
    ) {}
  },
}));
import { ContainerUsageMeter } from '../src/meter';

const connectionString = process.env.POSTGRES_URL;
if (!connectionString) throw new Error('Set POSTGRES_URL to the isolated local test database');
const client = createDrizzleClient({ connectionString, ssl: false });
const fixtures: { userId: string; orgId: string; skuId: string }[] = [];
const parentOrgIds: string[] = [];

beforeAll(async () => {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const name = `compute_usage_charge_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  await client.pool.query(
    `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "compute_usage_charge" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
  );
});

afterAll(async () => {
  for (const f of fixtures) {
    await client.db
      .delete(compute_usage_charge)
      .where(eq(compute_usage_charge.organization_id, f.orgId));
    await client.db
      .delete(container_usage_interval)
      .where(eq(container_usage_interval.subject_id, f.orgId));
    await client.db
      .delete(kilo_pass_org_qualifying_spend_events)
      .where(
        eq(kilo_pass_org_qualifying_spend_events.allocation_container_organization_id, f.orgId)
      );
    await client.db
      .delete(kilo_pass_org_issuance_snapshots)
      .where(eq(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, f.orgId));
    const agreements = await client.db
      .delete(kilo_pass_org_agreements)
      .where(eq(kilo_pass_org_agreements.parent_organization_id, f.orgId))
      .returning({ termId: kilo_pass_org_agreements.term_version_id });
    await client.db
      .delete(credit_transactions)
      .where(eq(credit_transactions.organization_id, f.orgId));
    await client.db
      .delete(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, f.orgId));
    for (const agreement of agreements)
      await client.db
        .delete(kilo_pass_org_term_versions)
        .where(eq(kilo_pass_org_term_versions.id, agreement.termId));
    await client.db.delete(organizations).where(eq(organizations.id, f.orgId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, f.userId));
    await client.db.delete(cloud_billing_sku).where(eq(cloud_billing_sku.id, f.skuId));
  }
  for (const parentOrgId of parentOrgIds) {
    await client.db
      .delete(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, parentOrgId));
    await client.db.delete(organizations).where(eq(organizations.id, parentOrgId));
  }
  await client.pool.end();
});

async function fixture() {
  const f = {
    userId: crypto.randomUUID(),
    orgId: crypto.randomUUID(),
    skuId: `compute-member-${crypto.randomUUID()}`,
  };
  fixtures.push(f);
  await client.db.insert(kilocode_users).values({
    id: f.userId,
    google_user_email: `${f.userId}@example.com`,
    google_user_name: 'Compute member',
    google_user_image_url: '',
    stripe_customer_id: `cus_${f.userId}`,
  });
  await client.db.insert(organizations).values({
    id: f.orgId,
    name: 'Compute accounting',
    require_seats: false,
    total_microdollars_acquired: 20_000_000,
    microdollars_balance: 20_000_000,
  });
  await client.db
    .insert(organization_memberships)
    .values({ organization_id: f.orgId, kilo_user_id: f.userId, role: 'member' });
  await client.db.insert(organization_user_limits).values({
    organization_id: f.orgId,
    kilo_user_id: f.userId,
    limit_type: 'daily',
    microdollar_limit: 10_000_000,
  });
  await client.db.insert(cloud_billing_sku).values({
    id: f.skuId,
    name: 'Compute member fixture',
    unit: 'second',
    rate_cents_per_unit: '1',
  });
  const context: UsageContext = {
    service: 'cloud-agent-next-sandbox-containers-standard3',
    instanceId: crypto.randomUUID(),
    sku: f.skuId,
    subject: { type: 'org', id: f.orgId },
    actor: { type: 'bot', id: 'webhook' },
    onBehalfOf: { type: 'org', id: f.orgId },
    metadata: { billingUserId: f.userId },
  };
  const start = new Date().setUTCHours(12, 0, 0, 0);
  const config: BillingConfig = {
    enabled: true,
    services: new Set(['cloud-agent-next']),
    userIds: new Set(),
    orgIds: new Set(),

    cloudAgentOrgIds: new Set([f.orgId]),
    cloudAgentExemptOrgIds: new Set(),
    cloudAgentShadowUserIds: new Set(),
    cloudAgentShadowOrgIds: new Set(),
    cloudAgentConfigValid: true,
    warnRemainingMicrodollars: 10_000_000,
  };
  const fingerprint = await usageContextFingerprint(context);
  const intervalId = `${context.service}:${context.instanceId}:${start}`;
  const admission = () =>
    applyStartWithDb(
      client.db,
      {
        ...context,
        startEpochMs: start,
        idempotencyKey: startIdempotencyKey(context.service, context.instanceId, start),
      },
      intervalId,
      fingerprint,
      start,
      config
    );
  const heartbeatInput = {
    service: context.service,
    instanceId: context.instanceId,
    startEpochMs: start,
    seq: 1,
    usageSinceLast: 300,
    idempotencyKey: heartbeatIdempotencyKey(context.service, context.instanceId, start, 1),
    context,
  };
  const heartbeat = () =>
    applyHeartbeatWithDb(
      client.db,
      heartbeatInput,
      intervalId,
      fingerprint,
      start + 300_000,
      config
    );
  const usage = async () =>
    (
      await client.db
        .select()
        .from(organization_user_usage)
        .where(
          and(
            eq(organization_user_usage.organization_id, f.orgId),
            eq(organization_user_usage.kilo_user_id, f.userId)
          )
        )
    )[0]?.microdollar_usage;
  const payer = async () =>
    (await client.db.select().from(organizations).where(eq(organizations.id, f.orgId)))[0];
  const limit = (amount: number) =>
    client.db
      .update(organization_user_limits)
      .set({ microdollar_limit: amount })
      .where(eq(organization_user_limits.organization_id, f.orgId));
  return {
    ...f,
    context,
    start,
    config,
    fingerprint,
    intervalId,
    admission,
    heartbeatInput,
    heartbeat,
    usage,
    payer,
    limit,
  };
}

describe('native organization compute accounting', () => {
  it('uses the same policy for status and starts and preserves open intervals across flag changes', async () => {
    const f = await fixture();
    const policy = () =>
      resolveBillingPolicy(
        client.db,
        f.config,
        f.context.service,
        f.context.subject,
        new Date(f.start)
      );
    f.config.cloudAgentOrgIds = new Set();
    expect(await policy()).toEqual({ policy: 'shadow', admitted: true });
    expect(await f.admission()).toMatchObject({ billingMode: 'shadow', dedup: false });
    f.config.cloudAgentOrgIds = new Set(['*']);
    expect(await policy()).toEqual({ policy: 'charged', admitted: true });
    expect(await f.admission()).toMatchObject({ billingMode: 'shadow', dedup: true });
    expect(await f.heartbeat()).toMatchObject({ billingMode: 'shadow' });
    expect((await f.payer()).microdollars_used).toBe(0);
    const paid = await fixture();
    paid.config.cloudAgentOrgIds = new Set(['*']);
    expect(await paid.admission()).toMatchObject({ billingMode: 'paid' });
    paid.config.cloudAgentOrgIds = new Set([f.orgId]);
    expect(await paid.admission()).toMatchObject({ billingMode: 'paid', dedup: true });
    expect(await paid.heartbeat()).toMatchObject({ billingMode: 'paid' });
    expect(await paid.heartbeat()).toMatchObject({ dedup: true });
    expect((await paid.payer()).microdollars_used).toBe(3_000_000);
  });
  it('refuses an invalid configuration before opening an interval', async () => {
    const f = await fixture();
    f.config.cloudAgentConfigValid = false;
    expect(await f.admission()).toMatchObject({ kind: 'rejected', code: 'shadow_not_admitted' });
    expect(
      await client.db
        .select({ id: container_usage_interval.id })
        .from(container_usage_interval)
        .where(eq(container_usage_interval.id, f.intervalId))
    ).toHaveLength(0);
  });

  it('defers a missing invoice instead of charging an active subscriber', async () => {
    const f = await fixture();
    await client.db.insert(organization_seats_purchases).values({
      organization_id: f.orgId,
      subscription_stripe_id: 'sub_' + f.orgId,
      subscription_status: 'active',
      seat_count: 1,
      amount_usd: 19,
      starts_at: new Date(f.start).toISOString(),
      expires_at: new Date(f.start + 86400000).toISOString(),
    });
    await expect(f.admission()).rejects.toThrow('payment evidence pending');
    expect((await f.payer()).microdollars_used).toBe(0);
  });
  it.each([
    {
      plan: 'teams',
      owner: 'self',
      trialEnded: true,
      seats: ['active'],
      explicit: true,
      billingMode: 'shadow',
    },
    {
      plan: 'enterprise',
      owner: 'self',
      trialEnded: false,
      seats: ['active'],
      explicit: false,
      billingMode: 'shadow',
    },
    {
      plan: 'enterprise',
      owner: 'self',
      trialEnded: true,
      seats: [],
      explicit: false,
      billingMode: 'paid',
    },
    {
      plan: 'enterprise',
      owner: 'self',
      trialEnded: false,
      seats: ['trialing'],
      explicit: true,
      billingMode: 'paid',
    },
    {
      plan: 'teams',
      owner: 'self',
      trialEnded: true,
      seats: ['active', 'past_due'],
      explicit: false,
      billingMode: 'paid',
    },
    {
      plan: 'enterprise',
      owner: 'parent',
      trialEnded: true,
      seats: ['active'],
      explicit: false,
      billingMode: 'shadow',
    },
    {
      plan: 'teams',
      owner: 'contract',
      trialEnded: true,
      seats: [],
      explicit: true,
      billingMode: 'shadow',
    },
    {
      plan: 'enterprise',
      owner: 'deleted-parent',
      trialEnded: true,
      seats: ['active'],
      explicit: false,
      billingMode: 'paid',
    },
    {
      plan: 'enterprise',
      owner: 'parent-with-child-seats',
      trialEnded: false,
      seats: ['active'],
      explicit: false,
      billingMode: 'paid',
    },
  ] as const)(
    'uses $billingMode billing for a $plan $owner org (trial ended: $trialEnded, seats: $seats, explicit: $explicit)',
    async ({ plan, owner, trialEnded, seats, explicit, billingMode }) => {
      const f = await fixture();
      f.config.cloudAgentOrgIds = new Set(explicit ? [f.orgId] : ['*']);
      f.config.warnRemainingMicrodollars = 5_000_000;
      const trial = {
        plan,
        free_trial_end_at: new Date(f.start + (trialEnded ? -1 : 1) * 86_400_000).toISOString(),
      };
      let ownerId = f.orgId;
      if (owner === 'self') {
        await client.db.update(organizations).set(trial).where(eq(organizations.id, f.orgId));
      } else {
        // A new teams child: only the parent's plan and trial apply.
        ownerId = crypto.randomUUID();
        parentOrgIds.push(ownerId);
        await client.db.insert(organizations).values({
          ...trial,
          id: ownerId,
          name: 'Compute parent',
          deleted_at:
            owner === 'deleted-parent' ? new Date(f.start - 86_400_000).toISOString() : null,
        });
        await client.db
          .update(organizations)
          .set({ parent_organization_id: ownerId })
          .where(eq(organizations.id, f.orgId));
      }
      const seatOrgId = owner === 'parent-with-child-seats' ? f.orgId : ownerId;
      if (seats.length > 0) {
        await client.db.insert(organization_seats_purchases).values(
          seats.map((status, index) => ({
            organization_id: seatOrgId,
            subscription_stripe_id: `sub_${seatOrgId}`,
            subscription_status: status,
            seat_count: 1,
            amount_usd: 19,
            starts_at: new Date(f.start).toISOString(),
            expires_at: new Date(f.start + 30 * 86_400_000).toISOString(),
            created_at: new Date(f.start - (seats.length - index) * 86_400_000).toISOString(),
          }))
        );
      }
      if (owner === 'contract') f.config.cloudAgentExemptOrgIds = new Set([ownerId]);
      if (seats.some(status => status === 'active'))
        await client.db.insert(organization_paid_seat_coverage).values({
          organization_id: seatOrgId,
          subscription_stripe_id: 'sub_' + seatOrgId,
          invoice_stripe_id: 'in_' + seatOrgId,
          period_start: new Date(f.start - 1000).toISOString(),
          period_end: new Date(f.start + 86400000).toISOString(),
          paid_seat_quantity: 1,
          net_paid_amount_cents: 1900,
          subscription_status: 'active',
          status: 'active',
          stripe_event_version: 1,
        });
      if (billingMode === 'shadow') await f.limit(0);

      expect(
        await resolveBillingPolicy(
          client.db,
          f.config,
          f.context.service,
          f.context.subject,
          new Date(f.start)
        )
      ).toEqual({ policy: billingMode === 'paid' ? 'charged' : 'exempt', admitted: true });
      expect(await f.admission()).toMatchObject({ kind: 'applied', billingMode, dedup: false });
      expect(await f.admission()).toMatchObject({ kind: 'applied', billingMode, dedup: true });
      expect(await f.heartbeat()).toMatchObject({ billingMode, budget: { verdict: 'continue' } });
      const charged = billingMode === 'paid';
      expect((await f.payer()).microdollars_used).toBe(charged ? 3_000_000 : 0);
      expect(await f.usage()).toBe(charged ? 3_000_000 : undefined);
      const charges = await client.db
        .select()
        .from(compute_usage_charge)
        .where(eq(compute_usage_charge.organization_id, f.orgId));
      expect(charges).toHaveLength(charged ? 1 : 0);
      const [interval] = await client.db
        .select()
        .from(container_usage_interval)
        .where(eq(container_usage_interval.id, f.intervalId));
      expect(interval.billing_mode).toBe(billingMode);
      expect(interval.confirmed_seconds).toBe(300);
    }
  );

  it('blocks a $1.50 allowance, counts a running $3 charge once and recovers only after the allowance rises', async () => {
    const f = await fixture();
    await f.limit(1_500_000);
    expect(await f.admission()).toMatchObject({
      kind: 'rejected',
      code: 'insufficient_credits',
      remainingMicrodollars: 1_500_000,
    });
    await f.limit(10_000_000);
    expect(await f.admission()).toMatchObject({ kind: 'applied', billingMode: 'paid' });
    await f.limit(1_500_000);
    expect(await f.heartbeat()).toMatchObject({
      budget: { verdict: 'stop', remainingMicrodollars: 0 },
    });
    expect(await f.usage()).toBe(3_000_000);
    expect((await f.payer()).microdollars_used).toBe(3_000_000);
    expect(await f.heartbeat()).toMatchObject({ dedup: true });
    expect(await f.usage()).toBe(3_000_000);
    const charges = await client.db
      .select()
      .from(compute_usage_charge)
      .where(eq(compute_usage_charge.organization_id, f.orgId));
    expect(charges).toHaveLength(1);
    await client.db
      .update(organizations)
      .set({ total_microdollars_acquired: 50_000_000 })
      .where(eq(organizations.id, f.orgId));
    const nextContext = { ...f.context, instanceId: crypto.randomUUID() };
    const fp = await usageContextFingerprint(nextContext);
    const admitNext = () =>
      applyStartWithDb(
        client.db,
        {
          ...nextContext,
          startEpochMs: f.start,
          idempotencyKey: startIdempotencyKey(nextContext.service, nextContext.instanceId, f.start),
        },
        `${f.intervalId}-next`,
        fp,
        f.start,
        f.config
      );
    expect(await admitNext()).toMatchObject({ kind: 'rejected', code: 'insufficient_credits' });
    await f.limit(10_000_000);
    expect(await admitNext()).toMatchObject({ kind: 'applied', billingMode: 'paid' });
  });

  it('keeps seat-based exemption while still recording daily compute usage', async () => {
    const f = await fixture();
    await f.limit(1_500_000);
    await client.db
      .update(organizations)
      .set({ require_seats: true })
      .where(eq(organizations.id, f.orgId));
    expect(await f.admission()).toMatchObject({ kind: 'applied' });
    expect(await f.heartbeat()).toMatchObject({ budget: { verdict: 'continue' } });
    expect(await f.usage()).toBe(3_000_000);
  });

  it('stops after membership removal and settles the measured wallet charge', async () => {
    const f = await fixture();
    await f.admission();
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, f.orgId));
    expect(await f.heartbeat()).toMatchObject({ budget: { verdict: 'stop' } });
    expect((await f.payer()).microdollars_used).toBe(3_000_000);
  });

  it('serializes gateway and compute debits with the shared member-before-wallet lock order', async () => {
    const f = await fixture();
    await f.admission();
    let releaseGateway: () => void = () => {};
    const release = new Promise<void>(resolve => {
      releaseGateway = resolve;
    });
    let gatewayReady: () => void = () => {};
    const ready = new Promise<void>(resolve => {
      gatewayReady = resolve;
    });
    const gateway = client.db.transaction(async tx => {
      await recordOrganizationConsumption(tx, {
        organizationId: f.orgId,
        kiloUserId: f.userId,
        amountMicrodollars: 500_000,
        occurredAt: new Date(f.start).toISOString(),
        source: 'ai-gateway',
        sourceId: crypto.randomUUID(),
      });
      gatewayReady();
      await release;
    });
    await ready;
    const compute = f.heartbeat();
    try {
      // Observe an actual lock wait while the gateway transaction remains open.
      await vi.waitFor(async () => {
        const waiting = await client.db.execute<{ waiting: boolean }>(sql`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
        ) AS waiting`);
        expect(waiting.rows[0].waiting).toBe(true);
      });
    } finally {
      releaseGateway();
      await Promise.all([gateway, compute]);
    }
    expect(await f.usage()).toBe(3_500_000);
    expect((await f.payer()).microdollars_used).toBe(3_500_000);
  });

  it('settles an old unattributed bot interval once, stops it, and refuses an unattributed new paid start', async () => {
    const f = await fixture();
    delete f.context.metadata;
    const fp = await usageContextFingerprint(f.context);
    const startInput = {
      ...f.context,
      startEpochMs: f.start,
      idempotencyKey: startIdempotencyKey(f.context.service, f.context.instanceId, f.start),
    };
    await expect(
      applyStartWithDb(client.db, startInput, f.intervalId, fp, f.start, f.config)
    ).resolves.toMatchObject({ kind: 'rejected', code: 'invalid_billing_attribution' });
    await applyStartWithDb(client.db, startInput, f.intervalId, fp, f.start);
    await client.db
      .update(container_usage_interval)
      .set({ billing_mode: 'paid', rate_cents_per_unit: '1' })
      .where(eq(container_usage_interval.id, f.intervalId));
    const heartbeat = () =>
      applyHeartbeatWithDb(
        client.db,
        f.heartbeatInput,
        f.intervalId,
        fp,
        f.start + 300_000,
        f.config
      );
    expect(await heartbeat()).toMatchObject({ budget: { verdict: 'stop' } });
    expect(await heartbeat()).toMatchObject({ dedup: true });
    expect((await f.payer()).microdollars_used).toBe(3_000_000);
    expect(await f.usage()).toBeUndefined();
  });

  it.each([
    { requireSeats: true, conflict: false },
    { requireSeats: false, conflict: false },
    { requireSeats: false, conflict: true },
  ])(
    'enforces member and consumption invariants: $requireSeats / $conflict',
    async ({ requireSeats, conflict }) => {
      const f = await fixture();
      await client.db
        .update(organizations)
        .set({
          total_microdollars_acquired: 50_000_000,
          microdollars_balance: 50_000_000,
          require_seats: requireSeats,
        })
        .where(eq(organizations.id, f.orgId));
      await f.limit(25_000_000);
      const [term] = await client.db
        .insert(kilo_pass_org_term_versions)
        .values({
          version_key: `compute-${f.orgId}`,
          tier: 'tier_19',
          cadence: 'monthly',
          billing_price_microdollars_per_pass: 19_000_000,
          base_credit_microdollars_per_pass: 19_000_000,
          bonus_credit_microdollars_per_pass: 3_800_000,
          unlock_spend_microdollars_per_pass: 19_000_000,
          bonus_mode: KiloPassOrgBonusMode.AfterBase,
        })
        .returning();
      const windowStart = new Date(f.start - 3_600_000).toISOString();
      const windowEnd = new Date(f.start + 86_400_000).toISOString();
      const [agreement] = await client.db
        .insert(kilo_pass_org_agreements)
        .values({
          parent_organization_id: f.orgId,
          term_version_id: term.id,
          state: KiloPassOrgAgreementState.Active,
          purchase_channel: KiloPassOrgPurchaseChannel.SelfServe,
          cadence: 'monthly',
          purchased_pass_capacity: 1,
          issuance_anchor_at: windowStart,
        })
        .returning();
      const [snapshot] = await client.db
        .insert(kilo_pass_org_issuance_snapshots)
        .values({
          agreement_id: agreement.id,
          term_version_id: term.id,
          allocation_container_organization_id: f.orgId,
          window_start: windowStart,
          window_end: windowEnd,
          qualifying_spend_starts_at: windowStart,
          kind: KiloPassOrgIssuanceKind.Regular,
          tranche_key: 'regular',
          allocated_pass_capacity: 1,
          base_credit_microdollars: 19_000_000,
          bonus_credit_microdollars: 3_800_000,
          unlock_spend_microdollars: 19_000_000,
          bonus_mode: KiloPassOrgBonusMode.AfterBase,
        })
        .returning();
      await client.db.transaction(tx =>
        recordOrganizationConsumption(tx, {
          organizationId: f.orgId,
          kiloUserId: f.userId,
          amountMicrodollars: 17_000_000,
          occurredAt: new Date(f.start).toISOString(),
          source: 'ai-gateway',
          sourceId: crypto.randomUUID(),
        })
      );
      await f.admission();
      if (conflict) {
        await client.db.insert(credit_transactions).values({
          kilo_user_id: f.userId,
          organization_id: f.orgId,
          amount_microdollars: -3_000_000,
          is_free: false,
          credit_category: `kpo:consumption:compute:${f.heartbeatInput.idempotencyKey}`,
          check_category_uniqueness: true,
        });
        await expect(f.heartbeat()).rejects.toThrow('already recorded without its segment');
        expect((await f.payer()).microdollars_used).toBe(17_000_000);
        expect(await f.usage()).toBe(17_000_000);
        const charges = await client.db
          .select()
          .from(compute_usage_charge)
          .where(eq(compute_usage_charge.organization_id, f.orgId));
        expect(charges).toHaveLength(0);
        return;
      }
      const result = await f.heartbeat();
      expect(result).toMatchObject({ budget: { verdict: requireSeats ? 'continue' : 'warn' } });
      await f.heartbeat();
      expect(await f.usage()).toBe(20_000_000);
      if (!requireSeats)
        expect(result).toMatchObject({ budget: { remainingMicrodollars: 5_000_000 } });
      const [updated] = await client.db
        .select()
        .from(kilo_pass_org_issuance_snapshots)
        .where(eq(kilo_pass_org_issuance_snapshots.id, snapshot.id));
      expect(updated.qualifying_spend_microdollars).toBe(20_000_000);
      expect(updated.bonus_unlocked_at).not.toBeNull();
      const bonuses = await client.db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.credit_category, `kpo:bonus-unlock:${snapshot.id}`));
      expect(bonuses).toHaveLength(1);
      const events = await client.db
        .select()
        .from(kilo_pass_org_qualifying_spend_events)
        .where(eq(kilo_pass_org_qualifying_spend_events.issuance_snapshot_id, snapshot.id));
      expect(events).toHaveLength(2);
      expect(events.reduce((sum, event) => sum + event.spent_microdollars, 0)).toBe(20_000_000);
      const debits = await client.db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, f.orgId),
            eq(
              credit_transactions.credit_category,
              `kpo:consumption:compute:${f.heartbeatInput.idempotencyKey}`
            )
          )
        );
      expect(debits).toHaveLength(1);
      expect(debits[0].kilo_user_id).toBe(f.userId);
      expect((await f.payer()).microdollars_used).toBe(20_000_000);
    }
  );

  it('requests one authenticated balance alert after commit and none on replay', async () => {
    const f = await fixture();
    await client.db
      .update(organizations)
      .set({
        settings: { minimum_balance: 18, minimum_balance_alert_email: ['billing@example.com'] },
      })
      .where(eq(organizations.id, f.orgId));
    const pending: Promise<unknown>[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!(url instanceof URL)) throw new Error('Expected a resolved alert URL');
      expect(url.href).toBe('https://app.kilo.ai/api/internal/organizations/compute-balance-alert');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-sts-token');
      expect(new Headers(init?.headers).has('X-Internal-Secret')).toBe(false);
      expect(JSON.parse(init?.body as string)).toEqual({ organizationId: f.orgId });
      expect((await f.payer()).microdollars_used).toBe(3_000_000);
      return Response.json({ ok: true });
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(f.start);
    const meter = new ContainerUsageMeter(
      {
        waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      } as unknown as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        HYPERDRIVE: { connectionString },
        KILOCODE_BACKEND_BASE_URL: 'https://app.kilo.ai',
        INTERNAL_API_SECRET_PROD: { get: async () => 'fixture-secret' },
        WORKER_ENV: 'production',
        STS: {
          getBundle: async () => {
            throw new Error('Enrollment must not require a secret read');
          },
          mintTokens: async (request: { tokens: { audience: string; scope: string }[] }) => ({
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'issued',
              audience,
              scope,
              token: 'fixture-sts-token',
              jti: 'fixture-jti',
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            })),
          }),
        },
        CONTAINER_BILLING_SERVICES: 'cloud-agent-next',
        CONTAINER_BILLING_CLOUD_AGENT_ORG_IDS: f.orgId,
        CONTAINER_BILLING_WARN_REMAINING_MICRODOLLARS: '10000000',
      } as unknown as Cloudflare.Env
    );
    try {
      await meter.recordStart({
        ...f.context,
        startEpochMs: f.start,
        idempotencyKey: startIdempotencyKey(f.context.service, f.context.instanceId, f.start),
      });
      clock.mockReturnValue(f.start + 300_000);
      await meter.recordHeartbeat(f.heartbeatInput);
      await Promise.all(pending);
      await meter.recordHeartbeat(f.heartbeatInput);
      await Promise.all(pending);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
      fetchMock.mockRestore();
    }
  });
});
