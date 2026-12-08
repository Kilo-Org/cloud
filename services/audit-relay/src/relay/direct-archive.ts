import { noteAxiomAcked } from '../dos/RegistryDO';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { Env } from '../env';
import { secretsFor } from '../secrets';
import {
  archiveStreamPrefix,
  gzipJson,
  gzipText,
  putImmutable,
  type ArchiveBucket,
} from './archive';
import { ingestAuditEvents, type AxiomIngestResult } from './axiom';
import { canonicalJson } from './canonical';
import { CREDENTIAL_ISSUANCE_STREAM } from './credential-issuance';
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
  return keyForCanonicalBatch(stream, batch, canonicalJson(batch));
}

async function keyForCanonicalBatch(
  stream: string,
  batch: AuditBatch,
  canonical: string
): Promise<string> {
  const { fromSeq, toSeq } = rangeOf(batch);
  const digest = await sha256Hex(canonical);
  return `${directBatchPrefix(stream)}${padded(fromSeq)}-${padded(toSeq)}-${digest}.gz`;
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
 * Writes one batch create-only. Preserve the producer's gzip bytes for existing audit streams.
 * A C4 archive object stores only the canonical JSON its key authenticates, not the wire bytes.
 */
export async function writeDirectBatch(
  bucket: ArchiveBucket,
  batch: AuditBatch,
  envelope?: Uint8Array
): Promise<'written' | 'existing'> {
  const canonical = canonicalJson(batch);
  const key = await keyForCanonicalBatch(batch.stream, batch, canonical);
  const body = batch.stream.startsWith(CREDENTIAL_ISSUANCE_STREAM)
    ? await gzipText(canonical)
    : (envelope ?? (await gzipJson(batch)));
  return putImmutable(bucket, key, body, 'application/gzip');
}

/**
 * The hot path for one valid batch: the create-only immutable R2 write, then the same events to
 * Axiom with their original `id`s. The legacy ingest endpoint documents no idempotency header and
 * no event-id dedup, so this is at-least-once delivery and deduplication is a query-time
 * responsibility on `id`, not physical exactly-once. Axiom is attempted on every delivery,
 * including when R2 already holds the object, because an earlier post may not have completed. Any
 * Axiom answer other than a receipt proving every event ingested throws, and the queue retries
 * with nothing acked.
 */
export async function deliverBatch(
  env: Env,
  batch: AuditBatch,
  envelope?: Uint8Array
): Promise<{ archive: 'written' | 'existing'; r2Ms: number; axiomMs: number }> {
  const started = Date.now();
  const archive = await writeDirectBatch(env.AUDIT_ARCHIVE, batch, envelope);
  const archivedAt = Date.now();
  await deliverAxiom(env, batch);
  try {
    await noteAxiomAcked(env, batch.stream, batch.fromSeq, batch.toSeq);
  } catch (error) {
    // The batch is in R2 and Axiom, but its ack receipt is not durable: retry the whole
    // delivery (both sinks are idempotent) rather than settle with a lost receipt.
    throw new AxiomDeliveryError('unavailable', `ack note: ${errorName(error)}`);
  }
  return { archive, r2Ms: archivedAt - started, axiomMs: Date.now() - archivedAt };
}

export async function deliverAxiom(env: Env, batch: AuditBatch): Promise<void> {
  let token: string;
  try {
    token = await secretsFor(env).get('AUDIT_RELAY_AXIOM_TOKEN');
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
