import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { webhook_event_signatures, webhook_events_v2 } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';
import { getGreatestProcessedBitbucketObservation } from '@/lib/integrations/platforms/bitbucket/webhook-events';
import {
  buildWebhookEventPartitionIndexDefinition,
  dropExpiredWebhookEventPartitions,
  isTransientPartitionError,
  listWebhookEventPartitions,
  PARTITION_DAYS_AHEAD,
  provisionWebhookEventPartitions,
  pruneExpiredWebhookEventSignatures,
  reconcileWebhookEventPartitionIndexes,
  webhookEventPartitionDay,
  webhookEventPartitionIndexName,
  webhookEventPartitionName,
} from './webhook-event-partitions';

// Partitions are shared by every test in this worker's database, so these tests
// only create days in 2020. Those are expired relative to the real clock, which
// lets the real-clock drop pass remove them without touching the current days
// other suites insert into.
const DAY_MS = 24 * 60 * 60 * 1_000;
const TEST_API_ROLES = ['anon', 'authenticated', 'service_role'] as const;
const API_ROLE_FILTER =
  "SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')";

type SqlExecutor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

async function ensureTestApiRoles(tx: SqlExecutor): Promise<void> {
  await tx.execute(
    sql`SELECT pg_catalog.pg_advisory_xact_lock(hashtext('kilocode_privilege_regression_roles'))`
  );
  for (const role of TEST_API_ROLES) {
    await tx.execute(
      sql.raw(
        `DO $$ BEGIN IF pg_catalog.to_regrole('${role}') IS NULL THEN EXECUTE 'CREATE ROLE ${role} NOLOGIN'; END IF; END $$;`
      )
    );
  }
}

function sqlText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(sqlText).join('');
  if (value && typeof value === 'object') {
    const record = value as { queryChunks?: unknown; value?: unknown };
    if (record.queryChunks) return sqlText(record.queryChunks);
    if (record.value) return sqlText(record.value);
  }
  return '';
}

function catalogScans(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(([statement]) => sqlText(statement).includes('pg_inherits')).length;
}

function indexCatalogLookups(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(([statement]) =>
    sqlText(statement).includes('pg_stat_progress_create_index')
  ).length;
}

function daysFrom(start: Date, count: number): string[] {
  return Array.from({ length: count }, (_, offset) =>
    webhookEventPartitionName(new Date(start.getTime() + offset * DAY_MS))
  );
}

type ExplainPlanNode = {
  'Node Type'?: string;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: ExplainPlanNode[];
};

function extractExplainPlan(value: unknown): ExplainPlanNode {
  if (typeof value === 'string') return extractExplainPlan(JSON.parse(value));
  if (Array.isArray(value)) return extractExplainPlan(value[0]);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return ('Plan' in record ? record.Plan : record) as ExplainPlanNode;
  }
  throw new Error('Missing EXPLAIN plan');
}

