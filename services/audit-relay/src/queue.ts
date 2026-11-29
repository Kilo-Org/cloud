import { decodeAuditBatch } from '@kilocode/sts-contracts';
import type { AuditBatch } from '@kilocode/sts-contracts';
import { withDORetry } from '@kilocode/worker-utils';
import { getStreamDOStub } from './dos/StreamDO';
import type { StreamDO, StreamOutcome } from './dos/StreamDO';
import { UNKNOWN_STREAM_OBJECT } from './dos/stream/dead-letter-backup';
import type {
  DeadLetterBackupInput,
  DeadLetterBackupReceipt,
} from './dos/stream/dead-letter-backup';
import type { Env } from './env';
import {
  NEXT_STEP_ARCHIVE_CONFLICT,
  NEXT_STEP_DEAD_LETTER,
  NEXT_STEP_DUPLICATE_MISMATCH,
  pageOperator,
} from './page';
import { deadLetterKey, putImmutable, readBackExact } from './relay/archive';
import type { ExactWriteStage } from './relay/archive';
import { errorName } from './relay/error-name';
import { streamRefusal } from './relay/stream-producer';

const DLQ_SUFFIX = '-dlq';
/**
 * A dead letter that can still recover (a batch behind a gap, or R2 down) is offered again this
 * often. With the DLQ consumers' `max_retries: 100` that is about 25 hours.
 */
const DEAD_LETTER_RETRY_SECONDS = 900;
/**
 * A dead letter behind a gap whose stream's head advanced within `DEAD_LETTER_PROGRESS_WINDOW_MS`
 * is behind a backlog that is draining, so it is offered again after this short delay instead.
 * Short retries stop after `DEAD_LETTER_LAST_SHORT_ATTEMPT`, keeping at least 40 long retries
 * (10 hours) of the window.
 */
const DEAD_LETTER_SHORT_RETRY_SECONDS = 30;
const DEAD_LETTER_PROGRESS_WINDOW_MS = 60_000;
const DEAD_LETTER_LAST_SHORT_ATTEMPT = 60;
/**
 * The DLQ delivery after which Queues drops the message (`max_retries: 100`, so 101 deliveries;
 * the DLQ consumers have no dead-letter queue of their own); a batch still waiting then is paged
 * as lost. It counts the deliveries the message reports. Backup custody does not extend this:
 * it keeps a dead letter's bytes, never its delivery.
 */
const DEAD_LETTER_FINAL_ATTEMPT = 101;
/**
 * An archive write that fails retries 60 s, 120 s, 240 s, 480 s, then every 15 minutes: with the
 * main consumer's `max_retries: 24` that spans about 5.25 hours before the DLQ takes over.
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
 * Applies the streams in one delivery concurrently. Each stream's messages keep their delivery
 * order and go to its StreamDO one at a time, exactly as a serial handler would offer them.
 */
export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (batch.queue.endsWith(DLQ_SUFFIX)) {
    await keepDeadLetters(batch.messages, batch.queue, env);
    return;
  }

  const streams = new Map<string, { message: Message<unknown>; auditBatch: AuditBatch }[]>();
  const kept: Message<unknown>[] = [];
  for (const message of batch.messages) {
    const auditBatch = await decodeMessage(message.body);
    if (auditBatch && streamRefusal(auditBatch, batch.queue) === null) {
      const group = streams.get(auditBatch.stream) ?? [];
      group.push({ message, auditBatch });
      streams.set(auditBatch.stream, group);
    } else kept.push(message);
  }

  const work = Array.from(streams.values(), async group => {
    for (const { message, auditBatch } of group) await handleBatch(auditBatch, message, env);
  });
  // Undecodable and refused messages are kept like dead letters and never offered to a stream.
  if (kept.length > 0) work.push(keepDeadLetters(kept, batch.queue, env));

  // A thrown RPC leaves its stream's remaining messages unsettled. Wait for every other
  // stream to finish: explicit acknowledgements survive a failed handler, so throwing here
  // lets Queues retry the unsettled messages without redelivering the acknowledged ones.
  const results = await Promise.allSettled(work);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function handleBatch(
  auditBatch: AuditBatch,
  message: Message<unknown>,
  env: Env
): Promise<void> {
  const outcome = await withDORetry<DurableObjectStub<StreamDO>, StreamOutcome>(
    () => getStreamDOStub(env, auditBatch.stream),
    stub => stub.acceptBatch(auditBatch, true),
    'acceptBatch'
  );
  await applyOutcome(outcome, env, message);
}

