import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  cloud_billing_sku,
  compute_usage_charge,
  container_usage_interval,
  container_usage_segment,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { readSessionComputeCharges, SESSION_COMPUTE_RUN_LIMIT } from './compute-billing';

const USER_ID = 'oauth|compute-billing-manifest';
const SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLOUD_SESSION_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKTREE_ID = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SIBLING_SESSION = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const SIBLING_CLOUD = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INTERVAL_ID = 'interval-manifest-test';
const SIBLING_INTERVAL_ID = 'interval-sibling-test';
const SEGMENT_KEY = 'segment-manifest-test';
const SIBLING_SEGMENT_KEY = 'segment-sibling-test';
const SKU_ID = 'test-manifest-container-sku';

let user: User;

beforeAll(async () => {
  user = await insertTestUser({ id: USER_ID, is_admin: false });
  expect(user.id).toBe(USER_ID);
});

beforeEach(async () => {
  await db
    .delete(compute_usage_charge)
    .where(inArray(compute_usage_charge.usage_source_id, [SEGMENT_KEY, SIBLING_SEGMENT_KEY]));
  await db
    .delete(container_usage_segment)
    .where(inArray(container_usage_segment.interval_id, [INTERVAL_ID, SIBLING_INTERVAL_ID]));
  await db
    .delete(container_usage_interval)
    .where(inArray(container_usage_interval.id, [INTERVAL_ID, SIBLING_INTERVAL_ID]));
  await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, USER_ID));
  await db.delete(cloud_agent_worktrees).where(eq(cloud_agent_worktrees.kilo_user_id, USER_ID));
  await db.delete(cloud_billing_sku).where(eq(cloud_billing_sku.id, SKU_ID));

  await db.insert(cloud_billing_sku).values({
    id: SKU_ID,
    name: 'Manifest test container',
    unit: 'second',
    rate_cents_per_unit: '1',
  });
  await db.insert(cloud_agent_worktrees).values({
    worktree_id: WORKTREE_ID,
    kilo_user_id: USER_ID,
    organization_id: null,
    session_manifest: [
      {
        sessionId: SESSION_ID,
        cloudAgentSessionId: CLOUD_SESSION_ID,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  await db.insert(container_usage_interval).values({
    id: INTERVAL_ID,
    service: 'cloud-agent',
    instance_id: 'instance-manifest',
    start_epoch_ms: 1,
    cloud_billing_sku_id: SKU_ID,
    context_fingerprint: 'a'.repeat(64),
    subject_type: 'user',
    subject_id: USER_ID,
    actor_type: 'user',
    actor_id: USER_ID,
    session_id: CLOUD_SESSION_ID,
    started_at: '2026-01-01T00:00:00.000Z',
    last_seen_at: '2026-01-01T00:01:00.000Z',
    billing_mode: 'paid',
    rate_cents_per_unit: '1',
  });
  await db.insert(container_usage_segment).values({
    interval_id: INTERVAL_ID,
    seq: 1,
    idempotency_key: SEGMENT_KEY,
    reported_seconds: 60,
    usage_seconds: 60,
    received_at: '2026-01-01T00:01:00.000Z',
  });
  await db.insert(compute_usage_charge).values({
    usage_source: 'container_usage_segment',
    usage_source_id: SEGMENT_KEY,
    user_id: USER_ID,
    cloud_billing_sku_id: SKU_ID,
    quantity: '60',
    rate_cents_per_unit: '1',
    amount_microdollars: 1000,
    created_at: new Date().toISOString(),
  });
});

describe('readSessionComputeCharges', () => {
  it('keeps the retired sibling charges while the manifest is empty', async () => {
    await db
      .update(cloud_agent_worktrees)
      .set({ session_manifest: [] })
      .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE_ID));
    await db.insert(cli_sessions_v2).values([
      {
        session_id: SESSION_ID,
        cloud_agent_session_id: CLOUD_SESSION_ID,
        cloud_agent_worktree_id: WORKTREE_ID,
        kilo_user_id: USER_ID,
        organization_id: null,
        created_on_platform: 'cloud-agent-web',
      },
      {
        session_id: SIBLING_SESSION,
        cloud_agent_session_id: SIBLING_CLOUD,
        cloud_agent_worktree_id: WORKTREE_ID,
        kilo_user_id: USER_ID,
        organization_id: null,
        created_on_platform: 'cloud-agent-web',
      },
    ]);
    await db.insert(container_usage_interval).values({
      id: SIBLING_INTERVAL_ID,
      service: 'cloud-agent',
      instance_id: 'instance-sibling',
      start_epoch_ms: 1,
      cloud_billing_sku_id: SKU_ID,
      context_fingerprint: 'b'.repeat(64),
      subject_type: 'user',
      subject_id: USER_ID,
      actor_type: 'user',
      actor_id: USER_ID,
      session_id: SIBLING_CLOUD,
      started_at: '2026-01-01T00:02:00.000Z',
      last_seen_at: '2026-01-01T00:03:00.000Z',
      billing_mode: 'paid',
      rate_cents_per_unit: '1',
    });
    await db.insert(container_usage_segment).values({
      interval_id: SIBLING_INTERVAL_ID,
      seq: 1,
      idempotency_key: SIBLING_SEGMENT_KEY,
      reported_seconds: 60,
      usage_seconds: 60,
      received_at: '2026-01-01T00:03:00.000Z',
    });
    await db.insert(compute_usage_charge).values({
      usage_source: 'container_usage_segment',
      usage_source_id: SIBLING_SEGMENT_KEY,
      user_id: USER_ID,
      cloud_billing_sku_id: SKU_ID,
      quantity: '60',
      rate_cents_per_unit: '1',
      amount_microdollars: 2000,
      created_at: new Date().toISOString(),
    });

    await expect(
      readSessionComputeCharges(db, {
        kiloSessionId: SESSION_ID,
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toMatchObject({ amountMicrodollars: 3000, seconds: 120, scope: 'workspace' });
  });

  it('charges a workspace whose chat has no legacy session row', async () => {
    await expect(
      readSessionComputeCharges(db, {
        kiloSessionId: SESSION_ID,
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toMatchObject({
      amountMicrodollars: 1000,
      seconds: 60,
      scope: 'workspace',
      runs: [expect.objectContaining({ amountMicrodollars: 1000 })],
    });
  });

  it('resolves a pre-manifest legacy chat beside a partially backfilled manifest', async () => {
    await db.insert(cli_sessions_v2).values({
      session_id: SIBLING_SESSION,
      cloud_agent_session_id: SIBLING_CLOUD,
      cloud_agent_worktree_id: WORKTREE_ID,
      kilo_user_id: USER_ID,
      organization_id: null,
      created_on_platform: 'cloud-agent-web',
    });
    await db.insert(container_usage_interval).values({
      id: SIBLING_INTERVAL_ID,
      service: 'cloud-agent',
      instance_id: 'instance-legacy-sibling',
      start_epoch_ms: 1,
      cloud_billing_sku_id: SKU_ID,
      context_fingerprint: 'f'.repeat(64),
      subject_type: 'user',
      subject_id: USER_ID,
      actor_type: 'user',
      actor_id: USER_ID,
      session_id: SIBLING_CLOUD,
      started_at: '2026-01-01T00:02:00.000Z',
      last_seen_at: '2026-01-01T00:03:00.000Z',
      billing_mode: 'paid',
      rate_cents_per_unit: '1',
    });
    await db.insert(container_usage_segment).values({
      interval_id: SIBLING_INTERVAL_ID,
      seq: 1,
      idempotency_key: SIBLING_SEGMENT_KEY,
      reported_seconds: 60,
      usage_seconds: 60,
      received_at: '2026-01-01T00:03:00.000Z',
    });
    await db.insert(compute_usage_charge).values({
      usage_source: 'container_usage_segment',
      usage_source_id: SIBLING_SEGMENT_KEY,
      user_id: USER_ID,
      cloud_billing_sku_id: SKU_ID,
      quantity: '60',
      rate_cents_per_unit: '1',
      amount_microdollars: 2000,
      created_at: new Date().toISOString(),
    });

    await expect(
      readSessionComputeCharges(db, {
        kiloSessionId: SIBLING_SESSION,
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toMatchObject({
      amountMicrodollars: 3000,
      seconds: 120,
      scope: 'workspace',
    });
  });

  it('reconciles earlierRuns in one query without a transaction', async () => {
    const stats = { transactions: 0, selects: 0 };
    const instrumented = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (...args: unknown[]) => {
            stats.transactions++;
            return (target.transaction as unknown as (...a: unknown[]) => unknown).apply(
              target,
              args
            );
          };
        }
        if (prop === 'select') {
          return (...args: unknown[]) => {
            stats.selects++;
            return (target.select as unknown as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await expect(
      readSessionComputeCharges(instrumented, {
        kiloSessionId: SESSION_ID,
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toMatchObject({ amountMicrodollars: 1000, seconds: 60 });

    expect(stats.transactions).toBe(0);
    expect(stats.selects).toBe(5);
  });

  it('reconciles more than the listed runs and detects uncharged shadow intervals', async () => {
    const duration = 60;
    const extraIds = Array.from({ length: SESSION_COMPUTE_RUN_LIMIT + 2 }, (_, i) => ({
      intervalId: `interval-earlier-${i}`,
      segmentKey: `segment-earlier-${i}`,
      startedAt: new Date(Date.UTC(2026, 0, 2, 0, 0, i)).toISOString(),
      amountMicrodollars: 100 * (i + 1),
    }));
    try {
      for (const extra of extraIds) {
        await db.insert(container_usage_interval).values({
          id: extra.intervalId,
          service: 'cloud-agent',
          instance_id: `instance-${extra.intervalId}`,
          start_epoch_ms: 1,
          cloud_billing_sku_id: SKU_ID,
          context_fingerprint: 'c'.repeat(64),
          subject_type: 'user',
          subject_id: USER_ID,
          actor_type: 'user',
          actor_id: USER_ID,
          session_id: CLOUD_SESSION_ID,
          started_at: extra.startedAt,
          last_seen_at: extra.startedAt,
          billing_mode: 'paid',
          rate_cents_per_unit: '1',
        });
        await db.insert(container_usage_segment).values({
          interval_id: extra.intervalId,
          seq: 1,
          idempotency_key: extra.segmentKey,
          reported_seconds: duration,
          usage_seconds: duration,
          received_at: extra.startedAt,
        });
        await db.insert(compute_usage_charge).values({
          usage_source: 'container_usage_segment',
          usage_source_id: extra.segmentKey,
          user_id: USER_ID,
          cloud_billing_sku_id: SKU_ID,
          quantity: String(duration),
          rate_cents_per_unit: '1',
          amount_microdollars: extra.amountMicrodollars,
          created_at: new Date().toISOString(),
        });
      }

      const result = await readSessionComputeCharges(db, {
        kiloSessionId: SESSION_ID,
        userId: USER_ID,
        organizationId: null,
      });
      expect(result?.runs).toHaveLength(SESSION_COMPUTE_RUN_LIMIT);
      expect(result?.earlierRuns).toEqual(
        expect.objectContaining({
          count: extraIds.length + 1 - SESSION_COMPUTE_RUN_LIMIT,
          seconds: duration * (extraIds.length + 1 - SESSION_COMPUTE_RUN_LIMIT),
        })
      );
      expect(result?.hasUnchargedUsage).toBeUndefined();

      await db.insert(container_usage_interval).values({
        id: 'interval-shadow-earlier',
        service: 'cloud-agent',
        instance_id: 'instance-shadow-earlier',
        start_epoch_ms: 1,
        cloud_billing_sku_id: SKU_ID,
        context_fingerprint: 'd'.repeat(64),
        subject_type: 'user',
        subject_id: USER_ID,
        actor_type: 'user',
        actor_id: USER_ID,
        session_id: CLOUD_SESSION_ID,
        started_at: '2026-01-01T00:00:00.000Z',
        last_seen_at: '2026-01-01T00:01:00.000Z',
        billing_mode: 'shadow',
        rate_cents_per_unit: null,
      });
      await expect(
        readSessionComputeCharges(db, {
          kiloSessionId: SESSION_ID,
          userId: USER_ID,
          organizationId: null,
        })
      ).resolves.toMatchObject({ hasUnchargedUsage: true });
    } finally {
      await db.delete(compute_usage_charge).where(
        inArray(
          compute_usage_charge.usage_source_id,
          extraIds.map(extra => extra.segmentKey)
        )
      );
      await db
        .delete(container_usage_segment)
        .where(
          inArray(container_usage_segment.interval_id, [
            ...extraIds.map(extra => extra.intervalId),
            'interval-shadow-earlier',
          ])
        );
      await db
        .delete(container_usage_interval)
        .where(
          inArray(container_usage_interval.id, [
            ...extraIds.map(extra => extra.intervalId),
            'interval-shadow-earlier',
          ])
        );
    }
  });

  it('reports a shadow interval when there are no charged runs', async () => {
    await db
      .delete(compute_usage_charge)
      .where(eq(compute_usage_charge.usage_source_id, SEGMENT_KEY));
    await db.insert(container_usage_interval).values({
      id: 'interval-shadow-zero',
      service: 'cloud-agent',
      instance_id: 'instance-shadow-zero',
      start_epoch_ms: 1,
      cloud_billing_sku_id: SKU_ID,
      context_fingerprint: 'e'.repeat(64),
      subject_type: 'user',
      subject_id: USER_ID,
      actor_type: 'user',
      actor_id: USER_ID,
      session_id: CLOUD_SESSION_ID,
      started_at: '2026-01-01T00:00:00.000Z',
      last_seen_at: '2026-01-01T00:01:00.000Z',
      billing_mode: 'shadow',
      rate_cents_per_unit: null,
    });
    try {
      await expect(
        readSessionComputeCharges(db, {
          kiloSessionId: SESSION_ID,
          userId: USER_ID,
          organizationId: null,
        })
      ).resolves.toMatchObject({
        amountMicrodollars: 0,
        seconds: 0,
        runs: [],
        earlierRuns: null,
        hasUnchargedUsage: true,
      });
    } finally {
      await db
        .delete(container_usage_interval)
        .where(eq(container_usage_interval.id, 'interval-shadow-zero'));
    }
  });
});
