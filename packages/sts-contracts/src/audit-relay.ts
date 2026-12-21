import {
  AUDIT_BATCH_MAX_EVENTS,
  AuditBatchTooLargeError,
  AuditEventSchema,
  encodeAuditBatch,
  type AuditEvent,
} from './audit';

export type AuditRow<Row = AuditEvent> = { seq: number; event: Row };

export type AuditRelayStore<Row = AuditEvent> = {
  /** Committed rows with a sequence above `afterSeq`, oldest first. */
  nextRows(afterSeq: number, limit: number): readonly AuditRow<Row>[];
  watermark(): number;
  advanceWatermark(toSeq: number): void;
};

/** Encodes one contiguous batch of row payloads for `stream`. */
export type AuditBatchEncode<Row> = (input: {
  stream: string;
  fromSeq: number;
  toSeq: number;
  rows: Row[];
}) => Promise<Uint8Array>;

/** An event that cannot travel in a queue message even alone. Appends refuse it. */
export class AuditEventTooLargeError extends Error {
  constructor() {
    super('audit event does not fit one queue message on its own');
    this.name = 'AuditEventTooLargeError';
  }
}

/**
 * An event the batch schema refuses, such as one with a nested attribute. The relay's encode
 * would throw on it and stall the stream behind it, so appends refuse it first.
 */
export class AuditEventInvalidError extends Error {
  constructor() {
    super('audit event does not match the audit event schema');
    this.name = 'AuditEventInvalidError';
  }
}

/** Bounds one alarm's work; a larger backlog is picked up by the next alarm. */
const MAX_BATCHES_PER_RUN = 20;

/**
 * Below this many UTF-8 bytes of event JSON, a one-event batch is certain to fit: the batch
 * envelope adds well under 1 KB and gzip adds well under 1 KB to incompressible input, against a
 * 60,000-byte compressed and a 1 MiB uncompressed limit.
 */
export const AUDIT_ALWAYS_FITS_BYTES = 50_000;

const utf8Encoder = new TextEncoder();

/**
 * Throws `AuditEventInvalidError` when the batch schema would refuse `event`, and
 * `AuditEventTooLargeError` when it could not be relayed even as a batch of one. Called before
 * every append, so the relay never meets an event it would have to skip.
 */
export async function assertRelayable(stream: string, event: AuditEvent): Promise<void> {
  await assertRelayableSerialized(stream, event);
}

export async function assertRelayableSerialized(
  stream: string,
  event: AuditEvent,
  options?: { prevalidated?: boolean }
): Promise<string> {
  if (options?.prevalidated !== true && !AuditEventSchema.safeParse(event).success) {
    throw new AuditEventInvalidError();
  }
  const json = JSON.stringify(event);
  if (json.length * 3 < AUDIT_ALWAYS_FITS_BYTES) return json;
  if (utf8Encoder.encode(json).byteLength < AUDIT_ALWAYS_FITS_BYTES) return json;
  try {
    await encodeAuditBatch({
      schemaVersion: 1,
      stream,
      fromSeq: Number.MAX_SAFE_INTEGER,
      toSeq: Number.MAX_SAFE_INTEGER,
      events: [event],
    });
  } catch (error) {
    if (error instanceof AuditBatchTooLargeError) throw new AuditEventTooLargeError();
    throw error;
  }
  return json;
}

/**
 * Sends every committed row above the watermark, oldest first, in contiguous batches of at most
 * `AUDIT_BATCH_MAX_EVENTS`, splitting a batch the encoder refuses. The watermark advances after
 * each batch the queue accepted, so a failure leaves only unsent rows for the next alarm. Returns
 * the number of events sent.
 */
export async function relayAudit<Row = AuditEvent>(input: {
  store: AuditRelayStore<Row>;
  stream: string;
  encode: AuditBatchEncode<Row>;
  send: (bytes: Uint8Array) => Promise<void>;
}): Promise<number> {
  const { store, stream, encode, send } = input;

  async function sendRows(rows: readonly AuditRow<Row>[]): Promise<void> {
    const first = rows[0];
    const last = rows[rows.length - 1];
    if (first === undefined || last === undefined) return;
    const toSeq = last.seq;
    try {
      const bytes = await encode({
        stream,
        fromSeq: first.seq,
        toSeq,
        rows: rows.map(row => row.event),
      });
      await send(bytes);
      store.advanceWatermark(toSeq);
    } catch (error) {
      if (!(error instanceof AuditBatchTooLargeError)) throw error;
      // Appends refuse an event that does not fit alone, so a single row here is a broken
      // invariant: stop with the watermark where it is rather than leave a gap in the stream.
      if (rows.length === 1) throw new AuditEventTooLargeError();
      const middle = Math.ceil(rows.length / 2);
      await sendRows(rows.slice(0, middle));
      await sendRows(rows.slice(middle));
    }
  }

  let sent = 0;
  let cursor = store.watermark();
  for (let run = 0; run < MAX_BATCHES_PER_RUN; run += 1) {
    const rows = store.nextRows(cursor, AUDIT_BATCH_MAX_EVENTS);
    const last = rows[rows.length - 1];
    if (last === undefined) break;
    await sendRows(rows);
    sent += rows.length;
    cursor = last.seq;
    if (rows.length < AUDIT_BATCH_MAX_EVENTS) break;
  }
  return sent;
}
