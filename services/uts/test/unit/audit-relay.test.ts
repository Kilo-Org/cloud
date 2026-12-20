import {
  AuditBatchTooLargeError,
  decodeAuditBatch,
  encodeAuditBatch,
  encodePrevalidatedAuditBatchJson,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditBatch,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { identityStoreOutbox } from '../../src/audit/outbox';
import {
  AuditRowTooLargeError,
  RELAY_MAX_READS_PER_RUN,
  RELAY_READ_LIMIT,
  WatermarkMovedError,
  auditStreamName,
  relayShard,
  type AuditOutbox,
  type OutboxRow,
  type ShardWatermark,
} from '../../src/audit/relay';
import {
  IdentityStoreError,
  TRANSACTION_LOCK_TIMEOUT,
  type IdentityStore,
  type UtsDb,
} from '../../src/db/client';

const SHARD = 3;
const STREAM = auditStreamName('development', SHARD);

function event(attributes: Record<string, string> = {}): AuditEvent {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: 'kilo:uts:development',
    type: 'ai.kilo.uts.token.issued',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'user', id: 'oauth/test' },
      attributes,
    },
  };
}

function randomText(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return btoa(String.fromCharCode(...bytes)).slice(0, length);
}

/**
 * An outbox over a list of rows already in (`txid`, `id`) order, with the watermark's
 * compare-and-set. `failAdvance` makes the next advances throw after the send, as a stop between
 * the send and the watermark write does.
 */
class MemoryOutbox implements AuditOutbox {
  watermark: ShardWatermark = { txid: 0n, id: 0n, seq: 0n };
  failAdvance = 0;
  /** Names committed rows past the watermark that wait behind the oldest open transaction. */
  waitingBehindHorizon = false;
  readCalls = 0;
  advanceCalls = 0;
  advanceAndReadCalls = 0;
  readonly rows: OutboxRow[];

  constructor(count: number, makeEvent: (index: number) => AuditEvent = () => event()) {
    this.rows = Array.from({ length: count }, (_, index) => ({
      txid: BigInt(1000 + index),
      id: BigInt(index + 1),
      event: makeEvent(index),
    }));
  }

  async read(shard: number, limit: number) {
    this.readCalls += 1;
    return await this.limitRead(shard, limit);
  }

  async advance(shard: number, fromSeq: bigint, to: ShardWatermark) {
    this.advanceCalls += 1;
    return await this.move(shard, fromSeq, to);
  }

  async advanceAndRead(shard: number, fromSeq: bigint, to: ShardWatermark, limit: number) {
    this.advanceAndReadCalls += 1;
    if (!(await this.move(shard, fromSeq, to))) return { moved: false as const };
    return { moved: true as const, read: await this.limitRead(shard, limit) };
  }

  private async move(shard: number, fromSeq: bigint, to: ShardWatermark) {
    expect(shard).toBe(SHARD);
    if (this.failAdvance > 0) {
      this.failAdvance -= 1;
      throw new Error('connection lost');
    }
    if (this.watermark.seq !== fromSeq) return false;
    this.watermark = to;
    return true;
  }

  private async limitRead(shard: number, limit: number) {
    expect(shard).toBe(SHARD);
    const { txid, id } = this.watermark;
    const rows = this.rows
      .filter(row => row.txid > txid || (row.txid === txid && row.id > id))
      .slice(0, limit);
    return rows.length === 0
      ? { status: 'empty' as const, waitingBehindHorizon: this.waitingBehindHorizon }
      : { status: 'rows' as const, watermarkSeq: this.watermark.seq, rows };
  }
}

/**
 * The audit relay service's view of one stream: an accepted range must start right after its
 * head, a range at or below the head is a duplicate that must match what was archived, and a
 * range across the head archives only its new suffix.
 */
class StreamSink {
  readonly archived: AuditEvent[] = [];
  duplicates = 0;