type DeadLetterFate =
  | { kind: 'recovered'; outcome: 'accepted' | 'duplicate' | 'pending' }
  | { kind: 'waiting'; reason: string; progressing: boolean }
  | { kind: 'lost'; reason: string }
  /** A batch that is not its queue's producer's (`streamRefusal`); it never reaches its stream. */
  | { kind: 'refused'; reason: string };

/** 30 s while the stream's gap is closing (early deliveries only), else 15 minutes. */
export function deadLetterRetrySeconds(
  fate: Extract<DeadLetterFate, { kind: 'waiting' }>,
  attempts: number
): number {
  return fate.progressing && attempts <= DEAD_LETTER_LAST_SHORT_ATTEMPT
    ? DEAD_LETTER_SHORT_RETRY_SECONDS
    : DEAD_LETTER_RETRY_SECONDS;
}

/**
 * Handles messages that will never be delivered normally: a DLQ message or an undecodable body.
 *
 * The messages are grouped by stream; streams run in parallel and each stream's batches run in
 * sequence order, so the batches an R2 outage or a gap dead-lettered archive themselves in one
 * pass once the cause is gone: an `accepted` or (archive-checked) `duplicate` batch, or one the
 * stream takes into pending custody (`pending`), is acked with nothing kept. Once one batch of a
 * stream is still waiting, the later ones are not offered (they would only gap). Every other
 * message has its raw bytes stored under
 * `dead-letter/<stream or unknown>/<enqueue time>-<id>.gz` (create-only, so a retry rewrites
 * nothing); when that write fails the bytes are handed to the owner's StreamDO backup custody,
 * which keeps retrying the same key. A waiting one is retried: after 30 s while its stream's head
 * is advancing, else after 15 minutes, and after a failed write always 15 minutes, held or not.
 * A message that cannot recover (a forged or conflicting copy, an undecodable body, a batch that
 * is not its queue's producer's, or its final delivery) is paged, and acked only once its bytes
 * are in R2 or held by backup custody; each stream (and the unknown bucket, which also holds
 * every refused batch) pages at most once an hour.
 */
async function keepDeadLetters(
  messages: readonly Message<unknown>[],
  queue: string,
  env: Env
): Promise<void> {
  const groups = new Map<string, { message: Message<unknown>; auditBatch: AuditBatch | null }[]>();
  for (const message of messages) {
    const auditBatch = await decodeMessage(message.body);
    const stream = auditBatch?.stream ?? UNKNOWN_STREAM_OBJECT;
    const group = groups.get(stream) ?? [];
    group.push({ message, auditBatch });
    groups.set(stream, group);
  }

  const lines = await Promise.all(
    [...groups.values()].map(async group => {
      group.sort(
        (left, right) => (left.auditBatch?.fromSeq ?? 0) - (right.auditBatch?.fromSeq ?? 0)
      );
      const groupLines: string[] = [];
      let blocked: DeadLetterFate | null = null;
      for (const { message, auditBatch } of group) {
        let fate: DeadLetterFate;
        const refusal = auditBatch ? streamRefusal(auditBatch, queue) : null;
        if (!auditBatch) fate = { kind: 'lost', reason: 'undecodable' };
        else if (refusal) fate = { kind: 'refused', reason: `refused_${refusal}` };
        else if (blocked) fate = blocked;
        else fate = await offerAgain(auditBatch, env);
        if (fate.kind === 'waiting') blocked = fate;
        const line = await settleDeadLetter(message, auditBatch, fate, queue, env);
        if (line) groupLines.push(line);
      }
      return groupLines;
    })
  );
  const paged = lines.flat();
  if (paged.length === 0) return;

  await pageOperator(
    env,
    `audit-relay gave up on message(s) from ${queue} (at most one page per stream an hour; the rest are in the logs). A stream behind a lost batch stalls until it is re-sent:\n${paged.join('\n')}`,
    NEXT_STEP_DEAD_LETTER,
    { anchor: 'on-call-runbook-dead-letter' }
  );
}

