/* eslint-disable drizzle/enforce-delete-with-where */
import { eq } from 'drizzle-orm';

import {
  byok_api_keys,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  coding_plan_terms,
  credit_transactions,
  kilocode_users,
} from '@kilocode/db/schema';
import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { codingPlanCredentialFingerprint } from '@/lib/coding-plans/credential-fingerprint';
import { KILO_ORGANIZATION_ID } from '@kilocode/app-shared/organizations';
import {
  TEST_BYOK_DATA_KEY,
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  CodingPlanInventoryUploadError,
  getAssignedCodingPlanApiKey,
  getAvailableCodingPlanIds,
  getAssignedCodingPlanUsageContext,
  queueAvailableInventoryForRevocation,
  reassignSubscriptionCredential,
  replaceInventoryCredential,
  requestCodingPlanAvailabilityNotification,
  subscribeToCodingPlan,
  uploadKeysToInventory,
} from '@/lib/coding-plans';
import { openCodingPlanInventoryCredential } from '@/lib/coding-plans/inventory-credential-encryption';
import {
  markCredentialManuallyRevoked,
  markCredentialManualRevocationFailed,
  replaceManualCredentialRevocation,
  requeueManualCredentialRevocation,
} from '@/lib/coding-plans/revocation';
import {
  gateConcurrentKms,
  gateDecryptForDataKeyRefusal,
  insertInventoryRow,
  sealedInventoryColumns,
} from '@/tests/helpers/coding-plan-inventory.helper';

const ADMIN_USER_ID = 'admin-user-id';
const BYTEPLUS_PLAN_ID = 'byteplus-coding-plan-team-lite';
const BYTEPLUS_PROVIDER_ID = 'byteplus-coding';
const MINIMAX_PLAN_ID = 'minimax-token-plan-plus';
const COST_MICRODOLLARS = 20_000_000;
const FIXTURE_ENVELOPE = 'fixture-envelope';

const kms = useFakeByokKms();

afterEach(async () => {
  await db.delete(coding_plan_terms);
  await db.delete(coding_plan_subscriptions);
  await db.delete(byok_api_keys);
  await db.delete(coding_plan_key_inventory);
  await db.delete(credit_transactions);
  await db.delete(kilocode_users);
});

function inventoryContext(inventoryId: string) {
  return {
    key_id: inventoryId,
    owner_type: 'organization',
    owner_id: KILO_ORGANIZATION_ID,
    provider_id: 'coding-plan-inventory',
  };
}

async function selectInventory(id: string) {
  const [row] = await db
    .select()
    .from(coding_plan_key_inventory)
    .where(eq(coding_plan_key_inventory.id, id));
  return row;
}

function expectClearedCredential(row: { encrypted_api_key_envelope: unknown }) {
  expect(row.encrypted_api_key_envelope).toBeNull();
}

function expectSealedForRow(row: Awaited<ReturnType<typeof selectInventory>>, plaintext: string) {
  expect(row.encrypted_api_key_envelope).not.toBeNull();
  expect(decryptApiKey(row.encrypted_api_key_envelope!.encrypted_data, TEST_BYOK_DATA_KEY)).toBe(
    plaintext
  );
  expect(JSON.stringify(row.encrypted_api_key_envelope)).not.toContain(plaintext);
}

async function insertSubscribableUser() {
  return insertTestUser({ total_microdollars_acquired: COST_MICRODOLLARS, microdollars_used: 0 });
}

async function insertAssignedSubscription(
  previousColumns: Pick<typeof coding_plan_key_inventory.$inferInsert, 'encrypted_api_key_envelope'>
) {
  const user = await insertTestUser();
  const previous = await insertInventoryRow({
    ...previousColumns,
    status: 'assigned',
    assigned_to_user_id: user.id,
    assigned_at: new Date().toISOString(),
  });
  const [byok] = await db
    .insert(byok_api_keys)
    .values({
      kilo_user_id: user.id,
      provider_id: BYTEPLUS_PROVIDER_ID,
      encrypted_api_key_envelope: testByokEnvelope('previous-secret'),
      management_source: 'coding_plan',
      created_by: user.id,
    })
    .returning();
  const [subscription] = await db
    .insert(coding_plan_subscriptions)
    .values({
      user_id: user.id,
      plan_id: BYTEPLUS_PLAN_ID,
      provider_id: BYTEPLUS_PROVIDER_ID,
      key_inventory_id: previous.id,
      installed_byok_key_id: byok.id,
      status: 'active',
      cost_microdollars: COST_MICRODOLLARS,
      billing_period_days: 30,
      current_period_start: '2026-06-20T12:00:00.000Z',
      current_period_end: '2026-07-20T12:00:00.000Z',
      credit_renewal_at: '2026-07-20T12:00:00.000Z',
    })
    .returning();
  return { user, previous, subscription };
}

