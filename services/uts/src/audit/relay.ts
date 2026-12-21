import { AUDIT_BATCH_MAX_EVENTS, AuditBatchTooLargeError } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';

/**
 * The UTS audit outbox relay (design 8.1). Each of the 8 shards (audit row id modulo 8) is one
 * audit stream, `uts:<environment>:<shard>`, whose sequence numbers count that shard's rows in
 * (`txid`, `id`) order. A run reads committed rows past the shard's watermark, sends them as
 * `AuditBatch` messages, and moves the watermark after each message the queue accepted.
 *
 * At least once, never a gap:
 * * The watermark moves only after the queue accepted the batch, and only from the sequence
 *   number it was read at. A send that threw, or a stop between the send and the watermark write,
 *   leaves the watermark where it was, so the next run sends the same rows again under the same
 *   sequence numbers; the audit relay service dedupes them against its archive.
 * * A repeated read past an unchanged watermark starts with the same rows in the same order
 *   (`RELAY_READ` in `outbox.ts`), so a resent range carries the same events at the same numbers.
 */

/** Rows per read and per batch; the contract's cap. */
export const RELAY_READ_LIMIT = AUDIT_BATCH_MAX_EVENTS;

/** Reads per run; a larger backlog continues in the next run, which starts at once. */
export const RELAY_MAX_READS_PER_RUN = 10;

export const AUDIT_SHARD_COUNT = 8;

export type ShardWatermark = { txid: bigint; id: bigint; seq: bigint };

/** One relay row; `event` is its prevalidated event JSON text. */
export type OutboxRow = { txid: bigint; id: bigint; event: string };

/**
 * `empty`: nothing eligible past the watermark. `waitingBehindHorizon` names whether a committed
 * row past the watermark waits behind the oldest open transaction, so the shard is not empty.
 */
export type OutboxRead =
  | { status: 'empty'; waitingBehindHorizon: boolean }
  | { status: 'rows'; watermarkSeq: bigint; rows: readonly OutboxRow[] };

export type AuditOutbox = {
  /** Up to `limit` committed rows past the shard's watermark, oldest first. */
  read(shard: number, limit: number): Promise<OutboxRead>;
  /**
   * Moves the shard's watermark to `to`, only while it still stands at `fromSeq`. `false`: it had
   * moved, so another runner owns the shard now.
   */
  advance(shard: number, fromSeq: bigint, to: ShardWatermark): Promise<boolean>;
  /**
   * Moves the shard's watermark like `advance` and, when it moved, reads up to `limit` committed
   * rows past the new watermark in the same round trip. `false`: the watermark had moved, so
   * another runner owns the shard now.
   */
  advanceAndRead?(
    shard: number,
    fromSeq: bigint,
    to: ShardWatermark,
    limit: number
  ): Promise<OutboxRead | false>;
};

/** One batch of prevalidated event JSON text to send as one queue message. */
export type RelayBatch = {
  stream: string;
  fromSeq: number;
  toSeq: number;
  rawEventJsons: readonly string[];
};

/** Sends one batch as one queue message; throws `AuditBatchTooLargeError` for a batch to split. */
export type SendBatch = (batch: RelayBatch) => Promise<void>;

/** The shard's watermark moved under this run: another runner relays the shard. */
export class WatermarkMovedError extends Error {
  override name = 'WatermarkMovedError';
  constructor(readonly shard: number) {
    super(`audit relay watermark of shard ${shard} moved under this run`);
  }
}

/**
 * A single row the encoder refuses. The database's 8 KB row limit makes this impossible; the run
 * stops with the watermark in place rather than skip the row.
 */
export class AuditRowTooLargeError extends Error {
  override name = 'AuditRowTooLargeError';
  constructor(readonly shard: number) {
    super(`an audit row of shard ${shard} does not fit one queue message`);
  }
}

/**
 * `idle`: nothing past the watermark at all. `waiting_horizon`: nothing is eligible, but a
 * committed row past the watermark waits behind the oldest open transaction, so the shard keeps
 * the base interval and never backs off. `drained`: sent everything the reads found. `more`: the
 * run stopped at its read budget with a full last read, so more rows may wait.
 */