  accept(batch: AuditBatch): void {
    expect(batch.stream).toBe(STREAM);
    const head = this.archived.length;
    expect(batch.fromSeq).toBeLessThanOrEqual(head + 1);
    batch.events.forEach((item, offset) => {
      const seq = batch.fromSeq + offset;
      if (seq <= head) {
        expect(item).toEqual(this.archived[seq - 1]);
        this.duplicates += 1;
      } else {
        this.archived.push(item);
      }
    });
  }
}

function sender(sink: StreamSink, sent: AuditBatch[] = []) {
  return async (batch: AuditBatch) => {
    await encodeAuditBatch(batch);
    sent.push(batch);
    sink.accept(batch);
  };
}

describe('UTS audit outbox relay', () => {
  it('does nothing when no row waits', async () => {
    const outbox = new MemoryOutbox(0);
    const sent: AuditBatch[] = [];
    const result = await relayShard({
      outbox,
      shard: SHARD,
      stream: STREAM,
      send: sender(new StreamSink(), sent),
    });
    expect(result).toEqual({ status: 'idle', sent: 0 });
    expect(sent).toEqual([]);
  });

  it('reports rows waiting behind the transaction horizon instead of idle', async () => {
    const outbox = new MemoryOutbox(0);
    outbox.waitingBehindHorizon = true;
    const result = await relayShard({
      outbox,
      shard: SHARD,
      stream: STREAM,
      send: sender(new StreamSink()),
    });
    expect(result).toEqual({ status: 'waiting_horizon', sent: 0 });
  });

  it('reports a drained run when a later read finds only rows behind the horizon', async () => {
    const outbox = new MemoryOutbox(RELAY_READ_LIMIT);
    outbox.waitingBehindHorizon = true;
    const result = await relayShard({
      outbox,
      shard: SHARD,
      stream: STREAM,
      send: sender(new StreamSink()),
    });
    expect(result).toEqual({ status: 'drained', sent: RELAY_READ_LIMIT });
  });

  it('sends contiguous batches of at most 500 rows and moves the watermark after each', async () => {
    const outbox = new MemoryOutbox(1_200);
    const sink = new StreamSink();
    const sent: AuditBatch[] = [];
    const result = await relayShard({
      outbox,
      shard: SHARD,
      stream: STREAM,
      send: sender(sink, sent),
    });
    expect(result).toEqual({ status: 'drained', sent: 1_200 });
    expect(sent.map(batch => [batch.fromSeq, batch.toSeq])).toEqual([
      [1, 500],
      [501, 1_000],
      [1_001, 1_200],
    ]);
    expect(outbox.watermark).toEqual({ txid: 2_199n, id: 1_200n, seq: 1_200n });
    expect(sink.archived).toEqual(outbox.rows.map(row => row.event));
  });

  it('combines the watermark move with the next read only when another full read remains', async () => {
    const outbox = new MemoryOutbox(1_201);
    const sink = new StreamSink();
    const result = await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink) });
    expect(result).toEqual({ status: 'drained', sent: 1_201 });
    expect([outbox.readCalls, outbox.advanceCalls, outbox.advanceAndReadCalls]).toEqual([1, 1, 2]);
    // One initial read, two combined advance-and-read calls, and one final advance: 4 round trips
    // for three batches instead of 6.
    expect(outbox.readCalls + outbox.advanceCalls + outbox.advanceAndReadCalls).toBe(4);
  });

  it('falls back to separate advance and read for an outbox without advanceAndRead', async () => {
    const outbox = new MemoryOutbox(1_201);
    const legacy: AuditOutbox = {
      read: (shard, limit) => outbox.read(shard, limit),
      advance: (shard, fromSeq, to) => outbox.advance(shard, fromSeq, to),
    };
    const sink = new StreamSink();
    const result = await relayShard({
      outbox: legacy,
      shard: SHARD,
      stream: STREAM,
      send: sender(sink),
    });
    expect(result).toEqual({ status: 'drained', sent: 1_201 });
    expect(sink.archived).toHaveLength(1_201);
    expect([outbox.readCalls, outbox.advanceCalls, outbox.advanceAndReadCalls]).toEqual([3, 3, 0]);
  });

  it('stops at its read budget and reports that more rows may wait', async () => {
    const total = RELAY_READ_LIMIT * RELAY_MAX_READS_PER_RUN + 1;
    const outbox = new MemoryOutbox(total);
    const sink = new StreamSink();
    const first = await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink) });
    expect(first).toEqual({ status: 'more', sent: total - 1 });
    expect([outbox.readCalls, outbox.advanceCalls, outbox.advanceAndReadCalls]).toEqual([
      1,
      1,
      RELAY_MAX_READS_PER_RUN - 1,
    ]);
    const second = await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink) });
    expect(second).toEqual({ status: 'drained', sent: 1 });
    expect(sink.archived).toHaveLength(total);
  });

  it('keeps the watermark when the queue refuses a send, and sends the same range next run', async () => {
    const outbox = new MemoryOutbox(10);
    const sink = new StreamSink();
    const failing = async () => {
      throw new Error('queue unavailable');
    };
    await expect(
      relayShard({ outbox, shard: SHARD, stream: STREAM, send: failing })
    ).rejects.toThrow('queue unavailable');
    expect(outbox.watermark.seq).toBe(0n);

    const sent: AuditBatch[] = [];
    await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink, sent) });
    expect(sent.map(batch => [batch.fromSeq, batch.toSeq])).toEqual([[1, 10]]);
    expect(sink.archived).toEqual(outbox.rows.map(row => row.event));
  });

  it('resends a batch the queue took before a stop, and the sink sees a duplicate and no gap', async () => {
    const outbox = new MemoryOutbox(700);
    const sink = new StreamSink();
    const sent: AuditBatch[] = [];
    outbox.failAdvance = 1;
    await expect(
      relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink, sent) })
    ).rejects.toThrow('connection lost');
    expect(outbox.watermark.seq).toBe(0n);

    outbox.rows.push({ txid: 5_000n, id: 701n, event: event() });
    await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink, sent) });
    expect(sent.map(batch => [batch.fromSeq, batch.toSeq])).toEqual([
      [1, 500],
      [1, 500],
      [501, 701],
    ]);
    expect(sent[1]).toEqual(sent[0]);
    expect(sink.duplicates).toBe(500);
    expect(sink.archived).toEqual(outbox.rows.map(row => row.event));
    expect(outbox.watermark.seq).toBe(701n);
  });

  it('halves a batch the encoder refuses, keeping the sequence contiguous', async () => {
    const outbox = new MemoryOutbox(RELAY_READ_LIMIT, () => event({ filler: randomText(400) }));
    const sink = new StreamSink();
    const sent: AuditBatch[] = [];
    await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink, sent) });
    expect(sent.length).toBeGreaterThan(1);
    sent.forEach((batch, index) => {
      expect(batch.fromSeq).toBe(index === 0 ? 1 : sent[index - 1].toSeq + 1);
    });
    expect(sent.at(-1)?.toSeq).toBe(RELAY_READ_LIMIT);
    expect(sink.archived).toEqual(outbox.rows.map(row => row.event));
    // Only the final chunk prefetches; the earlier chunks advance without reading extra rows.
    expect([outbox.readCalls, outbox.advanceCalls, outbox.advanceAndReadCalls]).toEqual([
      1,
      sent.length - 1,
      1,
    ]);
  });

  it('stops with the watermark in place on a single row the encoder refuses', async () => {
    const outbox = new MemoryOutbox(3);
    const refuse = async () => {
      throw new AuditBatchTooLargeError(70_000, 10);
    };
    await expect(
      relayShard({ outbox, shard: SHARD, stream: STREAM, send: refuse })
    ).rejects.toThrow(AuditRowTooLargeError);
    expect(outbox.watermark.seq).toBe(0n);
  });

  it('the prevalidated encoder (the relay DO path) carries the same events and splits alike', async () => {
    const events = Array.from({ length: 40 }, (_, index) =>
      event({ filler: `${index}:${randomText(300)}` })
    );
    const batch: AuditBatch = {
      schemaVersion: 1,
      stream: STREAM,
      fromSeq: 1,
      toSeq: events.length,
      events,
    };
    const viaPrevalidated = await encodePrevalidatedAuditBatchJson({
      stream: batch.stream,
      fromSeq: batch.fromSeq,
      toSeq: batch.toSeq,
      rawEventJsons: batch.events.map(item => JSON.stringify(item)),
    });
    expect(await decodeAuditBatch(viaPrevalidated)).toEqual(batch);
    expect(await decodeAuditBatch(await encodeAuditBatch(batch))).toEqual(batch);
    // The split contract is unchanged: an oversized batch still raises the error the
    // relay halves on, and a single oversized row still stops the run.
    const big = Array.from({ length: RELAY_READ_LIMIT }, () => event({ filler: randomText(400) }));
    await expect(
      encodePrevalidatedAuditBatchJson({
        stream: STREAM,
        fromSeq: 1,
        toSeq: big.length,
        rawEventJsons: big.map(item => JSON.stringify(item)),
      })
    ).rejects.toThrow(AuditBatchTooLargeError);
  });

  it('stops when another runner moved the watermark', async () => {
    const outbox = new MemoryOutbox(5);
    const sink = new StreamSink();
    const racing = async (batch: AuditBatch) => {
      await sender(sink)(batch);
      outbox.watermark = { txid: 1_004n, id: 5n, seq: 5n };
    };
    await expect(
      relayShard({ outbox, shard: SHARD, stream: STREAM, send: racing })
    ).rejects.toThrow(WatermarkMovedError);
    expect(outbox.watermark.seq).toBe(5n);
  });
});