async function installedByokPlaintext(userId: string) {
  const [byok] = await db
    .select()
    .from(byok_api_keys)
    .where(eq(byok_api_keys.kilo_user_id, userId));
  return decryptApiKey(byok.encrypted_api_key_envelope!.encrypted_data, TEST_BYOK_DATA_KEY);
}

type CapturedQuery = { text: string; values: unknown[] };

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};

/** Records every SQL statement sent to a PostgreSQL client, including transaction queries. */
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

function inventoryClaimUpdates(queries: CapturedQuery[]) {
  return queries.filter(
    query =>
      /\bupdate\s+coding_plan_key_inventory\b/i.test(query.text) &&
      /\breturning\b/i.test(query.text)
  );
}

async function explainQueryNodes(query: CapturedQuery) {
  const result = await pool.query({
    text: `EXPLAIN (FORMAT JSON) ${query.text}`,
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
}

async function insertSealedInventoryRows(
  count: number,
  prefix: string,
  plan: { planId: string; providerId: string } = {
    planId: BYTEPLUS_PLAN_ID,
    providerId: BYTEPLUS_PROVIDER_ID,
  }
) {
  const rows = Array.from({ length: count }, (_, index) => ({
    plan_id: plan.planId,
    provider_id: plan.providerId,
    upstream_plan_id: `upstream-${prefix}-${index}`,
    upstream_usage_id: `seat-${prefix}-${index}-${crypto.randomUUID()}`,
    credential_fingerprint: codingPlanCredentialFingerprint(
      process.env.BYOK_ENCRYPTION_KEY ?? '',
      crypto.randomUUID()
    ),
    status: 'available' as const,
    ...sealedInventoryColumns(`${prefix}-secret-${index}`),
  }));
  return await db.insert(coding_plan_key_inventory).values(rows).returning();
}

describe('uploadKeysToInventory', () => {
  const validateCredential = async () => ({ valid: true });

  it('writes a KMS envelope bound to each inserted row', async () => {
    await uploadKeysToInventory(
      'minimax',
      MINIMAX_PLAN_ID,
      ['upload-secret-1::upstream-1', 'upload-secret-2::upstream-2'],
      ADMIN_USER_ID,
      { validateCredential }
    );

    const rows = await db.select().from(coding_plan_key_inventory);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const plaintext =
        row.upstream_plan_id === 'upstream-1' ? 'upload-secret-1' : 'upload-secret-2';
      expectSealedForRow(row, plaintext);
    }
    const dataKeyRequests = kms.requests.filter(request => request.path === '/data-key');
    expect(dataKeyRequests).toHaveLength(2);
    expect(dataKeyRequests.map(request => request.body)).toEqual(
      expect.arrayContaining(
        rows.map(row => ({ ...inventoryContext(row.id), actor_user_id: ADMIN_USER_ID }))
      )
    );
    expect(dataKeyRequests.map(request => request.body.key_id).sort()).toEqual(
      rows.map(row => row.id).sort()
    );
  });

  it('fails without inserting anything when the KMS data key cannot be created', async () => {
    kms.fail('/data-key', 403);

    await expect(
      uploadKeysToInventory(
        'minimax',
        MINIMAX_PLAN_ID,
        ['upload-secret-kms-down::upstream-kms-down'],
        ADMIN_USER_ID,
        { validateCredential }
      )
    ).rejects.toThrow(CodingPlanInventoryUploadError);

    expect(await db.select().from(coding_plan_key_inventory)).toHaveLength(0);
  });
});

describe('openCodingPlanInventoryCredential', () => {
  it('opens the envelope with the row id as the decrypt context', async () => {
    const id = crypto.randomUUID();
    const columns = sealedInventoryColumns('envelope-value');

    await expect(openCodingPlanInventoryCredential({ id, ...columns })).resolves.toBe(
      'envelope-value'
    );

    const decryptRequests = kms.requests.filter(request => request.path === '/decrypt');
    expect(decryptRequests).toHaveLength(1);
    expect(decryptRequests[0].body).toMatchObject(inventoryContext(id));
  });

  it('reads no credential for a row without an envelope', async () => {
    const result = await openCodingPlanInventoryCredential({
      id: crypto.randomUUID(),
      encrypted_api_key_envelope: null,
    });

    expect(result).toBeNull();
    expect(kms.requests).toHaveLength(0);
  });

  it('throws when the KMS decrypt fails', async () => {
    kms.fail('/decrypt', 403);

    await expect(
      openCodingPlanInventoryCredential({
        id: crypto.randomUUID(),
        ...sealedInventoryColumns('envelope-value'),
      })
    ).rejects.toBeInstanceOf(CredentialKmsError);
  });

  it("decrypts an envelope copied from another row with the reading row's context", async () => {
    const sourceId = crypto.randomUUID();
    const readingId = crypto.randomUUID();
    const columns = sealedInventoryColumns('copied-value');

    await openCodingPlanInventoryCredential({ id: readingId, ...columns });

    const decryptRequests = kms.requests.filter(request => request.path === '/decrypt');
    expect(decryptRequests).toHaveLength(1);
    expect(decryptRequests[0].body.key_id).toBe(readingId);
    expect(decryptRequests[0].body.key_id).not.toBe(sourceId);
  });
});

describe('reading an assigned inventory credential', () => {
  async function insertAssignedMinimaxRow(
    userId: string,
    columns: Pick<typeof coding_plan_key_inventory.$inferInsert, 'encrypted_api_key_envelope'>
  ) {
    const row = await insertInventoryRow({
      plan_id: MINIMAX_PLAN_ID,
      provider_id: 'minimax',
      status: 'assigned',
      assigned_to_user_id: userId,
      ...columns,
    });
    const periodStart = '2026-06-20T12:00:00.000Z';
    const periodEnd = '2026-07-20T12:00:00.000Z';
    await db.insert(coding_plan_subscriptions).values({
      user_id: userId,
      plan_id: MINIMAX_PLAN_ID,
      provider_id: 'minimax',
      key_inventory_id: row.id,
      status: 'active',
      cost_microdollars: COST_MICRODOLLARS,
      billing_period_days: 30,
      current_period_start: periodStart,
      current_period_end: periodEnd,
      credit_renewal_at: periodEnd,
    });
    return row;
  }

  function assignmentOf(row: { id: string }, userId: string) {
    return {
      inventoryId: row.id,
      userId,
      planId: MINIMAX_PLAN_ID,
      providerId: 'minimax',
    };
  }

  it('returns the envelope credential', async () => {
    const user = await insertTestUser();
    const row = await insertAssignedMinimaxRow(user.id, sealedInventoryColumns('envelope-secret'));

    await expect(getAssignedCodingPlanUsageContext(assignmentOf(row, user.id))).resolves.toEqual({
      providerId: 'minimax',
      apiKey: 'envelope-secret',
    });
    await expect(getAssignedCodingPlanApiKey(assignmentOf(row, user.id))).resolves.toBe(
      'envelope-secret'
    );
  });

  it('authorizes a live subscription even when the owner mirror is stale or null', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const row = await insertAssignedMinimaxRow(user.id, sealedInventoryColumns('fixture-envelope'));

    await db
      .update(coding_plan_key_inventory)
      .set({ assigned_to_user_id: null, assigned_at: null })
      .where(eq(coding_plan_key_inventory.id, row.id));
    await expect(getAssignedCodingPlanUsageContext(assignmentOf(row, user.id))).resolves.toEqual({
      providerId: 'minimax',
      apiKey: FIXTURE_ENVELOPE,
    });

    await db
      .update(coding_plan_key_inventory)
      .set({ assigned_to_user_id: otherUser.id, assigned_at: new Date().toISOString() })
      .where(eq(coding_plan_key_inventory.id, row.id));
    await expect(getAssignedCodingPlanUsageContext(assignmentOf(row, user.id))).resolves.toEqual({
      providerId: 'minimax',
      apiKey: FIXTURE_ENVELOPE,
    });
  });

  it('denies a canceled subscription even when the owner mirror matches', async () => {
    const user = await insertTestUser();
    const row = await insertAssignedMinimaxRow(user.id, sealedInventoryColumns('fixture-envelope'));
    await db
      .update(coding_plan_subscriptions)
      .set({ status: 'canceled', canceled_at: new Date().toISOString() })
      .where(eq(coding_plan_subscriptions.key_inventory_id, row.id));

    await expect(getAssignedCodingPlanUsageContext(assignmentOf(row, user.id))).resolves.toBeNull();
    await expect(getAssignedCodingPlanApiKey(assignmentOf(row, user.id))).resolves.toBeNull();
    const mirror = await selectInventory(row.id);
    expect(mirror.assigned_to_user_id).toBe(user.id);
  });

  it('returns no credential for a row whose envelope is null', async () => {
    const user = await insertTestUser();
    const row = await insertAssignedMinimaxRow(user.id, { encrypted_api_key_envelope: null });

    await expect(getAssignedCodingPlanUsageContext(assignmentOf(row, user.id))).resolves.toBeNull();
    await expect(getAssignedCodingPlanApiKey(assignmentOf(row, user.id))).resolves.toBeNull();
    expect(kms.requests).toHaveLength(0);
  });

  it('returns no credential when the KMS decrypt fails', async () => {
    const user = await insertTestUser();
    const row = await insertAssignedMinimaxRow(user.id, sealedInventoryColumns('envelope-secret'));
    kms.fail('/decrypt', 403);

    await expect(getAssignedCodingPlanUsageContext(assignmentOf(row, user.id))).resolves.toBeNull();
  });
});

