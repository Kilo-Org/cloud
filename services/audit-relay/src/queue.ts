import {
  AUDIT_BATCH_MAX_EVENTS,
  AuditBatchSchema,
  decodeAuditBatchJson,
  isAuditDeadLetterQueue,
  type AuditBatch,
} from '@kilocode/sts-contracts';
import type { Env } from './env';
import { sha256Hex as sha256BytesHex } from './relay/infisical-audit';
import { AckConflictError, noteAxiomAckedBatch, type AxiomAckBatchResult } from './dos/RegistryDO';
import { getStreamDOStub } from './dos/StreamDO';
import { UNKNOWN_STREAM_OBJECT } from './dos/stream/dead-letter-backup';
import { mintDoCapability } from './dos/capability-auth';
import {
  deadLetterKey,
  gzipText,
  putImmutable,
  putImmutableExact,
  readBackExact,
} from './relay/archive';
import { canonicalJson } from './relay/canonical';
import { AxiomDeliveryError, deliverBatchSinks } from './relay/direct-archive';
import { errorName } from './relay/error-name';
import {
  isCredentialIssuanceDelivery,
  isInternalReadProxyDelivery,
  streamRefusal,
} from './relay/stream-producer';

/**
 * Messages one delivery decodes and writes at a time. Matching the main queues' `max_batch_size`
 * lets a full primary delivery finish in one processing wave, while dead-letter deliveries
 * (`max_batch_size: 100`) stay bounded to this many concurrent decompressions.
 */
export const MESSAGE_CONCURRENCY = 10;
/**
 * A dead letter whose direct delivery failed is offered again this often. With the DLQ consumers'
 * `max_retries: 100` that is about 25 hours.
 */
const DEAD_LETTER_RETRY_SECONDS = 900;
const FINAL_DLQ_ATTEMPT = 101;
/**
 * A main-queue direct write that fails retries 60 s, 120 s, 240 s, 480 s, then every 15 minutes:
 * with `max_retries: 24` that spans about 5.25 hours before the DLQ takes over.
 */
const ARCHIVE_RETRY_BASE_SECONDS = 60;
const ARCHIVE_RETRY_CAP_SECONDS = 900;

export function archiveRetryDelaySeconds(attempts: number): number {
  return Math.min(
    ARCHIVE_RETRY_CAP_SECONDS,
    ARCHIVE_RETRY_BASE_SECONDS * 2 ** Math.min(Math.max(attempts, 1) - 1, 16)
  );
}

/**
 * Handles one delivery. Every valid batch is an independent create-only R2 write keyed by its
 * stream, range and canonical digest; there is no stream object, custody or ordering in this path,
 * so out-of-order, duplicate and DLQ messages settle on their own. At most `MESSAGE_CONCURRENCY`
 * messages are decoded and written at once, and a batch body is not retained after its own write
 * unless a final DLQ attempt still needs it for dead-letter preservation.
 */
export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  let next = 0;
  let failure: unknown = null;
  const pending: (PendingAck | null)[] = batch.messages.map(() => null);
  const workers = Array.from(
    { length: Math.min(MESSAGE_CONCURRENCY, batch.messages.length) },
    async () => {
      while (next < batch.messages.length) {
        const index = next;
        next += 1;
        const message = batch.messages[index];
        try {
          pending[index] = await handleMessage(message, batch.queue, env);
        } catch (error) {
          failure ??= error;
        }
      }
    }
  );
  await Promise.all(workers);
  const settleFailure = await settlePendingAcks(
    pending.filter((item): item is PendingAck => item !== null),
    env
  );
  failure ??= settleFailure;
  // Explicit acks survive a failed handler; throwing leaves only the unsettled messages to retry.
  if (failure !== null) throw failure;
}

type BatchIdentity = Pick<AuditBatch, 'stream' | 'fromSeq' | 'toSeq'>;

type PendingAck = {
  message: Message<unknown>;
  queue: string;
  /**
   * Retained only on a final DLQ attempt, where a conflict may still need dead-letter preservation.
   */
  batch: AuditBatch | null;
  sensitive: boolean;
  identity: BatchIdentity;
  archive: 'written' | 'existing';
  r2Ms: number;
  axiomMs: number;
  receipt: { digest: string; key: string; ackedAt: number };
};