/** Rows fetched or discarded by filter/recheck in heap and index access scans. */
function scannedCandidateRows(node: ExplainPlanNode): number {
  const nodeType = node['Node Type'] ?? '';
  // Bitmap index scans feed their TIDs to the heap scan counted below.
  const isAccessScan = nodeType.includes('Scan') && !nodeType.includes('Bitmap Index Scan');
  const own = isAccessScan
    ? Number(node['Actual Rows'] ?? 0) +
      Number(node['Rows Removed by Filter'] ?? 0) +
      Number(node['Rows Removed by Index Recheck'] ?? 0)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + scannedCandidateRows(child), 0);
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

  test('creates new partitions without inherited PUBLIC or API role privileges', async () => {
    const now = new Date('2020-06-03T10:00:00.000Z');
    const rollback = new Error('rollback webhook partition privilege test');
    await expect(
      db.transaction(async tx => {
        await ensureTestApiRoles(tx);
        await tx.execute(sql`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO PUBLIC`);
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC`
        );
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO anon, authenticated, service_role`
        );
        await tx.execute(
          sql`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role`
        );
        const txDb = {
          execute: tx.execute.bind(tx),
          transaction: async <T>(run: (inner: typeof tx) => Promise<T>): Promise<T> => run(tx),
        };
        const result = await provisionWebhookEventPartitions(txDb as never, now);
        expect(result.errors).toEqual([]);
        const { rows } = await tx.execute<{ restricted_access: boolean }>(
          sql.raw(`
            SELECT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class c,
                LATERAL pg_catalog.aclexplode(
                  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
                ) AS acl
              WHERE c.oid = 'public.webhook_events_v2_2020_06_03'::regclass
                AND (acl.grantee = 0 OR acl.grantee IN (${API_ROLE_FILTER}))
            ) AS restricted_access
          `)
        );
        expect(rows).toEqual([{ restricted_access: false }]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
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

  test('reuses a supplied snapshot without scanning and re-scans after a 42P07 race', async () => {
    const now = new Date('2020-06-01T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, now);
    const snapshot = await listWebhookEventPartitions(db);
    const window = daysFrom(new Date('2020-06-01T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1);
    const staleSnapshot = snapshot.filter(partition => !window.includes(partition.name));
    const execute = jest.spyOn(db, 'execute');
    try {
      await expect(provisionWebhookEventPartitions(db, now, snapshot)).resolves.toEqual({
        created: [],
        errors: [],
        missingSoon: [],
      });
      expect(catalogScans(execute)).toBe(0);

      await expect(provisionWebhookEventPartitions(db, now, staleSnapshot)).resolves.toEqual({
        created: [],
        errors: [],
        missingSoon: [],
      });
      expect(catalogScans(execute)).toBe(1);
    } finally {
      execute.mockRestore();
    }
  });

  test('re-scans after an error despite a supplied snapshot', async () => {
    const now = new Date('2020-07-01T10:00:00.000Z');
    await db.execute(sql`CREATE TABLE public.webhook_events_v2_2020_07_03 (id int)`);
    try {
      const snapshot = await listWebhookEventPartitions(db);
      const execute = jest.spyOn(db, 'execute');
      try {
        const result = await provisionWebhookEventPartitions(db, now, snapshot);

        expect(result.errors.map(error => error.name)).toEqual(['webhook_events_v2_2020_07_03']);
        expect(catalogScans(execute)).toBe(1);
      } finally {
        execute.mockRestore();
      }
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

  test('does not mutate a supplied snapshot when ordering partitions by retention state', async () => {
    const now = new Date('2020-05-01T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, now);
    const attached = await listWebhookEventPartitions(db);
    const snapshot = [
      ...attached,
      { name: 'webhook_events_v2_2020_04_15', state: 'detached' as const },
    ];
    const input = snapshot.map(partition => ({ ...partition }));
    const execute = jest.spyOn(db, 'execute');
    try {
      const result = await dropExpiredWebhookEventPartitions(
        db,
        new Date('2020-06-15T00:00:00.000Z'),
        snapshot
      );

      expect(result.errors).toEqual([]);
      expect(result.dropped).toContain('webhook_events_v2_2020_04_15');
      expect(snapshot).toEqual(input);
      expect(catalogScans(execute)).toBe(0);
    } finally {
      execute.mockRestore();
    }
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

describe('Bitbucket observation partition indexes', () => {
  afterEach(dropTestPartitions);

  test('builds a deterministic ordered local index excluding processed status', () => {
    const partition = 'webhook_events_v2_2020_06_01';
    const definition = buildWebhookEventPartitionIndexDefinition(partition);

    expect(definition).toEqual({
      name: `${partition}_bitbucket_pr_observation_idx`,
      statement:
        `CREATE INDEX CONCURRENTLY "${partition}_bitbucket_pr_observation_idx" ` +
        `ON "public"."${partition}" ` +
        `("owned_by_organization_id", ("payload" ->> 'integrationId'), ` +
        `("payload" ->> 'workspaceUuid'), ("payload" ->> 'repositoryUuid'), ` +
        `("payload" ->> 'pullRequestNumber'), ("payload" ->> 'updatedOn') DESC) ` +
        `WHERE "platform" = 'bitbucket' AND ("payload" ->> 'updatedOn') IS NOT NULL`,
    });
    expect(definition.statement).not.toContain('processed');
    expect(webhookEventPartitionIndexName(partition)).toBe(definition.name);
    expect(definition.name.length).toBeLessThanOrEqual(63);
  });

  test('reconciles one missing leaf index per run, preferring current days and then covering all', async () => {
    const now = new Date('2020-06-10T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, now);
    const expected = daysFrom(new Date('2020-06-10T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1);
    const snapshot = (await listWebhookEventPartitions(db)).filter(partition =>
      expected.includes(partition.name)
    );
    const reconciled: string[] = [];

    for (let pass = 0; pass < expected.length; pass++) {
      const result = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
      expect(result.created).toHaveLength(1);
      expect(result.rebuilt).toEqual([]);
      expect(result.errors).toEqual([]);
      reconciled.push(result.created[0]!);
    }

    expect(reconciled).toEqual(expected.map(webhookEventPartitionIndexName));
    await expect(reconcileWebhookEventPartitionIndexes(db, now, snapshot)).resolves.toEqual({
      created: [],
      rebuilt: [],
      inProgress: [],
      errors: [],
    });
    const { rows } = await db.execute<{ name: string; valid: boolean; ready: boolean }>(sql`
      SELECT i.relname AS name, x.indisvalid AS valid, x.indisready AS ready
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      WHERE t.relname = ${expected[0]!} AND i.relname = ${webhookEventPartitionIndexName(expected[0]!)}
    `);
    expect(rows).toEqual([
      { name: webhookEventPartitionIndexName(expected[0]!), valid: true, ready: true },
    ]);
  });

  test('finds the maximum across days and ignores identity, status and payload distractors', async () => {
    const now = new Date('2020-06-10T10:00:00.000Z');
    const dayOne = webhookEventPartitionName(new Date('2020-06-10T00:00:00.000Z'));
    const dayTwo = webhookEventPartitionName(new Date('2020-06-11T00:00:00.000Z'));
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === dayOne || partition.name === dayTwo
    );
    for (let pass = 0; pass < 2; pass++) {
      await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    }

    const organizationId = randomUUID();
    const identity = {
      integrationId: randomUUID(),
      workspaceUuid: randomUUID(),
      repositoryUuid: randomUUID(),
      pullRequestNumber: 42,
    };
    const payload = (updatedOn?: string, overrides: Record<string, unknown> = {}) => ({
      integrationId: identity.integrationId,
      workspaceUuid: identity.workspaceUuid,
      repositoryUuid: identity.repositoryUuid,
      pullRequestNumber: String(identity.pullRequestNumber),
      ...(updatedOn === undefined ? {} : { updatedOn }),
      ...overrides,
    });
    type Row = {
      index: string | number;
      createdAt?: string;
      organization?: string;
      platform?: string;
      processed?: boolean;
      payload?: ReturnType<typeof payload> | null;
    };
    const event = ({
      index,
      createdAt = '2020-06-10T01:00:00.000Z',
      organization = organizationId,
      platform = 'bitbucket',
      processed = true,
      payload: rowPayload = payload(),
    }: Row) => ({
      owned_by_organization_id: organization,
      owned_by_user_id: null,
      platform,
      event_type: 'pullrequest',
      event_action: 'synchronized',
      payload: rowPayload,
      headers: null,
      processed,
      event_signature: `regression-${organizationId}-${index}`,
      created_at: createdAt,
    });

    await db.insert(webhook_events_v2).values([
      // The maximum is on the second day, tied and surrounded by older rows.
      event({ index: 0, payload: payload('2020-06-10T02:00:00.000Z') }),
      event({
        index: 1,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: payload('2020-06-11T04:00:00.000Z'),
      }),
      event({
        index: 2,
        createdAt: '2020-06-10T01:00:00.000Z',
        payload: payload('2020-06-11T04:00:00.000Z'),
      }),
      event({
        index: 3,
        createdAt: '2020-06-11T02:00:00.000Z',
        payload: payload('2020-06-10T23:00:00.000Z'),
      }),
      // Each identity component differs while claiming a newer timestamp.
      event({
        index: 4,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: payload('2020-06-11T09:00:00.000Z', { integrationId: randomUUID() }),
      }),
      event({
        index: 5,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: payload('2020-06-11T09:00:00.000Z', { workspaceUuid: randomUUID() }),
      }),
      event({
        index: 6,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: payload('2020-06-11T09:00:00.000Z', { repositoryUuid: randomUUID() }),
      }),
      event({
        index: 7,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: payload('2020-06-11T09:00:00.000Z', { pullRequestNumber: '43' }),
      }),
      event({
        index: 8,
        createdAt: '2020-06-11T01:00:00.000Z',
        organization: randomUUID(),
        payload: payload('2020-06-11T09:00:00.000Z'),
      }),
      event({
        index: 9,
        createdAt: '2020-06-11T01:00:00.000Z',
        platform: 'github',
        payload: payload('2020-06-11T09:00:00.000Z'),
      }),
      // Unprocessed, missing timestamp, and NULL payload rows never win.
      event({
        index: 10,
        createdAt: '2020-06-11T01:00:00.000Z',
        processed: false,
        payload: payload('2020-06-11T09:00:00.000Z'),
      }),
      event({
        index: 11,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: payload(),
      }),
      event({
        index: 12,
        createdAt: '2020-06-11T01:00:00.000Z',
        payload: null,
      }),
    ]);
    for (const partitionName of [dayOne, dayTwo]) {
      await db.execute(sql.raw(`ANALYZE "public"."${partitionName}"`));
    }

    await expect(
      db.transaction(tx => getGreatestProcessedBitbucketObservation(tx, organizationId, identity))
    ).resolves.toBe('2020-06-11T04:00:00.000Z');
    await expect(
      db.transaction(tx =>
        getGreatestProcessedBitbucketObservation(tx, organizationId, {
          ...identity,
          pullRequestNumber: 99,
        })
      )
    ).resolves.toBeNull();

    const explainCandidates = async (): Promise<number> => {
      const { rows } = await db.execute<Record<string, unknown>>(sql`
        EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF)
        SELECT MAX(${webhook_events_v2.payload}->>'updatedOn') AS updated_on
        FROM ${webhook_events_v2}
        WHERE ${webhook_events_v2.owned_by_organization_id} = ${organizationId}
          AND ${webhook_events_v2.platform} = 'bitbucket'
          AND ${webhook_events_v2.processed} = true
          AND ${webhook_events_v2.payload}->>'updatedOn' IS NOT NULL
          AND ${webhook_events_v2.payload}->>'integrationId' = ${identity.integrationId}
          AND ${webhook_events_v2.payload}->>'workspaceUuid' = ${identity.workspaceUuid}
          AND ${webhook_events_v2.payload}->>'repositoryUuid' = ${identity.repositoryUuid}
          AND ${webhook_events_v2.payload}->>'pullRequestNumber' = ${String(identity.pullRequestNumber)}
      `);
      return scannedCandidateRows(
        extractExplainPlan(rows[0]?.['QUERY PLAN'] ?? Object.values(rows[0] ?? {})[0])
      );
    };

    const baselineCandidates = await explainCandidates();
    expect(baselineCandidates).toBeLessThan(50);

    const distractorCount = 1_200;
    await db.insert(webhook_events_v2).values(
      Array.from({ length: distractorCount }, (_, index) =>
        event({
          index: `distractor-${index}`,
          createdAt: index % 2 === 0 ? '2020-06-10T01:00:00.000Z' : '2020-06-11T01:00:00.000Z',
          payload: payload('2020-06-11T05:00:00.000Z', {
            pullRequestNumber: String(1_000 + index),
          }),
        })
      )
    );
    for (const partitionName of [dayOne, dayTwo]) {
      await db.execute(sql.raw(`ANALYZE "public"."${partitionName}"`));
    }

    await expect(
      db.transaction(tx => getGreatestProcessedBitbucketObservation(tx, organizationId, identity))
    ).resolves.toBe('2020-06-11T04:00:00.000Z');
    const distractedCandidates = await explainCandidates();
    expect(distractedCandidates).toBeLessThanOrEqual(baselineCandidates + 10);
    expect(distractedCandidates).toBeLessThan(distractorCount / 10);
  });

  test('skips expired, detached, pending and malformed leaves when choosing work', async () => {
    const now = new Date('2020-06-10T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, new Date('2020-01-01T00:00:00.000Z'));
    const expired = (await listWebhookEventPartitions(db)).filter(partition =>
      partition.name.includes('_2020_')
    );
    expect(expired.length).toBeGreaterThan(0);

    const result = await reconcileWebhookEventPartitionIndexes(db, now, [
      ...expired,
      { name: 'webhook_events_v2_2020_02_31', state: 'attached' },
      { name: 'webhook_events_v2_2020_06_18', state: 'detached' },
      { name: 'webhook_events_v2_2020_06_19', state: 'detach_pending' },
    ]);

    expect(result).toEqual({ created: [], rebuilt: [], inProgress: [], errors: [] });
  });

  test('prefers current and upcoming leaves, then retained history, including newly provisioned leaves', async () => {
    const now = new Date('2020-06-20T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, new Date('2020-06-01T00:00:00.000Z'));
    const initial = (await listWebhookEventPartitions(db)).filter(partition =>
      ['webhook_events_v2_2020_06_01', 'webhook_events_v2_2020_06_02'].includes(partition.name)
    );
    const provisioning = await provisionWebhookEventPartitions(db, now, initial);
    expect(provisioning.created).toContain('webhook_events_v2_2020_06_20');
    const snapshot = [
      ...initial,
      ...provisioning.created.map(name => ({ name, state: 'attached' as const })),
    ].filter(partition =>
      [
        'webhook_events_v2_2020_06_01',
        'webhook_events_v2_2020_06_02',
        'webhook_events_v2_2020_06_20',
      ].includes(partition.name)
    );

    const first = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    expect(first.created).toEqual([webhookEventPartitionIndexName('webhook_events_v2_2020_06_20')]);
    const second = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    expect(second.created).toEqual([
      webhookEventPartitionIndexName('webhook_events_v2_2020_06_02'),
    ]);
    const third = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    expect(third.created).toEqual([webhookEventPartitionIndexName('webhook_events_v2_2020_06_01')]);
  });

  test('rebuilds an interrupted invalid index with a concurrent drop and reports it', async () => {
    const now = new Date('2020-06-12T10:00:00.000Z');
    const partitionName = webhookEventPartitionName(new Date('2020-06-12T00:00:00.000Z'));
    const indexName = webhookEventPartitionIndexName(partitionName);
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === partitionName
    );
    await expect(reconcileWebhookEventPartitionIndexes(db, now, snapshot)).resolves.toMatchObject({
      created: [indexName],
    });

    await db.execute(sql`
      UPDATE pg_catalog.pg_index
      SET indisvalid = false
      WHERE indexrelid = to_regclass(${`public.${indexName}`})
    `);

    const statements: string[] = [];
    const originalExecute = db.execute.bind(db);
    const execute = jest.spyOn(db, 'execute').mockImplementation((async (
      statement: Parameters<typeof db.execute>[0]
    ) => {
      statements.push(sqlText(statement));
      return originalExecute(statement);
    }) as typeof db.execute);
    let result: Awaited<ReturnType<typeof reconcileWebhookEventPartitionIndexes>>;
    try {
      result = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    } finally {
      execute.mockRestore();
    }

    expect(result.created).toEqual([]);
    expect(result.rebuilt).toEqual([indexName]);
    expect(result.errors).toEqual([]);
    expect(
      statements.some(statement =>
        statement.includes(`DROP INDEX CONCURRENTLY IF EXISTS "public"."${indexName}"`)
      )
    ).toBe(true);
    expect(
      statements.some(statement => statement.includes(`CREATE INDEX CONCURRENTLY "${indexName}"`))
    ).toBe(true);
  });

  test('reports an index name collision without dropping the colliding relation', async () => {
    const now = new Date('2020-06-13T10:00:00.000Z');
    const partitionName = webhookEventPartitionName(new Date('2020-06-13T00:00:00.000Z'));
    const indexName = webhookEventPartitionIndexName(partitionName);
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === partitionName
    );
    await db.execute(sql.raw(`CREATE TABLE public."${indexName}" (id int)`));
    try {
      const result = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);

      expect(result.created).toEqual([]);
      expect(result.rebuilt).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.name).toBe(indexName);
      await expect(tableExists(indexName)).resolves.toBe(true);
    } finally {
      await db.execute(sql.raw(`DROP TABLE IF EXISTS public."${indexName}"`));
    }
  });

  test('treats a concurrent index creation as covered when CREATE races with 42P07', async () => {
    const now = new Date('2020-06-14T10:00:00.000Z');
    const partitionName = webhookEventPartitionName(new Date('2020-06-14T00:00:00.000Z'));
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === partitionName
    );
    const originalExecute = db.execute.bind(db);
    let sawCreate = false;
    const execute = jest.spyOn(db, 'execute').mockImplementation((async (
      statement: Parameters<typeof db.execute>[0]
    ) => {
      if (sqlText(statement).includes('CREATE INDEX CONCURRENTLY')) {
        sawCreate = true;
        const definition = buildWebhookEventPartitionIndexDefinition(partitionName);
        await originalExecute(sql.raw(definition.statement));
        throw Object.assign(new Error('relation already exists'), { code: '42P07' });
      }
      return originalExecute(statement);
    }) as typeof db.execute);
    let result: Awaited<ReturnType<typeof reconcileWebhookEventPartitionIndexes>>;
    try {
      result = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    } finally {
      execute.mockRestore();
    }

    expect(sawCreate).toBe(true);
    expect(result).toEqual({ created: [], rebuilt: [], inProgress: [], errors: [] });
  });

  test('skips reconciliation while another run holds the advisory lock', async () => {
    const now = new Date('2020-06-15T10:00:00.000Z');
    const partitionName = webhookEventPartitionName(new Date('2020-06-15T00:00:00.000Z'));
    const indexName = webhookEventPartitionIndexName(partitionName);
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === partitionName
    );

    const client = await db.$client.connect();
    let inTransaction = false;
    try {
      await client.query('BEGIN');
      inTransaction = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('webhook_events_v2_partition_indexes'))"
      );
      await expect(reconcileWebhookEventPartitionIndexes(db, now, snapshot)).resolves.toEqual({
        created: [],
        rebuilt: [],
        inProgress: [],
        errors: [],
      });
    } finally {
      if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }

    await expect(reconcileWebhookEventPartitionIndexes(db, now, snapshot)).resolves.toMatchObject({
      created: [indexName],
    });
  });

  test('keeps the reconciliation lock on one pinned transaction across pooled backends', async () => {
    const now = new Date('2020-06-17T10:00:00.000Z');
    const partitionName = webhookEventPartitionName(new Date('2020-06-17T00:00:00.000Z'));
    const indexName = webhookEventPartitionIndexName(partitionName);
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === partitionName
    );

    // Emulate transaction-mode pooling: autocommit statements alternate between
    // backend connections, while an explicit transaction pins one connection.
    const [first, second] = await Promise.all([db.$client.connect(), db.$client.connect()]);
    const poolClients = [first, second];
    let pinned: (typeof poolClients)[number] | null = null;
    let nextAutocommit = 0;
    const routedClient = {
      query: async (statement: string, values?: unknown[]) => {
        if (/^\s*BEGIN\b/i.test(statement)) {
          pinned = first;
          return pinned.query(statement, values);
        }
        if (/^\s*(?:ROLLBACK|COMMIT)\b/i.test(statement) && pinned) {
          const active = pinned;
          pinned = null;
          return active.query(statement, values);
        }
        const target = pinned ?? (nextAutocommit++ % 2 === 0 ? first : second);
        return target.query(statement, values);
      },
      release: () => undefined,
    };
    const routedExecutor = {
      execute: db.execute.bind(db),
      $client: { connect: async () => routedClient },
    } as unknown as Parameters<typeof reconcileWebhookEventPartitionIndexes>[0];

    try {
      await expect(
        reconcileWebhookEventPartitionIndexes(routedExecutor, now, snapshot)
      ).resolves.toMatchObject({ created: [indexName] });

      const probe = await db.$client.connect();
      try {
        const { rows } = await probe.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtext('webhook_events_v2_partition_indexes')) AS locked"
        );
        expect(rows[0]?.locked).toBe(true);
        if (rows[0]?.locked) {
          await probe.query(
            "SELECT pg_advisory_unlock(hashtext('webhook_events_v2_partition_indexes'))"
          );
        }
      } finally {
        probe.release();
      }
    } finally {
      await Promise.all(
        poolClients.map(async client => {
          await client
            .query("SELECT pg_advisory_unlock(hashtext('webhook_events_v2_partition_indexes'))")
            .catch(() => undefined);
          client.release();
        })
      );
    }
  });

  test('inspects the index catalog once per pass across the candidate window and none when empty', async () => {
    const now = new Date('2020-07-01T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, now);
    const expected = daysFrom(new Date('2020-07-01T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1);
    const snapshot = (await listWebhookEventPartitions(db)).filter(partition =>
      expected.includes(partition.name)
    );
    expect(snapshot).toHaveLength(PARTITION_DAYS_AHEAD + 1);
    for (let pass = 0; pass < expected.length; pass++) {
      await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
    }

    const execute = jest.spyOn(db, 'execute');
    try {
      await expect(reconcileWebhookEventPartitionIndexes(db, now, snapshot)).resolves.toEqual({
        created: [],
        rebuilt: [],
        inProgress: [],
        errors: [],
      });
      expect(indexCatalogLookups(execute)).toBe(1);
    } finally {
      execute.mockRestore();
    }

    const emptyExecute = jest.spyOn(db, 'execute');
    try {
      await expect(reconcileWebhookEventPartitionIndexes(db, now, [])).resolves.toEqual({
        created: [],
        rebuilt: [],
        inProgress: [],
        errors: [],
      });
      expect(indexCatalogLookups(emptyExecute)).toBe(0);
    } finally {
      emptyExecute.mockRestore();
    }
  });

  test('inspects the index catalog once before creating one missing leaf index in a full window', async () => {
    const now = new Date('2020-07-10T10:00:00.000Z');
    await provisionWebhookEventPartitions(db, now);
    const expected = daysFrom(new Date('2020-07-10T00:00:00.000Z'), PARTITION_DAYS_AHEAD + 1);
    for (const partitionName of expected.slice(0, -1)) {
      await db.execute(sql.raw(buildWebhookEventPartitionIndexDefinition(partitionName).statement));
    }
    const snapshot = (await listWebhookEventPartitions(db)).filter(partition =>
      expected.includes(partition.name)
    );

    const execute = jest.spyOn(db, 'execute');
    try {
      const result = await reconcileWebhookEventPartitionIndexes(db, now, snapshot);
      expect(result.created).toEqual([webhookEventPartitionIndexName(expected.at(-1)!)]);
      expect(indexCatalogLookups(execute)).toBe(2);
    } finally {
      execute.mockRestore();
    }
  });

  test('keeps status-only updates HOT on an indexed leaf', async () => {
    const now = new Date('2020-06-16T10:00:00.000Z');
    const partitionName = webhookEventPartitionName(new Date('2020-06-16T00:00:00.000Z'));
    await provisionWebhookEventPartitions(db, now);
    const snapshot = (await listWebhookEventPartitions(db)).filter(
      partition => partition.name === partitionName
    );
    await reconcileWebhookEventPartitionIndexes(db, now, snapshot);

    const organizationId = randomUUID();
    const signature = `hot-${organizationId}`;
    const payload = JSON.stringify({
      integrationId: randomUUID(),
      workspaceUuid: randomUUID(),
      repositoryUuid: randomUUID(),
      pullRequestNumber: '1',
      updatedOn: '2020-06-16T01:00:00.000Z',
    });
    await db.transaction(async tx => {
      await tx.execute(sql`
        INSERT INTO webhook_events_v2
          (owned_by_organization_id, owned_by_user_id, platform, event_type, event_action,
           payload, headers, processed, event_signature, created_at)
        VALUES (${organizationId}, NULL, 'bitbucket', 'pullrequest', 'synchronized',
          ${payload}::jsonb, NULL, false, ${signature}, '2020-06-16T01:00:00.000Z')
      `);
      await tx.execute(sql`
        UPDATE webhook_events_v2 SET processed = true WHERE event_signature = ${signature}
      `);
      const { rows } = await tx.execute<{ hot: number }>(sql`
        SELECT pg_stat_get_xact_tuples_hot_updated(${`public.${partitionName}`}::regclass)::int AS hot
      `);
      expect(rows[0]?.hot).toBe(1);
    });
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

    const execute = jest.spyOn(db, 'execute');
    let result: Awaited<ReturnType<typeof pruneExpiredWebhookEventSignatures>>;
    try {
      result = await pruneExpiredWebhookEventSignatures(db, now);
      const statements = execute.mock.calls
        .map(([statement]) => sqlText(statement))
        .filter(text => text.includes('DELETE FROM webhook_event_signatures'));
      expect(statements).toHaveLength(1);
      expect(statements[0]).not.toMatch(/RETURNING/i);
    } finally {
      execute.mockRestore();
    }

    expect(result).toEqual({ deletedCount: 1, hasMore: false });
    const remaining = await db
      .select({ signature: webhook_event_signatures.event_signature })
      .from(webhook_event_signatures);
    expect(remaining).toEqual([{ signature: 'signature-29' }]);
  });
});