describe('claiming an inventory credential', () => {
  it('subscribe installs the credential from the envelope', async () => {
    const user = await insertSubscribableUser();
    const inventory = await insertInventoryRow({
      ...sealedInventoryColumns('envelope-secret'),
    });
    kms.requests.length = 0;

    await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'envelope-subscribe');

    expect(await installedByokPlaintext(user.id)).toBe('envelope-secret');
    expect(
      kms.requests.filter(request => request.path === '/decrypt').map(request => request.body)
    ).toEqual([expect.objectContaining(inventoryContext(inventory.id))]);
    expect((await selectInventory(inventory.id)).status).toBe('assigned');
  });

  it('claims the prepared candidate with a primary-key lookup and no sort', async () => {
    const user = await insertSubscribableUser();
    await insertSealedInventoryRows(100, 'fast-path');
    await pool.query('ANALYZE coding_plan_key_inventory');

    const capture = captureQueries();
    try {
      await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'fast-path-plan');
    } finally {
      capture.restore();
    }

    const updates = inventoryClaimUpdates(capture.queries);
    expect(updates).toHaveLength(1);
    const nodes = await explainQueryNodes(updates[0]!);
    expect(nodes.some(node => node['Node Type'] === 'Sort')).toBe(false);
    expect(
      nodes.some(
        node =>
          node['Node Type'] === 'Index Scan' &&
          node['Relation Name'] === 'coding_plan_key_inventory' &&
          node['Index Name'] === 'coding_plan_key_inventory_pkey'
      )
    ).toBe(true);
    expect(
      nodes.some(
        node =>
          node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'coding_plan_key_inventory'
      )
    ).toBe(false);
  });

  it('falls back to an unsorted available-inventory claim when the candidate was claimed', async () => {
    const user = await insertSubscribableUser();
    // Keep other plans' stock large relative to this plan's stock so the planner sees the
    // partial plan index as the cheaper way to reach the next claimable row.
    await insertSealedInventoryRows(500, 'fallback-other', {
      planId: MINIMAX_PLAN_ID,
      providerId: 'minimax',
    });
    await insertSealedInventoryRows(2, 'fallback-path');
    await pool.query('ANALYZE coding_plan_key_inventory');
    const fakeFetch = global.fetch;
    let candidateId: string | undefined;
    global.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (candidateId === undefined && String(input).endsWith('/decrypt')) {
        candidateId = String((JSON.parse(String(init?.body)) as { key_id: string }).key_id);
        await db
          .update(coding_plan_key_inventory)
          .set({ status: 'assigned' })
          .where(eq(coding_plan_key_inventory.id, candidateId));
      }
      return fakeFetch(input, init);
    };

    const capture = captureQueries();
    try {
      await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'fallback-path-plan');
    } finally {
      capture.restore();
      global.fetch = fakeFetch;
    }

    const updates = inventoryClaimUpdates(capture.queries);
    expect(updates).toHaveLength(2);
    const nodes = await explainQueryNodes(updates[1]!);
    expect(nodes.some(node => node['Node Type'] === 'Sort')).toBe(false);
    expect(nodes.some(node => node['Node Type'] === 'Limit')).toBe(true);
    expect(
      nodes.some(
        node =>
          node['Node Type'] === 'Index Scan' &&
          node['Relation Name'] === 'coding_plan_key_inventory' &&
          node['Index Name']?.startsWith('IDX_coding_plan_key_inv_')
      )
    ).toBe(true);
    expect(
      nodes.some(
        node =>
          node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'coding_plan_key_inventory'
      )
    ).toBe(false);
    const assignedRows = await db
      .select()
      .from(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.assigned_to_user_id, user.id));
    expect(assignedRows).toHaveLength(1);
    const claimed = assignedRows[0]!;
    expect(claimed.id).not.toBe(candidateId);
    expect(claimed.status).toBe('assigned');
  });

  it('subscribe does not claim a row whose envelope is null', async () => {
    const user = await insertSubscribableUser();
    const inventory = await insertInventoryRow({ encrypted_api_key_envelope: null });
    kms.requests.length = 0;

    await expect(
      subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'unsealed-subscribe')
    ).rejects.toThrow('No managed credential is available');

    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(0);
    expect((await selectInventory(inventory.id)).status).toBe('available');
  });

  it('does not count a row without an envelope as stock for availability or the waitlist', async () => {
    const user = await insertSubscribableUser();
    await insertInventoryRow({ encrypted_api_key_envelope: null });

    await expect(getAvailableCodingPlanIds()).resolves.not.toContain(BYTEPLUS_PLAN_ID);
    await expect(
      requestCodingPlanAvailabilityNotification(user.id, BYTEPLUS_PLAN_ID)
    ).resolves.toEqual({ requested: true });

    await insertInventoryRow({ ...sealedInventoryColumns('healthy-secret') });
    await expect(getAvailableCodingPlanIds()).resolves.toContain(BYTEPLUS_PLAN_ID);
  });

  it('subscribe claims sealed stock past a row without an envelope', async () => {
    const user = await insertSubscribableUser();
    const unsealed = await insertInventoryRow({ encrypted_api_key_envelope: null });
    await insertInventoryRow({ ...sealedInventoryColumns('healthy-secret') });

    await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'past-unsealed-subscribe');

    expect(await installedByokPlaintext(user.id)).toBe('healthy-secret');
    expect((await selectInventory(unsealed.id)).status).toBe('available');
  });

  it('subscribe opens another row under the lock when its prepared candidate was claimed', async () => {
    const user = await insertSubscribableUser();
    await insertInventoryRow({ ...sealedInventoryColumns('first-secret') });
    await insertInventoryRow({ ...sealedInventoryColumns('second-secret') });
    const fakeFetch = global.fetch;
    let candidateId: string | undefined;
    global.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (candidateId === undefined && String(input).endsWith('/decrypt')) {
        // A concurrent purchase claims the candidate while it is being decrypted.
        candidateId = String((JSON.parse(String(init?.body)) as { key_id: string }).key_id);
        await db
          .update(coding_plan_key_inventory)
          .set({ status: 'assigned' })
          .where(eq(coding_plan_key_inventory.id, candidateId));
      }
      return fakeFetch(input, init);
    };
    kms.requests.length = 0;

    await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'contended-subscribe');

    const decryptedIds = kms.requests
      .filter(request => request.path === '/decrypt')
      .map(request => request.body.key_id);
    expect(decryptedIds).toHaveLength(2);
    expect(decryptedIds[0]).toBe(candidateId);
    expect(decryptedIds[1]).not.toBe(candidateId);
    const claimed = await selectInventory(String(decryptedIds[1]));
    expect(claimed.status).toBe('assigned');
    expect(await installedByokPlaintext(user.id)).toBe(
      await openCodingPlanInventoryCredential(claimed)
    );
  });

  it('subscribe skips a row whose envelope KMS refuses and installs healthy stock', async () => {
    const user = await insertSubscribableUser();
    const refused = await insertInventoryRow({
      ...sealedInventoryColumns('refused-envelope'),
    });
    await insertInventoryRow({ ...sealedInventoryColumns('healthy-secret') });
    kms.refuseDecryptFor(refused.id);

    await subscribeToCodingPlan(user.id, BYTEPLUS_PLAN_ID, 'refused-row-subscribe');

    expect(await installedByokPlaintext(user.id)).toBe('healthy-secret');
    expect((await selectInventory(refused.id)).status).toBe('available');
  });

  it('reassign skips a row whose envelope KMS refuses and installs healthy stock', async () => {
    const { user, subscription } = await insertAssignedSubscription(
      sealedInventoryColumns('previous-secret')
    );
    const refused = await insertInventoryRow({
      ...sealedInventoryColumns('refused-envelope'),
    });
    const healthy = await insertInventoryRow({ ...sealedInventoryColumns('healthy-secret') });
    kms.refuseDecryptFor(refused.id);

    await expect(reassignSubscriptionCredential(subscription.id, ADMIN_USER_ID)).resolves.toEqual({
      inventoryKeyId: healthy.id,
    });

    expect(await installedByokPlaintext(user.id)).toBe('healthy-secret');
    expect((await selectInventory(refused.id)).status).toBe('available');
  });

  it('reassign installs the credential from the envelope and clears the previous row', async () => {
    const { user, previous, subscription } = await insertAssignedSubscription(
      sealedInventoryColumns('previous-secret')
    );
    const pooled = await insertInventoryRow({
      ...sealedInventoryColumns('pooled-envelope-secret'),
    });
    kms.requests.length = 0;

    const result = await reassignSubscriptionCredential(subscription.id, ADMIN_USER_ID);

    expect(result.inventoryKeyId).toBe(pooled.id);
    expect(await installedByokPlaintext(user.id)).toBe('pooled-envelope-secret');
    expect(
      kms.requests.filter(request => request.path === '/decrypt').map(request => request.body)
    ).toEqual([expect.objectContaining(inventoryContext(pooled.id))]);
    const previousAfter = await selectInventory(previous.id);
    expect(previousAfter.status).toBe('revocation_pending');
    expect(previousAfter.assigned_to_user_id).toBeNull();
    expect(previousAfter.assigned_at).toBeNull();
    expectClearedCredential(previousAfter);
    const pooledAfter = await selectInventory(pooled.id);
    expect(pooledAfter.status).toBe('assigned');
    expect(pooledAfter.assigned_to_user_id).toBe(user.id);
    expect(pooledAfter.assigned_at).not.toBeNull();
  });

  it('reassign prepares the pooled credential and creates a data key concurrently', async () => {
    const { subscription } = await insertAssignedSubscription(
      sealedInventoryColumns('previous-secret')
    );
    await insertInventoryRow({ ...sealedInventoryColumns('pooled-secret') });
    const gate = gateConcurrentKms();
    try {
      await reassignSubscriptionCredential(subscription.id, ADMIN_USER_ID);
    } finally {
      gate.restore();
    }

    expect(gate.started).toHaveLength(2);
    expect(gate.started).toEqual(expect.arrayContaining(['/data-key', '/decrypt']));
  });

  it('reassign fails fast when the data key is refused while a decrypt is in flight', async () => {
    const { subscription } = await insertAssignedSubscription(
      sealedInventoryColumns('previous-secret')
    );
    await insertInventoryRow({ ...sealedInventoryColumns('pooled-secret') });
    const gate = gateDecryptForDataKeyRefusal();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reassignment = reassignSubscriptionCredential(subscription.id, ADMIN_USER_ID).then(
        () => 'resolved',
        (error: unknown) => error
      );
      // Arm the deadlock guard only after the refusal, so the preview/preflight queries and
      // the start of the decrypt are not counted against the error-path budget.
      await gate.dataKeyRefused;
      const outcome = await Promise.race([
        reassignment,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out waiting for the data-key refusal')),
            1_000
          );
        }),
      ]);
      expect(String(outcome)).toContain('Unable to create an encryption key');
    } finally {
      clearTimeout(timer);
      gate.release();
      gate.restore();
    }
  });

  it('reassign does not claim a row whose envelope is null', async () => {
    const { subscription } = await insertAssignedSubscription(
      sealedInventoryColumns('previous-secret')
    );
    const unsealedRow = await insertInventoryRow({ encrypted_api_key_envelope: null });
    kms.requests.length = 0;

    await expect(reassignSubscriptionCredential(subscription.id, ADMIN_USER_ID)).rejects.toThrow();

    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(0);
    expect((await selectInventory(unsealedRow.id)).status).toBe('available');
  });
});