/** Acks, retries or gives up on one dead letter; returns its page line when it pages. */
async function settleDeadLetter(
  message: Message<unknown>,
  auditBatch: AuditBatch | null,
  fate: DeadLetterFate,
  queue: string,
  env: Env
): Promise<string | null> {
  const log = { queue, stream: auditBatch?.stream ?? null, fromSeq: auditBatch?.fromSeq ?? null };
  if (fate.kind === 'recovered') {
    console.log(
      JSON.stringify({ event: 'audit_relay.dead_letter_recovered', ...log, outcome: fate.outcome })
    );
    message.ack();
    return null;
  }

  const final = message.attempts >= DEAD_LETTER_FINAL_ATTEMPT;
  // A refused batch names a stream it may not write, so its bytes and its page budget go under
  // `unknown`, never under that stream.
  const owner = fate.kind === 'refused' ? null : (auditBatch?.stream ?? null);
  const key = deadLetterKey(owner, message.timestamp, message.id);
  const bytes = rawBytes(message.body);
  let reason = fate.reason;
  let where = `at ${key}`;
  // The bytes are in R2 or held by backup custody; a dead letter is acked only then.
  let durable = true;
  // Why the bytes are not proven in R2: null once written, or once read back exactly when the
  // message may be acked. `put` covers `putImmutable` itself (the write and its existence probe).
  let unproven: { stage: ExactWriteStage; error: string } | null = null;
  try {
    const stored = await putImmutable(env.AUDIT_ARCHIVE, key, bytes, 'application/octet-stream');
    // `existing` proves only that the key is taken. Before an ack (a final delivery, or a fate
    // that is never offered again) the object must hold exactly these bytes; a waiting retry
    // keeps today's path and proves nothing extra.
    if (stored === 'existing' && (final || fate.kind !== 'waiting')) {
      const proof = await readBackExact(env.AUDIT_ARCHIVE, key, bytes);
      if (proof.kind === 'failed') unproven = { stage: 'readback', error: proof.error };
      else if (proof.kind === 'conflict') {
        unproven = { stage: 'readback', error: `conflict_${proof.detail}` };
      } else if (proof.kind === 'missing') unproven = { stage: 'readback', error: 'missing' };
    }
  } catch (error) {
    unproven = { stage: 'put', error: errorName(error) };
  }
  if (unproven !== null) {
    const receipt = await handOffToBackup(env, {
      key,
      owner,
      enqueuedAt: message.timestamp.getTime(),
      messageId: message.id,
      queue,
      bytes,
      disposition: {
        fate: fate.kind,
        reason: fate.reason,
        attempts: message.attempts,
        final,
        stream: auditBatch?.stream ?? null,
        fromSeq: auditBatch?.fromSeq ?? null,
        toSeq: auditBatch?.toSeq ?? null,
      },
    });
    if (receipt.kind === 'held') {
      // Retained, not lost: the StreamDO keeps the exact bytes and retries this key on its own.
      console.warn(
        JSON.stringify({
          event: 'audit_relay.dead_letter_backup_held',
          ...log,
          attempts: message.attempts,
          stage: unproven.stage,
          error: unproven.error,
          held: receipt.held,
          rows: receipt.rows,
        })
      );
      where = 'with its bytes held in backup custody (R2 copy not yet proven)';
    } else {
      console.error(
        JSON.stringify({
          event: 'audit_relay.dead_letter_write_failed',
          ...log,
          key,
          attempts: message.attempts,
          stage: unproven.stage,
          error: unproven.error,
          backup: receipt.reason,
        })
      );
      durable = false;
    }
    if (!final) {
      // Delivery is unchanged by the handoff: after a failed or unproven write the message is
      // offered again in 15 minutes, so a waiting batch still gets its next chance at its stream.
      message.retry({ delaySeconds: DEAD_LETTER_RETRY_SECONDS });
      return null;
    }
    if (!durable) {
      reason = `${fate.reason}, store_failed`;
      where = 'and its bytes could not be stored';
    }
  }
  if (fate.kind === 'waiting' && !final) {
    const delaySeconds = deadLetterRetrySeconds(fate, message.attempts);
    console.log(
      JSON.stringify({
        event: 'audit_relay.dead_letter_waiting',
        ...log,
        key,
        reason,
        attempts: message.attempts,
        delaySeconds,
      })
    );
    message.retry({ delaySeconds });
    return null;
  }

  const claim = await claimStreamPage(env, 'dead_letter', owner);
  console.error(
    JSON.stringify({
      event: 'audit_relay.dead_letter_given_up',
      ...log,
      key,
      toSeq: auditBatch?.toSeq ?? null,
      reason,
      attempts: message.attempts,
      paged: claim.claimed,
      ...(claim.failure === null ? {} : { pageClaimFailed: claim.failure }),
      acked: durable,
    })
  );
  // A final delivery whose bytes are nowhere durable is never acked: Queues drops it after this
  // delivery all the same (no retry is left), so the loss stays logged and paged, not quieted.
  if (durable) message.ack();
  else message.retry({ delaySeconds: DEAD_LETTER_RETRY_SECONDS });
  if (!claim.claimed) return null;
  const range = auditBatch ? ` seq ${auditBatch.fromSeq}..${auditBatch.toSeq}` : '';
  return `${auditBatch?.stream ?? 'unknown stream'}${range} (${reason}) after ${message.attempts} attempts ${where}`;
}

