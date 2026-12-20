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
import { describe, expect, it, vi } from 'vitest';
import { RELAY_READ, RelayReadRowSchema } from '../../src/audit/outbox';
import {
  AuditRowTooLargeError,
  RELAY_MAX_READS_PER_RUN,
  RELAY_READ_LIMIT,
  WatermarkMovedError,
  auditStreamName,
  relayShard,
  type AuditBatchJson,
  type AuditOutbox,
  type OutboxRow,
  type ShardWatermark,
} from '../../src/audit/relay';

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
  readonly rows: OutboxRow[];

  constructor(count: number, makeEvent: (index: number) => AuditEvent = () => event()) {
    this.rows = Array.from({ length: count }, (_, index) => ({
      txid: BigInt(1000 + index),
      id: BigInt(index + 1),
      eventJson: JSON.stringify(makeEvent(index)),
    }));
  }

  async read(shard: number, limit: number) {
    expect(shard).toBe(SHARD);
    const { txid, id } = this.watermark;
    const rows = this.rows
      .filter(row => row.txid > txid || (row.txid === txid && row.id > id))
      .slice(0, limit);
    return rows.length === 0
      ? { status: 'empty' as const, waitingBehindHorizon: this.waitingBehindHorizon }
      : { status: 'rows' as const, watermarkSeq: this.watermark.seq, rows };
  }

  async advance(shard: number, fromSeq: bigint, to: ShardWatermark) {
    expect(shard).toBe(SHARD);
    if (this.failAdvance > 0) {
      this.failAdvance -= 1;
      throw new Error('connection lost');
    }
    if (this.watermark.seq !== fromSeq) return false;
    this.watermark = to;
    return true;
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
  return async (batch: AuditBatchJson) => {
    const decoded = await decodeAuditBatch(await encodePrevalidatedAuditBatchJson(batch));
    sent.push(decoded);
    sink.accept(decoded);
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
    expect(sink.archived).toEqual(outbox.rows.map(row => JSON.parse(row.eventJson)));
  });

  it('stops at its read budget and reports that more rows may wait', async () => {
    const total = RELAY_READ_LIMIT * RELAY_MAX_READS_PER_RUN + 1;
    const outbox = new MemoryOutbox(total);
    const sink = new StreamSink();
    const first = await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink) });
    expect(first).toEqual({ status: 'more', sent: total - 1 });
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
    expect(sink.archived).toEqual(outbox.rows.map(row => JSON.parse(row.eventJson)));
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

    outbox.rows.push({ txid: 5_000n, id: 701n, eventJson: JSON.stringify(event()) });
    await relayShard({ outbox, shard: SHARD, stream: STREAM, send: sender(sink, sent) });
    expect(sent.map(batch => [batch.fromSeq, batch.toSeq])).toEqual([
      [1, 500],
      [1, 500],
      [501, 701],
    ]);
    expect(sent[1]).toEqual(sent[0]);
    expect(sink.duplicates).toBe(500);
    expect(sink.archived).toEqual(outbox.rows.map(row => JSON.parse(row.eventJson)));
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
    expect(sink.archived).toEqual(outbox.rows.map(row => JSON.parse(row.eventJson)));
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

  it('passes prevalidated event JSON text through without parsing or re-serializing it', async () => {
    const rawEventJson = JSON.stringify(event()).replace(/^\{/, '{ ');
    const outbox = new MemoryOutbox(1);
    outbox.rows[0] = { ...outbox.rows[0], eventJson: rawEventJson };
    const parsed = RelayReadRowSchema.parse({
      id: 1n,
      txid: 2n,
      event: rawEventJson,
      watermark_seq: 3n,
      waiting_behind_horizon: false,
    });
    expect(parsed.event).toBe(rawEventJson);
    expect(() =>
      RelayReadRowSchema.parse({
        id: 1n,
        txid: 2n,
        event: event(),
        watermark_seq: 3n,
        waiting_behind_horizon: false,
      })
    ).toThrow();
    expect(RELAY_READ).toContain('event.event::text AS event');

    const send = vi.fn(async () => undefined);
    const parse = vi.spyOn(JSON, 'parse');
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      await relayShard({ outbox, shard: SHARD, stream: STREAM, send });
      expect(parse).not.toHaveBeenCalled();
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      stringify.mockRestore();
    }
    expect(send).toHaveBeenCalledWith({
      stream: STREAM,
      fromSeq: 1,
      toSeq: 1,
      rawEventJsons: [rawEventJson],
    });
  });

  it('stops when another runner moved the watermark', async () => {
    const outbox = new MemoryOutbox(5);
    const sink = new StreamSink();
    const racing = async (batch: AuditBatchJson) => {
      await sender(sink)(batch);
      outbox.watermark = { txid: 1_004n, id: 5n, seq: 5n };
    };
    await expect(
      relayShard({ outbox, shard: SHARD, stream: STREAM, send: racing })
    ).rejects.toThrow(WatermarkMovedError);
    expect(outbox.watermark.seq).toBe(5n);
  });
});
