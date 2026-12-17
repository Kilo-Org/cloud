import { afterEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { webhook_event_signatures, webhook_events_v2 } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { getGreatestProcessedBitbucketObservation } from '@/lib/integrations/platforms/bitbucket/webhook-events';
import {
  buildWebhookEventObservationIndexDefinition,
  dropExpiredWebhookEventPartitions,
  ensureWebhookEventObservationIndexes,
  isTransientPartitionError,
  PARTITION_DAYS_AHEAD,
  provisionWebhookEventPartitions,
  pruneExpiredWebhookEventSignatures,
  WEBHOOK_EVENT_OBSERVATION_INDEX_MAX_BUILDS,
  webhookEventObservationIndexLockKey,
  webhookEventObservationIndexName,
  webhookEventPartitionDay,
  webhookEventPartitionName,
} from './webhook-event-partitions';

// Partitions are shared by every test in this worker's database, so these tests
// only create days in 2020. Those are expired relative to the real clock, which
// lets the real-clock drop pass remove them without touching the current days
// other suites insert into.
const DAY_MS = 24 * 60 * 60 * 1_000;

function daysFrom(start: Date, count: number): string[] {
  return Array.from({ length: count }, (_, offset) =>
    webhookEventPartitionName(new Date(start.getTime() + offset * DAY_MS))
  );
}

async function partitionStates(): Promise<Map<string, string>> {
  const { rows } = await db.execute<{ name: string; detach_pending: boolean }>(sql`
    SELECT c.relname AS name, i.inhdetachpending AS detach_pending
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.webhook_events_v2'::regclass
  `);
  return new Map(rows.map(row => [row.name, row.detach_pending ? 'pending' : 'attached']));
}

async function tableExists(name: string): Promise<boolean> {
  const { rows } = await db.execute<{ exists: boolean }>(
    sql`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS exists`
  );
  return rows[0]?.exists ?? false;
}

async function dropTestPartitions(): Promise<void> {
  await dropExpiredWebhookEventPartitions(db);
}

async function createTestPartition(day: Date): Promise<string> {
  const name = webhookEventPartitionName(day);
  const nextDay = new Date(day.getTime() + DAY_MS);
  const start = day.toISOString().slice(0, 10);
  const end = nextDay.toISOString().slice(0, 10);
  await db.execute(
    sql.raw(
      `CREATE TABLE "public"."${name}" PARTITION OF "public"."webhook_events_v2" ` +
        `FOR VALUES FROM ('${start} 00:00:00+00') TO ('${end} 00:00:00+00') ` +
        `WITH (fillfactor = 90)`
    )
  );
  return name;
}

async function observationIndexCatalog(
  leaf: string
): Promise<{ oid: string; valid: boolean; ready: boolean } | null> {
  const indexName = webhookEventObservationIndexName(leaf);
  const { rows } = await db.execute<{ oid: string; valid: boolean; ready: boolean }>(sql`
    SELECT c.oid::text AS oid, i.indisvalid AS valid, i.indisready AS ready
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE c.relname = ${indexName} AND i.indrelid = to_regclass(${`public.${leaf}`})
  `);
  return rows[0] ?? null;
}

async function convergeObservationIndexes(now: Date): Promise<void> {
  for (let call = 0; call < 32; call++) {
    const result = await ensureWebhookEventObservationIndexes(db, now);
    expect(result.errors).toEqual([]);
    expect(result.created.length + result.repaired.length).toBeLessThanOrEqual(
      WEBHOOK_EVENT_OBSERVATION_INDEX_MAX_BUILDS
    );
    if (!result.hasMore) return;
  }
  throw new Error('observation index maintenance did not converge');
}

async function interruptObservationIndexBuild(leaf: string): Promise<void> {
  const definition = buildWebhookEventObservationIndexDefinition(leaf);
  const reader = await db.$client.connect();
  const builder = await db.$client.connect();
  try {
    await reader.query('BEGIN');
    // RowExclusiveLock conflicts with the ShareLock the concurrent build needs
    // in its second phase, so the build is interrupted deterministically.
    await reader.query(`LOCK TABLE "public"."${leaf}" IN ROW EXCLUSIVE MODE`);
    await builder.query(`SET statement_timeout = '200ms'`);
    await expect(builder.query(definition.statement)).rejects.toThrow(/statement timeout/);
    await reader.query('COMMIT');
  } finally {
    await reader.query('ROLLBACK').catch(() => undefined);
    reader.release();
    await builder.query('RESET statement_timeout');
    builder.release();
  }
}

function collectIndexNodes(value: unknown, nodes: Record<string, unknown>[] = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectIndexNodes(item, nodes);
  } else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record['Index Name'] === 'string') nodes.push(record);
    for (const child of Object.values(record)) collectIndexNodes(child, nodes);
  }
  return nodes;
}