/** One claim on a stream's hourly page budget; `failure` says why an unreadable claim pages nothing. */
type PageClaim = { claimed: boolean; failure: string | null };

/**
 * Claims one stream's hourly page slot for one kind of page: the burst of the same problem (dead
 * letters, archive conflicts, mismatched duplicates) pages once. A claim that cannot be read (the
 * object is unreachable) logs and skips the page, because paging without the claim could storm the
 * channel and the event itself is already logged.
 */
async function claimStreamPage(env: Env, kind: string, stream: string | null): Promise<PageClaim> {
  const owner = stream ?? UNKNOWN_STREAM_OBJECT;
  try {
    return {
      claimed: await withDORetry<DurableObjectStub<StreamDO>, boolean>(
        () => getStreamDOStub(env, owner),
        stub => stub.claimOperatorPage(kind),
        'claimOperatorPage'
      ),
      failure: null,
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'audit_relay.page_claim_failed',
        stream: owner,
        kind,
        error: errorName(error),
      })
    );
    return { claimed: false, failure: errorName(error) };
  }
}

/**
 * Hands a dead letter whose R2 write failed to its owner's StreamDO backup custody. A receipt
 * the call cannot prove (the object unreachable after retries) is `unavailable`, and the caller
 * keeps today's path; a repeated handoff of the same bytes is a no-op `held` receipt.
 */
async function handOffToBackup(
  env: Env,
  input: DeadLetterBackupInput
): Promise<DeadLetterBackupReceipt | { kind: 'refused'; reason: 'unavailable' }> {
  try {
    return await withDORetry<DurableObjectStub<StreamDO>, DeadLetterBackupReceipt>(
      () => getStreamDOStub(env, input.owner ?? UNKNOWN_STREAM_OBJECT),
      stub => stub.retainDeadLetter(input),
      'retainDeadLetter'
    );
  } catch {
    return { kind: 'refused', reason: 'unavailable' };
  }
}

/** Offers a dead-lettered batch to its stream again; the archive decides what it is now. */
async function offerAgain(auditBatch: AuditBatch, env: Env): Promise<DeadLetterFate> {
  const outcome = await withDORetry<DurableObjectStub<StreamDO>, StreamOutcome>(
    () => getStreamDOStub(env, auditBatch.stream),
    stub => stub.acceptBatch(auditBatch, true),
    'acceptBatch'
  );
  switch (outcome.kind) {
    case 'accepted':
    case 'duplicate':
    case 'pending':
      // Custody is as good as an ack: the canonical batch is stored and the wake is armed.
      return { kind: 'recovered', outcome: outcome.kind };
    case 'retry':
    case 'gap_stalled': {
      const advancedAt = outcome.headAdvancedAt;
      const progressing =
        advancedAt !== null && Date.now() - advancedAt <= DEAD_LETTER_PROGRESS_WINDOW_MS;
      return {
        kind: 'waiting',
        reason: outcome.kind === 'retry' ? outcome.reason : 'gap',
        progressing,
      };
    }
    case 'dropped':
      return { kind: 'lost', reason: outcome.reason };
    case 'duplicate_mismatch':
      return { kind: 'lost', reason: `duplicate_${outcome.reason}` };
  }
}

