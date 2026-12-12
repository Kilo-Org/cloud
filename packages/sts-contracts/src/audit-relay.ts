import {
  AUDIT_BATCH_MAX_EVENTS,
  AuditBatchTooLargeError,
  AuditEventSchema,
  encodeAuditBatch,
  type AuditBatch,
  type AuditEvent,
} from './audit';

export type AuditRow<Row = AuditEvent> = { seq: number; event: Row };

export type AuditRelayStore<Row = AuditEvent> = {
  /** Committed rows with a sequence above `afterSeq`, oldest first. */
  nextRows(afterSeq: number, limit: number): readonly AuditRow<Row>[];
  watermark(): number;
  advanceWatermark(toSeq: number): void;
};

/** One row handed to `encodeBatch`: its sequence and the store's row payload. */
export type AuditRelayRow<Row> =
  | { seq: number; row: Row }
  | { seq: number; event: Row }
  | { seq: number; payload: Row };

/** Reads committed rows above `afterSeq`, oldest first, up to `limit` rows. */
export type AuditRelayReadBatch<Row> = (
  afterSeq: number,
  limit: number
) => readonly AuditRelayRow<Row>[];

/** Encodes one contiguous batch of row payloads for `stream`. */
export type AuditBatchEncode<Row> = (input: {
  stream: string;
  fromSeq: number;
  toSeq: number;
  rows: readonly Row[];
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
const ALWAYS_FITS_BYTES = 50_000;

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
  if (json.length * 3 < ALWAYS_FITS_BYTES) return json;
  if (utf8Encoder.encode(json).byteLength < ALWAYS_FITS_BYTES) return json;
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

function rowPayload<Row>(row: AuditRelayRow<Row>): Row {
  if ('row' in row) return row.row;
  if ('event' in row) return row.event;
  return row.payload;
}

/**
 * Sends every committed row above the watermark, oldest first, in contiguous batches of at most
 * `AUDIT_BATCH_MAX_EVENTS`, splitting a batch the encoder refuses. The watermark advances after
 * each batch the queue accepted, so a failure leaves only unsent rows for the next alarm. Returns
 * the number of events sent.
 *
 * The legacy form passes a `store` and a `send` that takes the decoded `AuditBatch`. The generic
 * form passes `readBatch` (which returns the store's row payloads, e.g. raw event JSON text),
 * `watermark`/`advanceWatermark`, and either an `encodeBatch` plus a byte-wise `send`/`sendBytes`,
 * or a batch-wise `send`. Without `encodeBatch`, rows are encoded as audit events exactly as the
 * legacy form encoded them, so existing callers stay source-compatible.
 */
export function relayAudit<Row = AuditEvent>(input: {
  store: AuditRelayStore<Row>;
  stream: string;
  send: (batch: AuditBatch) => Promise<void>;
  encodeBatch?: AuditBatchEncode<Row>;
  sendBytes?: (bytes: Uint8Array) => Promise<void>;
  watermark?: () => number;
  advanceWatermark?: (toSeq: number) => void;
  readBatch?: AuditRelayReadBatch<Row>;
}): Promise<number>;
export function relayAudit<Row = AuditEvent>(input: {
  stream: string;
  watermark: () => number;
  readBatch: AuditRelayReadBatch<Row>;
  advanceWatermark: (toSeq: number) => void;
  encodeBatch?: AuditBatchEncode<Row>;
  send: (bytes: Uint8Array) => Promise<void>;
  sendBytes?: (bytes: Uint8Array) => Promise<void>;
  store?: AuditRelayStore<Row>;
}): Promise<number>;
export async function relayAudit<Row = AuditEvent>(input: {
  store?: AuditRelayStore<Row>;
  stream: string;
  send?: ((batch: AuditBatch) => Promise<void>) | ((bytes: Uint8Array) => Promise<void>);
  encodeBatch?: AuditBatchEncode<Row>;
  sendBytes?: (bytes: Uint8Array) => Promise<void>;
  watermark?: () => number;
  advanceWatermark?: (toSeq: number) => void;
  readBatch?: AuditRelayReadBatch<Row>;
  nextRows?: AuditRelayReadBatch<Row>;
}): Promise<number> {
  const { stream, store } = input;
  const advance: (toSeq: number) => void =
    input.advanceWatermark !== undefined
      ? input.advanceWatermark
      : store !== undefined
        ? toSeq => store.advanceWatermark(toSeq)
        : (() => {
            throw new Error('relayAudit requires advanceWatermark or a store');
          })();
  const readBatch: AuditRelayReadBatch<Row> =
    input.readBatch ??
    input.nextRows ??
    (store !== undefined
      ? (afterSeq, limit) => store.nextRows(afterSeq, limit)
      : (() => {
          throw new Error('relayAudit requires readBatch or a store');
        })());
  const sendBytes = input.sendBytes;
  const send = input.send as ((value: unknown) => Promise<void>) | undefined;
  const byteWise = input.encodeBatch !== undefined || sendBytes !== undefined;
  const deliverBytes: ((bytes: Uint8Array) => Promise<void>) | undefined = sendBytes ?? send;
  if (byteWise && deliverBytes === undefined) {
    throw new Error('relayAudit requires send or sendBytes');
  }
  if (!byteWise && send === undefined) {
    throw new Error('relayAudit requires send or sendBytes');
  }
  // With an explicit byte encoder (or byte sender) the delivery is the encoded bytes; otherwise
  // the legacy decoded batch goes to `send`, exactly as existing callers expect.
  const encodeBatch: AuditBatchEncode<Row> =
    input.encodeBatch ??
    (async ({ stream: batchStream, fromSeq, toSeq, rows }) =>
      encodeAuditBatch({
        schemaVersion: 1,
        stream: batchStream,
        fromSeq,
        toSeq,
        events: [...(rows as readonly AuditEvent[])],
      }));

  async function sendRows(rows: readonly AuditRelayRow<Row>[]): Promise<void> {
    const toSeq = rows[rows.length - 1].seq;
    try {
      if (byteWise && deliverBytes !== undefined) {
        const bytes = await encodeBatch({
          stream,
          fromSeq: rows[0].seq,
          toSeq,
          rows: rows.map(rowPayload),
        });
        await deliverBytes(bytes);
      } else if (send !== undefined) {
        await send({
          schemaVersion: 1,
          stream,
          fromSeq: rows[0].seq,
          toSeq,
          events: rows.map(rowPayload) as AuditEvent[],
        } satisfies AuditBatch);
      }
      advance(toSeq);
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
  let cursor = input.watermark?.() ?? input.store?.watermark() ?? 0;
  for (let run = 0; run < MAX_BATCHES_PER_RUN; run += 1) {
    const rows = readBatch(cursor, AUDIT_BATCH_MAX_EVENTS);
    if (rows.length === 0) break;
    await sendRows(rows);
    sent += rows.length;
    cursor = rows[rows.length - 1].seq;
    if (rows.length < AUDIT_BATCH_MAX_EVENTS) break;
  }
  return sent;
}
