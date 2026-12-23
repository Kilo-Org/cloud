/* eslint-disable drizzle/enforce-delete-with-where */
import { eq, sql } from 'drizzle-orm';

import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { codingPlanCredentialFingerprint } from '@/lib/coding-plans/credential-fingerprint';
import {
  cancelCodingPlanSubscription,
  getAvailableCodingPlanIds,
  getKeyInventoryCounts,
  reassignSubscriptionCredential,
  requestCodingPlanAvailabilityNotification,
  subscribeToCodingPlan,
  terminateCodingPlanImmediately,
  uploadKeysToInventory,
} from '@/lib/coding-plans';
import {
  CODING_PLAN_CATALOG,
  CODING_PLAN_IDS,
  isCodingPlanDisabledForNewSignups,
  type CodingPlanId,
} from '@/lib/coding-plans/pricing';
import { BYTEPLUS_CODING_MODEL_IDS } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/byteplus-coding';
import {
  markCredentialManuallyRevoked,
  markCredentialManualRevocationFailed,
  requeueManualCredentialRevocation,
  replaceManualCredentialRevocation,
} from '@/lib/coding-plans/revocation';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import {
  TEST_BYOK_DATA_KEY,
  isFakeByokKmsRequest,
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  gateConcurrentKms,
  gateDecryptForDataKeyRefusal,
  sealedInventoryColumns,
} from '@/tests/helpers/coding-plan-inventory.helper';
import {
  byok_api_keys,
  coding_plan_availability_intents,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  coding_plan_terms,
  credit_transactions,
  kilocode_users,
} from '@kilocode/db/schema';

jest.mock('@kilocode/db/credit-expiration', () => {
  const actual = jest.requireActual('@kilocode/db/credit-expiration');
  return {
    ...actual,
    reconcileCreditExpirationsInTransaction: jest.fn((...args: unknown[]) =>
      actual.reconcileCreditExpirationsInTransaction(...args)
    ),
  };
});

const PLAN_ID = 'minimax-token-plan-plus';
const MAX_PLAN_ID = 'minimax-token-plan-max';
const ULTRA_PLAN_ID = 'minimax-token-plan-ultra';
const PROVIDER_ID = 'minimax';
const BYTEPLUS_PLAN_ID = 'byteplus-coding-plan-team-lite';
const BYTEPLUS_PRO_PLAN_ID = 'byteplus-coding-plan-team-pro';
const BYTEPLUS_PROVIDER_ID = 'byteplus-coding';
const COST_MICRODOLLARS = 20_000_000;
const MAX_COST_MICRODOLLARS = 50_000_000;
const ULTRA_COST_MICRODOLLARS = 120_000_000;
const BYTEPLUS_PRO_COST_MICRODOLLARS = 100_000_000;

const ADMIN_USER_ID = 'admin-user-id';

const validatedInventoryUpload = {
  validateCredential: async ({
    providerId,
    upstreamPlanId,
  }: {
    providerId: string;
    upstreamPlanId: string;
  }) =>
    providerId === BYTEPLUS_PROVIDER_ID
      ? { valid: true, upstreamUsageId: `seat-${upstreamPlanId}` }
      : { valid: true },
};

function inventoryEntry(key: string, upstreamPlanId = `upstream-plan-${crypto.randomUUID()}`) {
  return `${key}::${upstreamPlanId}`;
}

async function seedInventoryKey(
  key = `managed-test-key-${crypto.randomUUID()}`,
  planId: CodingPlanId = PLAN_ID,
  providerId = PROVIDER_ID
) {
  await uploadKeysToInventory(
    providerId,
    planId,
    [inventoryEntry(key)],
    ADMIN_USER_ID,
    validatedInventoryUpload
  );
}

async function createUserWithBalance(microdollars: number) {
  return insertTestUser({
    total_microdollars_acquired: microdollars,
    microdollars_used: 0,
  });
}

const kms = useFakeByokKms();

type CapturedQuery = { text: string; values: unknown[] };

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  Plans?: PlanNode[];
};