/**
 * Persists every succeeded message's ack receipt in one RegistryDO RPC, then settles each
 * message from its own outcome. A whole-RPC failure retries every message's delivery.
 * Synchronous ack/retry settlements run before any conflict quarantine awaits, and each
 * quarantine is isolated so one unexpected failure cannot strand the rest of the delivery.
 * Returns the first unexpected settlement error, if any.
 */
async function settlePendingAcks(pending: readonly PendingAck[], env: Env): Promise<unknown> {
  if (pending.length === 0) return null;
  let results: AxiomAckBatchResult[];
  try {
    results = await noteAxiomAckedBatch(
      env,
      pending.map(item => ({ ...item.identity, receipt: item.receipt }))
    );
  } catch (error) {
    const failure = new AxiomDeliveryError('unavailable', `ack note: ${errorName(error)}`);
    let settleError: unknown = null;
    for (const item of pending) {
      try {
        settleAxiomFailure(item, failure);
      } catch (caught) {
        settleError ??= caught;
      }
    }
    return settleError;
  }
  let settleError: unknown = null;
  const conflicts: { item: PendingAck; error: AckConflictError }[] = [];
  for (let index = 0; index < pending.length; index += 1) {
    const item = pending[index];
    if (item === undefined) continue;
    const result = results[index] ?? { outcome: 'error' as const, error: 'missing outcome' };
    try {
      if (result.outcome === 'ok') {
        console.log(
          JSON.stringify({
            event:
              item.archive === 'written'
                ? 'audit_relay.batch_archived'
                : 'audit_relay.batch_duplicate',
            queue: item.queue,
            stream: item.identity.stream,
            fromSeq: item.identity.fromSeq,
            toSeq: item.identity.toSeq,
            hotCopy: 'delivered',
            r2Ms: item.r2Ms,
            axiomMs: item.axiomMs,
          })
        );
        item.message.ack();
        continue;
      }
      if (result.outcome === 'conflict') {
        conflicts.push({
          item,
          error: new AckConflictError(
            item.identity.stream,
            item.identity.fromSeq,
            item.identity.toSeq
          ),
        });
        continue;
      }
      settleAxiomFailure(
        item,
        new AxiomDeliveryError(
          'unavailable',
          result.outcome === 'overflow' ? 'ack overflow' : `ack note: ${result.error}`
        )
      );
    } catch (error) {
      settleError ??= error;
    }
  }
  for (const { item, error } of conflicts) {
    try {
      await settleAckConflict(item, env, error);
    } catch (caught) {
      settleError ??= caught;
    }
  }
  return settleError;
}

function settleAxiomFailure(item: PendingAck, error: AxiomDeliveryError): void {
  if (isAuditDeadLetterQueue(item.queue) && item.message.attempts >= FINAL_DLQ_ATTEMPT) {
    // R2 already confirmed retention. Axiom does not justify dropping the archive receipt.
    console.error(
      JSON.stringify({
        event: 'audit_relay.dead_letter_axiom_owed',
        queue: item.queue,
        stream: item.identity.stream,
        fromSeq: item.identity.fromSeq,
        toSeq: item.identity.toSeq,
        error: error.kind,
      })
    );
    item.message.ack();
    return;
  }
  retryDelivery(item.message, item.queue, item.identity, {
    stage: 'axiom',
    error: `${error.kind}:${error.detail}`,
  });
}

async function settleAckConflict(
  item: PendingAck,
  env: Env,
  error: AckConflictError
): Promise<void> {
  const finalDlqAttempt =
    isAuditDeadLetterQueue(item.queue) && item.message.attempts >= FINAL_DLQ_ATTEMPT;
  const proven = await quarantine(
    item.message,
    item.queue,
    item.identity,
    'ack_conflict',
    env,
    item.sensitive,
    { retryOnFailure: !finalDlqAttempt }
  );
  if (!proven && finalDlqAttempt && item.batch !== null) {
    await preserveFinalDeadLetter(item.message, item.queue, item.batch, env, error, 'ack_conflict');
  }
}

/**
 * O(1) structural preflight before the full Zod batch parse: a plain object whose stream the
 * queue admits and whose event count is in range. Zod validates (and collects issues for)
 * every element of an oversize array before rejecting it, so a poison batch must fail here.
 */
