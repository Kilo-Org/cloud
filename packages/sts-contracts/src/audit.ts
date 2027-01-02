import { z } from 'zod';
import { STS_ENVIRONMENTS, type StsEnvironment } from './bundle';

/**
 * Audit events use a CloudEvents 1.0 envelope with an OCSF payload (design section 8.2).
 * No event ever carries a token value, a secret value, a connection string, or a key.
 */

/** OCSF classes in use. */
export const OCSF_CLASS = {
  authentication: 3002,
  accountChange: 3001,
  apiActivity: 6003,
} as const;

/** OCSF API Activity activity ids. */
export const OCSF_API_ACTIVITY = {
  create: 1,
  read: 2,
  update: 3,
  delete: 4,
  other: 99,
} as const;

export const AUDIT_OUTCOMES = ['success', 'failure', 'denied'] as const;

const AttributeValueSchema = z.union([
  z.string().max(512),
  z.number(),
  z.boolean(),
  z.array(z.string().max(256)).max(256),
]);

export const AuditEventSchema = z.strictObject({
  specversion: z.literal('1.0'),
  /** Unique event id; sinks dedupe on it because queues deliver at least once. */
  id: z.uuid(),
  /** Producer and its deployment environment, for example `kilo:sts:production`. */
  source: z.string().regex(new RegExp(`^kilo:[a-z0-9-]+:(${STS_ENVIRONMENTS.join('|')})$`)),
  /** Reverse-DNS event type, for example `ai.kilo.sts.bundle.delivered`. */
  type: z.string().regex(/^ai\.kilo\.[a-z0-9_]+(\.[a-z0-9_]+)+$/),
  time: z.iso.datetime(),
  datacontenttype: z.literal('application/json'),
  data: z.strictObject({
    classUid: z.number().int().positive(),
    activityId: z.number().int().nonnegative(),
    outcome: z.enum(AUDIT_OUTCOMES),
    outcomeDetail: z.string().max(512).optional(),
    actor: z.strictObject({
      kind: z.enum(['workload', 'user', 'service', 'system']),
      id: z.string().min(1).max(256),
    }),
    /** Kilo extension fields: workload, versions, ETag, requesting service, and similar. */
    attributes: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/), AttributeValueSchema),
  }),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AUDIT_BATCH_MAX_EVENTS = 500;
export const AUDIT_BATCH_MAX_COMPRESSED_BYTES = 60_000;
/** A consumer stops inflating a message past this size, so a gzip bomb cannot exhaust its memory. */
export const AUDIT_BATCH_MAX_DECOMPRESSED_BYTES = 1024 * 1024;

/** The common prefix of every audit queue name. */
export const AUDIT_QUEUE_PREFIX = 'kilo-audit';

/** The suffix appended to an audit queue name to name its dead-letter queue. */
export const AUDIT_QUEUE_DLQ_SUFFIX = '-dlq';

/** The internal-read-proxy audit queue prefix. */
export const INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX = `${AUDIT_QUEUE_PREFIX}-internal-read-proxy`;

/**
 * The audit queue of each producer per environment. A queue message carries no producer identity,
 * so the audit relay takes the producer from the queue a batch arrives on; these names must match
 * the deployed Worker queue bindings.
 */
export const AUDIT_QUEUES = {
  sts: {
    production: AUDIT_QUEUE_PREFIX,
    development: `${AUDIT_QUEUE_PREFIX}-local`,
  },
  uts: {
    production: `${AUDIT_QUEUE_PREFIX}-uts`,
    development: `${AUDIT_QUEUE_PREFIX}-uts-local`,
  },
  'internal-read-proxy': {
    production: INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX,
    development: `${INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX}-local`,
  },
} as const;

/** The number of UTS audit shards; each shard is one `uts:<environment>:<shard>` stream. */
export const AUDIT_SHARD_COUNT = 8;

/** A UTS audit shard index, shared by the relay's objects and stream names. */
export const UtsAuditShardSchema = z
  .number()
  .int()
  .min(0)
  .max(AUDIT_SHARD_COUNT - 1);

const UTS_AUDIT_SHARD_NAMES: ReadonlySet<string> = new Set(
  Array.from({ length: AUDIT_SHARD_COUNT }, (_, shard) => String(shard))
);

