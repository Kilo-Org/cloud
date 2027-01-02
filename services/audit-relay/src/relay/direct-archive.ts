import { AckConflictError, noteAxiomAcked } from '../dos/RegistryDO';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { Env } from '../env';
import { AUDIT_RELAY_SECRET_NAMES, secretsFor } from '../secrets';
import {
  archiveStreamPrefix,
  encodeCanonicalGzip,
  putImmutable,
  type ArchiveBucket,
} from './archive';
import { ingestAuditEvents, type AxiomIngestResult } from './axiom';
import { canonicalJson } from './canonical';
import { errorName } from './error-name';

/**
 * The direct archive: one immutable R2 object per batch, keyed by stream, sequence range and the
 * SHA-256 of the batch's canonical JSON. Queue delivery never consults a stream object; a live
 * redelivery from either queue uses the same key.
 */
const BATCHES = 'batches/';
const KEY_PATTERN = /^(\d{16})-(\d{16})-([0-9a-f]{64})\.gz$/;
/** 16 digits, but any parsed sequence must still be a safe integer. */
const KEY_DIGITS = 16;
const MAX_SAFE_SEQ = Number.MAX_SAFE_INTEGER;

export type DirectBatchDescription = {
  key: string;
  fromSeq: number;
  toSeq: number;
  digest: string;
};

/** Axiom did not prove the whole batch ingested; the queue retries the whole delivery. */
export class AxiomDeliveryError extends Error {
  constructor(
    readonly kind: 'secrets' | Exclude<AxiomIngestResult['kind'], 'ok'>,
    readonly detail: string
  ) {
    super(`Axiom delivery failed (${kind}): ${detail}`);
    this.name = 'AxiomDeliveryError';
  }
}

export function directBatchPrefix(stream: string): string {
  return `${archiveStreamPrefix(stream)}${BATCHES}`;
}

function padded(seq: number): string {
  return String(seq).padStart(KEY_DIGITS, '0');
}

/** A batch's safe range, so an unsafe sequence never becomes part of a key. */
function rangeOf(batch: Pick<AuditBatch, 'fromSeq' | 'toSeq'>): {
  fromSeq: number;
  toSeq: number;
} {
  const { fromSeq, toSeq } = batch;
  const safe = (value: number): boolean =>
    Number.isSafeInteger(value) && value > 0 && value <= MAX_SAFE_SEQ;
  if (!safe(fromSeq) || !safe(toSeq) || fromSeq > toSeq) {
    throw new TypeError(`direct archive batch has an unsafe range ${fromSeq}..${toSeq}`);
  }
  return { fromSeq, toSeq };
}

/**
 * The canonical key of one batch: `batches/<from 16>-<to 16>-<sha256 canonical JSON>.gz`. The
 * digest covers content only, so two encodings of the same batch name the same object.
 */
export async function directBatchKey(stream: string, batch: AuditBatch): Promise<string> {
  return (await keyForCanonicalBatch(stream, batch, canonicalJson(batch))).key;
}

function keyForDigest(
  stream: string,
  fromSeq: number,
  toSeq: number,
  digest: string
): { key: string; digest: string } {
  const key = `${directBatchPrefix(stream)}${padded(fromSeq)}-${padded(toSeq)}-${digest}.gz`;
  return { key, digest };
}

async function keyForCanonicalBatch(
  stream: string,
  batch: AuditBatch,
  canonical: string
): Promise<{ key: string; digest: string }> {
  const { fromSeq, toSeq } = rangeOf(batch);
  return keyForDigest(stream, fromSeq, toSeq, await sha256Hex(canonical));
}

/**
 * Parses a direct key back into its range and digest, or null when it is not one this stream's
 * index produced. Only the exact `batches/<16>-<16>-<64 hex>.gz` shape is accepted; a safe range
 * must also be a safe integer.
 */
export function describeDirectBatchKey(stream: string, key: string): DirectBatchDescription | null {
  const prefix = directBatchPrefix(stream);
  if (!key.startsWith(prefix)) return null;
  const match = KEY_PATTERN.exec(key.slice(prefix.length));
  if (match === null) return null;
  const fromSeq = Number(match[1]);
  const toSeq = Number(match[2]);
  if (
    !Number.isSafeInteger(fromSeq) ||
    !Number.isSafeInteger(toSeq) ||
    fromSeq <= 0 ||
    toSeq < fromSeq ||
    fromSeq > MAX_SAFE_SEQ ||
    toSeq > MAX_SAFE_SEQ
  ) {
    return null;
  }
  return { key, fromSeq, toSeq, digest: match[3] };
}

