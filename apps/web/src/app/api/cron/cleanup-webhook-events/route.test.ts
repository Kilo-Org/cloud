import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

const mockCaptureException = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    exception_name: error instanceof Error ? error.name : 'UnknownError',
  })),
  emitScheduledJobEvent: jest.fn(),
}));

import { webhook_event_signatures } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';
import {
  provisionWebhookEventPartitions,
  webhookEventPartitionIndexName,
  webhookEventPartitionName,
} from '@/lib/integrations/db/webhook-event-partitions';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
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

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('http://localhost:3000/api/cron/cleanup-webhook-events', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-webhook-events', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(cleanupDbForTest);

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('reports a successful run when no partition or signature has expired', async () => {
    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.partitionErrors).toEqual([]);
    expect(body.signaturesDeleted).toBe(0);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'succeeded', deleted_signature_count: 0 })
    );
  });

  it('scans the partition catalog once and runs signature pruning before the scan completes', async () => {
    await provisionWebhookEventPartitions(db);
    const originalExecute = db.execute.bind(db);
    let releaseScan = () => {};
    const scanGate = new Promise<void>(resolve => {
      releaseScan = resolve;
    });
    let scanStarted = () => {};
    const scanStartedPromise = new Promise<void>(resolve => {
      scanStarted = resolve;
    });
    let deleteSeenAtScan = false;
    const execute = jest.spyOn(db, 'execute').mockImplementation((async (
      statement: Parameters<typeof db.execute>[0]
    ) => {
      if (sqlText(statement).includes('pg_inherits')) {
        deleteSeenAtScan = execute.mock.calls.some(([called]) =>
          sqlText(called).includes('DELETE FROM webhook_event_signatures')
        );
        scanStarted();
        await scanGate;
      }
      return originalExecute(statement);
    }) as typeof db.execute);
    try {
      const responsePromise = GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      await scanStartedPromise;
      releaseScan();
      const response = await responsePromise;
      const statements = execute.mock.calls.map(([statement]) => sqlText(statement));

      expect(response.status).toBe(200);
      expect(statements.filter(text => text.includes('pg_inherits'))).toHaveLength(1);
      expect(deleteSeenAtScan).toBe(true);
    } finally {
      releaseScan();
      execute.mockRestore();
    }
  });

  it('keeps the partitioned table writable, drops expired partitions and prunes signatures', async () => {
    // A day in 2020 is far past retention, so this run must detach and drop it.
    await provisionWebhookEventPartitions(db, new Date('2020-01-10T00:00:00.000Z'));
    await db.insert(webhook_event_signatures).values(
      [31, 1].map(age => ({
        event_signature: `cron-signature-${age}`,
        webhook_event_id: crypto.randomUUID(),
        webhook_event_created_at: daysAgo(age),
        created_at: daysAgo(age),
      }))
    );

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.partitionErrors).toEqual([]);
    expect(body.partitionsDropped).toContain('webhook_events_v2_2020_01_10');
    expect(body.signaturesDeleted).toBe(1);
    const { rows } = await db.execute<{ name: string }>(sql`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'public.webhook_events_v2'::regclass
    `);
    const names = rows.map(row => row.name);
    expect(names.some(name => name.includes('_2020_'))).toBe(false);
    expect(names).toContain(webhookEventPartitionName(new Date()));
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'succeeded', deleted_signature_count: 1 })
    );
  });

  it('fails the run when a coming partition cannot be created', async () => {
    const lastDay = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000);
    const blocked = webhookEventPartitionName(lastDay);
    await provisionWebhookEventPartitions(db);
    // Stand-in for the furthest day: a plain table that holds its name.
    await db.execute(sql.raw(`ALTER TABLE webhook_events_v2 DETACH PARTITION ${blocked}`));
    await db.execute(sql.raw(`DROP TABLE ${blocked}`));
    await db.execute(sql.raw(`CREATE TABLE ${blocked} (id int)`));

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.partitionErrors).toEqual([
        expect.stringContaining(`${blocked} exists but is not an attached partition`),
      ]);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed' })
      );
    } finally {
      await db.execute(sql.raw(`DROP TABLE IF EXISTS ${blocked}`));
      await provisionWebhookEventPartitions(db);
    }
  });

  it('reconciles a missing leaf index through the maintenance route', async () => {
    const todayPartition = webhookEventPartitionName(new Date());
    const indexName = webhookEventPartitionIndexName(todayPartition);
    await provisionWebhookEventPartitions(db);
    await db.execute(sql.raw(`DROP INDEX IF EXISTS "public"."${indexName}"`));

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.partitionIndexesCreated).toContain(indexName);
    expect(body.partitionErrors).toEqual([]);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        created_partition_index_count: 1,
      })
    );
  });

  it('continues provisioning and retention when index reconciliation fails', async () => {
    const expiredPartition = 'webhook_events_v2_2020_01_10';
    await provisionWebhookEventPartitions(db, new Date('2020-01-10T00:00:00.000Z'));
    const todayPartition = webhookEventPartitionName(new Date());
    const indexName = webhookEventPartitionIndexName(todayPartition);
    await provisionWebhookEventPartitions(db);
    await db.execute(sql.raw(`DROP INDEX IF EXISTS "public"."${indexName}"`));
    await db.execute(sql.raw(`CREATE TABLE public."${indexName}" (id int)`));

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.partitionsDropped).toContain(expiredPartition);
      expect(body.partitionErrors).toEqual([expect.stringContaining(`index ${indexName}`)]);
      const { rows } = await db.execute<{ name: string }>(sql`
        SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'public.webhook_events_v2'::regclass
      `);
      const names = rows.map(row => row.name);
      expect(names).not.toContain(expiredPartition);
      expect(names).toContain(todayPartition);
    } finally {
      await db.execute(sql.raw(`DROP TABLE IF EXISTS public."${indexName}"`));
    }
  });

  it('fails the run when a maintenance step throws', async () => {
    await db.execute(
      sql`ALTER TABLE webhook_event_signatures RENAME TO webhook_event_signatures_moved`
    );

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.partitionErrors).toEqual([expect.stringContaining('prune all')]);
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tags: expect.objectContaining({ step: 'prune' }) })
      );
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed' })
      );
    } finally {
      await db.execute(
        sql`ALTER TABLE webhook_event_signatures_moved RENAME TO webhook_event_signatures`
      );
    }
  });
});