export type RelayRunResult = {
  status: 'idle' | 'waiting_horizon' | 'drained' | 'more';
  sent: number;
};

export function auditStreamName(environment: UtsEnvironment, shard: number): string {
  return `uts:${environment}:${shard}`;
}

/** Sequence numbers in a batch are JSON numbers; a stream never nears 2^53 rows. */
function toSeqNumber(seq: bigint): number {
  if (seq > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('audit sequence past 2^53');
  return Number(seq);
}

type ShardRun = {
  outbox: AuditOutbox;
  shard: number;
  stream: string;
  send: SendBatch;
};

type SendResult = { nextSeq: bigint; nextRead: OutboxRead | undefined };

/**
 * Sends `rows`, numbered from `fromSeq`, as one batch, or as halves when the encoder refuses the
 * batch, moving the watermark after each accepted message. Returns the next free sequence number.
 * Only the final piece of a batch passes `prefetchLimit`, so a split batch advances intermediate
 * pieces without reading ahead and the final piece can move and read in one round trip.
 */
async function sendRows(
  run: ShardRun,
  rows: readonly OutboxRow[],
  fromSeq: bigint,
  prefetchLimit: number | undefined
): Promise<SendResult> {
  const count = BigInt(rows.length);
  const toSeq = fromSeq + count - 1n;
  try {
    await run.send({
      stream: run.stream,
      fromSeq: toSeqNumber(fromSeq),
      toSeq: toSeqNumber(toSeq),
      rawEventJsons: rows.map(row => row.event),
    });
  } catch (error) {
    if (!(error instanceof AuditBatchTooLargeError)) throw error;
    if (rows.length === 1) throw new AuditRowTooLargeError(run.shard);
    const middle = Math.ceil(rows.length / 2);
    const first = await sendRows(run, rows.slice(0, middle), fromSeq, undefined);
    return await sendRows(run, rows.slice(middle), first.nextSeq, prefetchLimit);
  }
  const last = rows[rows.length - 1];
  const target: ShardWatermark = { txid: last.txid, id: last.id, seq: toSeq };
  if (prefetchLimit !== undefined && run.outbox.advanceAndRead) {
    const advanced = await run.outbox.advanceAndRead(
      run.shard,
      fromSeq - 1n,
      target,
      prefetchLimit
    );
    if (advanced === false) throw new WatermarkMovedError(run.shard);
    return { nextSeq: toSeq + 1n, nextRead: advanced };
  }
  const moved = await run.outbox.advance(run.shard, fromSeq - 1n, target);
  if (!moved) throw new WatermarkMovedError(run.shard);
  return { nextSeq: toSeq + 1n, nextRead: undefined };
}

/** One relay run for one shard: up to `RELAY_MAX_READS_PER_RUN` reads of up to 500 rows each. */
export async function relayShard(run: ShardRun): Promise<RelayRunResult> {
  let sent = 0;
  let pending: OutboxRead | undefined;
  for (let reads = 0; reads < RELAY_MAX_READS_PER_RUN; reads += 1) {
    const read = pending ?? (await run.outbox.read(run.shard, RELAY_READ_LIMIT));
    pending = undefined;
    if (read.status === 'empty') {
      if (sent > 0) return { status: 'drained', sent };
      return { status: read.waitingBehindHorizon ? 'waiting_horizon' : 'idle', sent };
    }
    const full = read.rows.length === RELAY_READ_LIMIT;
    const prefetch = full && reads + 1 < RELAY_MAX_READS_PER_RUN ? RELAY_READ_LIMIT : undefined;
    const result = await sendRows(run, read.rows, read.watermarkSeq + 1n, prefetch);
    sent += read.rows.length;
    if (result.nextRead !== undefined) {
      pending = result.nextRead;
    } else if (!full) {
      return { status: 'drained', sent };
    }
  }
  return { status: 'more', sent };
}
