import { randomUUID } from 'node:crypto';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import {
  configurations,
  contentVersions,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';
import {
  clearKFactoryTaskContentReads,
  invalidateKFactoryTaskContentReads,
  KFACTORY_TASK_CONTENT_IN_FLIGHT_TTL_MS,
  KFACTORY_TASK_CONTENT_MAX_CONCURRENCY,
  readKFactoryTaskContentTexts,
} from './task-content-reads';
import { loadTaskCurrentState, readKFactoryTaskRevision } from './tasks';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for condition');
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body!;
}

type Fixture = ReturnType<typeof createFixture>;

function createFixture(options: { unitCount?: number } = {}) {
  const taskId = randomUUID();
  const revisionId = randomUUID();
  const configurationId = randomUUID();
  const configurationRevisionId = randomUUID();
  const promptId = randomUUID();
  const planId = randomUUID();
  const exitCriteriaId = randomUUID();
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const unitCount = options.unitCount ?? 2;

  const contentTexts = new Map<string, string>();
  const contentIds = [promptId, planId, exitCriteriaId];
  const unitIds: string[] = [];
  for (let index = 0; index < unitCount; index++) {
    const descriptionId = index === 0 ? promptId : randomUUID();
    if (index > 0) contentIds.push(descriptionId);
    unitIds.push(randomUUID());
    contentTexts.set(descriptionId, `description-${index}`);
  }
  contentTexts.set(promptId, 'prompt-text');
  contentTexts.set(planId, 'plan-text');
  contentTexts.set(exitCriteriaId, 'exit-text');

  const contentRows = contentIds.map(id => ({ id, objectKey: `content/${id}` }));
  const textByKey = new Map(
    contentRows.map(row => [row.objectKey, contentTexts.get(row.id) ?? 'missing'])
  );
  const revisionRow = {
    id: revisionId,
    taskId,
    version: 1,
    promptContentId: promptId,
    configurationId,
    configurationRevisionId,
    machineVersion: 1,
    taskState: 'open',
    createdAt,
  };
  const taskRow = {
    id: taskId,
    version: 1,
    currentRevisionId: revisionId,
    createdAt,
    updatedAt: createdAt,
  };
  const milestones = [
    {
      id: 'm1',
      position: 0,
      planContentId: planId,
      exitCriteriaContentId: exitCriteriaId,
      outline: true,
    },
  ];
  const units = unitIds.map((unitId, index) => ({
    id: unitId,
    position: index,
    milestoneId: 'm1',
    descriptionContentId: index === 0 ? promptId : contentIds[3 + (index - 1)],
    machineVersion: 1,
    state: 'pending',
    version: 1,
  }));
  return {
    taskId,
    revisionId,
    configurationId,
    configurationRevisionId,
    promptId,
    contentIds,
    contentRows,
    contentTexts,
    textByKey,
    taskRow,
    revisionRow,
    milestones,
    units,
    conditions: [] as Array<Record<string, unknown>>,
    checklist: [] as Array<Record<string, unknown>>,
  };
}

type QueryInfo = { table: unknown; hasJoin: boolean };

type FakeQueryBuilder = {
  from(table: unknown): FakeQueryBuilder;
  innerJoin(): FakeQueryBuilder;
  where(): FakeQueryBuilder;
  orderBy(): FakeQueryBuilder;
  limit(): FakeQueryBuilder;
  then(onFulfilled?: unknown, onRejected?: unknown): Promise<unknown>;
};

function createFakeDb(
  fixture: Fixture,
  options: {
    onQuery?: (info: QueryInfo) => void;
    resolve?: (info: QueryInfo) => unknown;
  } = {}
): KFactoryDatabase {
  const defaultResult = ({ table }: QueryInfo): unknown => {
    if (table === tasks) return [fixture.taskRow];
    if (table === taskRevisions) return [fixture.revisionRow];
    if (table === taskRevisionMilestones) return fixture.milestones;
    if (table === taskRevisionUnits) return fixture.units;
    if (table === taskRevisionUnitConditions) return fixture.conditions;
    if (table === taskRevisionUnitChecklist) return fixture.checklist;
    if (table === configurations) {
      return [{ id: fixture.configurationId, workflow: null }];
    }
    if (table === contentVersions) return fixture.contentRows;
    throw new Error('Unexpected KFactory query table');
  };

  return {
    select() {
      let table: unknown;
      let hasJoin = false;
      const query: FakeQueryBuilder = {
        from(nextTable: unknown) {
          table = nextTable;
          return query;
        },
        innerJoin() {
          hasJoin = true;
          return query;
        },
        where() {
          return query;
        },
        orderBy() {
          return query;
        },
        limit() {
          return query;
        },
        then(onFulfilled?: unknown, onRejected?: unknown) {
          const info = { table, hasJoin };
          options.onQuery?.(info);
          let result: unknown;
          try {
            result = options.resolve ? options.resolve(info) : defaultResult(info);
          } catch (error) {
            result = Promise.reject(error);
          }
          return Promise.resolve(result).then(
            onFulfilled as (value: unknown) => unknown,
            onRejected as (reason: unknown) => unknown
          );
        },
      };
      return query;
    },
  } as unknown as KFactoryDatabase;
}