function batchPreflight(
  decoded: unknown,
  queue: string,
  environment: Env['AUDIT_ENVIRONMENT']
): { ok: true } | { ok: false; reason: string } {
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    return { ok: false, reason: 'undecodable' };
  }
  const candidate = decoded as { stream?: unknown; events?: unknown };
  if (typeof candidate.stream !== 'string') return { ok: false, reason: 'undecodable' };
  if (
    !Array.isArray(candidate.events) ||
    candidate.events.length < 1 ||
    candidate.events.length > AUDIT_BATCH_MAX_EVENTS
  ) {
    return { ok: false, reason: 'undecodable' };
  }
  // An empty event list keeps `streamRefusal` O(1) (its per-event source checks stay with the
  // full parse below) while still refusing a stream this queue or deployment does not admit.
  const preflightRefusal = streamRefusal(
    { stream: candidate.stream, events: [] } as unknown as AuditBatch,
    queue,
    environment
  );
  if (preflightRefusal !== null) {
    return { ok: false, reason: `refused_${preflightRefusal}` };
  }
  return { ok: true };
}

async function handleMessage(
  message: Message<unknown>,
  queue: string,
  env: Env
): Promise<PendingAck | null> {
  const bytes = toBytes(message.body);
  const decoded = bytes === null ? message.body : await decodeMessage(bytes);
  const preflight =
    bytes === null
      ? ({ ok: false, reason: 'undecodable' } as const)
      : batchPreflight(decoded, queue, env.AUDIT_ENVIRONMENT);
  const parsed = !preflight.ok ? null : AuditBatchSchema.safeParse(decoded);
  if (bytes === null || !preflight.ok || !parsed?.success) {
    await quarantine(
      message,
      queue,
      null,
      preflight.ok ? 'undecodable' : preflight.reason,
      env,
      isSensitiveDelivery(queue, decoded)
    );
    return null;
  }
  const auditBatch = parsed.data;

  const refusal = streamRefusal(auditBatch, queue, env.AUDIT_ENVIRONMENT);
  if (refusal !== null) {
    await quarantine(
      message,
      queue,
      auditBatch,
      `refused_${refusal}`,
      env,
      isSensitiveDelivery(queue, auditBatch)
    );
    return null;
  }

  try {
    const { archive, r2Ms, axiomMs, key, digest } = await deliverBatchSinks(env, auditBatch);
    const finalDlqAttempt = isAuditDeadLetterQueue(queue) && message.attempts >= FINAL_DLQ_ATTEMPT;
    return {
      message,
      queue,
      batch: finalDlqAttempt ? auditBatch : null,
      sensitive: isSensitiveDelivery(queue, auditBatch),
      identity: {
        stream: auditBatch.stream,
        fromSeq: auditBatch.fromSeq,
        toSeq: auditBatch.toSeq,
      },
      archive,
      r2Ms,
      axiomMs,
      receipt: { digest, key, ackedAt: Date.now() },
    };
  } catch (error) {
    if (
      error instanceof AxiomDeliveryError &&
      isAuditDeadLetterQueue(queue) &&
      message.attempts >= FINAL_DLQ_ATTEMPT
    ) {
      // R2 already confirmed retention. Axiom does not justify dropping the archive receipt.
      console.error(
        JSON.stringify({
          event: 'audit_relay.dead_letter_axiom_owed',
          queue,
          stream: auditBatch.stream,
          fromSeq: auditBatch.fromSeq,
          toSeq: auditBatch.toSeq,
          error: error.kind,
        })
      );
      message.ack();
      return null;
    }
    if (
      !(error instanceof AxiomDeliveryError) &&
      isAuditDeadLetterQueue(queue) &&
      message.attempts >= FINAL_DLQ_ATTEMPT
    ) {
      // Terminal: the DLQ will never offer this batch again, so preserve the canonical gzip
      // bytes (or refusal metadata for sensitive queues) before acking; only an unpreservable
      // batch is logged as lost. Never a silent drop.
      await preserveFinalDeadLetter(message, queue, auditBatch, env, error);
      return null;
    }
    const failure =
      error instanceof AxiomDeliveryError
        ? { stage: 'axiom' as const, error: `${error.kind}:${error.detail}` }
        : { stage: 'put' as const, error: errorName(error) };
    retryDelivery(message, queue, auditBatch, failure);
    return null;
  }
}

function isSensitiveDelivery(queue: string, batch: unknown): boolean {
  return isCredentialIssuanceDelivery(queue, batch) || isInternalReadProxyDelivery(queue, batch);
}

