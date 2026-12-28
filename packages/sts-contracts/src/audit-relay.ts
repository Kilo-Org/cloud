import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  AUDIT_BATCH_MAX_DECOMPRESSED_BYTES,
  AUDIT_BATCH_MAX_EVENTS,
  AuditBatchTooLargeError,
  AuditEventSchema,
  AuditStreamSchema,
  encodePrevalidatedAuditBatchJson,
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

/**
 * Bytes of a single-event probe envelope other than the stream name and event JSON. The sequence
 * bounds use `Number.MAX_SAFE_INTEGER`, the largest digits any probe can emit.
 */
const PROBE_ENVELOPE_FIXED_BYTES = 95;

const PROBE_FROM_SEQ = Number.MAX_SAFE_INTEGER;

/**
 * The UTF-8 byte length of `text`, matching `TextEncoder.encode(text).byteLength` without
 * allocating the encoded buffer. Unpaired surrogates count as the three-byte replacement
 * character, as they do in `TextEncoder`.
 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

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
  const eventUtf8Bytes = utf8ByteLength(json);
  if (eventUtf8Bytes < AUDIT_ALWAYS_FITS_BYTES) return json;
  const validStream = AuditStreamSchema.parse(stream);
  const envelopeBytes = PROBE_ENVELOPE_FIXED_BYTES + validStream.length + eventUtf8Bytes;
  if (envelopeBytes > AUDIT_BATCH_MAX_DECOMPRESSED_BYTES) throw new AuditEventTooLargeError();
  if (envelopeBytes <= AUDIT_BATCH_MAX_COMPRESSED_BYTES - 1_000) return json;
  try {
    await encodePrevalidatedAuditBatchJson({
      stream: validStream,
      fromSeq: PROBE_FROM_SEQ,
      toSeq: PROBE_FROM_SEQ,
      rawEventJsons: [json],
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

/** Wire names of the relay's terminal and custody signal log events. */
export const AUDIT_RELAY_SIGNAL_EVENTS = {
  deadLetterAxiomOwed: 'audit_relay.dead_letter_axiom_owed',
  sequenceHole: 'audit_relay.sequence_hole',
  holeCheckFailed: 'audit_relay.hole_check_failed',
  batchDeliveryLost: 'audit_relay.batch_delivery_lost',
  deadLetterArchived: 'audit_relay.dead_letter_archived',
  deadLetterBackupHeld: 'audit_relay.dead_letter_backup_held',
  custodyRegisterFailed: 'audit_relay.custody_register_failed',
} as const;

/** Wire names of the relay's batch settlement log events. */
export const AUDIT_RELAY_BATCH_EVENTS = {
  archived: 'audit_relay.batch_archived',
  duplicate: 'audit_relay.batch_duplicate',
} as const;

/** Signal events queried across the full audit evidence window, in wire order. */
export const AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS = [
  AUDIT_RELAY_SIGNAL_EVENTS.deadLetterAxiomOwed,
  AUDIT_RELAY_SIGNAL_EVENTS.sequenceHole,
  AUDIT_RELAY_SIGNAL_EVENTS.holeCheckFailed,
  AUDIT_RELAY_SIGNAL_EVENTS.batchDeliveryLost,
  AUDIT_RELAY_SIGNAL_EVENTS.deadLetterArchived,
  AUDIT_RELAY_SIGNAL_EVENTS.deadLetterBackupHeld,
] as const;

/** Every signal event the delete gate inspects, terminal events first. */
export const AUDIT_RELAY_ALL_SIGNAL_EVENTS = [
  ...AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS,
  AUDIT_RELAY_SIGNAL_EVENTS.custodyRegisterFailed,
] as const;

/** Wire event name of the relay's hourly hole-sweep log line. */
export const AUDIT_RELAY_HOLE_SWEEP_EVENT = 'audit_relay.hole_sweep';

/** Wire keys of the relay's hourly hole-sweep log line. */
export const AUDIT_RELAY_HOLE_SWEEP_FIELDS = {
  failures: 'failures',
  hotCopyParked: 'hot_copy_parked',
  deadLetterAxiomOwed: 'dead_letter_axiom_owed',
  directAxiomPending: 'direct_axiom_pending',
  incompleteScans: 'incomplete_scans',
  sequenceHoles: 'sequence_holes',
  stsBundleStreams: 'sts_bundle_streams',
} as const;

/** Hole-sweep fields the delete gate requires to be zero, in wire order. */
export const AUDIT_RELAY_HOLE_SWEEP_ZERO_FIELDS = [
  AUDIT_RELAY_HOLE_SWEEP_FIELDS.failures,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS.hotCopyParked,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS.deadLetterAxiomOwed,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS.directAxiomPending,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS.incompleteScans,
  AUDIT_RELAY_HOLE_SWEEP_FIELDS.sequenceHoles,
] as const;