async function decodeMessage(body: unknown): Promise<AuditBatch | null> {
  const bytes = toBytes(body);
  if (!bytes) return null;
  try {
    return await decodeAuditBatch(bytes);
  } catch {
    return null;
  }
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

async function applyOutcome(
  outcome: StreamOutcome,
  env: Env,
  message: Message<unknown>
): Promise<void> {
  switch (outcome.kind) {
    case 'accepted':
      console.log(
        JSON.stringify({
          event: 'audit_relay.batch_archived',
          stream: outcome.stream,
          fromSeq: outcome.fromSeq,
          toSeq: outcome.toSeq,
          archive: outcome.archive,
          hotCopy: outcome.hotCopy,
        })
      );
      message.ack();
      return;
    case 'duplicate':
      console.log(
        JSON.stringify({
          event: 'audit_relay.batch_duplicate',
          stream: outcome.stream,
          toSeq: outcome.toSeq,
          headSeq: outcome.headSeq,
        })
      );
      message.ack();
      return;
    case 'pending':
      console.log(
        JSON.stringify({
          event: 'audit_relay.batch_pending',
          stream: outcome.stream,
          fromSeq: outcome.fromSeq,
          toSeq: outcome.toSeq,
          expectedSeq: outcome.expectedSeq,
          held: outcome.held,
          rows: outcome.rows,
          bytes: outcome.bytes,
        })
      );
      message.ack();
      return;
    case 'retry': {
      // An R2 failure can outlast ten one-minute retries; doubling keeps the batch in the main
      // queue for about five hours before the DLQ offers it again for about a day.
      const delaySeconds =
        outcome.reason === 'archive'
          ? archiveRetryDelaySeconds(message.attempts)
          : outcome.delaySeconds;
      console.log(
        JSON.stringify({
          event: 'audit_relay.batch_retry',
          stream: outcome.stream,
          fromSeq: outcome.fromSeq,
          reason: outcome.reason,
          delaySeconds,
        })
      );
      message.retry({ delaySeconds });
      return;
    }
    case 'gap_stalled':
      // The stream's page episode owns the page (once per episode); this only records the stall.
      console.error(
        JSON.stringify({
          event: 'audit_relay.gap_stalled',
          stream: outcome.stream,
          expectedSeq: outcome.expectedSeq,
          attempts: outcome.attempts,
          stalledMs: outcome.stalledMs,
        })
      );
      message.retry({ delaySeconds: outcome.delaySeconds });
      return;
    case 'dropped':
      console.error(
        JSON.stringify({
          event: 'audit_relay.batch_dropped',
          stream: outcome.stream,
          fromSeq: outcome.fromSeq,
          reason: outcome.reason,
        })
      );
      // This branch acks unconditionally: settle the message before the page, so a slow or broken
      // webhook can never delay the ack of a batch the archive has already refused.
      message.ack();
      if ((await claimStreamPage(env, 'archive_conflict', outcome.stream)).claimed) {
        await pageOperator(
          env,
          `audit stream ${outcome.stream} could not archive a batch at seq ${outcome.fromSeq}: ${outcome.reason}`,
          NEXT_STEP_ARCHIVE_CONFLICT,
          { anchor: 'on-call-runbook-archive' }
        );
      }
      return;
    case 'duplicate_mismatch':
      console.error(
        JSON.stringify({
          event: 'audit_relay.duplicate_mismatch',
          stream: outcome.stream,
          fromSeq: outcome.fromSeq,
          toSeq: outcome.toSeq,
          reason: outcome.reason,
        })
      );
      // This branch acks unconditionally: settle the message before the page, as for `dropped`.
      message.ack();
      if ((await claimStreamPage(env, 'duplicate_mismatch', outcome.stream)).claimed) {
        await pageOperator(
          env,
          `audit stream ${outcome.stream} received seq ${outcome.fromSeq}..${outcome.toSeq} again and it disagrees with the archive: ${outcome.reason}`,
          NEXT_STEP_DUPLICATE_MISMATCH,
          { anchor: 'on-call-runbook-archive' }
        );
      }
      return;
  }
}

function toBytes(body: unknown): Uint8Array | null {
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return null;
}
