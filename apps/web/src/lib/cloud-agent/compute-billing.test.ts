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
import { readSessionComputeCharges } from './compute-billing';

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
});