type ExecutedStatement = { sql: string; params: unknown[] };

function recordingStore(respond: (statement: ExecutedStatement) => unknown[]) {
  const statements: ExecutedStatement[] = [];
  const dialect = new PgDialect();
  let transactions = 0;
  const db = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      const statement = { sql: compiled.sql, params: [...compiled.params] };
      statements.push(statement);
      return { rows: respond(statement) };
    },
  } as unknown as UtsDb;
  const store = {
    async drizzle<Result>(work: (handle: UtsDb) => PromiseLike<Result>): Promise<Result> {
      return await work(db);
    },
    async transaction(): Promise<never> {
      transactions += 1;
      throw new Error('advance must not open a transaction');
    },
  };
  return {
    store: store as unknown as IdentityStore,
    statements,
    transactions: () => transactions,
  };
}

async function errorSqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return error instanceof IdentityStoreError ? error.sqlState : undefined;
  }
  return undefined;
}

type AdvanceAndReadRow = {
  current_seq: bigint | string | null;
  horizon: bigint | string | null;
  moved_seq: bigint | string | null;
  id: bigint | string | null;
  txid: bigint | string | null;
  event: AuditEvent | null;
  waiting_behind_horizon: boolean;
};

function advanceAndReadRow(overrides: Partial<AdvanceAndReadRow> = {}): AdvanceAndReadRow {
  return {
    current_seq: '0',
    horizon: '100',
    moved_seq: '5',
    id: null,
    txid: null,
    event: null,
    waiting_behind_horizon: false,
    ...overrides,
  };
}

