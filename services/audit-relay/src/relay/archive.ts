import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  AUDIT_BATCH_MAX_DECOMPRESSED_BYTES,
  AuditBatchSchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { canonicalJson } from './canonical';
import { chainHash } from './chain';
import { errorName } from './error-name';

/** The slice of the R2 bucket binding the archive, checkpoint and verify code needs. */
export type ArchiveBucket = Pick<R2Bucket, 'put' | 'get' | 'head' | 'list'>;

export const ARCHIVE_PREFIX = 'streams/';
export const CHECKPOINT_PREFIX = 'checkpoints/';
export const DEAD_LETTER_PREFIX = 'dead-letter/';

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const ArchivedBatchSchema = z.strictObject({
  batch: AuditBatchSchema,
  prevHash: HashSchema,
  hash: HashSchema,
});
export type ArchivedBatch = z.infer<typeof ArchivedBatchSchema>;

/**
 * What an archive key holds. `corrupt` is an object that exists but does not decode to an
 * `ArchivedBatch`; an R2 I/O failure is thrown instead, because a retry can fix it. `bytes` is the
 * decompressed JSON size, which the verifier budgets a slice by.
 */
export type ArchivedRead =
  | { kind: 'ok'; object: ArchivedBatch; bytes: number }
  | { kind: 'missing' }
  | { kind: 'corrupt'; detail: string };

/** The key already holds a different chain hash: a second writer, or a rewritten object. */
export class ArchiveConflictError extends Error {
  constructor(
    readonly key: string,
    readonly storedHash: string,
    readonly expectedHash: string
  ) {
    super(`archive object ${key} holds hash ${storedHash}, expected ${expectedHash}`);
    this.name = 'ArchiveConflictError';
  }
}

export function archiveStreamPrefix(stream: string): string {
  return `${ARCHIVE_PREFIX}${stream}/`;
}

/** Zero-padded so R2's lexicographic listing is sequence order. */
export function archiveObjectKey(stream: string, toSeq: number): string {
  return `${archiveStreamPrefix(stream)}${String(toSeq).padStart(12, '0')}.json.gz`;
}

export function archiveSequenceOf(key: string): number | null {
  const match = /\/(\d{12})\.json\.gz$/.exec(key);
  return match ? Number(match[1]) : null;
}

/** `dead-letter/<stream or unknown>/<enqueue time>-<message id>.gz`. */
export function deadLetterKey(stream: string | null, enqueuedAt: Date, messageId: string): string {
  return `${DEAD_LETTER_PREFIX}${stream ?? 'unknown'}/${enqueuedAt.toISOString()}-${messageId}.gz`;
}

async function pipeThrough(
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream
): Promise<Uint8Array<ArrayBuffer>> {
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Uint8Array(await new Response(source.pipeThrough(transform)).arrayBuffer());
}

export function gzipJson(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return pipeThrough(bytes, new CompressionStream('gzip'));
}

/**
 * Writes an object only if the key is free, so immutability does not rest on the lock rule alone.
 * The put carries `If-None-Match: *` (R2 accepts RFC 7232 conditional headers in `onlyIf` and
 * returns null when the precondition fails, without storing:
 * https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#conditional-operations).
 * A bucket-lock rule can also reject the write to an existing key. Either way the key is taken,
 * and the caller confirms what it holds by reading it back.
 */
export async function putImmutable(
  bucket: ArchiveBucket,
  key: string,
  body: Uint8Array,
  contentType: string
): Promise<'written' | 'existing'> {
  let stored: R2Object | null;
  try {
    stored = await bucket.put(key, body, {
      onlyIf: new Headers({ 'if-none-match': '*' }),
      httpMetadata: { contentType },
    });
  } catch (error) {
    const existing = await bucket.head(key);
    if (!existing) throw error;
    return 'existing';
  }
  return stored === null ? 'existing' : 'written';
}

/**
 * Where an exact create-only write stopped: `put` (the write itself failed and the read-back
 * found no object) or `readback` (the read-back failed, or an object the precondition reported
 * could not be read whole). `error` is an error class name, never message text.
 */
export type ExactWriteStage = 'put' | 'readback';

/**
 * What an exact create-only write proved: `written` (R2 stored these bytes, checksum-verified),
 * `existing` (the key already holds exactly these bytes), `conflict` (the key holds other bytes:
 * `size` from the object's size alone, `content` after a full bounded compare) or `failed`.
 */
