import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE,
  classifyModelAccessLists,
  computeModelAllowList,
  lockSnapshotPublication,
  reconcileModelAllowLists,
} from '@/lib/organizations/model-allow-list';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

const catalogModelIds = new Set(['openai/gpt-4o', 'openai/gpt-4.1', 'z-ai/glm-5']);
const fullList = ['openai/gpt-4.1', 'openai/gpt-4o', 'z-ai/glm-5'];

async function settingsOf(organizationId: string) {
  const [row] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row.settings;
}

async function updatedAtOf(organizationId: string) {
  const [row] = await db
    .select({ updated_at: organizations.updated_at })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row.updated_at;
}

async function storeSnapshot() {
  const snapshot: NormalizedOpenRouterResponse = {
    providers: [],
    total_providers: 0,
    total_models: 0,
    generated_at: '2026-01-01T00:00:00Z',
  };
  const [row] = await db
    .insert(modelsByProvider)
    .values({ data: snapshot })
    .returning({ id: modelsByProvider.id });
  return row.id;
}

function reconcile(
  snapshotId: number,
  options: { batchSize?: number; deadline?: number; newModelIds?: Set<string> } = {}
) {
  return reconcileModelAllowLists({
    snapshotId,
    catalogModelIds,
    newModelIds: options.newModelIds,
    deadline: options.deadline ?? Number.POSITIVE_INFINITY,
    batchSize: options.batchSize,
  });
}

async function insertEnterpriseOrgs(count: number): Promise<string[]> {
  const ids = Array.from(
    { length: count },
    (_, index) => `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`
  );
  await db.insert(organizations).values(
    ids.map(id => ({
      id,
      name: `Reconcile Enterprise ${id}`,
      plan: 'enterprise' as const,
      settings: { disable_new_models: true },
    }))
  );
  return ids;
}