/**
 * Writes one batch create-only. The object stores exactly the canonical JSON its key
 * authenticates, never the producer's wire bytes: a duplicate JSON key or a gzip header field the
 * parsed batch dropped cannot reach the locked archive past the stream checks.
 */
export async function writeDirectBatch(
  bucket: ArchiveBucket,
  batch: AuditBatch
): Promise<{ archive: 'written' | 'existing'; key: string; digest: string }> {
  const canonical = canonicalJson(batch);
  const { fromSeq, toSeq } = rangeOf(batch);
  const { digest, gzip } = await encodeCanonicalGzip(canonical);
  const { key } = keyForDigest(batch.stream, fromSeq, toSeq, digest);
  const archive = await putImmutable(bucket, key, gzip, 'application/gzip');
  return { archive, key, digest };
}

export type DeliverBatchSinksResult = {
  archive: 'written' | 'existing';
  r2Ms: number;
  axiomMs: number;
  key: string;
  digest: string;
};

/**
 * Runs only the two idempotent sinks for one valid batch. Callers that persist ack receipts in
 * bulk (the queue delivery path) settle those separately after every sink in the delivery has
 * succeeded; `deliverBatch` keeps the single-batch behavior for StreamDO and direct callers.
 */
export async function deliverBatchSinks(
  env: Env,
  batch: AuditBatch
): Promise<DeliverBatchSinksResult> {
  const started = Date.now();
  const [r2Outcome, axiomOutcome] = await Promise.allSettled([
    (async () => {
      const written = await writeDirectBatch(env.AUDIT_ARCHIVE, batch);
      return { ...written, ms: Date.now() - started };
    })(),
    (async () => {
      await deliverAxiom(env, batch);
      return Date.now() - started;
    })(),
  ]);
  if (r2Outcome.status === 'rejected') throw r2Outcome.reason;
  if (axiomOutcome.status === 'rejected') throw axiomOutcome.reason;
  const { archive, key, digest, ms: r2Ms } = r2Outcome.value;
  const axiomMs = axiomOutcome.value;
  return { archive, r2Ms, axiomMs, key, digest };
}

/**
 * The hot path for one valid batch: the create-only immutable R2 write and the same events to
 * Axiom with their original `id`s overlap concurrently. The legacy ingest endpoint documents no
 * idempotency header and no event-id dedup, so this is at-least-once delivery and deduplication
 * is a query-time responsibility on `id`, not physical exactly-once. Axiom is attempted on every
 * delivery, including when R2 already holds the object, because an earlier post may not have
 * completed. Any Axiom answer other than a receipt proving every event ingested throws, and the
 * queue retries with nothing acked. Both sinks settle before delivery settles, and an R2 failure
 * takes precedence over an Axiom failure so a final DLQ attempt preserves the dead letter.
 */
export async function deliverBatch(
  env: Env,
  batch: AuditBatch
): Promise<{ archive: 'written' | 'existing'; r2Ms: number; axiomMs: number }> {
  const { archive, r2Ms, axiomMs, key, digest } = await deliverBatchSinks(env, batch);
  try {
    await noteAxiomAcked(env, batch.stream, batch.fromSeq, batch.toSeq, {
      digest,
      key,
      ackedAt: Date.now(),
    });
  } catch (error) {
    if (
      error instanceof AckConflictError ||
      errorName(error) === 'AckConflictError' ||
      (error instanceof Error && error.message.startsWith('axiom ack conflict'))
    ) {
      // This range was already acked with different content. The queue quarantines this
      // delivery as an ack conflict; retrying can never reconcile two digests for one range.
      throw error instanceof AckConflictError
        ? error
        : new AckConflictError(batch.stream, batch.fromSeq, batch.toSeq);
    }
    // The batch is in R2 and Axiom, but its ack receipt is not durable: retry the whole
    // delivery (both sinks are idempotent) rather than settle with a lost receipt.
    throw new AxiomDeliveryError('unavailable', `ack note: ${errorName(error)}`);
  }
  return { archive, r2Ms, axiomMs };
}

export async function deliverAxiom(env: Env, batch: AuditBatch): Promise<void> {
  let token: string;
  try {
    token = await secretsFor(env).get(AUDIT_RELAY_SECRET_NAMES.axiomToken);
  } catch (error) {
    throw new AxiomDeliveryError('secrets', errorName(error));
  }
  const ingest = await ingestAuditEvents(
    { url: env.AXIOM_URL, dataset: env.AXIOM_DATASET, token },
    batch.events,
    fetch,
    batch.fromSeq
  );
  if (ingest.kind === 'ok') return;
  const detail =
    ingest.kind === 'refused' || ingest.kind === 'payload_rejected'
      ? `http_${ingest.status}`
      : ingest.detail;
  throw new AxiomDeliveryError(ingest.kind, detail);
}