export type ExactWrite =
  | { kind: 'written' }
  | { kind: 'existing' }
  | { kind: 'conflict'; detail: 'size' | 'content' }
  | { kind: 'failed'; stage: ExactWriteStage; error: string };

/**
 * What an exact read-back proved about a key: it holds exactly the expected bytes (`existing`),
 * holds other bytes (`conflict`), holds nothing (`missing`), or could not be read (`failed`).
 */
export type ExactReadBack =
  | { kind: 'existing' }
  | { kind: 'missing' }
  | { kind: 'conflict'; detail: 'size' | 'content' }
  | { kind: 'failed'; stage: 'readback'; error: string };

/**
 * Reads a key back and compares it with `body` byte for byte. The read is bounded by the expected
 * size: an object of another size is a conflict without reading its body. Nothing here throws.
 */
export async function readBackExact(
  bucket: ArchiveBucket,
  key: string,
  body: Uint8Array
): Promise<ExactReadBack> {
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(key);
  } catch (error) {
    return { kind: 'failed', stage: 'readback', error: errorName(error) };
  }
  if (!object) return { kind: 'missing' };
  if (object.size !== body.byteLength) {
    try {
      await object.body.cancel();
    } catch {
      // The size already decided; an unread body that cannot be cancelled changes nothing.
    }
    return { kind: 'conflict', detail: 'size' };
  }
  let stored: Uint8Array | null;
  try {
    stored = await readAtMost(object.body, body.byteLength);
  } catch (error) {
    return { kind: 'failed', stage: 'readback', error: errorName(error) };
  }
  // More bytes than the reported size is a conflict; fewer is a short read, retried.
  if (stored === null) return { kind: 'conflict', detail: 'size' };
  if (stored.byteLength !== body.byteLength) {
    return { kind: 'failed', stage: 'readback', error: 'short_read' };
  }
  for (let index = 0; index < body.byteLength; index += 1) {
    if (stored[index] !== body[index]) return { kind: 'conflict', detail: 'content' };
  }
  return { kind: 'existing' };
}

/**
 * The dead-letter backup's write: create-only like `putImmutable`, with the SHA-256 R2 checks on
 * upload, and an existing key is released only after `readBackExact` proves its bytes.
 */
export async function putImmutableExact(
  bucket: ArchiveBucket,
  key: string,
  body: Uint8Array,
  sha256: string,
  contentType: string
): Promise<ExactWrite> {
  let putError: unknown = null;
  try {
    const stored = await bucket.put(key, body, {
      onlyIf: new Headers({ 'if-none-match': '*' }),
      httpMetadata: { contentType },
      sha256,
    });
    if (stored !== null) return { kind: 'written' };
  } catch (error) {
    // A lost response, a lock-rule refusal or a checksum mismatch: the read-back decides.
    putError = error;
  }
  const proof = await readBackExact(bucket, key, body);
  if (proof.kind !== 'missing') return proof;
  // A precondition that reported the key taken, then no object, is a read anomaly, not a free key.
  return putError === null
    ? { kind: 'failed', stage: 'readback', error: 'missing' }
    : { kind: 'failed', stage: 'put', error: errorName(putError) };
}

/**
 * Custody's read bounds: one archive object wraps one batch, so its compressed body is the batch
 * envelope plus a small JSON/gzip wrapper, and its inflated body is the batch JSON plus that
 * wrapper. Both are checked before and while reading, so a corrupt object cannot inflate without
 * a bound. The ordinary reader below keeps its existing behaviour.
 */
export const ARCHIVE_READ_MAX_COMPRESSED_BYTES = AUDIT_BATCH_MAX_COMPRESSED_BYTES + 1024;
export const ARCHIVE_READ_MAX_INFLATED_BYTES = AUDIT_BATCH_MAX_DECOMPRESSED_BYTES + 4096;

/**
 * Reads a byte stream to the end, or returns null once it passes `limit` bytes. The parameter is
 * `ReadableStream<unknown>` because platform bodies are typed as that at the boundary; a chunk that
 * is not a `Uint8Array` is a contract violation and throws instead of being coerced.
 */