/**
 * Preserves one final-attempt dead letter before acking it: first an exact create-only R2 write
 * under its dead-letter key of canonical gzip bytes (or refusal metadata for sensitive queues),
 * and only when R2 does not prove the bytes a durable StreamDO backup admission. Acks only on a
 * proven R2 write or a proven admission; when the backup is full, conflicted or unreachable,
 * acks with a distinct `batch_delivery_lost` log so the loss is never silent (the DLQ will not
 * offer the message again either way).
 */
async function preserveFinalDeadLetter(
  message: Message<unknown>,
  queue: string,
  auditBatch: AuditBatch,
  env: Env,
  error: unknown,
  reason = 'final_dlq_attempt'
): Promise<void> {
  const key = deadLetterKey(auditBatch.stream, new Date(message.timestamp), message.id);
  let detail = '';
  let bytes: Uint8Array | null = null;
  try {
    bytes = isSensitiveDelivery(queue, auditBatch)
      ? new TextEncoder().encode(JSON.stringify({ queue, reason }))
      : await gzipText(canonicalJson(auditBatch));
  } catch (caught) {
    detail = `encode:${errorName(caught)}`;
  }
  if (bytes !== null) {
    try {
      const stored = await putImmutableExact(
        env.AUDIT_ARCHIVE,
        key,
        bytes,
        await sha256BytesHex(bytes),
        'application/octet-stream'
      );
      if (stored.kind === 'written' || stored.kind === 'existing') {
        console.error(
          JSON.stringify({
            event: 'audit_relay.dead_letter_archived',
            queue,
            stream: auditBatch.stream,
            fromSeq: auditBatch.fromSeq,
            toSeq: auditBatch.toSeq,
          })
        );
        message.ack();
        return;
      }
      detail =
        stored.kind === 'conflict'
          ? `conflict_${stored.detail}`
          : `${stored.stage}:${stored.error}`;
    } catch (caught) {
      detail = errorName(caught);
    }
    const backup = await holdFinalBackup(message, queue, key, bytes, auditBatch, env);
    if (backup === 'held') {
      message.ack();
      return;
    }
    detail = `${detail};backup_${backup}`;
  }
  console.error(
    JSON.stringify({
      event: 'audit_relay.batch_delivery_lost',
      queue,
      stream: auditBatch.stream,
      fromSeq: auditBatch.fromSeq,
      toSeq: auditBatch.toSeq,
      attempts: message.attempts,
      key,
      error: errorName(error),
      detail,
    })
  );
  message.ack();
}

/**
 * Asks the owning StreamDO to hold one final-attempt dead letter that R2 did not retain. A body
 * with no trusted stream (`owner: null`) belongs to the shared unknown-stream object. Returns
 * `held` only on a proven admission, otherwise a short reason.
 */
async function holdFinalBackup(
  message: Message<unknown>,
  queue: string,
  key: string,
  bytes: Uint8Array,
  owner: BatchIdentity | null,
  env: Env
): Promise<string> {
  const objectName = owner?.stream ?? UNKNOWN_STREAM_OBJECT;
  try {
    const capability = await mintDoCapability(env, 'StreamDO', 'holdDeadLetterBackup', objectName);
    const admission = await getStreamDOStub(env, objectName).holdDeadLetterBackup(
      {
        key,
        owner: owner?.stream ?? null,
        enqueuedAt: message.timestamp.getTime(),
        messageId: message.id,
        queue,
        bytes,
        disposition: {
          fate: 'waiting',
          reason: 'final_dlq_attempt',
          attempts: message.attempts,
          final: true,
          stream: owner?.stream ?? null,
          fromSeq: owner?.fromSeq ?? null,
          toSeq: owner?.toSeq ?? null,
        },
      },
      capability
    );
    return admission.kind;
  } catch (caught) {
    return errorName(caught);
  }
}

/** Leave sink failures unacknowledged; at the DLQ limit this adds no retention copy. */
function retryDelivery(
  message: Message<unknown>,
  queue: string,
  auditBatch: BatchIdentity,
  failure: { stage: 'put' | 'axiom'; error: string }
): void {
  const delaySeconds = isAuditDeadLetterQueue(queue)
    ? DEAD_LETTER_RETRY_SECONDS
    : archiveRetryDelaySeconds(message.attempts);
  console.error(
    JSON.stringify({
      event: 'audit_relay.batch_delivery_failed',
      queue,
      stream: auditBatch.stream,
      fromSeq: auditBatch.fromSeq,
      toSeq: auditBatch.toSeq,
      attempts: message.attempts,
      delaySeconds,
      stage: failure.stage,
      error: failure.error,
    })
  );
  message.retry({ delaySeconds });
}