describe('replacing an inventory credential', () => {
  it('replaceInventoryCredential writes an envelope bound to the row id', async () => {
    const row = await insertInventoryRow({
      plan_id: MINIMAX_PLAN_ID,
      provider_id: 'minimax',
      upstream_usage_id: null,
      ...sealedInventoryColumns('old-secret'),
    });

    await replaceInventoryCredential(row.id, ' replacement-secret ', ADMIN_USER_ID, {
      validateCredential: async () => ({ valid: true }),
    });

    expectSealedForRow(await selectInventory(row.id), 'replacement-secret');
    expect(kms.requests.filter(request => request.path === '/data-key')).toEqual([
      {
        path: '/data-key',
        body: { ...inventoryContext(row.id), actor_user_id: ADMIN_USER_ID },
      },
    ]);
  });

  it('replaceInventoryCredential creates inventory and installed-key data keys concurrently', async () => {
    const { previous, subscription } = await insertAssignedSubscription(
      sealedInventoryColumns('previous-secret')
    );
    const gate = gateConcurrentKms();
    try {
      await replaceInventoryCredential(previous.id, 'replacement-secret', ADMIN_USER_ID, {
        validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-replacement' }),
      });
    } finally {
      gate.restore();
    }

    expect(gate.started).toEqual(['/data-key', '/data-key']);
    expect(kms.requests.filter(request => request.path === '/data-key')).toHaveLength(2);
    expect(kms.requests.map(request => request.body.key_id)).toEqual(
      expect.arrayContaining([previous.id, subscription.installed_byok_key_id])
    );
  });

  it.each([
    ['replaceInventoryCredential', 'available'],
    ['replaceManualCredentialRevocation', 'revocation_pending'],
  ] as const)(
    '%s rejects invalid preflight replacements before creating a data key',
    async (replacement, status) => {
      const fingerprint = (plaintext: string) =>
        codingPlanCredentialFingerprint(process.env.BYOK_ENCRYPTION_KEY ?? '', plaintext);
      const row = await insertInventoryRow({
        status,
        credential_fingerprint: fingerprint('current-secret'),
        ...sealedInventoryColumns('current-secret'),
      });
      await insertInventoryRow({
        status,
        credential_fingerprint: fingerprint('duplicate-secret'),
        ...sealedInventoryColumns('duplicate-secret'),
      });
      kms.requests.length = 0;

      type Validator = (input: {
        apiKey: string;
      }) => Promise<{ valid: boolean; upstreamUsageId?: string } | boolean>;
      const replace = (apiKey: string, validateCredential: Validator) =>
        replacement === 'replaceInventoryCredential'
          ? replaceInventoryCredential(row.id, apiKey, ADMIN_USER_ID, { validateCredential })
          : replaceManualCredentialRevocation(row.id, apiKey, ADMIN_USER_ID, {
              validateCredential,
            });

      const unchanged = jest.fn(async () => ({
        valid: true,
        upstreamUsageId: 'seat-preflight',
      }));

      await expect(replace('current-secret', unchanged)).rejects.toThrow('must be different');
      await expect(replace('duplicate-secret', unchanged)).rejects.toThrow('already present');
      await expect(replace('invalid-secret', async () => false)).rejects.toThrow(
        'failed validation'
      );
      await expect(replace('missing-seat-secret', async () => ({ valid: true }))).rejects.toThrow(
        'failed validation'
      );

      expect(unchanged).not.toHaveBeenCalled();
      expect(kms.requests).toHaveLength(0);
      const after = await selectInventory(row.id);
      expect(after.status).toBe(status);
      expect(after.credential_fingerprint).toBe(fingerprint('current-secret'));
      expectSealedForRow(after, 'current-secret');
    }
  );

  it.each(['replaceInventoryCredential', 'replaceManualCredentialRevocation'] as const)(
    '%s binds an uppercase inventory id to the lowercase id a later read uses',
    async replacement => {
      const row = await insertInventoryRow(
        replacement === 'replaceInventoryCredential'
          ? {
              plan_id: MINIMAX_PLAN_ID,
              provider_id: 'minimax',
              upstream_usage_id: null,
              ...sealedInventoryColumns('old-secret'),
            }
          : { status: 'revocation_pending' }
      );
      const uppercaseId = row.id.toUpperCase();

      if (replacement === 'replaceInventoryCredential') {
        await replaceInventoryCredential(uppercaseId, 'uppercase-replacement', ADMIN_USER_ID, {
          validateCredential: async () => ({ valid: true }),
        });
      } else {
        await replaceManualCredentialRevocation(
          uppercaseId,
          'uppercase-replacement',
          ADMIN_USER_ID,
          { validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-uppercase' }) }
        );
      }

      const stored = await selectInventory(row.id);
      await expect(openCodingPlanInventoryCredential(stored)).resolves.toBe(
        'uppercase-replacement'
      );
      const [dataKeyRequest] = kms.requests.filter(request => request.path === '/data-key');
      const decryptRequests = kms.requests.filter(request => request.path === '/decrypt');
      // The fake KMS service does not check bindings; the real one refuses a context that
      // differs from the one the data key was created for, so the request bodies must agree.
      expect(dataKeyRequest.body.key_id).toBe(row.id);
      expect(decryptRequests.at(-1)?.body).toMatchObject(inventoryContext(row.id));
    }
  );

  it('replaceManualCredentialRevocation writes an envelope bound to the row id', async () => {
    const row = await insertInventoryRow({ status: 'revocation_pending' });

    await replaceManualCredentialRevocation(row.id, ' manual-replacement ', ADMIN_USER_ID, {
      validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-manual-replacement' }),
    });

    const after = await selectInventory(row.id);
    expect(after.status).toBe('available');
    expectSealedForRow(after, 'manual-replacement');
    expect(kms.requests.filter(request => request.path === '/data-key')).toEqual([
      {
        path: '/data-key',
        body: { ...inventoryContext(row.id), actor_user_id: ADMIN_USER_ID },
      },
    ]);
  });

  it('replaceManualCredentialRevocation leaves the row untouched when the data key fails', async () => {
    const row = await insertInventoryRow({ status: 'revocation_pending' });
    kms.fail('/data-key', 403);

    await expect(
      replaceManualCredentialRevocation(row.id, 'manual-replacement', ADMIN_USER_ID, {
        validateCredential: async () => ({ valid: true, upstreamUsageId: 'seat-manual' }),
      })
    ).rejects.toThrow('Unable to create an encryption key');

    const after = await selectInventory(row.id);
    expect(after.status).toBe('revocation_pending');
    expectClearedCredential(after);
  });
});

describe('clearing an inventory credential', () => {
  it('markCredentialManuallyRevoked clears the envelope', async () => {
    const row = await insertInventoryRow({
      status: 'revocation_pending',
      ...sealedInventoryColumns('revoke-me'),
    });

    await markCredentialManuallyRevoked(row.id);

    const after = await selectInventory(row.id);
    expect(after.status).toBe('revoked');
    expectClearedCredential(after);
  });

  it('markCredentialManualRevocationFailed clears the envelope', async () => {
    const row = await insertInventoryRow({
      status: 'revocation_pending',
      ...sealedInventoryColumns('fail-me'),
    });

    await markCredentialManualRevocationFailed(row.id, 'upstream said no');

    const after = await selectInventory(row.id);
    expect(after.status).toBe('revocation_failed');
    expectClearedCredential(after);
  });

  it('requeueManualCredentialRevocation clears the envelope', async () => {
    const row = await insertInventoryRow({
      status: 'revocation_failed',
      ...sealedInventoryColumns('requeue-me'),
    });

    await requeueManualCredentialRevocation(row.id);

    const after = await selectInventory(row.id);
    expect(after.status).toBe('revocation_pending');
    expectClearedCredential(after);
  });

  it('queueAvailableInventoryForRevocation clears the envelope', async () => {
    const row = await insertInventoryRow({
      status: 'available',
      ...sealedInventoryColumns('reduce-me'),
    });

    const result = await queueAvailableInventoryForRevocation(BYTEPLUS_PLAN_ID, 1, ADMIN_USER_ID);

    expect(result.queued.map(queued => queued.id)).toEqual([row.id]);
    const after = await selectInventory(row.id);
    expect(after.status).toBe('revocation_pending');
    expectClearedCredential(after);
  });

  it('queueAvailableInventoryForRevocation ignores stale owner mirrors', async () => {
    const user = await insertTestUser();
    const row = await insertInventoryRow({
      status: 'available',
      assigned_to_user_id: user.id,
      assigned_at: new Date().toISOString(),
      ...sealedInventoryColumns('fixture-mirror'),
    });

    const result = await queueAvailableInventoryForRevocation(BYTEPLUS_PLAN_ID, 1, ADMIN_USER_ID);

    expect(result.queued.map(queued => queued.id)).toEqual([row.id]);
    const after = await selectInventory(row.id);
    expect(after.assigned_to_user_id).toBeNull();
    expect(after.assigned_at).toBeNull();
  });
});