async function readAtMost(
  stream: ReadableStream<unknown>,
  limit: number
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) {
      await reader.cancel();
      throw new TypeError('archive body yielded a non-byte chunk');
    }
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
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
 * A size-bounded archive read for the custody path only: the compressed body and the inflated
 * bytes are both capped, so an oversized or expansion-heavy object is reported as `corrupt`
 * instead of being downloaded whole or inflated without a bound.
 */
export async function readArchivedObjectBounded(
  bucket: ArchiveBucket,
  key: string
): Promise<ArchivedRead> {
  const object = await bucket.get(key);
  if (!object) return { kind: 'missing' };
  if (object.size > ARCHIVE_READ_MAX_COMPRESSED_BYTES) {
    return { kind: 'corrupt', detail: 'compressed_size' };
  }
  const compressed = await readAtMost(object.body, ARCHIVE_READ_MAX_COMPRESSED_BYTES);
  if (compressed === null) return { kind: 'corrupt', detail: 'compressed_size' };
  // Decompression and parsing are about the bytes, not about R2: an undecodable body is
  // `corrupt`, like readArchivedObject, while a get/stream failure above stays thrown (retryable).
  try {
    const source = new ReadableStream<BufferSource>({
      start(controller) {
        controller.enqueue(compressed);
        controller.close();
      },
    });
    const inflated = await readAtMost(
      source.pipeThrough(new DecompressionStream('gzip')),
      ARCHIVE_READ_MAX_INFLATED_BYTES
    );
    if (inflated === null) return { kind: 'corrupt', detail: 'inflated_size' };
    const parsed = ArchivedBatchSchema.safeParse(
      JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(inflated)
      ) as unknown
    );
    if (!parsed.success) return { kind: 'corrupt', detail: 'schema' };
    return { kind: 'ok', object: parsed.data, bytes: inflated.byteLength };
  } catch (error) {
    return { kind: 'corrupt', detail: errorName(error) };
  }
}

/**
 * Writes an object only if the key is free. `strictExisting` adds the checks a custody append
 * needs before it may adopt an existing object: the stored stream, range, predecessor and
 * contents must equal the object being written, the stored chain hash must recompute from them,
 * and the readback is size-bounded. The ordinary path keeps the single stored-hash comparison and
 * its unbounded read, so a successful put still costs no extra read.
 */
export async function writeArchivedBatch(
  bucket: ArchiveBucket,
  object: ArchivedBatch,
  strictExisting = false
): Promise<'written' | 'existing'> {
  const key = archiveObjectKey(object.batch.stream, object.batch.toSeq);
  const outcome = await putImmutable(bucket, key, await gzipJson(object), 'application/gzip');
  if (outcome === 'written') return outcome;

  const stored = strictExisting
    ? await readArchivedObjectBounded(bucket, key)
    : await readArchivedObject(bucket, key);
  if (stored.kind === 'missing') {
    throw new Error(`archive object ${key} disappeared between write and read`);
  }
  if (stored.kind !== 'ok') throw new ArchiveConflictError(key, 'unreadable', object.hash);
  const found = stored.object;
  if (found.hash !== object.hash) throw new ArchiveConflictError(key, found.hash, object.hash);
  if (strictExisting) {
    const sameShape =
      found.batch.stream === object.batch.stream &&
      found.batch.fromSeq === object.batch.fromSeq &&
      found.batch.toSeq === object.batch.toSeq &&
      found.prevHash === object.prevHash &&
      canonicalJson(found.batch) === canonicalJson(object.batch) &&
      (await chainHash(found.prevHash, found.batch)) === found.hash;
    if (!sameShape) throw new ArchiveConflictError(key, found.hash, object.hash);
  }
  return 'existing';
}

export async function readArchivedObject(
  bucket: ArchiveBucket,
  key: string
): Promise<ArchivedRead> {
  const object = await bucket.get(key);
  if (!object) return { kind: 'missing' };
  const compressed = new Uint8Array(await object.arrayBuffer());
  try {
    const json = await pipeThrough(compressed, new DecompressionStream('gzip'));
    const parsed = ArchivedBatchSchema.safeParse(
      JSON.parse(new TextDecoder().decode(json)) as unknown
    );
    if (!parsed.success) return { kind: 'corrupt', detail: 'schema' };
    return { kind: 'ok', object: parsed.data, bytes: json.byteLength };
  } catch (error) {
    return { kind: 'corrupt', detail: errorName(error) };
  }
}