/** Whether a stream's shard segment names one of the UTS audit shards exactly. */
export function isValidUtsAuditShardName(name: string): boolean {
  return UTS_AUDIT_SHARD_NAMES.has(name);
}

/** The `source` of one audit producer in an environment, for example `kilo:sts:production`. */
export function auditProducerSource(producer: 'sts' | 'uts', environment: string): string {
  return `kilo:${producer}:${environment}`;
}

/** The STS audit source for one environment. */
export function stsSource(environment: StsEnvironment): string {
  return auditProducerSource('sts', environment);
}

/** The UTS audit source for one environment. */
export function utsSource(environment: string): string {
  return auditProducerSource('uts', environment);
}

/** Every UTS audit event source accepted by `AuditEventSchema`. */
export const UTS_AUDIT_EVENT_SOURCES = [
  utsSource(STS_ENVIRONMENTS[0]),
  ...STS_ENVIRONMENTS.slice(1).map(utsSource),
] as const;
export const UtsAuditEventSourceSchema = z.enum(UTS_AUDIT_EVENT_SOURCES);

/** The `ai.kilo.<producer>.` prefix every STS/UTS event type carries. */
export function auditProducerEventTypePrefix(producer: 'sts' | 'uts'): string {
  return `ai.kilo.${producer}.`;
}

/** The `<producer>:<environment>:` prefix of an STS or UTS audit stream. */
export function auditProducerStreamPrefix(producer: 'sts' | 'uts', environment: string): string {
  return `${producer}:${environment}:`;
}

/** The exact stream name of a UTS audit shard. */
export function auditStreamName(environment: StsEnvironment, shard: number): string {
  return `${auditProducerStreamPrefix('uts', environment)}${shard}`;
}

export function auditDeadLetterQueue(queue: string): string {
  return `${queue}${AUDIT_QUEUE_DLQ_SUFFIX}`;
}

export function isAuditDeadLetterQueue(queue: string): boolean {
  return queue.endsWith(AUDIT_QUEUE_DLQ_SUFFIX);
}

export function stripAuditDeadLetterSuffix(queue: string): string {
  return isAuditDeadLetterQueue(queue) ? queue.slice(0, -AUDIT_QUEUE_DLQ_SUFFIX.length) : queue;
}

export function isAuditQueueName(queue: string): boolean {
  return queue === AUDIT_QUEUE_PREFIX || queue.startsWith(`${AUDIT_QUEUE_PREFIX}-`);
}

export function isInternalReadProxyAuditQueueName(queue: string): boolean {
  return (
    queue === INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX ||
    queue.startsWith(`${INTERNAL_READ_PROXY_AUDIT_QUEUE_PREFIX}-`)
  );
}

/** The stream name a batch carries; validated for prevalidated batches built from stored rows. */
export const AuditStreamSchema = z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,190}$/);

/**
 * One relay batch from one audit stream. A stream is one ordered producer log, for example one
 * Durable Object. Sequence numbers are contiguous per stream and start at 1.
 */
export const AuditBatchSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    stream: AuditStreamSchema,
    fromSeq: z.number().int().positive(),
    toSeq: z.number().int().positive(),
    events: z.array(AuditEventSchema).min(1).max(AUDIT_BATCH_MAX_EVENTS),
  })
  .refine(batch => batch.toSeq - batch.fromSeq + 1 === batch.events.length, {
    message: 'toSeq - fromSeq + 1 must equal the event count',
  });
export type AuditBatch = z.infer<typeof AuditBatchSchema>;

/** A legacy audit archive object: one strict batch envelope with its hash-chain link. */
const AuditHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const ArchivedBatchSchema = z.strictObject({
  batch: AuditBatchSchema,
  prevHash: AuditHashSchema,
  hash: AuditHashSchema,
});
export type ArchivedBatch = z.infer<typeof ArchivedBatchSchema>;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/** The producer splits a batch that throws this: it is above the compressed or the decompressed limit. */
export class AuditBatchTooLargeError extends Error {
  constructor(
    readonly compressedBytes: number,
    readonly decompressedBytes: number
  ) {
    super(
      `audit batch is ${decompressedBytes} bytes (limit ${AUDIT_BATCH_MAX_DECOMPRESSED_BYTES}) and compresses to ${compressedBytes} bytes (limit ${AUDIT_BATCH_MAX_COMPRESSED_BYTES})`
    );
    this.name = 'AuditBatchTooLargeError';
  }
}