function reconcileTimeoutEvents(warn: { mock: { calls: unknown[][] } }) {
  return warn.mock.calls
    .map(call => {
      try {
        return JSON.parse(String(call[0])) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter(
      (entry): entry is Record<string, unknown> =>
        entry !== null && entry.event === 'model_allow_list_reconcile_chunk_timeout'
    );
}

describe('reconcileModelAllowLists', () => {
  let ownerId: string;

  async function createOrg(name: string, settings: OrganizationSettings = {}) {
    return createTestOrganization(name, ownerId, 0, settings);
  }

  beforeEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(modelsByProvider);
    ownerId = (await insertTestUser()).id;
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(modelsByProvider);
  });

  test('does not materialize inherited lists even with provider and model restrictions', async () => {
    const snapshotId = await storeSnapshot();
    const unrestricted = await createOrg('Reconcile Unrestricted');
    const restricted = await createOrg('Reconcile Restricted', {
      provider_allow_list: ['openai'],
      model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
    });
    const teams = await createTestOrganization('Reconcile Teams', ownerId, 0, {}, true);
    const deleted = await createOrg('Reconcile Deleted');
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted.id));

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 0, status: 'complete' });

    expect(await settingsOf(unrestricted.id)).toEqual({});
    expect(await settingsOf(restricted.id)).toEqual({
      provider_allow_list: ['openai'],
      model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
    });
    expect(await settingsOf(teams.id)).toEqual({});
    expect(await settingsOf(deleted.id)).toEqual({});

    const updatedAt = await updatedAtOf(unrestricted.id);
    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 0, status: 'complete' });
    expect(await updatedAtOf(unrestricted.id)).toBe(updatedAt);
  });

  test('removes only one batch of current copies per sync and skips future catalog changes', async () => {
    const snapshotId = await storeSnapshot();
    const orgs = await Promise.all(
      ['A', 'B', 'C'].map(name =>
        createOrg(name, {
          model_allow_list: ['openai/gpt-4.1', 'z-ai/glm-5'],
          provider_allow_list: ['openai'],
          model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
        })
      )
    );
    const empty = await createOrg('Deny all', { model_allow_list: [] });
    const pinned = await createOrg('Pinned', {
      model_allow_list: fullList,
      disable_new_models: true,
    });
    expect(await reconcile(snapshotId, { batchSize: 2 })).toEqual({
      updatedCount: 2,
      status: 'complete',
    });
    expect(await reconcile(snapshotId, { batchSize: 2 })).toEqual({
      updatedCount: 1,
      status: 'complete',
    });
    for (const org of orgs) {
      expect(await settingsOf(org.id)).toEqual({
        provider_allow_list: ['openai'],
        model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
      });
    }
    const updatedAt = await Promise.all(orgs.map(org => updatedAtOf(org.id)));
    const result = await reconcileModelAllowLists({
      snapshotId: await storeSnapshot(),
      catalogModelIds: new Set([...fullList, 'new/model']),
      newModelIds: new Set(['new/model']),
      deadline: Number.POSITIVE_INFINITY,
    });
    expect(result.updatedCount).toBe(1);
    expect(await Promise.all(orgs.map(org => updatedAtOf(org.id)))).toEqual(updatedAt);
    expect(await settingsOf(empty.id)).toEqual({ model_allow_list: [] });
    expect(await settingsOf(pinned.id)).toMatchObject({
      model_allow_list: fullList,
      model_deny_list: ['new/model'],
    });
  });

  test('retires stale lists beyond the cleanup batch so audited additions are available', async () => {
    const snapshotId = await storeSnapshot();
    const orgs = await Promise.all(
      ['A', 'B', 'C'].map(name =>
        createOrg(name, {
          model_allow_list: ['openai/gpt-4.1'],
          model_deny_list: ['openai/gpt-4o:free'],
        })
      )
    );
    expect(
      await reconcile(snapshotId, { batchSize: 1, newModelIds: new Set(['z-ai/glm-5']) })
    ).toEqual({ updatedCount: 3, status: 'complete' });
    for (const org of orgs) {
      expect(await settingsOf(org.id)).toEqual({ model_deny_list: ['openai/gpt-4o:free'] });
    }
  });

  test('treats an empty allow list as initialized with disable_new_models', async () => {
    const snapshotId = await storeSnapshot();
    const org = await createOrg('Reconcile Empty Policy List', {
      disable_new_models: true,
      model_allow_list: [],
    });

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 1, status: 'complete' });
    expect(await settingsOf(org.id)).toEqual({
      disable_new_models: true,
      model_allow_list: [],
      model_deny_list: fullList,
    });

    const updatedAt = await updatedAtOf(org.id);
    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 0, status: 'complete' });
    expect(await updatedAtOf(org.id)).toBe(updatedAt);
  });

  test('keeps an empty baseline until there is a model outside the individual denials', async () => {
    const snapshotId = await storeSnapshot();
    const org = await createOrg('All current models denied', {
      model_allow_list: [],
      model_deny_list: fullList,
    });
    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 0, status: 'complete' });
    expect((await settingsOf(org.id)).model_allow_list).toEqual([]);

    await reconcileModelAllowLists({
      snapshotId: await storeSnapshot(),
      catalogModelIds: new Set([...fullList, 'new/model']),
      deadline: Number.POSITIVE_INFINITY,
    });
    expect(await settingsOf(org.id)).toEqual({ model_deny_list: fullList });
  });

  test('drops a stale list of an org without disable_new_models', async () => {
    const snapshotId = await storeSnapshot();
    const stale = await createOrg('Reconcile Stale', {
      model_deny_list: ['z-ai/glm-5'],
      model_allow_list: ['gone/model', 'openai/gpt-4o'],
    });
    const current = await createOrg('Reconcile Current', {
      model_allow_list: fullList,
      disable_new_models: true,
    });
    const currentUpdatedAt = await updatedAtOf(current.id);

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 1, status: 'complete' });
    expect(await settingsOf(stale.id)).toEqual({ model_deny_list: ['z-ai/glm-5'] });
    expect(await updatedAtOf(current.id)).toBe(currentUpdatedAt);
  });

  test('initializes a missing allow list with disable_new_models', async () => {
    const snapshotId = await storeSnapshot();
    const org = await createOrg('Reconcile Policy Missing List', {
      disable_new_models: true,
      model_deny_list: ['z-ai/glm-5'],
    });

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 1, status: 'complete' });
    expect(await settingsOf(org.id)).toEqual({
      disable_new_models: true,
      model_deny_list: ['z-ai/glm-5'],
      model_allow_list: ['openai/gpt-4.1', 'openai/gpt-4o'],
    });
  });

  test('denies unseen models instead of adding them to an existing disable_new_models list', async () => {
    const snapshotId = await storeSnapshot();
    const stale = await createOrg('Reconcile Policy Stale', {
      disable_new_models: true,
      model_deny_list: ['openai/gpt-4.1:free'],
      model_allow_list: ['gone/model', 'openai/gpt-4.1', 'openai/gpt-4o'],
    });
    const complete = await createOrg('Reconcile Policy Complete', {
      disable_new_models: true,
      model_deny_list: ['z-ai/glm-5', 'openai/gpt-4.1'],
      model_allow_list: ['openai/gpt-4o'],
    });
    const completeUpdatedAt = await updatedAtOf(complete.id);

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 1, status: 'complete' });
    expect(await settingsOf(stale.id)).toEqual({
      disable_new_models: true,
      // Removed and denied models leave the list; the unseen model is appended to the deny list.
      model_deny_list: ['openai/gpt-4.1:free', 'z-ai/glm-5'],
      model_allow_list: ['openai/gpt-4o'],
    });
    expect(await updatedAtOf(complete.id)).toBe(completeUpdatedAt);
  });

  test('classifies an unseen model by the policy at the time of the pass', async () => {
    const snapshotId = await storeSnapshot();
    // z-ai/glm-5 joined the catalog after the lists were last written.
    const lists = {
      model_deny_list: ['openai/gpt-4.1'],
      model_allow_list: ['openai/gpt-4o'],
    };
    const turnedOff = await createOrg('Reconcile Unseen Policy Off', {
      ...lists,
      disable_new_models: false,
    });
    const turnedOn = await createOrg('Reconcile Unseen Policy On', {
      ...lists,
      disable_new_models: true,
    });

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 2, status: 'complete' });
    expect(await settingsOf(turnedOff.id)).toEqual({
      disable_new_models: false,
      model_deny_list: ['openai/gpt-4.1'],
    });
    expect(await settingsOf(turnedOn.id)).toMatchObject({
      model_allow_list: ['openai/gpt-4o'],
      model_deny_list: ['openai/gpt-4.1', 'z-ai/glm-5'],
    });
  });

  test('matches classifyModelAccessLists for a disable_new_models org', async () => {
    const snapshotId = await storeSnapshot();
    const settings = {
      disable_new_models: true,
      model_deny_list: ['b/model:free', 'other/model'],
      model_allow_list: ['c/model', 'a/model', 'gone/model', 'b/model'],
    };
    const org = await createOrg('Reconcile Policy Parity', settings);
    const catalog = new Set(['a/model', 'b/model', 'c/model', 'd/model', 'e/model']);

    await reconcileModelAllowLists({
      snapshotId,
      catalogModelIds: catalog,
      deadline: Number.POSITIVE_INFINITY,
    });

    const expected = classifyModelAccessLists({
      modelAllowList: settings.model_allow_list,
      modelDenyList: settings.model_deny_list,
      catalog,
      disablesNewModels: true,
    });
    expect(await settingsOf(org.id)).toMatchObject({
      model_allow_list: expected.modelAllowList,
      model_deny_list: expected.modelDenyList,
    });
  });

  test('excludes new models during initialization only with disable_new_models', async () => {
    const snapshotId = await storeSnapshot();
    const policy = await createOrg('Reconcile New Models Policy', {
      disable_new_models: true,
      model_deny_list: ['openai/gpt-4o'],
    });
    const plain = await createOrg('Reconcile New Models Plain');

    await reconcile(snapshotId, { newModelIds: new Set(['z-ai/glm-5']) });

    expect(await settingsOf(policy.id)).toMatchObject({
      model_allow_list: ['openai/gpt-4.1'],
      model_deny_list: ['openai/gpt-4o', 'z-ai/glm-5'],
    });
    expect((await settingsOf(plain.id)).model_allow_list).toBeUndefined();
  });

  test('treats a deny list that is null or not an array as empty', async () => {
    const snapshotId = await storeSnapshot();
    const nullDenyList = await createOrg('Reconcile Null Deny List');
    const objectDenyList = await createOrg('Reconcile Object Deny List');
    await db
      .update(organizations)
      .set({ settings: sql`'{"model_deny_list": null}'::jsonb` })
      .where(eq(organizations.id, nullDenyList.id));
    await db
      .update(organizations)
      .set({ settings: sql`'{"model_deny_list": {"a": 1}}'::jsonb` })
      .where(eq(organizations.id, objectDenyList.id));

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 0, status: 'complete' });
    expect((await settingsOf(nullDenyList.id)).model_allow_list).toBeUndefined();
    expect((await settingsOf(objectDenyList.id)).model_allow_list).toBeUndefined();
  });

  test('matches computeModelAllowList for variant-suffixed deny entries and sorting', async () => {
    const snapshotId = await storeSnapshot();
    const tricky = new Set([
      'z-ai/glm-5',
      'a/model',
      'a/Model',
      'A/model',
      'a/model-2',
      'a/model.1',
      'a/model_x',
      'a/model2',
      'a/model/sub',
      'openai/gpt-4o',
      'kilo-auto/frontier',
      '~vendor/model',
    ]);
    const modelDenyList = [
      'openai/gpt-4o:free',
      'a/model-2:thinking:extended',
      'a/Model',
      'not/in-catalog',
      ':free',
    ];
    const restricted = await createOrg('Reconcile Tricky Restricted', {
      disable_new_models: true,
      model_deny_list: modelDenyList,
    });
    const unrestricted = await createOrg('Reconcile Tricky Unrestricted', { model_deny_list: [] });

    await reconcileModelAllowLists({
      snapshotId,
      catalogModelIds: tricky,
      deadline: Number.POSITIVE_INFINITY,
    });

    const expected = computeModelAllowList(tricky, modelDenyList);
    expect(expected).not.toContain('a/model-2');
    expect((await settingsOf(restricted.id)).model_allow_list).toEqual(expected);
    expect((await settingsOf(unrestricted.id)).model_allow_list).toBeUndefined();
  });

  test('uses the last available chunk for repairs before lower-id cleanup rows', async () => {
    const snapshotId = await storeSnapshot();
    const ids = await insertEnterpriseOrgs(MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE + 2);
    const cleanupIds = ids.slice(0, -2);
    const [stale, missing] = ids.slice(-2);
    await db
      .update(organizations)
      .set({ settings: { model_allow_list: fullList } })
      .where(inArray(organizations.id, cleanupIds));
    await db
      .update(organizations)
      .set({ settings: { model_allow_list: ['openai/gpt-4o'] } })
      .where(eq(organizations.id, stale));

    expect(await reconcile(snapshotId, { deadline: 0 })).toEqual({
      updatedCount: 2,
      status: 'budget_exhausted',
    });
    expect(await settingsOf(stale)).toEqual({});
    expect((await settingsOf(missing)).model_allow_list).toEqual(fullList);
    expect(await reconcile(snapshotId)).toEqual({
      updatedCount: cleanupIds.length,
      status: 'complete',
    });
  });

  test('stops after the time budget and leaves the rest to the next run', async () => {
    const snapshotId = await storeSnapshot();
    const orgs = await Promise.all(
      ['Reconcile Budget A', 'Reconcile Budget B', 'Reconcile Budget C'].map(name =>
        createOrg(name, { disable_new_models: true, model_deny_list: ['openai/gpt-4o'] })
      )
    );
    const orgIds = orgs.map(org => org.id);
    async function initializedCount() {
      const rows = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(inArray(organizations.id, orgIds));
      return rows.filter(row => Array.isArray(row.settings.model_allow_list)).length;
    }

    // An expired deadline still runs one batch, so every cycle makes progress.
    expect(await reconcile(snapshotId, { batchSize: 2, deadline: 0 })).toEqual({
      updatedCount: 2,
      status: 'budget_exhausted',
    });
    expect(await initializedCount()).toBe(2);

    expect(await reconcile(snapshotId, { batchSize: 2, deadline: 0 })).toEqual({
      updatedCount: 1,
      status: 'complete',
    });
    expect(await initializedCount()).toBe(3);
  });

  test('pages through more orgs than one batch', async () => {
    const snapshotId = await storeSnapshot();
    for (const name of ['Reconcile Page A', 'Reconcile Page B', 'Reconcile Page C']) {
      await createOrg(name, { disable_new_models: true, model_deny_list: ['openai/gpt-4o'] });
    }

    expect(await reconcile(snapshotId, { batchSize: 1 })).toEqual({
      updatedCount: 3,
      status: 'complete',
    });
  });

  test('leaves orgs to a newer sync when its snapshot was superseded', async () => {
    const olderSnapshotId = await storeSnapshot();
    await storeSnapshot();
    const org = await createOrg('Reconcile Superseded');

    expect(await reconcile(olderSnapshotId)).toEqual({ updatedCount: 0, status: 'superseded' });
    expect(await settingsOf(org.id)).toEqual({});
  });

  /**
   * Commits `settings` for `organizationId` while the reconcile UPDATE waits for the row lock,
   * and returns the reconcile result.
   */
  async function reconcileWhileRowLocked(
    snapshotId: number,
    organizationId: string,
    settings: OrganizationSettings
  ) {
    let releaseLock = () => {};
    const lockReleased = new Promise<void>(resolve => {
      releaseLock = resolve;
    });
    let signalLocked = () => {};
    const locked = new Promise<void>(resolve => {
      signalLocked = resolve;
    });
    const writer = db.transaction(async tx => {
      await tx.update(organizations).set({ settings }).where(eq(organizations.id, organizationId));
      signalLocked();
      await lockReleased;
    });
    await locked;

    const reconciling = reconcile(snapshotId);
    let waited = false;
    try {
      for (let attempt = 0; attempt < 100 && !waited; attempt++) {
        const { rows } = await db.execute<{ waiting: number }>(
          sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE wait_event_type = 'Lock'
                AND (query LIKE '%UPDATE "organizations"%'
                  OR query LIKE '%FROM "organizations"%')`
        );
        waited = rows[0].waiting > 0;
        if (!waited) await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally {
      releaseLock();
    }
    await writer;

    expect(waited).toBe(true);
    return reconciling;
  }

  test('skips a deny-only edit committed while cleanup waited for the row lock', async () => {
    const snapshotId = await storeSnapshot();
    const org = await createOrg('Reconcile Concurrent', { model_allow_list: fullList });

    expect(
      await reconcileWhileRowLocked(snapshotId, org.id, { model_deny_list: ['z-ai/glm-5'] })
    ).toEqual({ updatedCount: 0, status: 'complete' });
    expect(await settingsOf(org.id)).toEqual({
      model_deny_list: ['z-ai/glm-5'],
    });
  });

  test('holds back a snapshot publication until an in-flight batch commits', async () => {
    const snapshotId = await storeSnapshot();
    const org = await createOrg('Reconcile Publication', {
      disable_new_models: true,
      model_allow_list: ['gone/model', ...fullList],
    });

    const batchReady = Promise.withResolvers<number>();
    const commitBatch = Promise.withResolvers<void>();
    const publisherReady = Promise.withResolvers<number>();
    const transaction = db.transaction.bind(db);
    // Keep the real batch transaction open after its UPDATE and before commit.
    // A row-lock fixture would put the batch's own timeout on the observation.
    const intercept = jest.spyOn(db, 'transaction').mockImplementationOnce((run, config) =>
      transaction(async tx => {
        const result = await run(tx);
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        batchReady.resolve(rows[0].pid);
        await commitBatch.promise;
        return result;
      }, config)
    );
    const reconciling = reconcile(snapshotId);
    let publishing: Promise<void> | undefined;
    try {
      const batchPid = await Promise.race([batchReady.promise, reconciling.then(() => null)]);
      expect(batchPid).not.toBeNull();
      publishing = transaction(async tx => {
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        publisherReady.resolve(rows[0].pid);
        await lockSnapshotPublication(tx);
        await tx.insert(modelsByProvider).values({
          data: {
            providers: [],
            total_providers: 0,
            total_models: 0,
            generated_at: '2026-01-02T00:00:00Z',
          },
        });
      });
      const publisherPid = await Promise.race([
        publisherReady.promise,
        publishing.then(() => null),
      ]);
      expect(publisherPid).not.toBeNull();

      const observerDeadline = performance.now() + 2_000;
      let waited: boolean;
      do {
        const { rows } = await db.execute<{ waiting: boolean }>(
          sql`SELECT ${batchPid}::int = ANY(pg_blocking_pids(${publisherPid}::int)) AS waiting`
        );
        waited = rows[0].waiting;
      } while (!waited && performance.now() < observerDeadline);
      expect(waited).toBe(true);
    } finally {
      intercept.mockRestore();
      commitBatch.resolve();
      await Promise.allSettled([reconciling, publishing]);
    }

    expect(await reconciling).toEqual({ updatedCount: 1, status: 'complete' });
    await publishing;
    expect(await db.select({ id: modelsByProvider.id }).from(modelsByProvider)).toHaveLength(2);
    expect((await settingsOf(org.id)).model_allow_list).toEqual(fullList);
  }, 30_000);

  test('leaves the batch to the next run when a row stays locked', async () => {
    const snapshotId = await storeSnapshot();
    const locked = await createOrg('Reconcile Locked', { disable_new_models: true });
    const other = await createOrg('Reconcile Locked Neighbour', { disable_new_models: true });

    let releaseLock = () => {};
    const lockReleased = new Promise<void>(resolve => {
      releaseLock = resolve;
    });
    let signalLocked = () => {};
    const lockHeld = new Promise<void>(resolve => {
      signalLocked = resolve;
    });
    const writer = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${locked.id} FOR UPDATE`);
      signalLocked();
      await lockReleased;
    });
    await lockHeld;
    try {
      expect(await reconcile(snapshotId)).toEqual({ updatedCount: 0, status: 'lock_timeout' });
    } finally {
      releaseLock();
    }
    await writer;
    expect((await settingsOf(other.id)).model_allow_list).toBeUndefined();

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 2, status: 'complete' });
  }, 30_000);

  test('commits each write chunk separately so a locked row does not hold the whole batch', async () => {
    const snapshotId = await storeSnapshot();
    const orgIds = await insertEnterpriseOrgs(MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE + 1);
    const lockedId = orgIds[orgIds.length - 1];

    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    const writer = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${lockedId} FOR UPDATE`);
      signalLocked();
      await release;
    });
    await locked;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await reconcile(snapshotId)).toEqual({
        updatedCount: MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE,
        status: 'lock_timeout',
      });
      expect(reconcileTimeoutEvents(warn)).toEqual([
        {
          event: 'model_allow_list_reconcile_chunk_timeout',
          timeout: 'lock_timeout',
          organizations: 1,
        },
      ]);
      for (const id of orgIds.slice(0, MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE)) {
        expect((await settingsOf(id)).model_allow_list).toEqual(fullList);
      }
      expect((await settingsOf(lockedId)).model_allow_list).toBeUndefined();
    } finally {
      warn.mockRestore();
      allowRelease();
    }
    await writer;

    expect(await reconcile(snapshotId)).toEqual({ updatedCount: 1, status: 'complete' });
    expect((await settingsOf(lockedId)).model_allow_list).toEqual(fullList);
  }, 30_000);

  test('releases a waiting KEY SHARE check when a stalled chunk UPDATE times out', async () => {
    const snapshotId = await storeSnapshot();
    const orgIds = await insertEnterpriseOrgs(MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE + 1);
    const stalledId = orgIds[0];
    const nextChunkId = orgIds[orgIds.length - 1];

    await db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION test_model_allow_list_reconcile_stall()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_sleep(12);
        RETURN NEW;
      END
      $$
    `)
    );
    await db.execute(
      sql.raw(`
      CREATE TRIGGER test_model_allow_list_reconcile_stall
      BEFORE UPDATE ON organizations
      FOR EACH ROW
      WHEN (NEW.id = '${stalledId}'::uuid)
      EXECUTE FUNCTION test_model_allow_list_reconcile_stall()
    `)
    );

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reconciling = reconcile(snapshotId);
    try {
      let stalled = false;
      for (let attempt = 0; attempt < 500 && !stalled; attempt++) {
        const { rows } = await db.execute<{ waiting: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event = 'PgSleep'
              AND query LIKE '%UPDATE "organizations"%'
          ) AS waiting
        `);
        stalled = rows[0]?.waiting ?? false;
        if (!stalled) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(stalled).toBe(true);

      const keyShareStartedAt = performance.now();
      await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
        await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${stalledId} FOR KEY SHARE`);
      });
      expect(performance.now() - keyShareStartedAt).toBeLessThan(10_000);

      expect(await reconciling).toEqual({ updatedCount: 1, status: 'statement_timeout' });
      expect(reconcileTimeoutEvents(warn)).toEqual([
        {
          event: 'model_allow_list_reconcile_chunk_timeout',
          timeout: 'statement_timeout',
          organizations: MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE,
        },
      ]);
      for (const id of orgIds.slice(0, MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE)) {
        expect((await settingsOf(id)).model_allow_list).toBeUndefined();
      }
      expect((await settingsOf(nextChunkId)).model_allow_list).toEqual(fullList);
    } finally {
      warn.mockRestore();
      await reconciling.catch(() => undefined);
      await db.execute(
        sql.raw(`DROP TRIGGER IF EXISTS test_model_allow_list_reconcile_stall ON organizations`)
      );
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS test_model_allow_list_reconcile_stall()`));
    }

    expect(await reconcile(snapshotId)).toEqual({
      updatedCount: MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE,
      status: 'complete',
    });
    for (const id of orgIds.slice(0, MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE)) {
      expect((await settingsOf(id)).model_allow_list).toEqual(fullList);
    }
  }, 30_000);

  test('stops before locking organization rows when a newer snapshot publishes between chunks', async () => {
    const snapshotId = await storeSnapshot();
    const orgIds = await insertEnterpriseOrgs(MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE + 1);
    const blockedId = orgIds[orgIds.length - 1];

    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${blockedId} FOR UPDATE`);
      signalLocked();
      await release;
    });
    await locked;

    const realTransaction = db.transaction.bind(db);
    let transactionCalls = 0;
    const intercept = jest.spyOn(db, 'transaction').mockImplementation((run, config) => {
      transactionCalls += 1;
      if (transactionCalls === 2) {
        return db
          .insert(modelsByProvider)
          .values({
            data: {
              providers: [],
              total_providers: 0,
              total_models: 0,
              generated_at: '2026-01-02T00:00:00Z',
            },
          })
          .then(() => realTransaction(run, config));
      }
      return realTransaction(run, config);
    });
    try {
      expect(await reconcile(snapshotId)).toEqual({
        updatedCount: MODEL_ALLOW_LIST_RECONCILE_WRITE_CHUNK_SIZE,
        status: 'superseded',
      });
      expect((await settingsOf(blockedId)).model_allow_list).toBeUndefined();
    } finally {
      intercept.mockRestore();
      allowRelease();
      await holder;
    }
  }, 30_000);

  test('preserves a disable_new_models list initialized while the batch waited for the row lock', async () => {
    const snapshotId = await storeSnapshot();
    const org = await createOrg('Reconcile Concurrent Policy', { disable_new_models: true });
    const committedSettings: OrganizationSettings = {
      disable_new_models: true,
      model_deny_list: ['openai/gpt-4.1', 'z-ai/glm-5'],
      model_allow_list: ['openai/gpt-4o'],
    };

    expect(await reconcileWhileRowLocked(snapshotId, org.id, committedSettings)).toEqual({
      updatedCount: 0,
      status: 'complete',
    });
    expect(await settingsOf(org.id)).toEqual(committedSettings);
  });

  test('locks a batch in ascending organization id order while it waits on a row', async () => {
    const snapshotId = await storeSnapshot();
    const lowId = '00000000-0000-4000-8000-0000000000a1';
    const middleId = '00000000-0000-4000-8000-0000000000b1';
    const highId = '00000000-0000-4000-8000-0000000000c1';
    // Insert out of UUID order so heap order cannot stand in for the ordering.
    await db.insert(organizations).values([
      {
        id: highId,
        name: 'Order high',
        plan: 'enterprise',
        settings: { disable_new_models: true },
      },
      { id: lowId, name: 'Order low', plan: 'enterprise', settings: { disable_new_models: true } },
      {
        id: middleId,
        name: 'Order middle',
        plan: 'enterprise',
        settings: { disable_new_models: true },
      },
    ]);

    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${middleId} FOR UPDATE`);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holderPid = rows[0].pid;
      signalLocked();
      await release;
    });
    await locked;

    const reconciling = reconcile(snapshotId);
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 2000 && !blocked; attempt++) {
        const { rows } = await db.execute<{ pid: number }>(sql`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        blocked = rows.length > 0;
      }
      expect(blocked).toBe(true);
      // The batch already holds the lower row, or it could not be queued on
      // the middle one, and it has not taken the higher row.
      const code = await db
        .transaction(async tx => {
          await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${lowId} FOR UPDATE NOWAIT`);
        })
        .then(
          () => null,
          (error: unknown) => getPostgresErrorCode(error)
        );
      expect(code).toBe('55P03');
      await db.transaction(async tx => {
        await tx.execute(sql`SELECT 1 FROM organizations WHERE id = ${highId} FOR UPDATE NOWAIT`);
      });
    } finally {
      allowRelease();
      await holder;
    }
    await expect(reconciling).resolves.toEqual({ updatedCount: 3, status: 'complete' });
  }, 30_000);
});