function captureQueries() {
  const queries: CapturedQuery[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const recordingQuery = function (this: InstanceType<typeof Client>, ...args: unknown[]): unknown {
    const [config, values] = args;
    if (typeof config === 'string') {
      queries.push({ text: config, values: Array.isArray(values) ? values : [] });
    } else if (config && typeof config === 'object') {
      const queryConfig = config as { text?: string; values?: unknown[] };
      if (typeof queryConfig.text === 'string') {
        queries.push({
          text: queryConfig.text,
          values: Array.isArray(values) ? values : (queryConfig.values ?? []),
        });
      }
    }
    return original.apply(this, args);
  };
  const spy = jest
    .spyOn(Client.prototype, 'query')
    .mockImplementation(recordingQuery as unknown as typeof Client.prototype.query);
  return { queries, restore: () => spy.mockRestore() };
}

async function explainAnalyzeNodes(query: CapturedQuery) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    await client.query('SET LOCAL enable_bitmapscan = off');
    const result = await client.query({
      text: `EXPLAIN (ANALYZE, FORMAT JSON) ${query.text}`,
      values: query.values,
    });
    const raw = (result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const root = (parsed as [{ Plan: PlanNode }])[0].Plan;
    const nodes: PlanNode[] = [];
    const visit = (node: PlanNode) => {
      nodes.push(node);
      node.Plans?.forEach(visit);
    };
    visit(root);
    return nodes;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

function inventoryValues(overrides: Partial<typeof coding_plan_key_inventory.$inferInsert> = {}) {
  return {
    plan_id: PLAN_ID,
    provider_id: PROVIDER_ID,
    upstream_plan_id: `upstream-plan-${crypto.randomUUID()}`,
    upstream_usage_id: `usage-${crypto.randomUUID()}`,
    ...sealedInventoryColumns(`secret-${crypto.randomUUID()}`),
    credential_fingerprint: crypto.randomUUID(),
    status: 'available' as const,
    ...overrides,
  };
}

async function insertInventory(
  overrides: Partial<typeof coding_plan_key_inventory.$inferInsert> = {}
) {
  const [row] = await db
    .insert(coding_plan_key_inventory)
    .values(inventoryValues(overrides))
    .returning();
  return row;
}

afterEach(async () => {
  await db.delete(coding_plan_availability_intents);
  await db.delete(coding_plan_terms);
  await db.delete(coding_plan_subscriptions);
  await db.delete(byok_api_keys);
  await db.delete(coding_plan_key_inventory);
  await db.delete(credit_transactions);
  await db.delete(kilocode_users);
});

describe('coding plans', () => {
  it('publishes the code-owned MiniMax token plan catalog entries', () => {
    expect(CODING_PLAN_CATALOG[PLAN_ID]).toEqual({
      planId: PLAN_ID,
      providerName: 'MiniMax',
      name: 'Token Plan Plus',
      providerId: PROVIDER_ID,
      coveredModelIds: ['minimax/minimax-m3'],
      costMicrodollars: COST_MICRODOLLARS,
      billingPeriodDays: 30,
      features: expect.arrayContaining(['~1.7B tokens per month of M3 usage.']),
    });
    expect(CODING_PLAN_CATALOG[MAX_PLAN_ID]).toEqual({
      planId: MAX_PLAN_ID,
      providerName: 'MiniMax',
      name: 'Token Plan Max',
      providerId: PROVIDER_ID,
      coveredModelIds: ['minimax/minimax-m3'],
      costMicrodollars: MAX_COST_MICRODOLLARS,
      billingPeriodDays: 30,
      features: expect.arrayContaining([
        '~5.1B tokens per month of M3 usage.',
        'Run 4-5 concurrent agents.',
      ]),
    });
    expect(CODING_PLAN_CATALOG[ULTRA_PLAN_ID]).toEqual({
      planId: ULTRA_PLAN_ID,
      providerName: 'MiniMax',
      name: 'Token Plan Ultra',
      providerId: PROVIDER_ID,
      coveredModelIds: ['minimax/minimax-m3'],
      costMicrodollars: ULTRA_COST_MICRODOLLARS,
      billingPeriodDays: 30,
      features: expect.arrayContaining([
        '~12.5B tokens per month of M3 usage.',
        'Run 6-7 concurrent agents.',
      ]),
    });
    expect(CODING_PLAN_CATALOG[BYTEPLUS_PLAN_ID]).toEqual({
      planId: BYTEPLUS_PLAN_ID,
      providerName: 'BytePlus',
      name: 'Enterprise Coding Plan Lite',
      providerId: BYTEPLUS_PROVIDER_ID,
      coveredModelIds: BYTEPLUS_CODING_MODEL_IDS,
      costMicrodollars: COST_MICRODOLLARS,
      billingPeriodDays: 30,
      features: expect.arrayContaining([
        'Kilo automatically configures BytePlus in your BYOK settings.',
        'Zero Data Retention: does not retain prompts or train on your data',
      ]),
    });
    expect(CODING_PLAN_CATALOG[BYTEPLUS_PRO_PLAN_ID]).toEqual({
      planId: BYTEPLUS_PRO_PLAN_ID,
      providerName: 'BytePlus',
      name: 'Enterprise Coding Plan Pro',
      providerId: BYTEPLUS_PROVIDER_ID,
      coveredModelIds: BYTEPLUS_CODING_MODEL_IDS,
      costMicrodollars: BYTEPLUS_PRO_COST_MICRODOLLARS,
      billingPeriodDays: 30,
      features: expect.arrayContaining([
        'Zero Data Retention: does not retain prompts or train on your data',
        'For complex, high-intensity development use.',
        'Approximately 9,500 requests every 5 hours, 60,000 requests per week, and 120,000 requests per 30-day subscription period.',
      ]),
    });
  });

  it('reports only catalog plans with sealed available inventory', async () => {
    await insertInventory({
      plan_id: PLAN_ID,
      encrypted_api_key_envelope: null,
    });
    await insertInventory({
      plan_id: BYTEPLUS_PLAN_ID,
      status: 'assigned',
    });
    await insertInventory({ plan_id: 'non-catalog-plan' });
    await insertInventory({ plan_id: MAX_PLAN_ID });
    await insertInventory({ plan_id: MAX_PLAN_ID });
    await insertInventory({ plan_id: BYTEPLUS_PRO_PLAN_ID });

    await expect(getAvailableCodingPlanIds()).resolves.toEqual([MAX_PLAN_ID, BYTEPLUS_PRO_PLAN_ID]);
  });

  it('probes available inventory per catalog plan with bounded lateral index scans', async () => {
    await db
      .insert(coding_plan_key_inventory)
      .values(
        CODING_PLAN_IDS.flatMap(planId =>
          Array.from({ length: 100 }, () => inventoryValues({ plan_id: planId }))
        )
      );
    await pool.query('ANALYZE coding_plan_key_inventory');

    const capture = captureQueries();
    let available: string[];
    try {
      available = await getAvailableCodingPlanIds();
    } finally {
      capture.restore();
    }

    expect(available).toEqual([...CODING_PLAN_IDS]);
    expect(capture.queries).toHaveLength(1);
    const query = capture.queries[0]!;
    expect(query.text).toMatch(/CROSS JOIN LATERAL/i);

    const nodes = await explainAnalyzeNodes(query);
    const inventoryScans = nodes.filter(
      node =>
        node['Relation Name'] === 'coding_plan_key_inventory' && node['Node Type'].includes('Scan')
    );
    expect(inventoryScans.length).toBeGreaterThan(0);
    expect(
      inventoryScans.every(node => node['Index Name'] === 'IDX_coding_plan_key_inv_available')
    ).toBe(true);
    const rowsExamined = inventoryScans.reduce(
      (total, node) => total + (node['Actual Rows'] ?? 0),
      0
    );
    expect(rowsExamined).toBeLessThanOrEqual(CODING_PLAN_IDS.length);
  });

  it('flags exactly the three MiniMax token plans as closed to new signups', () => {
    expect(isCodingPlanDisabledForNewSignups(PLAN_ID)).toBe(true);
    expect(isCodingPlanDisabledForNewSignups(MAX_PLAN_ID)).toBe(true);
    expect(isCodingPlanDisabledForNewSignups(ULTRA_PLAN_ID)).toBe(true);
    expect(isCodingPlanDisabledForNewSignups(BYTEPLUS_PLAN_ID)).toBe(false);
    expect(isCodingPlanDisabledForNewSignups(BYTEPLUS_PRO_PLAN_ID)).toBe(false);
  });

  it('rejects a new MiniMax purchase even when a managed credential is available', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('disabled-signup-key');

    await expect(subscribeToCodingPlan(user.id, PLAN_ID, 'new-signup')).rejects.toThrow(
      'MiniMax Token Plan Plus is not currently accepting new signups.'
    );
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(updatedUser.microdollars_used).toBe(0);
    expect(await db.select().from(coding_plan_subscriptions)).toHaveLength(0);
    expect(await db.select().from(coding_plan_terms)).toHaveLength(0);
  });

  it('rejects a new MiniMax availability-notification request', async () => {
    const user = await createUserWithBalance(0);

    await expect(requestCodingPlanAvailabilityNotification(user.id, PLAN_ID)).rejects.toThrow(
      'MiniMax Token Plan Plus is not currently accepting new signups.'
    );
    expect(await db.select().from(coding_plan_availability_intents)).toHaveLength(0);
  });

  it('activates BytePlus using its own BYOK provider slot for a grandfathered MiniMax subscriber', async () => {
    // MiniMax Token Plans are closed to new signups (see pricing.ts), so this
    // seeds a pre-existing MiniMax subscription directly rather than through
    // subscribeToCodingPlan, to confirm the live-subscription and BYOK-slot
    // checks stay scoped per provider_id for a user who already has one.
    const user = await createUserWithBalance(COST_MICRODOLLARS * 2);
    await seedInventoryKey('byteplus-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const [minimaxByokKey] = await db
      .insert(byok_api_keys)
      .values({
        kilo_user_id: user.id,
        provider_id: PROVIDER_ID,
        encrypted_api_key_envelope: testByokEnvelope('grandfathered-minimax-key'),
        management_source: 'coding_plan',
        created_by: user.id,
      })
      .returning();
    const [minimaxInventory] = await db
      .insert(coding_plan_key_inventory)
      .values({
        plan_id: PLAN_ID,
        provider_id: PROVIDER_ID,
        upstream_plan_id: `minimax-grandfathered-${crypto.randomUUID()}`,
        ...sealedInventoryColumns('grandfathered-minimax-key'),
        credential_fingerprint: crypto.randomUUID(),
        status: 'assigned',
        assigned_to_user_id: user.id,
        assigned_at: new Date().toISOString(),
      })
      .returning();
    const periodStart = new Date().toISOString();
    const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await db.insert(coding_plan_subscriptions).values({
      user_id: user.id,
      plan_id: PLAN_ID,
      provider_id: PROVIDER_ID,
      key_inventory_id: minimaxInventory.id,
      installed_byok_key_id: minimaxByokKey.id,
      status: 'active',
      cost_microdollars: COST_MICRODOLLARS,
      billing_period_days: 30,
      current_period_start: periodStart,
      current_period_end: periodEnd,
      credit_renewal_at: periodEnd,
    });

    const byteplus = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'byteplus-activation');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, byteplus.subscriptionId));
    const [managedKey] = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.id, subscription.installed_byok_key_id!));
    const [inventory] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(subscription).toMatchObject({
      plan_id: BYTEPLUS_PLAN_ID,
      provider_id: BYTEPLUS_PROVIDER_ID,
      status: 'active',
    });
    expect(managedKey).toMatchObject({
      provider_id: BYTEPLUS_PROVIDER_ID,
      management_source: 'coding_plan',
    });
    expect(inventory.upstream_usage_id).toBe(`seat-${inventory.upstream_plan_id}`);
  });

  it('activates an episode with one charged term and managed BYOK entry', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('lite-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);

    const result = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'activation-request');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, result.subscriptionId));
    const terms = await db
      .select()
      .from(coding_plan_terms)
      .where(eq(coding_plan_terms.subscription_id, result.subscriptionId));
    const [deduction] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    const [managedKey] = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.id, subscription.installed_byok_key_id!));
    const [inventoryKey] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(subscription.plan_id).toBe(BYTEPLUS_PLAN_ID);
    expect(subscription.provider_id).toBe(BYTEPLUS_PROVIDER_ID);
    expect(subscription.status).toBe('active');
    expect(terms).toHaveLength(1);
    expect(terms[0].kind).toBe('activation');
    expect(terms[0].cost_microdollars).toBe(COST_MICRODOLLARS);
    expect(deduction.amount_microdollars).toBe(-COST_MICRODOLLARS);
    expect(managedKey.provider_id).toBe(BYTEPLUS_PROVIDER_ID);
    expect(managedKey.management_source).toBe('coding_plan');
    expect(inventoryKey.status).toBe('assigned');
    expect(inventoryKey.assigned_to_user_id).toBe(user.id);
  });

  it('stores the managed key as a KMS envelope', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('kms-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const [inventoryRow] = await db.select().from(coding_plan_key_inventory);
    kms.requests.length = 0;

    const result = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'kms-activation');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, result.subscriptionId));
    const [managedKey] = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.id, subscription.installed_byok_key_id!));

    expect(managedKey.encrypted_api_key_envelope).toMatchObject({
      wrapped_dek: 'wrapped',
      kms_key_id: 'alias/test',
    });
    expect(
      decryptApiKey(managedKey.encrypted_api_key_envelope!.encrypted_data, TEST_BYOK_DATA_KEY)
    ).toBe('kms-key');
    // The installed key is sealed and the claimed inventory row is opened through KMS;
    // both requests run concurrently, so assert on the set rather than their order.
    expect(kms.requests).toHaveLength(2);
    expect(kms.requests).toEqual(
      expect.arrayContaining([
        {
          path: '/data-key',
          body: {
            key_id: managedKey.id,
            actor_user_id: user.id,
            owner_type: 'user',
            owner_id: user.id,
            provider_id: BYTEPLUS_PROVIDER_ID,
          },
        },
        {
          path: '/decrypt',
          body: expect.objectContaining({
            key_id: inventoryRow.id,
            owner_type: 'organization',
            provider_id: 'coding-plan-inventory',
          }),
        },
      ])
    );
  });

  it('makes both KMS requests before locking the user row on the uncontended purchase path', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('lock-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const checkedRequests: string[] = [];
    const probeErrors: unknown[] = [];
    const kmsFetch = global.fetch;
    const fetch = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      if (isFakeByokKmsRequest(input)) {
        try {
          await db.execute(sql`
            SELECT id FROM kilocode_users WHERE id = ${user.id} FOR UPDATE NOWAIT
          `);
          checkedRequests.push(new URL(String(input)).pathname);
        } catch (error) {
          probeErrors.push(error);
        }
      }
      return kmsFetch(input, init);
    });
    // Keep the preflight budget open regardless of runner scheduling. The contended
    // path, which can decrypt under the lock, has its own test.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'lock-activation');
    } finally {
      clock.mockRestore();
      fetch.mockRestore();
    }

    expect(probeErrors).toEqual([]);
    expect([...checkedRequests].sort()).toEqual(['/data-key', '/decrypt']);
  });

  it('starts data-key creation and inventory decrypt concurrently before the transaction', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('overlap-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const gate = gateConcurrentKms();
    try {
      await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'overlap-subscribe');
    } finally {
      gate.restore();
    }

    expect(gate.started).toEqual(expect.arrayContaining(['/data-key', '/decrypt']));
    expect(gate.started).toHaveLength(2);
  });

  it('rejects a purchase promptly when the data key is refused while a decrypt is in flight', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('refused-data-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const gate = gateDecryptForDataKeyRefusal();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const purchase = subscribeToCodingPlan(
        user.id,
        BYTEPLUS_PLAN_ID,
        'refused-data-key-subscribe'
      ).then(
        () => 'resolved',
        (error: unknown) => error
      );
      // Arm the deadlock guard only after the refusal, so the preflight queries and the
      // start of the decrypt are not counted against the error-path budget.
      await gate.dataKeyRefused;
      const outcome = await Promise.race([
        purchase,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out waiting for the data-key refusal')),
            1_000
          );
        }),
      ]);
      expect(String(outcome)).toContain('BYOK KMS /data-key failed with status 403');
    } finally {
      clearTimeout(timer);
      gate.release();
      gate.restore();
    }
  });

  it('fails the purchase before charging or claiming credentials when KMS is unavailable', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('kms-down-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    global.fetch = jest.fn(
      async () => new Response('{}', { status: 503 })
    ) as unknown as typeof fetch;

    await expect(
      subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'kms-down-activation')
    ).rejects.toThrow('BYOK KMS /data-key failed with status 503');

    const [unchangedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    const [inventoryKey] = await db.select().from(coding_plan_key_inventory);
    expect(unchangedUser.microdollars_used).toBe(0);
    expect(inventoryKey.status).toBe('available');
    expect(await db.select().from(coding_plan_subscriptions)).toHaveLength(0);
  });

  it('returns prior outcome when an activation request is retried', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS * 2);
    await seedInventoryKey('retry-key-1', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('retry-key-2', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);

    const first = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'same-request');
    const retried = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'same-request');
    const terms = await db.select().from(coding_plan_terms);
    const assigned = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.status, 'assigned'));
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));

    expect(retried.subscriptionId).toBe(first.subscriptionId);
    expect(terms).toHaveLength(1);
    expect(assigned).toHaveLength(1);
    expect(updatedUser.microdollars_used).toBe(COST_MICRODOLLARS);
  });

  it('rejects a new purchase while an active subscription exists', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS * 2);
    await seedInventoryKey('active-exists-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'activate');
    const [before] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));

    await expect(
      subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'second-purchase')
    ).rejects.toThrow('already has a live subscription');
    const [after] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    const terms = await db
      .select()
      .from(coding_plan_terms)
      .where(eq(coding_plan_terms.subscription_id, activation.subscriptionId));
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));

    expect(after.current_period_end).toBe(before.current_period_end);
    expect(terms.map(term => term.kind)).toEqual(['activation']);
    expect(updatedUser.microdollars_used).toBe(COST_MICRODOLLARS);
  });

  it('rejects a different BytePlus coding plan while a BytePlus subscription is live', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS + BYTEPLUS_PRO_COST_MICRODOLLARS);
    await seedInventoryKey('provider-lite-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('provider-pro-key', BYTEPLUS_PRO_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'activate-lite');

    await expect(
      subscribeToCodingPlan(user.id, BYTEPLUS_PRO_PLAN_ID, 'activate-pro')
    ).rejects.toThrow('BytePlus Coding Plan already has a live subscription');
    const terms = await db.select().from(coding_plan_terms);
    const subscriptions = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.user_id, user.id));
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));

    expect(terms).toHaveLength(1);
    expect(subscriptions).toHaveLength(1);
    expect(updatedUser.microdollars_used).toBe(COST_MICRODOLLARS);
  });

  it('allows a fresh BytePlus coding plan after the prior BytePlus subscription is canceled', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS + BYTEPLUS_PRO_COST_MICRODOLLARS);
    await seedInventoryKey('first-lite-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('second-pro-key', BYTEPLUS_PRO_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const first = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'first-plan');

    await terminateCodingPlanImmediately(first.subscriptionId);
    const second = await subscribeToCodingPlan(user.id, BYTEPLUS_PRO_PLAN_ID, 'second-plan');

    expect(second.subscriptionId).not.toBe(first.subscriptionId);
    const subscriptions = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.user_id, user.id));
    expect(subscriptions.map(subscription => subscription.status).sort()).toEqual([
      'active',
      'canceled',
    ]);
    expect(
      subscriptions.find(subscription => subscription.id === second.subscriptionId)
    ).toMatchObject({
      plan_id: BYTEPLUS_PRO_PLAN_ID,
      provider_id: BYTEPLUS_PROVIDER_ID,
      cost_microdollars: BYTEPLUS_PRO_COST_MICRODOLLARS,
    });
  });

  it('cannot create two BytePlus provider subscriptions during concurrent cross-plan purchases', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS + BYTEPLUS_PRO_COST_MICRODOLLARS);
    await seedInventoryKey('concurrent-lite-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('concurrent-pro-key', BYTEPLUS_PRO_PLAN_ID, BYTEPLUS_PROVIDER_ID);

    const outcomes = await Promise.allSettled([
      subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'concurrent-lite'),
      subscribeToCodingPlan(user.id, BYTEPLUS_PRO_PLAN_ID, 'concurrent-pro'),
    ]);
    const subscriptions = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.user_id, user.id));
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));

    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(subscriptions).toHaveLength(1);
    expect([COST_MICRODOLLARS, BYTEPLUS_PRO_COST_MICRODOLLARS]).toContain(
      updatedUser.microdollars_used
    );
  });

  it('cannot overspend credits during concurrent purchase requests', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('overspend-key-1', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('overspend-key-2', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);

    const outcomes = await Promise.allSettled([
      subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'concurrent-one'),
      subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'concurrent-two'),
    ]);
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    const subscriptions = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.user_id, user.id));

    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(updatedUser.microdollars_used).toBe(COST_MICRODOLLARS);
    expect(subscriptions).toHaveLength(1);
  });

  it('checks credit expirations only when due during subscription', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('due-check-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    jest.mocked(reconcileCreditExpirationsInTransaction).mockClear();

    await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'due-check');

    expect(reconcileCreditExpirationsInTransaction).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      expect.anything(),
      expect.any(Date),
      { onlyIfDue: true }
    );
  });

  it('cannot activate a coding plan with expired principal before any balance page is viewed', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    const expiry = new Date(Date.now() - 60_000).toISOString();
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      amount_microdollars: COST_MICRODOLLARS,
      is_free: false,
      expiry_date: expiry,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expired enrollment funds',
    });
    await db
      .update(kilocode_users)
      .set({ next_credit_expiration_at: expiry })
      .where(eq(kilocode_users.id, user.id));
    await seedInventoryKey('expired-balance-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);

    await expect(subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'expired')).rejects.toThrow(
      'Insufficient credit balance'
    );
    const payer = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(payer?.microdollars_used).toBe(0);
    expect(
      await db.query.coding_plan_subscriptions.findMany({
        where: eq(coding_plan_subscriptions.user_id, user.id),
      })
    ).toHaveLength(0);
  });

  it('rolls back activation when credits are insufficient or capacity is absent', async () => {
    const poorUser = await createUserWithBalance(COST_MICRODOLLARS - 1);
    await seedInventoryKey('rollback-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await expect(subscribeToCodingPlan(poorUser.id, BYTEPLUS_PLAN_ID, 'poor')).rejects.toThrow(
      'Insufficient credit balance'
    );

    const fundedUser = await createUserWithBalance(COST_MICRODOLLARS);
    const [availableKey] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.status, 'available'));
    await db
      .update(coding_plan_key_inventory)
      .set({ status: 'assigned' })
      .where(eq(coding_plan_key_inventory.id, availableKey.id));
    await expect(
      subscribeToCodingPlan(fundedUser.id, BYTEPLUS_PLAN_ID, 'capacity')
    ).rejects.toThrow('No managed credential');
    const [unchargedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, fundedUser.id));
    expect(unchargedUser.microdollars_used).toBe(0);
  });

  it('rejects activation when the personal BytePlus BYOK slot is occupied', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('occupied-slot-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await db.insert(byok_api_keys).values({
      kilo_user_id: user.id,
      provider_id: BYTEPLUS_PROVIDER_ID,
      encrypted_api_key_envelope: testByokEnvelope('existing-byteplus'),
      is_enabled: false,
      created_by: user.id,
    });

    await expect(subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'occupied-slot')).rejects.toThrow(
      'Remove your existing BytePlus BYOK key from /byok before subscribing to a BytePlus Coding Plan'
    );
    const [updatedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    const terms = await db.select().from(coding_plan_terms);
    const subscriptions = await db.select().from(coding_plan_subscriptions);
    const [inventory] = await db.select().from(coding_plan_key_inventory);

    expect(updatedUser.microdollars_used).toBe(0);
    expect(terms).toHaveLength(0);
    expect(subscriptions).toHaveLength(0);
    expect(inventory.status).toBe('available');
  });

  it('creates a new episode and new credential after immediate termination', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS * 2);
    await seedInventoryKey('episode-key-1', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('episode-key-2', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const first = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'first-episode');
    const [firstSubscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, first.subscriptionId));

    await terminateCodingPlanImmediately(first.subscriptionId);
    const second = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'second-episode');
    const [terminatedCredential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, firstSubscription.key_inventory_id!));

    expect(second.subscriptionId).not.toBe(first.subscriptionId);
    expect(terminatedCredential.status).toBe('revocation_pending');
    expect(terminatedCredential.assigned_to_user_id).toBeNull();
    expect(terminatedCredential.assigned_at).toBeNull();
    const subscriptions = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.user_id, user.id));
    expect(subscriptions.map(subscription => subscription.status).sort()).toEqual([
      'active',
      'canceled',
    ]);
  });

  it('preserves a detached user-managed key on termination', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('detached-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'replace-before-end');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await db
      .update(byok_api_keys)
      .set({ management_source: 'user' })
      .where(eq(byok_api_keys.id, subscription.installed_byok_key_id!));
    await db
      .update(coding_plan_subscriptions)
      .set({ installed_byok_key_id: null })
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));

    await terminateCodingPlanImmediately(activation.subscriptionId);
    const remainingKeys = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.kilo_user_id, user.id));

    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0].management_source).toBe('user');
  });

  it('schedules user cancellation without immediately removing installed access', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('cancel-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const result = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'cancel-request');

    await cancelCodingPlanSubscription(user.id, result.subscriptionId);
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, result.subscriptionId));
    const managedKeys = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.kilo_user_id, user.id));

    expect(subscription.status).toBe('active');
    expect(subscription.cancel_at_period_end).toBe(true);
    expect(managedKeys).toHaveLength(1);
  });

  it('stores upstream plan IDs separately from validated inventory credentials', async () => {
    const validateCredential = jest.fn(async () => true);

    await uploadKeysToInventory(
      PROVIDER_ID,
      PLAN_ID,
      ['test-api-key::minimax-upstream-plan-123'],
      ADMIN_USER_ID,
      {
        validateCredential,
      }
    );
    const [inventory] = await db.select().from(coding_plan_key_inventory);

    expect(validateCredential).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      planId: PLAN_ID,
      providerId: PROVIDER_ID,
      upstreamPlanId: 'minimax-upstream-plan-123',
    });
    expect(inventory.plan_id).toBe(PLAN_ID);
    expect(inventory.upstream_plan_id).toBe('minimax-upstream-plan-123');
  });

  it('rejects malformed or unvalidated inventory entries before they become available', async () => {
    const validateCredential = jest.fn(async () => false);

    await expect(
      uploadKeysToInventory(PROVIDER_ID, PLAN_ID, ['missing-plan-id'], ADMIN_USER_ID, {
        validateCredential,
      })
    ).rejects.toThrow('<api key>::<upstream plan id>');
    expect(validateCredential).not.toHaveBeenCalled();
    await expect(
      uploadKeysToInventory(PROVIDER_ID, PLAN_ID, ['invalid-key::minimax-plan-id'], ADMIN_USER_ID, {
        validateCredential,
      })
    ).rejects.toThrow('failed validation');
    expect(validateCredential).toHaveBeenCalledWith({
      apiKey: 'invalid-key',
      planId: PLAN_ID,
      providerId: PROVIDER_ID,
      upstreamPlanId: 'minimax-plan-id',
    });
    expect(await db.select().from(coding_plan_key_inventory)).toHaveLength(0);
  });

  it('rejects duplicate uploaded credentials using a secret keyed fingerprint', async () => {
    await uploadKeysToInventory(
      PROVIDER_ID,
      PLAN_ID,
      [inventoryEntry('duplicate-key', 'minimax-plan-one')],
      ADMIN_USER_ID,
      validatedInventoryUpload
    );
    await expect(
      uploadKeysToInventory(
        PROVIDER_ID,
        PLAN_ID,
        [inventoryEntry('duplicate-key', 'minimax-plan-two')],
        ADMIN_USER_ID,
        validatedInventoryUpload
      )
    ).rejects.toThrow('already present');
    const counts = await getKeyInventoryCounts(PLAN_ID);
    expect(counts).toEqual([
      { providerId: PROVIDER_ID, planId: PLAN_ID, status: 'available', count: 1 },
    ]);
  });

  it('clears credential material once revocation work starts and can remove stock permanently', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await uploadKeysToInventory(
      BYTEPLUS_PROVIDER_ID,
      BYTEPLUS_PLAN_ID,
      [inventoryEntry('revoke-success-key', 'byteplus-revoke-plan')],
      ADMIN_USER_ID,
      {
        validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-revoke-success' }),
      }
    );
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'revoke-success');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await terminateCodingPlanImmediately(activation.subscriptionId);

    let [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(credential.status).toBe('revocation_pending');
    expect(credential.upstream_plan_id).toBe('byteplus-revoke-plan');
    expect(credential.encrypted_api_key_envelope).toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.assigned_at).toBeNull();

    await markCredentialManuallyRevoked(subscription.key_inventory_id!);
    [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(credential.status).toBe('revoked');
    expect(credential.upstream_plan_id).toBe('byteplus-revoke-plan');
    expect(credential.encrypted_api_key_envelope).toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.assigned_at).toBeNull();
    expect(credential.revocation_attempt_count).toBe(1);
  });

  it('validates and stores a replacement credential for the same upstream plan ID', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    const validateCredential = jest.fn(async () => ({
      valid: true,
      upstreamUsageId: 'seat-replace-success',
    }));
    await uploadKeysToInventory(
      BYTEPLUS_PROVIDER_ID,
      BYTEPLUS_PLAN_ID,
      [inventoryEntry('replace-original-key', 'byteplus-replace-plan')],
      ADMIN_USER_ID,
      {
        validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-replace-plan' }),
      }
    );
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'replace-success');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await terminateCodingPlanImmediately(activation.subscriptionId);

    await replaceManualCredentialRevocation(
      subscription.key_inventory_id!,
      ' replace-new-key ',
      ADMIN_USER_ID,
      {
        validateCredential,
      }
    );
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(validateCredential).toHaveBeenCalledWith({
      apiKey: 'replace-new-key',
      planId: BYTEPLUS_PLAN_ID,
      providerId: BYTEPLUS_PROVIDER_ID,
      upstreamPlanId: 'byteplus-replace-plan',
    });
    expect(credential.status).toBe('available');
    expect(credential.upstream_plan_id).toBe('byteplus-replace-plan');
    expect(credential.encrypted_api_key_envelope).not.toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.revocation_requested_at).toBeNull();
    expect(credential.revocation_attempt_count).toBe(1);
    expect(await getKeyInventoryCounts(BYTEPLUS_PLAN_ID)).toEqual([
      { providerId: BYTEPLUS_PROVIDER_ID, planId: BYTEPLUS_PLAN_ID, status: 'available', count: 1 },
    ]);
  });

  it('sanitizes a BytePlus seat conflict during credential replacement', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await uploadKeysToInventory(
      BYTEPLUS_PROVIDER_ID,
      BYTEPLUS_PLAN_ID,
      [inventoryEntry('byteplus-original-key', 'byteplus-original-user')],
      ADMIN_USER_ID,
      {
        validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-original' }),
      }
    );
    await uploadKeysToInventory(
      BYTEPLUS_PROVIDER_ID,
      BYTEPLUS_PRO_PLAN_ID,
      [inventoryEntry('byteplus-existing-key', 'byteplus-existing-user')],
      ADMIN_USER_ID,
      {
        validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-already-used' }),
      }
    );
    const activation = await subscribeToCodingPlan(
      user.id,
      BYTEPLUS_PLAN_ID,
      'byteplus-replace-conflict'
    );
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await terminateCodingPlanImmediately(activation.subscriptionId);

    const replacement = replaceManualCredentialRevocation(
      subscription.key_inventory_id!,
      'byteplus-replacement-key',
      ADMIN_USER_ID,
      {
        validateCredential: async () => ({
          valid: true,
          upstreamUsageId: 'seat-already-used',
        }),
      }
    );

    await expect(replacement).rejects.toThrow(
      'The resolved BytePlus seat is already attached to inventory.'
    );
    await expect(replacement).rejects.not.toThrow('seat-already-used');
    await expect(replacement).rejects.not.toThrow('byteplus-replacement-key');
  });

  it('rejects invalid replacement credentials before returning stock to inventory', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('replace-invalid-original-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'replace-invalid');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await terminateCodingPlanImmediately(activation.subscriptionId);

    await expect(
      replaceManualCredentialRevocation(
        subscription.key_inventory_id!,
        'replace-invalid-key',
        ADMIN_USER_ID,
        {
          validateCredential: async () => false,
        }
      )
    ).rejects.toThrow('failed validation');
    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(credential.status).toBe('revocation_pending');
    expect(credential.encrypted_api_key_envelope).toBeNull();
  });

  it('rejects unchanged and duplicate replacement credentials before validating upstream', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    const validateCredential = jest.fn(async () => true);
    await uploadKeysToInventory(
      BYTEPLUS_PROVIDER_ID,
      BYTEPLUS_PLAN_ID,
      [
        inventoryEntry('replace-unchanged-original-key', 'byteplus-replace-unchanged-plan'),
        inventoryEntry('replace-duplicate-existing-key', 'byteplus-replace-duplicate-plan'),
      ],
      ADMIN_USER_ID,
      {
        validateCredential: async ({ upstreamPlanId }: { upstreamPlanId: string }) => ({
          valid: true,
          upstreamUsageId: `seat-${upstreamPlanId}`,
        }),
      }
    );
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'replace-unchanged');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await terminateCodingPlanImmediately(activation.subscriptionId);
    const [selectedCredential] = await db
      .select({ fingerprint: coding_plan_key_inventory.credential_fingerprint })
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    const unchangedApiKey =
      selectedCredential.fingerprint ===
      codingPlanCredentialFingerprint(
        process.env.BYOK_ENCRYPTION_KEY ?? '',
        'replace-unchanged-original-key'
      )
        ? 'replace-unchanged-original-key'
        : 'replace-duplicate-existing-key';
    const duplicateApiKey =
      unchangedApiKey === 'replace-unchanged-original-key'
        ? 'replace-duplicate-existing-key'
        : 'replace-unchanged-original-key';

    await expect(
      replaceManualCredentialRevocation(
        subscription.key_inventory_id!,
        unchangedApiKey,
        ADMIN_USER_ID,
        {
          validateCredential,
        }
      )
    ).rejects.toThrow('must be different');
    await expect(
      replaceManualCredentialRevocation(
        subscription.key_inventory_id!,
        duplicateApiKey,
        ADMIN_USER_ID,
        {
          validateCredential,
        }
      )
    ).rejects.toThrow('already present');

    const [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(credential.status).toBe('revocation_pending');
    expect(credential.credential_fingerprint).toBe(selectedCredential.fingerprint);
    expect(validateCredential).not.toHaveBeenCalled();
  });

  it('keeps failed manual revocation terminal and retryable', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('revoke-failure-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'revoke-failure');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));
    await terminateCodingPlanImmediately(activation.subscriptionId);

    await markCredentialManualRevocationFailed(
      subscription.key_inventory_id!,
      'BytePlus admin request failed with api_key=secret-value'
    );
    let [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(credential.status).toBe('revocation_failed');
    expect(credential.upstream_plan_id).toEqual(expect.any(String));
    expect(credential.encrypted_api_key_envelope).toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.assigned_at).toBeNull();
    expect(credential.revocation_attempt_count).toBe(1);
    expect(credential.last_revocation_error).toContain('api_key=[redacted]');

    await requeueManualCredentialRevocation(subscription.key_inventory_id!);
    [credential] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));
    expect(credential.status).toBe('revocation_pending');
    expect(credential.last_revocation_error).toBeNull();
    expect(credential.assigned_to_user_id).toBeNull();
    expect(credential.assigned_at).toBeNull();
  });

  it('clears assignment fields when reassigning a subscription credential', async () => {
    const user = await createUserWithBalance(COST_MICRODOLLARS);
    await seedInventoryKey('reassign-old-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    await seedInventoryKey('reassign-new-key', BYTEPLUS_PLAN_ID, BYTEPLUS_PROVIDER_ID);
    const activation = await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'reassign-owner');
    const [subscription] = await db
      .select()
      .from(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.id, activation.subscriptionId));

    const reassigned = await reassignSubscriptionCredential(
      activation.subscriptionId,
      ADMIN_USER_ID
    );
    const [vacated] = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.id, subscription.key_inventory_id!));

    expect(reassigned.inventoryKeyId).not.toBe(subscription.key_inventory_id);
    expect(vacated.status).toBe('revocation_pending');
    expect(vacated.assigned_to_user_id).toBeNull();
    expect(vacated.assigned_at).toBeNull();
  });
});