/** A queue message that inflates past `AUDIT_BATCH_MAX_DECOMPRESSED_BYTES`. */
export class AuditBatchDecompressionLimitError extends Error {
  constructor() {
    super(`audit batch inflates past ${AUDIT_BATCH_MAX_DECOMPRESSED_BYTES} bytes`);
    this.name = 'AuditBatchDecompressionLimitError';
  }
}

/**
 * Copies a view into an `ArrayBuffer`-backed one. The Workers lib types keep a view's
 * buffer parameter, and `ReadableStream` here needs the non-shared form.
 */
function arrayBufferView(bytes: Uint8Array<ArrayBufferLike>): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function transformed(
  bytes: Uint8Array<ArrayBuffer>,
  transform: CompressionStream | DecompressionStream
): ReadableStream<Uint8Array> {
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return source.pipeThrough(transform);
}

/** Reads a stream to the end, or throws once it has produced more than `limit` bytes. */
async function readAtMost(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new AuditBatchDecompressionLimitError();
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/**
 * Gzips a validated batch for a queue message. Throws `AuditBatchTooLargeError` when the batch is
 * above either size limit; the producer then splits it. A batch this accepts always decodes.
 */
async function gzipJson(json: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  if (json.byteLength > AUDIT_BATCH_MAX_DECOMPRESSED_BYTES) {
    throw new AuditBatchTooLargeError(0, json.byteLength);
  }
  const compressed = new Uint8Array(
    await new Response(transformed(json, new CompressionStream('gzip'))).arrayBuffer()
  );
  if (compressed.byteLength > AUDIT_BATCH_MAX_COMPRESSED_BYTES) {
    throw new AuditBatchTooLargeError(compressed.byteLength, json.byteLength);
  }
  return compressed;
}

export async function encodeAuditBatch(batch: AuditBatch): Promise<Uint8Array> {
  const json = arrayBufferView(utf8Encoder.encode(JSON.stringify(AuditBatchSchema.parse(batch))));
  return gzipJson(json);
}

/**
 * Gzips a batch whose event rows are already validated JSON text (stored audit rows). The
 * envelope and bounds are validated here; the events are spliced in without parsing or
 * re-serializing them. Throws `AuditBatchTooLargeError` exactly as `encodeAuditBatch`.
 */
export async function encodePrevalidatedAuditBatchJson(input: {
  stream: string;
  fromSeq: number;
  toSeq: number;
  rawEventJsons: readonly string[];
}): Promise<Uint8Array> {
  const stream = AuditStreamSchema.parse(input.stream);
  const { fromSeq, toSeq, rawEventJsons } = input;
  if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq < 1 || toSeq < fromSeq) {
    throw new Error('audit batch sequence bounds are invalid');
  }
  if (
    rawEventJsons.length < 1 ||
    rawEventJsons.length > AUDIT_BATCH_MAX_EVENTS ||
    toSeq - fromSeq + 1 !== rawEventJsons.length
  ) {
    throw new Error('audit batch event count does not match its sequence bounds');
  }
  const json = arrayBufferView(
    utf8Encoder.encode(
      `{"schemaVersion":1,"stream":${JSON.stringify(stream)},"fromSeq":${fromSeq},"toSeq":${toSeq},"events":[${rawEventJsons.join(',')}]}`
    )
  );
  return gzipJson(json);
}

/** Inflates and parses bounded queue JSON without accepting it as an audit batch. */
export async function decodeAuditBatchJson(body: ArrayBuffer | Uint8Array): Promise<unknown> {
  const bytes = arrayBufferView(body instanceof Uint8Array ? body : new Uint8Array(body));
  if (bytes.byteLength > AUDIT_BATCH_MAX_COMPRESSED_BYTES) {
    throw new AuditBatchTooLargeError(bytes.byteLength, 0);
  }
  const json = await readAtMost(
    transformed(bytes, new DecompressionStream('gzip')),
    AUDIT_BATCH_MAX_DECOMPRESSED_BYTES
  );
  return JSON.parse(utf8Decoder.decode(json));
}

/** Decodes the bounded JSON and validates it as a queue audit batch. */
export async function decodeAuditBatch(body: ArrayBuffer | Uint8Array): Promise<AuditBatch> {
  return AuditBatchSchema.parse(await decodeAuditBatchJson(body));
}