function createStore(options: {
  namespace?: string;
  getText: (key: string, call: number) => Promise<string | null>;
}) {
  let gets = 0;
  const store: KFactoryBlobStore = {
    ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
    put: async () => {},
    get: async key => {
      gets++;
      const text = await options.getText(key, gets);
      return text === null ? null : streamOf(text);
    },
    delete: async () => {},
  };
  return { store, gets: () => gets };
}

function fixtureStore(fixture: Fixture, namespace?: string) {
  return createStore({
    namespace,
    getText: async key => fixture.textByKey.get(key) ?? null,
  });
}

beforeEach(() => {
  clearKFactoryTaskContentReads();
});

afterEach(() => {
  clearKFactoryTaskContentReads();
  jest.restoreAllMocks();
});

describe('KFactory task revision reads', () => {
  it('bounds historical child query concurrency to the two-connection pool', async () => {
    const fixture = createFixture();
    const childTables = new Set<unknown>([
      taskRevisionMilestones,
      taskRevisionUnits,
      taskRevisionUnitConditions,
      taskRevisionUnitChecklist,
    ]);
    const started: unknown[] = [];
    let activeChildren = 0;
    let maxActiveChildren = 0;
    const db = createFakeDb(fixture, {
      resolve(info) {
        if (childTables.has(info.table)) {
          started.push(info.table);
          activeChildren++;
          maxActiveChildren = Math.max(maxActiveChildren, activeChildren);
          return delay(2).then(() => {
            activeChildren--;
            if (info.table === taskRevisionMilestones) return fixture.milestones;
            if (info.table === taskRevisionUnits) return fixture.units;
            if (info.table === taskRevisionUnitConditions) return fixture.conditions;
            return fixture.checklist;
          });
        }
        if (info.table === tasks) return [fixture.taskRow];
        if (info.table === taskRevisions) return [fixture.revisionRow];
        if (info.table === configurations) {
          return [{ id: fixture.configurationId, workflow: null }];
        }
        if (info.table === contentVersions) return fixture.contentRows;
        throw new Error('Unexpected KFactory query table');
      },
    });
    const { store } = fixtureStore(fixture);

    const revision = await readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );

    expect(started).toHaveLength(childTables.size);
    expect(maxActiveChildren).toBe(2);
    expect(revision).toMatchObject({
      id: fixture.revisionId,
      taskId: fixture.taskId,
      prompt: 'prompt-text',
      state: 'open',
    });
    expect(revision?.milestones[0]).toMatchObject({
      plan: 'plan-text',
      exitCriteria: 'exit-text',
    });
    expect(revision?.units.map(unit => unit.description)).toEqual(['prompt-text', 'description-1']);
  });

  it('keeps child queries serial for current-state callers', async () => {
    const fixture = createFixture();
    const childTables = new Set<unknown>([
      taskRevisionMilestones,
      taskRevisionUnits,
      taskRevisionUnitConditions,
      taskRevisionUnitChecklist,
    ]);
    let activeChildren = 0;
    let maxActiveChildren = 0;
    const db = createFakeDb(fixture, {
      resolve(info) {
        if (childTables.has(info.table)) {
          activeChildren++;
          maxActiveChildren = Math.max(maxActiveChildren, activeChildren);
          return delay(2).then(() => {
            activeChildren--;
            if (info.table === taskRevisionMilestones) return fixture.milestones;
            if (info.table === taskRevisionUnits) return fixture.units;
            if (info.table === taskRevisionUnitConditions) return fixture.conditions;
            return fixture.checklist;
          });
        }
        if (info.table === tasks) return [fixture.taskRow];
        if (info.table === taskRevisions) return [fixture.revisionRow];
        throw new Error('Unexpected KFactory query table');
      },
    });

    const current = await loadTaskCurrentState(db, 'owner-a', fixture.taskId);

    expect(current?.snapshot.milestones).toHaveLength(1);
    expect(maxActiveChildren).toBe(1);
  });

  it('deduplicates content IDs and bounds blob fetch and stream concurrency', async () => {
    const fixture = createFixture({ unitCount: 12 });
    let activeGets = 0;
    let maxActiveGets = 0;
    let activeStreams = 0;
    let maxActiveStreams = 0;
    let gets = 0;
    const store: KFactoryBlobStore = {
      namespace: `bounded-${randomUUID()}`,
      put: async () => {},
      get: async key => {
        gets++;
        activeGets++;
        maxActiveGets = Math.max(maxActiveGets, activeGets);
        const text = fixture.textByKey.get(key) ?? null;
        await delay(5);
        activeGets--;
        if (text === null) return null;
        const encoded = new TextEncoder().encode(text);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            activeStreams++;
            maxActiveStreams = Math.max(maxActiveStreams, activeStreams);
            void delay(5).then(() => {
              controller.enqueue(encoded);
              controller.close();
              activeStreams--;
            });
          },
        });
      },
      delete: async () => {},
    };
    const db = createFakeDb(fixture);

    const revision = await readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );

    const uniqueContentCount = fixture.contentIds.length;
    expect(revision?.units).toHaveLength(12);
    expect(revision?.units[0]?.description).toBe('prompt-text');
    expect(gets).toBe(uniqueContentCount);
    expect(maxActiveGets).toBeLessThanOrEqual(KFACTORY_TASK_CONTENT_MAX_CONCURRENCY);
    expect(maxActiveStreams).toBeLessThanOrEqual(KFACTORY_TASK_CONTENT_MAX_CONCURRENCY);
    expect(maxActiveGets).toBeGreaterThan(1);
  });

  it('shares an in-flight blob read across overlapping requests for the same identity', async () => {
    const fixture = createFixture();
    const namespace = `shared-${randomUUID()}`;
    const release = deferred<void>();
    const tracker = { gets: 0 };
    let contentQueries = 0;
    const bothAtContent = deferred<void>();
    const makeDb = () =>
      createFakeDb(fixture, {
        resolve(info) {
          if (info.table === contentVersions) {
            contentQueries++;
            if (contentQueries === 2) bothAtContent.resolve();
            return fixture.contentRows;
          }
          if (info.table === configurations) {
            return [{ id: fixture.configurationId, workflow: null }];
          }
          if (info.table === taskRevisions) return [fixture.revisionRow];
          if (info.table === taskRevisionMilestones) return fixture.milestones;
          if (info.table === taskRevisionUnits) return fixture.units;
          if (info.table === taskRevisionUnitConditions) return fixture.conditions;
          if (info.table === taskRevisionUnitChecklist) return fixture.checklist;
          throw new Error('Unexpected KFactory query table');
        },
      });
    const db = makeDb();
    const makeStore = () =>
      createStore({
        namespace,
        getText: async key => {
          tracker.gets++;
          await release.promise;
          return fixture.textByKey.get(key) ?? null;
        },
      }).store;
    const storeA = makeStore();
    const storeB = makeStore();

    const first = readKFactoryTaskRevision(
      db,
      storeA,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    const second = readKFactoryTaskRevision(
      db,
      storeB,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await bothAtContent.promise;
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    const [revisionA, revisionB] = await Promise.all([first, second]);

    expect(revisionA?.prompt).toBe('prompt-text');
    expect(revisionB).toEqual(revisionA);
    expect(tracker.gets).toBe(fixture.contentIds.length);
  });

  it('does not share across owners, store namespaces, or database identities', async () => {
    const fixture = createFixture({ unitCount: 1 });
    const release = deferred<void>();
    const tracker = { gets: 0 };
    let contentQueries = 0;
    const allAtContent = deferred<void>();
    const makeDb = () =>
      createFakeDb(fixture, {
        resolve(info) {
          if (info.table === contentVersions) {
            contentQueries++;
            if (contentQueries === 4) allAtContent.resolve();
            return fixture.contentRows;
          }
          if (info.table === configurations) {
            return [{ id: fixture.configurationId, workflow: null }];
          }
          if (info.table === taskRevisions) return [fixture.revisionRow];
          if (info.table === taskRevisionMilestones) return fixture.milestones;
          if (info.table === taskRevisionUnits) return fixture.units;
          if (info.table === taskRevisionUnitConditions) return fixture.conditions;
          if (info.table === taskRevisionUnitChecklist) return fixture.checklist;
          throw new Error('Unexpected KFactory query table');
        },
      });
    const dbA = makeDb();
    const dbB = makeDb();
    const namespaceA = `ns-a-${randomUUID()}`;
    const namespaceB = `ns-b-${randomUUID()}`;
    const makeStore = (namespace: string) =>
      createStore({
        namespace,
        getText: async key => {
          tracker.gets++;
          await release.promise;
          return fixture.textByKey.get(key) ?? null;
        },
      }).store;

    const reads = [
      readKFactoryTaskRevision(
        dbA,
        makeStore(namespaceA),
        'owner-a',
        fixture.taskId,
        fixture.revisionId
      ),
      readKFactoryTaskRevision(
        dbA,
        makeStore(namespaceA),
        'owner-b',
        fixture.taskId,
        fixture.revisionId
      ),
      readKFactoryTaskRevision(
        dbA,
        makeStore(namespaceB),
        'owner-a',
        fixture.taskId,
        fixture.revisionId
      ),
      readKFactoryTaskRevision(
        dbB,
        makeStore(namespaceA),
        'owner-a',
        fixture.taskId,
        fixture.revisionId
      ),
    ];
    await allAtContent.promise;
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    const revisions = await Promise.all(reads);

    expect(revisions.every(revision => revision?.prompt === 'prompt-text')).toBe(true);
    expect(tracker.gets).toBe(4 * fixture.contentIds.length);
  });

  it('fails missing blobs, releases slots, and allows a later retry', async () => {
    const fixture = createFixture({ unitCount: 0 });
    fixture.milestones = [];
    fixture.units = [];
    fixture.contentRows = [{ id: fixture.promptId, objectKey: `content/${fixture.promptId}` }];
    let failReads = true;
    const { store } = createStore({
      namespace: `retry-${randomUUID()}`,
      getText: async key => (failReads ? null : (fixture.textByKey.get(key) ?? null)),
    });
    const db = createFakeDb(fixture);

    for (let attempt = 0; attempt <= KFACTORY_TASK_CONTENT_MAX_CONCURRENCY; attempt++) {
      await expect(
        readKFactoryTaskRevision(db, store, 'owner-a', fixture.taskId, fixture.revisionId)
      ).rejects.toThrow('KFactory task content is unavailable');
    }
    failReads = false;
    const revision = await readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    expect(revision?.prompt).toBe('prompt-text');
  });

  it('invalidates an in-flight read on blob deletion without removing its replacement', async () => {
    const fixture = createFixture({ unitCount: 0 });
    fixture.milestones = [];
    fixture.units = [];
    fixture.contentRows = [{ id: fixture.promptId, objectKey: `content/${fixture.promptId}` }];
    const objectKey = `content/${fixture.promptId}`;
    const namespace = `invalidate-${randomUUID()}`;
    const pending: Array<ReturnType<typeof deferred<string | null>>> = [];
    let gets = 0;
    let contentQueries = 0;
    const db = createFakeDb(fixture, {
      resolve(info) {
        if (info.table === contentVersions) {
          contentQueries++;
          return fixture.contentRows;
        }
        if (info.table === configurations) {
          return [{ id: fixture.configurationId, workflow: null }];
        }
        if (info.table === taskRevisions) return [fixture.revisionRow];
        if (info.table === taskRevisionMilestones) return fixture.milestones;
        if (info.table === taskRevisionUnits) return fixture.units;
        if (info.table === taskRevisionUnitConditions) return fixture.conditions;
        if (info.table === taskRevisionUnitChecklist) return fixture.checklist;
        throw new Error('Unexpected KFactory query table');
      },
    });
    const store: KFactoryBlobStore = {
      namespace,
      put: async () => {},
      get: async () => {
        gets++;
        const request = deferred<string | null>();
        pending.push(request);
        const value = await request.promise;
        return value === null ? null : streamOf(value);
      },
      delete: async () => {},
    };

    const first = readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await waitFor(() => pending.length >= 1);
    invalidateKFactoryTaskContentReads({ store, ownerId: 'owner-a', objectKey });

    const second = readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await waitFor(() => pending.length >= 2);
    pending[0]!.resolve('old');
    await expect(first).resolves.toMatchObject({ prompt: 'old' });

    const third = readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await waitFor(() => contentQueries >= 3);
    await new Promise(resolve => setImmediate(resolve));
    expect(gets).toBe(2);
    pending[1]!.resolve('new');
    const [secondRevision, thirdRevision] = await Promise.all([second, third]);
    expect(secondRevision?.prompt).toBe('new');
    expect(thirdRevision?.prompt).toBe('new');
    expect(gets).toBe(2);
  });

  it('keeps coalescing a read that waits in the slot queue past the TTL', async () => {
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const namespace = `queued-expiry-${randomUUID()}`;
    const pending: Array<ReturnType<typeof deferred<string | null>>> = [];
    const getsByKey = new Map<string, number>();
    const store: KFactoryBlobStore = {
      namespace,
      put: async () => {},
      get: async objectKey => {
        getsByKey.set(objectKey, (getsByKey.get(objectKey) ?? 0) + 1);
        const request = deferred<string | null>();
        pending.push(request);
        const value = await request.promise;
        return value === null ? null : streamOf(value);
      },
      delete: async () => {},
    };
    const db = {};

    const blockers = Array.from({ length: KFACTORY_TASK_CONTENT_MAX_CONCURRENCY }, (_, index) =>
      readKFactoryTaskContentTexts(db, store, 'owner-a', [[`block-${index}`, `block-${index}`]])
    );
    await waitFor(() => pending.length >= KFACTORY_TASK_CONTENT_MAX_CONCURRENCY);

    const first = readKFactoryTaskContentTexts(db, store, 'owner-a', [['target', 'target']]);
    now += KFACTORY_TASK_CONTENT_IN_FLIGHT_TTL_MS + 1;
    const second = readKFactoryTaskContentTexts(db, store, 'owner-a', [['target', 'target']]);

    for (let index = 0; index < KFACTORY_TASK_CONTENT_MAX_CONCURRENCY; index++) {
      pending[index]!.resolve(`block-${index}`);
    }
    await Promise.all(blockers);
    await waitFor(() => pending.length === KFACTORY_TASK_CONTENT_MAX_CONCURRENCY + 1);
    pending[KFACTORY_TASK_CONTENT_MAX_CONCURRENCY]!.resolve('value');

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.get('target')).toBe('value');
    expect(secondResult.get('target')).toBe('value');
    expect(getsByKey.get('target')).toBe(1);
  });

  it('expires in-flight reads and never retains fulfilled content', async () => {
    const fixture = createFixture({ unitCount: 0 });
    fixture.milestones = [];
    fixture.units = [];
    fixture.contentRows = [{ id: fixture.promptId, objectKey: `content/${fixture.promptId}` }];
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const namespace = `expiry-${randomUUID()}`;
    const pending: Array<ReturnType<typeof deferred<string | null>>> = [];
    let gets = 0;
    const db = createFakeDb(fixture);
    const store: KFactoryBlobStore = {
      namespace,
      put: async () => {},
      get: async () => {
        gets++;
        const request = deferred<string | null>();
        pending.push(request);
        const value = await request.promise;
        return value === null ? null : streamOf(value);
      },
      delete: async () => {},
    };

    const first = readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await waitFor(() => pending.length >= 1);
    now += KFACTORY_TASK_CONTENT_IN_FLIGHT_TTL_MS + 1;
    const second = readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await waitFor(() => pending.length >= 2);
    pending[1]!.resolve('fresh');
    await expect(second).resolves.toMatchObject({ prompt: 'fresh' });

    pending[0]!.resolve('stale');
    await expect(first).resolves.toMatchObject({ prompt: 'stale' });

    const third = readKFactoryTaskRevision(
      db,
      store,
      'owner-a',
      fixture.taskId,
      fixture.revisionId
    );
    await waitFor(() => pending.length >= 3);
    pending[2]!.resolve('fresh-again');
    await expect(third).resolves.toMatchObject({ prompt: 'fresh-again' });
    expect(gets).toBe(3);
  });
});