const TO: ShardWatermark = { txid: 90n, id: 12n, seq: 5n };
const PAST_HORIZON: ShardWatermark = { txid: 100n, id: 12n, seq: 5n };

describe('UTS audit outbox over the identity store', () => {
  it('advances in one autocommit statement without a transaction', async () => {
    const fake = recordingStore(() => [{ current_seq: '0', horizon: '100', moved_seq: '5' }]);
    const outbox = identityStoreOutbox(fake.store);
    await expect(outbox.advance(SHARD, 0n, TO)).resolves.toBe(true);
    expect(fake.transactions()).toBe(0);
    expect(fake.statements).toHaveLength(1);
    const [statement] = fake.statements;
    expect(statement.sql).toContain("pg_catalog.set_config('lock_timeout'");
    // The login role's default statement_timeout is 5 s; an in-statement set_config would only
    // affect later statements, not this one.
    expect(statement.sql).not.toContain("pg_catalog.set_config('statement_timeout'");
    expect(statement.sql).toContain('MATERIALIZED');
    expect(statement.params).toContain(TRANSACTION_LOCK_TIMEOUT);
  });

  it('classifies a stale or concurrently moved watermark as a compare-and-set loss', async () => {
    for (const currentSeq of ['0', '2']) {
      const fake = recordingStore(() => [
        { current_seq: currentSeq, horizon: '100', moved_seq: null },
      ]);
      const outbox = identityStoreOutbox(fake.store);
      await expect(outbox.advance(SHARD, 0n, TO)).resolves.toBe(false);
    }
  });

  it('throws 22023 for a missing shard or a target at or past the horizon', async () => {
    const missing = recordingStore(() => [{ current_seq: null, horizon: null, moved_seq: null }]);
    expect(await errorSqlState(identityStoreOutbox(missing.store).advance(SHARD, 0n, TO))).toBe(
      '22023'
    );
    const unfinal = recordingStore(() => [{ current_seq: '0', horizon: '100', moved_seq: null }]);
    expect(
      await errorSqlState(identityStoreOutbox(unfinal.store).advance(SHARD, 0n, PAST_HORIZON))
    ).toBe('22023');
  });

  it('decodes rows from the combined advance-and-read statement', async () => {
    const first = event();
    const second = event();
    const fake = recordingStore(() => [
      advanceAndReadRow({
        current_seq: 0n,
        horizon: 100n,
        moved_seq: 5n,
        id: 11n,
        txid: 90n,
        event: first,
      }),
      advanceAndReadRow({ id: '12', txid: '91', event: second }),
    ]);
    const outbox = identityStoreOutbox(fake.store);
    await expect(outbox.advanceAndRead!(SHARD, 0n, TO, 500)).resolves.toEqual({
      moved: true,
      read: {
        status: 'rows',
        watermarkSeq: 5n,
        rows: [
          { txid: 90n, id: 11n, event: first },
          { txid: 91n, id: 12n, event: second },
        ],
      },
    });
    expect(fake.transactions()).toBe(0);
    expect(fake.statements).toHaveLength(1);
    const [statement] = fake.statements;
    expect(statement.sql).toContain('LEFT JOIN LATERAL');
    expect(statement.sql).toContain('waiting_behind_horizon');
    expect(statement.sql).not.toContain("pg_catalog.set_config('statement_timeout'");
    // Parameter order matches `ADVANCE_AND_READ`'s `$1`..`$7` placeholders.
    expect(statement.params).toEqual([TRANSACTION_LOCK_TIMEOUT, SHARD, '90', '12', '5', '0', 500]);
  });

  it('reports an empty prefetch and whether rows wait behind the horizon', async () => {
    for (const waiting of [false, true]) {
      const fake = recordingStore(() => [advanceAndReadRow({ waiting_behind_horizon: waiting })]);
      const outbox = identityStoreOutbox(fake.store);
      await expect(outbox.advanceAndRead!(SHARD, 0n, TO, 500)).resolves.toEqual({
        moved: true,
        read: { status: 'empty', waitingBehindHorizon: waiting },
      });
    }
  });

  it('returns moved false without reading when the compare-and-set loses', async () => {
    for (const currentSeq of ['0', '2']) {
      const fake = recordingStore(() => [
        advanceAndReadRow({ current_seq: currentSeq, moved_seq: null }),
      ]);
      const outbox = identityStoreOutbox(fake.store);
      await expect(outbox.advanceAndRead!(SHARD, 0n, TO, 500)).resolves.toEqual({
        moved: false,
      });
    }
  });

  it('throws 22023 from advanceAndRead for a missing shard or past-horizon target', async () => {
    const missing = recordingStore(() => [advanceAndReadRow({ current_seq: null, horizon: null })]);
    expect(
      await errorSqlState(identityStoreOutbox(missing.store).advanceAndRead!(SHARD, 0n, TO, 500))
    ).toBe('22023');
    const unfinal = recordingStore(() => [advanceAndReadRow({ moved_seq: null })]);
    expect(
      await errorSqlState(
        identityStoreOutbox(unfinal.store).advanceAndRead!(SHARD, 0n, PAST_HORIZON, 500)
      )
    ).toBe('22023');
  });
});