describe('webhook event partition names', () => {
  test('names a partition after the UTC day it holds and parses it back', () => {
    const day = new Date('2020-02-29T00:00:00.000Z');
    expect(webhookEventPartitionName(day)).toBe('webhook_events_v2_2020_02_29');
    expect(webhookEventPartitionDay('webhook_events_v2_2020_02_29')).toEqual(day);
  });

  test('rejects names it did not create and impossible dates', () => {
    expect(webhookEventPartitionDay('webhook_events_v2_2021_02_29')).toBeNull();
    expect(webhookEventPartitionDay('webhook_events_2020_02_01')).toBeNull();
    expect(webhookEventPartitionDay('webhook_events_v2_2020_02_01_old')).toBeNull();
  });
});

describe('provisionWebhookEventPartitions', () => {
  afterEach(dropTestPartitions);

  test('creates today and the days ahead with UTC bounds and per-partition fillfactor', async () => {
    const now = new Date('2020-06-01T22:30:00.000Z');

    const result = await provisionWebhookEventPartitions(db, now);

    const expected = daysFrom(new Date('2020-06-01T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1);
    expect(result).toEqual({ created: expected, errors: [], missingSoon: [] });
    // pg_get_expr renders bounds in the session time zone, so read them as UTC.
    const partition = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
      const { rows } = await tx.execute<{ bound: string; reloptions: string[] | null }>(sql`
        SELECT pg_get_expr(c.relpartbound, c.oid) AS bound, c.reloptions
        FROM pg_class c WHERE c.oid = 'public.webhook_events_v2_2020_06_01'::regclass
      `);
      return rows[0];
    });
    expect(partition).toEqual({
      bound: "FOR VALUES FROM ('2020-06-01 00:00:00+00') TO ('2020-06-02 00:00:00+00')",
      reloptions: ['fillfactor=90'],
    });
  });

  test('creates nothing when the window already exists', async () => {
    const now = new Date('2020-06-01T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, now);

    await expect(provisionWebhookEventPartitions(db, now)).resolves.toEqual({
      created: [],
      errors: [],
      missingSoon: [],
    });
  });

  test('lets concurrent runs create the same window without reporting errors', async () => {
    const now = new Date('2020-09-01T10:00:00.000Z');

    const results = await Promise.all(
      Array.from({ length: 3 }, () => provisionWebhookEventPartitions(db, now))
    );

    expect(results.flatMap(result => result.errors)).toEqual([]);
    expect(results.flatMap(result => result.created).sort()).toEqual(
      daysFrom(new Date('2020-09-01T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1)
    );
  });

  test('reports today or tomorrow as missing when it cannot be created', async () => {
    const now = new Date('2020-10-01T10:00:00.000Z');
    await db.execute(sql`CREATE TABLE public.webhook_events_v2_2020_10_02 (id int)`);
    try {
      const result = await provisionWebhookEventPartitions(db, now);

      expect(result.missingSoon).toEqual(['webhook_events_v2_2020_10_02']);
    } finally {
      await db.execute(sql`DROP TABLE IF EXISTS public.webhook_events_v2_2020_10_02`);
    }
  });

  test('reports a day whose name is taken by a table that is not a partition', async () => {
    const now = new Date('2020-07-01T10:00:00.000Z');
    await db.execute(sql`CREATE TABLE public.webhook_events_v2_2020_07_03 (id int)`);
    try {
      const result = await provisionWebhookEventPartitions(db, now);

      expect(result.errors.map(error => error.name)).toEqual(['webhook_events_v2_2020_07_03']);
      expect(result.created).toHaveLength(PARTITION_DAYS_AHEAD);
    } finally {
      await db.execute(sql`DROP TABLE IF EXISTS public.webhook_events_v2_2020_07_03`);
    }
  });
});

describe('dropExpiredWebhookEventPartitions', () => {
  afterEach(dropTestPartitions);

  test('drops whole days past retention with their rows and keeps the current window', async () => {
    const old = new Date('2020-03-01T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, old);
    await db.execute(sql`
      INSERT INTO webhook_events_v2
        (owned_by_user_id, platform, event_type, payload, headers, event_signature, created_at)
      VALUES ('expired-user', 'github', 'push', '{}', '{}', 'expired', '2020-03-02T12:00:00.000Z')
    `);
    const currentBefore = [...(await partitionStates()).keys()].filter(
      name => !name.includes('_2020_')
    );

    const result = await dropExpiredWebhookEventPartitions(db);

    const expired = daysFrom(new Date('2020-03-01T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1);
    expect(result.errors).toEqual([]);
    expect(result.dropped.sort()).toEqual(expired);
    const remaining = [...(await partitionStates()).keys()];
    expect(remaining.filter(name => name.includes('_2020_'))).toEqual([]);
    expect(remaining.sort()).toEqual(currentBefore.sort());
    const { rows } = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM webhook_events_v2 WHERE event_signature = 'expired'`
    );
    expect(rows[0]?.count).toBe(0);
  });

  test('keeps a day until all of it is past the retention window', async () => {
    await provisionWebhookEventPartitions(db, new Date('2020-04-01T10:00:00.000Z'));
    // The 2020-04-01 partition ends at 2020-04-02 00:00, which falls out of the
    // 30-day window at 2020-05-02 00:00 and not a second earlier.
    const oneSecondEarly = await dropExpiredWebhookEventPartitions(
      db,
      new Date('2020-05-01T23:59:59.000Z')
    );
    expect(oneSecondEarly.dropped).toEqual([]);

    const atBoundary = await dropExpiredWebhookEventPartitions(
      db,
      new Date('2020-05-02T00:00:00.000Z')
    );
    expect(atBoundary.dropped).toEqual(['webhook_events_v2_2020_04_01']);
  });

  test('finalizes a concurrent detach that was cancelled partway, then drops it', async () => {
    await provisionWebhookEventPartitions(db, new Date('2020-05-01T10:00:00.000Z'));
    const target = 'webhook_events_v2_2020_05_01';
    const reader = await db.$client.connect();
    const detacher = await db.$client.connect();
    try {
      // An open reader of the parent makes the concurrent detach wait, and the
      // lock timeout cancels it after its first transaction committed.
      await reader.query('BEGIN');
      await reader.query('SELECT count(*) FROM webhook_events_v2');
      await detacher.query(`SET lock_timeout = '200ms'`);
      await expect(
        detacher.query(`ALTER TABLE webhook_events_v2 DETACH PARTITION ${target} CONCURRENTLY`)
      ).rejects.toThrow(/lock timeout/);
      await reader.query('COMMIT');
      expect((await partitionStates()).get(target)).toBe('pending');
    } finally {
      await reader.query('ROLLBACK').catch(() => undefined);
      reader.release();
      await detacher.query('RESET lock_timeout');
      detacher.release();
    }

    const result = await dropExpiredWebhookEventPartitions(db);

    // The pending detach is finished first; while it was pending PostgreSQL would
    // have refused every other concurrent detach, so the rest go in the same run.
    expect(result.errors).toEqual([]);
    expect(result.finalized).toEqual([target]);
    expect(result.dropped[0]).toBe(target);
    expect(result.dropped.sort()).toEqual(
      daysFrom(new Date('2020-05-01T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1)
    );
    await expect(tableExists(target)).resolves.toBe(false);
  });

  test('drops an expired partition that an earlier run detached but did not drop', async () => {
    await provisionWebhookEventPartitions(db, new Date('2020-08-01T10:00:00.000Z'));
    const target = 'webhook_events_v2_2020_08_01';
    await db.execute(sql.raw(`ALTER TABLE webhook_events_v2 DETACH PARTITION ${target}`));

    const result = await dropExpiredWebhookEventPartitions(db);

    expect(result.dropped).toContain(target);
    await expect(tableExists(target)).resolves.toBe(false);
  });
});

describe('isTransientPartitionError', () => {
  test('treats timeouts and a pending detach as transient, including when wrapped', () => {
    const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
    });
    expect(isTransientPartitionError(lockTimeout)).toBe(true);
    expect(isTransientPartitionError(new Error('Failed query', { cause: lockTimeout }))).toBe(true);
    expect(isTransientPartitionError(Object.assign(new Error('cancel'), { code: '57014' }))).toBe(
      true
    );
    expect(
      isTransientPartitionError(Object.assign(new Error('already pending'), { code: '55000' }))
    ).toBe(true);
  });

  test('treats anything else as needing an operator', () => {
    expect(isTransientPartitionError(new Error('exists but is not an attached partition'))).toBe(
      false
    );
    expect(isTransientPartitionError(Object.assign(new Error('denied'), { code: '42501' }))).toBe(
      false
    );
  });
});

describe('ensureWebhookEventObservationIndexes', () => {
  afterEach(dropTestPartitions);

  test('converges in bounded runs, prioritizes today, and skips ready indexes', async () => {
    const days = [
      new Date('2021-06-01T00:00:00.000Z'),
      new Date('2021-06-02T00:00:00.000Z'),
      new Date('2021-06-03T00:00:00.000Z'),
    ];
    const leaves: string[] = [];
    for (const day of days) leaves.push(await createTestPartition(day));
    const now = new Date('2021-06-01T10:00:00.000Z');

    const first = await ensureWebhookEventObservationIndexes(db, now);
    expect(first.errors).toEqual([]);
    expect(first.created[0]).toBe(leaves[0]);
    expect(first.created.length).toBeLessThanOrEqual(WEBHOOK_EVENT_OBSERVATION_INDEX_MAX_BUILDS);

    await convergeObservationIndexes(now);
    for (const leaf of leaves) {
      expect(await observationIndexCatalog(leaf)).toMatchObject({ valid: true, ready: true });
    }
    const before = await Promise.all(leaves.map(leaf => observationIndexCatalog(leaf)));

    const repeated = await ensureWebhookEventObservationIndexes(db, now);
    expect(repeated).toEqual({ created: [], repaired: [], errors: [], hasMore: false });
    const after = await Promise.all(leaves.map(leaf => observationIndexCatalog(leaf)));
    expect(after).toEqual(before);
  }, 30000);

  test('does not build indexes on detached or detach-pending leaves', async () => {
    const detached = await createTestPartition(new Date('2021-07-01T00:00:00.000Z'));
    await db.execute(sql.raw(`ALTER TABLE webhook_events_v2 DETACH PARTITION ${detached}`));

    const pending = await createTestPartition(new Date('2021-07-02T00:00:00.000Z'));
    const reader = await db.$client.connect();
    const detacher = await db.$client.connect();
    try {
      await reader.query('BEGIN');
      await reader.query(`SELECT count(*) FROM ${pending}`);
      await detacher.query(`SET lock_timeout = '200ms'`);
      await expect(
        detacher.query(`ALTER TABLE webhook_events_v2 DETACH PARTITION ${pending} CONCURRENTLY`)
      ).rejects.toThrow(/lock timeout/);
      await reader.query('COMMIT');
    } finally {
      await reader.query('ROLLBACK').catch(() => undefined);
      reader.release();
      await detacher.query('RESET lock_timeout');
      detacher.release();
    }
    expect((await partitionStates()).get(pending)).toBe('pending');

    const result = await ensureWebhookEventObservationIndexes(
      db,
      new Date('2021-07-02T10:00:00.000Z')
    );

    expect(result.errors).toEqual([]);
    expect(result.created).not.toContain(detached);
    expect(result.created).not.toContain(pending);
    expect(result.repaired).not.toContain(detached);
    expect(result.repaired).not.toContain(pending);
    await expect(observationIndexCatalog(detached)).resolves.toBeNull();
    await expect(observationIndexCatalog(pending)).resolves.toBeNull();
  }, 30000);

  test('repairs a confirmed interrupted local observation index build', async () => {
    const day = new Date('2021-08-01T00:00:00.000Z');
    const leaf = await createTestPartition(day);
    await interruptObservationIndexBuild(leaf);

    const interrupted = await observationIndexCatalog(leaf);
    expect(interrupted?.valid).toBe(false);

    const result = await ensureWebhookEventObservationIndexes(
      db,
      new Date('2021-08-01T10:00:00.000Z')
    );

    expect(result.errors).toEqual([]);
    expect(result.repaired).toContain(leaf);
    const repaired = await observationIndexCatalog(leaf);
    expect(repaired).toMatchObject({ valid: true, ready: true });
    expect(repaired?.oid).not.toBe(interrupted?.oid);
  }, 30000);

  test('skips repair while another run holds the leaf maintenance lock', async () => {
    const day = new Date('2021-08-02T00:00:00.000Z');
    const leaf = await createTestPartition(day);
    await interruptObservationIndexBuild(leaf);
    const interrupted = await observationIndexCatalog(leaf);
    expect(interrupted?.valid).toBe(false);

    const lockKey = webhookEventObservationIndexLockKey(leaf);
    const holder = await db.$client.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
      const blocked = await ensureWebhookEventObservationIndexes(
        db,
        new Date('2021-08-02T10:00:00.000Z')
      );

      expect(blocked.errors).toEqual([]);
      expect(blocked.created).not.toContain(leaf);
      expect(blocked.repaired).not.toContain(leaf);
      await expect(observationIndexCatalog(leaf)).resolves.toEqual(interrupted);
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
      holder.release();
    }

    const repaired = await ensureWebhookEventObservationIndexes(
      db,
      new Date('2021-08-02T10:00:00.000Z')
    );

    expect(repaired.errors).toEqual([]);
    expect(repaired.repaired).toContain(leaf);
    const ready = await observationIndexCatalog(leaf);
    expect(ready).toMatchObject({ valid: true, ready: true });
    expect(ready?.oid).not.toBe(interrupted?.oid);
  }, 30000);

  test('reports a name collision without dropping the existing index', async () => {
    const day = new Date('2021-08-03T00:00:00.000Z');
    const leaf = await createTestPartition(day);
    const indexName = webhookEventObservationIndexName(leaf);
    await db.execute(sql.raw(`CREATE INDEX "${indexName}" ON "public"."${leaf}" ("created_at")`));
    const collision = await observationIndexCatalog(leaf);

    const result = await ensureWebhookEventObservationIndexes(
      db,
      new Date('2021-08-03T10:00:00.000Z')
    );

    expect(result.errors.map(({ name }) => name)).toContain(leaf);
    expect((result.errors[0]?.error as Error | undefined)?.message).toContain(
      'different definition'
    );
    expect(result.created).not.toContain(leaf);
    expect(result.repaired).not.toContain(leaf);
    expect(await observationIndexCatalog(leaf)).toEqual(collision);
  }, 30000);

  test('serves the cross-day maximum from processed leaf indexes and counts only processed entries', async () => {
    const [day1, day2, day4] = [
      await createTestPartition(new Date('2021-09-01T00:00:00.000Z')),
      await createTestPartition(new Date('2021-09-02T00:00:00.000Z')),
      await createTestPartition(new Date('2021-09-04T00:00:00.000Z')),
    ];
    const orgId = '00000000-0000-4000-8000-000000000001';
    const otherOrgId = '00000000-0000-4000-8000-000000000002';
    const identity = {
      integrationId: '00000000-0000-4000-8000-000000000010',
      workspaceUuid: '00000000-0000-4000-8000-000000000011',
      repositoryUuid: '00000000-0000-4000-8000-000000000012',
      pullRequestNumber: 42,
    };
    const pr2 = { ...identity, pullRequestNumber: 43 };
    const pr3 = { ...identity, pullRequestNumber: 44 };
    const pr4 = { ...identity, pullRequestNumber: 45 };
    const foreignIdentity = {
      ...identity,
      integrationId: '00000000-0000-4000-8000-000000000099',
    };
    const payload = (value: typeof identity, updatedOn?: string) =>
      updatedOn === undefined ? { ...value } : { ...value, updatedOn };
    const pendingTargetId = crypto.randomUUID();
    let signature = 0;

    const makeRow = (
      leaf: string,
      overrides: {
        id?: string;
        org?: string;
        userId?: string;
        platform?: string;
        value?: typeof identity;
        updatedOn?: string;
        processed?: boolean;
      }
    ) => {
      const day = webhookEventPartitionDay(leaf);
      if (!day) throw new Error(`Invalid test partition: ${leaf}`);
      return {
        id: overrides.id ?? crypto.randomUUID(),
        created_at: `${day.toISOString().slice(0, 10)}T12:00:00.000Z`,
        owned_by_organization_id: overrides.userId ? null : (overrides.org ?? orgId),
        owned_by_user_id: overrides.userId ?? null,
        platform: overrides.platform ?? 'bitbucket',
        event_type: 'pullrequest',
        event_action: 'updated',
        payload: payload(overrides.value ?? identity, overrides.updatedOn),
        headers: {},
        processed: overrides.processed ?? true,
        event_signature: `observation-${signature++}`,
      };
    };

    await db.insert(webhook_events_v2).values([
      makeRow(day1, { value: identity, updatedOn: '2021-09-12T10:00:00Z' }),
      makeRow(day1, { value: identity, updatedOn: '2021-09-05T10:00:00Z' }),
      makeRow(day1, { value: identity }),
      makeRow(day1, {
        id: pendingTargetId,
        value: identity,
        updatedOn: '2021-09-25T10:00:00Z',
        processed: false,
      }),
      makeRow(day1, {
        platform: 'github',
        value: identity,
        updatedOn: '2021-09-30T10:00:00Z',
      }),
      makeRow(day1, {
        org: otherOrgId,
        value: identity,
        updatedOn: '2021-09-29T10:00:00Z',
      }),
      makeRow(day1, {
        userId: 'oauth/user-1',
        value: identity,
        updatedOn: '2021-09-30T11:00:00Z',
      }),
      makeRow(day1, { value: foreignIdentity, updatedOn: '2021-09-28T10:00:00Z' }),
      makeRow(day1, { value: pr3 }),
      makeRow(day1, { value: pr3, updatedOn: '2021-09-27T10:00:00Z', processed: false }),
      makeRow(day2, { value: identity, updatedOn: '2021-09-10T10:00:00Z' }),
      makeRow(day2, {
        platform: 'gitlab',
        value: identity,
        updatedOn: '2021-09-30T10:00:00Z',
      }),
      makeRow(day2, { value: pr2, updatedOn: '2021-09-11T10:00:00Z' }),
      makeRow(day2, { value: identity, updatedOn: '2021-09-26T10:00:00Z', processed: false }),
      makeRow(day2, { value: identity }),
      makeRow(day4, { value: identity, updatedOn: '2021-09-12T10:00:00Z' }),
      makeRow(day4, { value: identity, updatedOn: '2021-09-08T10:00:00Z' }),
      makeRow(day4, { value: pr2, updatedOn: '2021-09-27T10:00:00Z', processed: false }),
    ]);

    await convergeObservationIndexes(new Date('2021-09-01T10:00:00.000Z'));

    for (const leaf of [day1, day2, day4]) {
      await db.execute(sql.raw(`ANALYZE "public"."${leaf}"`));
    }
    const indexedEntries = async (leaf: string) => {
      const indexName = webhookEventObservationIndexName(leaf);
      const { rows } = await db.execute<{ entries: number }>(sql`
        SELECT reltuples::int AS entries
        FROM pg_class
        WHERE oid = to_regclass(${`public.${indexName}`})
      `);
      return rows[0]?.entries;
    };
    await expect(indexedEntries(day1)).resolves.toBe(7);
    await expect(indexedEntries(day2)).resolves.toBe(3);
    await expect(indexedEntries(day4)).resolves.toBe(2);

    const lookup = (value: typeof identity) =>
      db.transaction(tx => getGreatestProcessedBitbucketObservation(tx, orgId, value));
    await expect(lookup(identity)).resolves.toBe('2021-09-12T10:00:00Z');
    await expect(lookup(pr2)).resolves.toBe('2021-09-11T10:00:00Z');
    await expect(lookup(pr3)).resolves.toBeNull();
    await expect(lookup(pr4)).resolves.toBeNull();

    const planRows = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const result = await tx.execute(sql`
        EXPLAIN (FORMAT JSON)
        SELECT MAX(payload->>'updatedOn')
        FROM webhook_events_v2
        WHERE owned_by_organization_id = ${orgId}
          AND platform = 'bitbucket'
          AND processed = true
          AND payload->>'integrationId' = ${identity.integrationId}
          AND payload->>'workspaceUuid' = ${identity.workspaceUuid}
          AND payload->>'repositoryUuid' = ${identity.repositoryUuid}
          AND payload->>'pullRequestNumber' = ${String(identity.pullRequestNumber)}
      `);
      return result.rows;
    });
    const nodes = collectIndexNodes(planRows);
    for (const leaf of [day1, day2, day4]) {
      const indexName = webhookEventObservationIndexName(leaf);
      const node = nodes.find(candidate => candidate['Index Name'] === indexName);
      expect(node).toBeDefined();
      const condition = String(node?.['Index Cond'] ?? '');
      expect(condition).toContain('owned_by_organization_id');
      expect(condition).toContain('integrationId');
      expect(condition).toContain('workspaceUuid');
      expect(condition).toContain('repositoryUuid');
      expect(condition).toContain('pullRequestNumber');
    }

    await db
      .update(webhook_events_v2)
      .set({ processed: true })
      .where(eq(webhook_events_v2.id, pendingTargetId));
    await expect(lookup(identity)).resolves.toBe('2021-09-25T10:00:00Z');
  }, 30000);
});

describe('pruneExpiredWebhookEventSignatures', () => {
  afterEach(cleanupDbForTest);

  test('deletes signatures older than the retention window and keeps recent ones', async () => {
    const now = new Date('2026-11-19T10:00:00.000Z');
    const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY_MS).toISOString();
    await db.insert(webhook_event_signatures).values(
      [31, 29].map(daysAgo => ({
        event_signature: `signature-${daysAgo}`,
        webhook_event_id: crypto.randomUUID(),
        webhook_event_created_at: at(daysAgo),
        created_at: at(daysAgo),
      }))
    );

    const result = await pruneExpiredWebhookEventSignatures(db, now);

    expect(result).toEqual({ deletedCount: 1, hasMore: false });
    const remaining = await db
      .select({ signature: webhook_event_signatures.event_signature })
      .from(webhook_event_signatures);
    expect(remaining).toEqual([{ signature: 'signature-29' }]);
  });
});