/**
 * Quarantines one poison body: an undecodable message, or one that does not belong to its queue.
 * Writes create-only under `dead-letter/unknown/`, then acks only when retained; on the final DLQ
 * attempt an unproven write falls back to a durable backup, or a loss log. For a refused
 * credential issuance delivery, retain refusal metadata rather than unvalidated input bytes.
 * Valid batches with sink failures stay unacked and do not take this path.
 */
async function quarantine(
  message: Message<unknown>,
  queue: string,
  auditBatch: BatchIdentity | null,
  reason: string,
  env: Env,
  metadataOnly: boolean,
  options?: { retryOnFailure?: boolean }
): Promise<boolean> {
  const log = {
    queue,
    stream: metadataOnly ? null : (auditBatch?.stream ?? null),
    fromSeq: metadataOnly ? null : (auditBatch?.fromSeq ?? null),
  };
  const key = deadLetterKey(null, message.timestamp, message.id);
  const bytes = metadataOnly
    ? new TextEncoder().encode(JSON.stringify({ queue, reason }))
    : rawBytes(message.body);
  let proven = false;
  let stage: 'put' | 'readback' = 'put';
  let error = '';
  try {
    const stored = await putImmutable(env.AUDIT_ARCHIVE, key, bytes, 'application/octet-stream');
    if (stored === 'written') proven = true;
    else {
      // `existing` proves only that the key is taken; an ack needs exactly these bytes.
      const proof = await readBackExact(env.AUDIT_ARCHIVE, key, bytes);
      proven = proof.kind === 'existing';
      if (!proven) {
        stage = 'readback';
        error =
          proof.kind === 'failed'
            ? proof.error
            : proof.kind === 'conflict'
              ? `conflict_${proof.detail}`
              : 'missing';
      }
    }
  } catch (caught) {
    error = errorName(caught);
  }

  if (!proven) {
    console.error(
      JSON.stringify({
        event: 'audit_relay.dead_letter_write_failed',
        ...log,
        key,
        attempts: message.attempts,
        stage,
        error,
      })
    );
    if (options?.retryOnFailure === false) return false;
    if (!isAuditDeadLetterQueue(queue) || message.attempts < FINAL_DLQ_ATTEMPT) {
      message.retry({ delaySeconds: DEAD_LETTER_RETRY_SECONDS });
      return false;
    }
    // Terminal: the DLQ will never offer this body again. It has no trusted stream of its own, so
    // the unknown-stream object holds the bytes this quarantine already chose for its key.
    const backup = await holdFinalBackup(message, queue, key, bytes, null, env);
    if (backup !== 'held') {
      console.error(
        JSON.stringify({
          event: 'audit_relay.batch_delivery_lost',
          ...log,
          toSeq: metadataOnly ? null : (auditBatch?.toSeq ?? null),
          attempts: message.attempts,
          key,
          error,
          detail: `backup_${backup}`,
        })
      );
    }
    message.ack();
    return backup === 'held';
  }

  message.ack();
  console.error(
    JSON.stringify({
      event: 'audit_relay.dead_letter_given_up',
      ...log,
      key,
      toSeq: metadataOnly ? null : (auditBatch?.toSeq ?? null),
      reason,
      attempts: message.attempts,
      acked: true,
    })
  );
  return true;
}

/** The body as stored bytes: producers send bytes; a string is kept as text, anything else as JSON. */
function rawBytes(body: unknown): Uint8Array {
  const bytes = toBytes(body);
  if (bytes) return bytes;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  try {
    return new TextEncoder().encode(JSON.stringify(body) ?? String(body));
  } catch {
    return new TextEncoder().encode(String(body));
  }
}

async function decodeMessage(bytes: Uint8Array): Promise<unknown> {
  try {
    return await decodeAuditBatchJson(bytes);
  } catch {
    return null;
  }
}

function toBytes(body: unknown): Uint8Array<ArrayBuffer> | null {
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    if (body.buffer instanceof ArrayBuffer) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    const copy = new Uint8Array(body.byteLength);
    copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return copy;
  }
  return null;
}
