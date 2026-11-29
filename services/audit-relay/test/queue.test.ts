import { decodeAuditBatch, encodeAuditBatch } from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';
import type { Env } from '../src/env';
import { archiveRetryDelaySeconds, deadLetterRetrySeconds } from '../src/queue';
import {
  GAP_PAGE_AFTER_MS,
  GAP_PAGE_ATTEMPTS,
  PENDING_MAX_ROWS,
  StreamDO,
  getStreamDOStub,
} from '../src/dos/StreamDO';
import {
  DEAD_LETTER_BACKUP_MAX_ROWS,
  UNKNOWN_STREAM_OBJECT,
} from '../src/dos/stream/dead-letter-backup';
import { NEXT_STEP_DEAD_LETTER, NEXT_STEP_DUPLICATE_MISMATCH, NEXT_STEP_GAP } from '../src/page';
import { archiveObjectKey, deadLetterKey, writeArchivedBatch } from '../src/relay/archive';
import * as archive from '../src/relay/archive';
import { GENESIS_HASH, chainHash } from '../src/relay/chain';
import {
  SLACK_WEBHOOK,
  auditBatch,
  axiomOk,
  axiomRequests,
  backupRows,
  captureLogs,
  env,
  freezeClock,
  listObjectKeys,
  page,
  pageAction,
  pageTexts,
  pendingRows,
  recordingFetch,
  seedPendingRows,
  readArchived,
  uniqueStream,
} from './helpers';

const DLQ_PAGE_HEAD =
  'bot: audit-relay gave up on message(s) from kilo-audit-dlq (at most one page per stream an hour; the rest are in the logs):';

async function runQueue(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map(body => ({
      id: crypto.randomUUID(),
      timestamp: new Date(),
      attempts,
      body,
    }))
  );
  const ctx = createExecutionContext();
  await worker.queue?.(batch, env);
  await waitOnExecutionContext(ctx);
  return { batch, result: await getQueueResult(batch, ctx) };
}

type DlqMessage = { body: unknown; attempts: number; id?: string; timestamp?: Date };
type DlqBatchMessage = Message<unknown>;
type RetryRecord = { msgId: string; delaySeconds: number | undefined };

/**
 * Records the options of the real `message.retry(options)` call, then forwards to the pool's own
 * message, which keeps the ack and retry marks `getQueueResult` reads on the original batch.
 */
function forwardingMessage(message: DlqBatchMessage, retries: RetryRecord[]): DlqBatchMessage {
  return new Proxy(message, {
    get(inner, property) {
      if (property === 'ack') return () => inner.ack();
      if (property === 'retry') {
        return (options?: { delaySeconds?: number }) => {
          retries.push({ msgId: inner.id, delaySeconds: options?.delaySeconds });
          inner.retry(options);
        };
      }
      const value = Reflect.get(inner, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
}

/**
 * Runs DLQ messages against `target`: the test env, or one whose archive binding fails.
 *
 * The pinned pool's `getQueueResult` records a retry as the message id alone, so it cannot show
 * the retry delay. The worker gets a forwarding view of the batch that notes the options at the
 * real `message.retry(options)` call and then forwards to the pool's own message, which still
 * owns the ack and retry marks `getQueueResult` reads on the untouched batch.
 */
async function runDlq(target: Env, messages: DlqMessage[]) {
  const batch = createMessageBatch(
    'kilo-audit-dlq',
    messages.map(message => ({
      id: message.id ?? crypto.randomUUID(),
      timestamp: message.timestamp ?? new Date(),
      attempts: message.attempts,
      body: message.body,
    }))
  );
  const retries: RetryRecord[] = [];
  const forwarded = batch.messages.map(message => forwardingMessage(message, retries));
  const forwarding = new Proxy(batch, {
    get(inner, property) {
      if (property === 'messages') return forwarded;
      const value = Reflect.get(inner, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
  const ctx = createExecutionContext();
  await worker.queue?.(forwarding, target);
  await waitOnExecutionContext(ctx);
  return { batch, result: await getQueueResult(batch, ctx), retries };
}

/**
 * Runs DLQ messages with the Worker's own R2 writes failing, as during an outage. The StreamDOs
 * keep their real bucket, so backup custody can later write what the Worker could not.
 */
async function runFailingDlq(messages: DlqMessage[]) {
  return runDlq(
    {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 unavailable');
        },
        head: async () => null,
      },
    },
    messages
  );
}

/** A DLQ message of `stream` whose dead-letter key already holds other bytes of the same length. */
async function occupiedDelivery(stream: string, attempts: number) {
  const body = await encodeAuditBatch(auditBatch(3, 4, stream));
  const message = { id: crypto.randomUUID(), timestamp: new Date(), attempts, body: body.buffer };
  const key = deadLetterKey(stream, message.timestamp, message.id);
  // One byte different: only the exact read-back can tell the two apart.
  const other = body.slice();
  other.set([(body.at(-1) ?? 0) ^ 0xff], other.length - 1);
  await env.AUDIT_ARCHIVE.put(key, other);
  return { message, key, other };
}

async function encoded(stream: string) {
  return (await encodeAuditBatch(auditBatch(1, 2, stream))).buffer;
}

async function storedBytes(key: string): Promise<Uint8Array> {
  const object = await env.AUDIT_ARCHIVE.get(key);
  if (!object) throw new Error(`object ${key} missing`);
  return new Uint8Array(await object.arrayBuffer());
}

describe('queue handler', () => {
  beforeEach(() => {
    freezeClock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('acks an in-order batch and archives it', async () => {
    const stream = uniqueStream('queue-accept');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);

    const { result } = await runQueue('kilo-audit', [await encoded(stream)]);

    expect(result.retryBatch.retry).toBe(false);
    expect(result.retryMessages).toEqual([]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([archiveObjectKey(stream, 2)]);
  });

  it('holds an out-of-order message in custody and acks it instead of retrying', async () => {
    const stream = uniqueStream('queue-gap');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);

    const { batch, result } = await runQueue('kilo-audit', [
      (await encodeAuditBatch(auditBatch(3, 5, stream))).buffer,
    ]);

    expect(result.retryBatch.retry).toBe(false);
    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toEqual([batch.messages[0].id]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
    expect(await pendingRows(getStreamDOStub(env, stream))).toMatchObject([
      { fromSeq: 3, toSeq: 5 },
    ]);

    // The missing range arrives and the alarm archives the held batch in sequence order.
    const filled = await runQueue('kilo-audit', [
      (await encodeAuditBatch(auditBatch(1, 2, stream))).buffer,
    ]);
    expect(filled.result.explicitAcks).toHaveLength(1);
    expect(await runDurableObjectAlarm(getStreamDOStub(env, stream))).toBe(true);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 5),
    ]);
  });

  it('applies the streams of one delivery concurrently', async () => {
    const first = uniqueStream('queue-parallel-a');
    const second = uniqueStream('queue-parallel-b');
    // Each ingest waits until both streams have started one, or 1 s at most. Run one after the
    // other, the first would wait out the 1 s alone and two would never be open at once.
    let started = 0;
    let open = 0;
    let mostOpen = 0;
    const http = recordingFetch(async request => {
      if (!request.url.startsWith('https://api.axiom.co/')) return axiomOk();
      started += 1;
      open += 1;
      mostOpen = Math.max(mostOpen, open);
      const deadline = performance.now() + 1_000;
      while (started < 2 && performance.now() < deadline) await scheduler.wait(10);
      open -= 1;
      return axiomOk();
    });
    vi.stubGlobal('fetch', http.impl);

    const { result } = await runQueue('kilo-audit', [await encoded(first), await encoded(second)]);

    expect(mostOpen).toBe(2);
    expect(result.explicitAcks).toHaveLength(2);
    expect(result.retryMessages).toEqual([]);
    expect(await listObjectKeys(`streams/${first}/`)).toEqual([archiveObjectKey(first, 2)]);
    expect(await listObjectKeys(`streams/${second}/`)).toEqual([archiveObjectKey(second, 2)]);
  });

  it("recovers a stream's archive object the stale head missed, in delivery order", async () => {
    const stream = uniqueStream('queue-existing-object');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    // An earlier attempt stored 1..2 but never committed the head (head still 0).
    const first = auditBatch(1, 2, stream);
    const firstHash = await chainHash(GENESIS_HASH, first);
    await writeArchivedBatch(env.AUDIT_ARCHIVE, {
      batch: first,
      prevHash: GENESIS_HASH,
      hash: firstHash,
    });
    const existing = await env.AUDIT_ARCHIVE.head(archiveObjectKey(stream, 2));

    const { result } = await runQueue('kilo-audit', [
      (await encodeAuditBatch(first)).buffer,
      (await encodeAuditBatch(auditBatch(3, 4, stream))).buffer,
    ]);

    expect(result.explicitAcks).toHaveLength(2);
    expect(result.retryMessages).toEqual([]);
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 4),
    ]);
    // The stored object is kept as it was, and the next batch chains onto it.
    expect((await env.AUDIT_ARCHIVE.head(archiveObjectKey(stream, 2)))?.etag).toBe(existing?.etag);
    expect((await readArchived(stream, 4)).prevHash).toBe(firstHash);
    await runInDurableObject(getStreamDOStub(env, stream), async (_instance, state) => {
      expect(await state.storage.get('head')).toMatchObject({ seq: 4 });
    });
  });

  it('settles a mixed delivery per message, keeping each stream in delivery order', async () => {
    const healthy = uniqueStream('queue-mixed-healthy');
    const reversed = uniqueStream('queue-mixed-reversed');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const body = async (stream: string, from: number) =>
      (await encodeAuditBatch(auditBatch(from, from + 1, stream))).buffer;
    // The undecodable body pages through the shared unknown-stream budget (once an hour);
    // restore it afterwards so later tests still see their own page.
    const unknownPages = getStreamDOStub(env, '~unknown');
    const pagedAt = await runInDurableObject(unknownPages, (_instance, state) =>
      state.storage.get<number>('page_claim:dead_letter')
    );

    // With custody full, the later batch gap-retries if it is offered before the earlier one.
    // The earlier batch behind it must still archive.
    await seedPendingRows(getStreamDOStub(env, reversed), reversed, PENDING_MAX_ROWS);
    const { batch, result } = await runQueue('kilo-audit', [
      await body(reversed, 3),
      await body(healthy, 1),
      new TextEncoder().encode('not a gzip frame').buffer,
      await body(reversed, 1),
    ]);

    expect(result.explicitAcks.toSorted()).toEqual(
      [batch.messages[1].id, batch.messages[2].id, batch.messages[3].id].toSorted()
    );
    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[0].id }),
    ]);
    expect(await listObjectKeys(`streams/${healthy}/`)).toEqual([archiveObjectKey(healthy, 2)]);
    expect(await listObjectKeys(`streams/${reversed}/`)).toEqual([archiveObjectKey(reversed, 2)]);
    expect(await listObjectKeys('dead-letter/unknown/')).toContain(
      deadLetterKey(null, batch.messages[2].timestamp, batch.messages[2].id)
    );
    await runInDurableObject(unknownPages, async (_instance, state) => {
      if (pagedAt === undefined) await state.storage.delete('page_claim:dead_letter');
      else await state.storage.put('page_claim:dead_letter', pagedAt);
    });
  });

  it("settles every other stream's messages when one stream's StreamDO call throws", async () => {
    const broken = uniqueStream('queue-broken');
    const healthy = uniqueStream('queue-healthy');
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const brokenId = env.AUDIT_STREAM.idFromName(broken);
    let brokenCalls = 0;
    const failingEnv = {
      ...env,
      AUDIT_STREAM: {
        idFromName: (name: string) => env.AUDIT_STREAM.idFromName(name),
        get: (id: DurableObjectId) =>
          id.equals(brokenId)
            ? {
                acceptBatch: () => {
                  brokenCalls += 1;
                  return Promise.reject(new Error('stream object unavailable'));
                },
              }
            : env.AUDIT_STREAM.get(id),
      },
    } as unknown as Env;
    const body = async (stream: string, from: number) =>
      (await encodeAuditBatch(auditBatch(from, from + 1, stream))).buffer;
    const batch = createMessageBatch(
      'kilo-audit',
      [
        await body(broken, 1),
        await body(healthy, 1),
        await body(broken, 3),
        await body(healthy, 3),
      ].map(payload => ({
        id: crypto.randomUUID(),
        timestamp: new Date(),
        attempts: 1,
        body: payload,
      }))
    );
    const ctx = createExecutionContext();

    await expect(worker.queue?.(batch, failingEnv)).rejects.toThrow('stream object unavailable');
    await waitOnExecutionContext(ctx);
    const result = await getQueueResult(batch, ctx);

    // The healthy stream archived both batches and acked them, so the failed handler cannot
    // retry them; only the broken stream's two messages are left for Queues to retry.
    expect(result.explicitAcks.toSorted()).toEqual(
      [batch.messages[1].id, batch.messages[3].id].toSorted()
    );
    expect(result.retryMessages).toEqual([]);
    expect(await listObjectKeys(`streams/${healthy}/`)).toEqual([
      archiveObjectKey(healthy, 2),
      archiveObjectKey(healthy, 4),
    ]);
    // The broken stream stopped at its first batch.
    expect(brokenCalls).toBe(1);
    expect(await listObjectKeys(`streams/${broken}/`)).toEqual([]);
  });

  it('keeps a body that cannot be decoded under dead-letter/unknown instead of dropping it', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const payload = new TextEncoder().encode('not a gzip frame');

    const { batch, result } = await runQueue('kilo-audit', [payload.buffer]);

    expect(result.retryBatch.retry).toBe(false);
    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(1);
    const [message] = batch.messages;
    const key = deadLetterKey(null, message.timestamp, message.id);
    expect(await storedBytes(key)).toEqual(payload);
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain(`\nunknown stream (undecodable) after 1 attempts at ${key}`);
  });

  it.each([
    {
      label: 'a UTS stream on the STS queue',
      queue: 'kilo-audit',
      stream: 'uts:production:3',
      source: 'kilo:uts:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'an STS stream with UTS sources on the UTS queue',
      queue: 'kilo-audit-uts',
      stream: 'sts:production:bundle:forged',
      source: 'kilo:uts:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'an STS stream on the UTS dead-letter queue',
      queue: 'kilo-audit-uts-dlq',
      stream: 'sts:production:bundle:forged',
      source: 'kilo:sts:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'a UTS stream of another environment',
      queue: 'kilo-audit-uts',
      stream: 'uts:staging:3',
      source: 'kilo:uts:staging',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'a UTS stream that is not one of the 8 shards',
      queue: 'kilo-audit-uts',
      stream: 'uts:production:8',
      source: 'kilo:uts:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'an event source of another producer',
      queue: 'kilo-audit',
      stream: 'sts:production:bundle:forged',
      source: 'kilo:uts:production',
      reason: 'refused_source_mismatch',
    },
    {
      label: 'an unknown audit queue',
      queue: 'kilo-audit-other',
      stream: 'sts:production:bundle:forged',
      source: 'kilo:sts:production',
      reason: 'refused_queue_not_allowed',
    },
    {
      label: 'an STS stream on the migration proxy queue',
      queue: 'kilo-audit-migration-proxy',
      stream: 'sts:production:bundle:forged',
      source: 'kilo:sts:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'a migration proxy stream on the STS queue',
      queue: 'kilo-audit',
      stream: 'migration-proxy:production:runs-forged',
      source: 'kilo:migration-proxy:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'a migration proxy stream on the STS dead-letter queue',
      queue: 'kilo-audit-dlq',
      stream: 'migration-proxy:production:runs-forged',
      source: 'kilo:migration-proxy:production',
      reason: 'refused_stream_not_allowed',
    },
    {
      label: 'a migration proxy stream with STS sources on its own queue',
      queue: 'kilo-audit-migration-proxy',
      stream: 'migration-proxy:production:runs-forged',
      source: 'kilo:sts:production',
      reason: 'refused_source_mismatch',
    },
  ])(
    'keeps $label under dead-letter/unknown and never archives it',
    async ({ queue, stream, source, reason }) => {
      const http = recordingFetch(axiomOk);
      vi.stubGlobal('fetch', http.impl);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const forged = auditBatch(1, 2, stream);
      const body = await encodeAuditBatch({
        ...forged,
        events: forged.events.map(event => ({ ...event, source })),
      });
      // Each case must page even if an earlier delivery used the shared unknown claim.
      await runInDurableObject(getStreamDOStub(env, UNKNOWN_STREAM_OBJECT), (_instance, state) =>
        state.storage.delete('page_claim:dead_letter')
      );

      const { batch, result } = await runQueue(queue, [body.buffer]);

      expect(result.retryMessages).toEqual([]);
      expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
      const [message] = batch.messages;
      expect(result.explicitAcks).toEqual([message.id]);
      const key = deadLetterKey(null, message.timestamp, message.id);
      expect(await storedBytes(key)).toEqual(body);
      const given = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"audit_relay.dead_letter_given_up"'))
        .map(line => JSON.parse(line));
      expect(given).toEqual([expect.objectContaining({ queue, stream, key, reason, toSeq: 2 })]);
      const pages = pageTexts(http.requests);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toContain(`\nunknown stream (${reason}) after 1 attempts at ${key}`);
      expect(pages[0]).not.toContain(stream);
      expect(pages[0]).toContain(
        'preserve any retained copies and open an incident with the audit-relay owners'
      );
      expect(pages[0]).toContain('R2 retention does not authorize a resend');
      expect(pages[0]).toContain('Do not replay, rewrite or disclose retained bytes');
      expect(pages[0]).not.toMatch(/give the key|until it is re-sent/i);
      errors.mockRestore();
    }
  );

  const UTS_TOKEN_ISSUED = 'ai.kilo.uts.token.issued';
  const PROXY_SESSION_SAMPLED = 'ai.kilo.migration_proxy.session_sampled';

  it.each([
    {
      queue: 'kilo-audit-uts',
      stream: 'uts:production:5',
      source: 'kilo:uts:production',
      type: UTS_TOKEN_ISSUED,
    },
    {
      queue: 'kilo-audit-uts-local',
      stream: 'uts:development:5',
      source: 'kilo:uts:development',
      type: UTS_TOKEN_ISSUED,
    },
    {
      queue: 'kilo-audit-migration-proxy',
      stream: 'migration-proxy:production:runs-own',
      source: 'kilo:migration-proxy:production',
      type: PROXY_SESSION_SAMPLED,
    },
    {
      queue: 'kilo-audit-migration-proxy-staging',
      stream: 'migration-proxy:staging:runs-own',
      source: 'kilo:migration-proxy:staging',
      type: PROXY_SESSION_SAMPLED,
    },
  ])(
    'archives $stream with its own source from $queue',
    async ({ queue, stream, source, type }) => {
      const http = recordingFetch(axiomOk);
      vi.stubGlobal('fetch', http.impl);
      const batch = auditBatch(1, 2, stream);
      const body = await encodeAuditBatch({
        ...batch,
        events: batch.events.map(event => ({ ...event, source, type })),
      });

      const { result } = await runQueue(queue, [body.buffer]);

      expect(result.retryMessages).toEqual([]);
      expect(await listObjectKeys(`streams/${stream}/`)).toEqual([archiveObjectKey(stream, 2)]);
    }
  );

  it('archives dead-lettered batches of several streams once their cause is gone', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const first = uniqueStream('queue-dlq-resume-a');
    const second = uniqueStream('queue-dlq-resume-b');
    const low = await encodeAuditBatch(auditBatch(1, 2, first));
    const high = await encodeAuditBatch(auditBatch(3, 4, first));
    const other = [1, 3, 5].map(from => encodeAuditBatch(auditBatch(from, from + 1, second)));
    const [otherLow, otherMid, otherHigh] = await Promise.all(other);

    // What an R2 outage leaves: batches of two streams dead-lettered, interleaved and out of order.
    const { result } = await runQueue('kilo-audit-dlq', [
      otherHigh.buffer,
      high.buffer,
      otherLow.buffer,
      low.buffer,
      otherMid.buffer,
    ]);

    expect(result.explicitAcks).toHaveLength(5);
    expect(result.retryMessages).toEqual([]);
    expect(await listObjectKeys(`streams/${first}/`)).toEqual([
      archiveObjectKey(first, 2),
      archiveObjectKey(first, 4),
    ]);
    expect(await listObjectKeys(`streams/${second}/`)).toEqual([
      archiveObjectKey(second, 2),
      archiveObjectKey(second, 4),
      archiveObjectKey(second, 6),
    ]);
    expect(await listObjectKeys(`dead-letter/${first}/`)).toEqual([]);
    expect(await listObjectKeys(`dead-letter/${second}/`)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);

    // A dead letter whose batch is already archived, byte for byte, is acked with nothing kept.
    const again = await runQueue('kilo-audit-dlq', [low.buffer]);
    expect(again.result.explicitAcks).toHaveLength(1);
    expect(await listObjectKeys(`dead-letter/${first}/`)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('holds every batch of a stream that arrives ahead of its head and acks all of them', async () => {
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stream = uniqueStream('queue-dlq-blocked');
    const bodies = await Promise.all(
      [3, 5, 7].map(
        async from => (await encodeAuditBatch(auditBatch(from, from + 1, stream))).buffer
      )
    );

    const { result } = await runQueue('kilo-audit-dlq', bodies);

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(3);
    expect(await listObjectKeys(`dead-letter/${stream}/`)).toEqual([]);
    expect((await pendingRows(getStreamDOStub(env, stream))).map(row => row.fromSeq)).toEqual([
      3, 5, 7,
    ]);
  });

  it('drains a backlog spread over several deliveries from custody in one alarm', async () => {
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    const stream = uniqueStream('queue-dlq-rounds');
    const chunk = async (from: number, to: number) => {
      const bodies = [];
      for (let seq = from; seq <= to; seq += 2) {
        bodies.push((await encodeAuditBatch(auditBatch(seq, seq + 1, stream))).buffer);
      }
      return bodies;
    };
    const [first, second, third] = await Promise.all([chunk(1, 6), chunk(7, 12), chunk(13, 18)]);

    // The later chunks arrive first: they are held in custody and acked, not retried.
    const early = await runQueue('kilo-audit-dlq', [...third, ...second]);
    expect(early.result.explicitAcks).toHaveLength(6);
    expect(early.result.retryMessages).toEqual([]);
    // The first chunk archives; the alarm then drains the six held batches in sequence order.
    expect((await runQueue('kilo-audit-dlq', first)).result.explicitAcks).toHaveLength(3);
    expect(await runDurableObjectAlarm(getStreamDOStub(env, stream))).toBe(true);
    expect(await listObjectKeys(`streams/${stream}/`)).toHaveLength(9);
    expect(await pendingRows(getStreamDOStub(env, stream))).toEqual([]);
  });

  it('retries a gap after 30 s while its head advances, else after 15 minutes', () => {
    expect(deadLetterRetrySeconds({ kind: 'waiting', reason: 'gap', progressing: true }, 1)).toBe(
      30
    );
    expect(deadLetterRetrySeconds({ kind: 'waiting', reason: 'gap', progressing: true }, 60)).toBe(
      30
    );
    expect(deadLetterRetrySeconds({ kind: 'waiting', reason: 'gap', progressing: true }, 61)).toBe(
      900
    );
    expect(deadLetterRetrySeconds({ kind: 'waiting', reason: 'gap', progressing: false }, 1)).toBe(
      900
    );
    expect(
      deadLetterRetrySeconds({ kind: 'waiting', reason: 'archive', progressing: false }, 1)
    ).toBe(900);
  });

  it('keeps a batch still behind a gap, retries it, and pages its final delivery once an hour', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('queue-dlq');
    const bytes = await encodeAuditBatch(auditBatch(3, 5, stream));
    const later = await encodeAuditBatch(auditBatch(6, 7, stream));
    // Custody is unavailable above its cap, which is the one way a later batch still waits today.
    await seedPendingRows(getStreamDOStub(env, stream), stream, PENDING_MAX_ROWS);

    const waiting = await runQueue('kilo-audit-dlq', [bytes.buffer]);
    expect(waiting.result.explicitAcks).toEqual([]);
    expect(waiting.result.retryMessages).toEqual([
      expect.objectContaining({ msgId: waiting.batch.messages[0].id }),
    ]);
    const [dead] = waiting.batch.messages;
    const deadKey = deadLetterKey(stream, dead.timestamp, dead.id);
    expect(deadKey).toBe(`dead-letter/${stream}/${dead.timestamp.toISOString()}-${dead.id}.gz`);
    expect(await storedBytes(deadKey)).toEqual(bytes);
    expect(pageTexts(http.requests)).toEqual([]);

    const final = await runQueue('kilo-audit-dlq', [bytes.buffer, 'not bytes'], 101);
    expect(final.result.explicitAcks).toHaveLength(2);
    const [last, odd] = final.batch.messages;
    expect(
      new TextDecoder().decode(await storedBytes(deadLetterKey(null, odd.timestamp, odd.id)))
    ).toBe('not bytes');
    const pages = pageTexts(http.requests);
    expect(pages).toHaveLength(1);
    expect(pages[0].startsWith(DLQ_PAGE_HEAD)).toBe(true);
    expect(pages[0]).toContain(
      `\n${stream} seq 3..5 (gap) after 101 attempts at ${deadLetterKey(stream, last.timestamp, last.id)}`
    );
    const { events } = await decodeAuditBatch(bytes);
    expect(events.some(event => pages[0].includes(event.id))).toBe(false);
    expect(axiomRequests(http.requests)).toEqual([]);

    // A second lost batch of the same stream inside the hour is stored and acked, unpaged.
    const second = await runQueue('kilo-audit-dlq', [later.buffer], 101);
    expect(second.result.explicitAcks).toHaveLength(1);
    expect(pageTexts(http.requests)).toHaveLength(1);
  });

  it('pages a dead letter that disagrees with the archived batch it duplicates', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('queue-dlq-forged');
    await runQueue('kilo-audit', [await encoded(stream)]);

    const { batch, result } = await runQueue('kilo-audit-dlq', [await encoded(stream)]);

    expect(result.explicitAcks).toHaveLength(1);
    const [message] = batch.messages;
    const key = deadLetterKey(stream, message.timestamp, message.id);
    expect(await env.AUDIT_ARCHIVE.head(key)).not.toBe(null);
    expect(pageTexts(http.requests)).toEqual([
      `${DLQ_PAGE_HEAD}\n${stream} seq 1..2 (duplicate_content) after 1 attempts at ${key}${pageAction(NEXT_STEP_DEAD_LETTER, 'on-call-runbook-dead-letter')}`,
    ]);
  });

  it('backs the archive retry off to 15 minutes, covering more than 5 hours in 24 retries', () => {
    const delays = Array.from({ length: 24 }, (_, index) => archiveRetryDelaySeconds(index + 1));
    expect(delays.slice(0, 5)).toEqual([60, 120, 240, 480, 900]);
    expect(delays.slice(4).every(delay => delay === 900)).toBe(true);
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBeGreaterThanOrEqual(5 * 3600);
  });

  it('holds a dead letter whose R2 write fails in backup custody and still retries it in 15 minutes', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const { batch, result, retries } = await runFailingDlq([{ body: 'lost', attempts: 3 }]);

    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[0].id }),
    ]);
    expect(retries).toEqual([{ msgId: batch.messages[0].id, delaySeconds: 900 }]);
    expect(pageTexts(http.requests)).toEqual([]);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_write_failed');

    // The undecodable body is retained under `~unknown`, never offered to a stream, and the
    // object writes it once R2 answers again.
    const [message] = batch.messages;
    const key = deadLetterKey(null, message.timestamp, message.id);
    const unknown = getStreamDOStub(env, UNKNOWN_STREAM_OBJECT);
    const row = (await backupRows(unknown)).find(held => held.key === key);
    expect(row).toBeDefined();
    vi.setSystemTime((row?.retry.notBefore ?? 0) + 1);
    expect(await runDurableObjectAlarm(unknown)).toBe(true);
    expect(new TextDecoder().decode(await storedBytes(key))).toBe('lost');
    expect((await backupRows(unknown)).some(held => held.key === key)).toBe(false);
  });

  it('keeps a waiting dead letter on its retry while its stream holds the bytes, once per key', async () => {
    const stream = uniqueStream('queue-dlq-backup-waiting');
    const stub = getStreamDOStub(env, stream);
    // Custody is unavailable above its cap, which is the one way a later batch still waits today.
    await seedPendingRows(stub, stream, PENDING_MAX_ROWS);
    const body = (await encodeAuditBatch(auditBatch(3, 4, stream))).buffer;
    const message = { id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body };

    const first = await runFailingDlq([message]);
    const again = await runFailingDlq([{ ...message, attempts: 2 }]);
    for (const { result, retries } of [first, again]) {
      expect(result.explicitAcks).toEqual([]);
      expect(result.retryMessages).toEqual([expect.objectContaining({ msgId: message.id })]);
      expect(retries).toEqual([{ msgId: message.id, delaySeconds: 900 }]);
    }
    expect((await backupRows(stub)).map(row => row.key)).toEqual([
      deadLetterKey(stream, message.timestamp, message.id),
    ]);
    expect(await pendingRows(stub)).toHaveLength(PENDING_MAX_ROWS);
  });

  it('acks the final delivery of a waiting batch once its bytes are held in backup custody', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('queue-dlq-backup-final');
    const stub = getStreamDOStub(env, stream);
    await seedPendingRows(stub, stream, PENDING_MAX_ROWS);
    const body = (await encodeAuditBatch(auditBatch(3, 4, stream))).buffer;
    const { batch, result } = await runFailingDlq([{ body, attempts: 101 }]);

    const [message] = batch.messages;
    const key = deadLetterKey(stream, message.timestamp, message.id);
    expect(result.explicitAcks).toEqual([message.id]);
    expect(result.retryMessages).toEqual([]);
    // Custody keeps the bytes, not the delivery: the batch is still given up and paged.
    expect(pageTexts(http.requests)).toEqual([
      `${DLQ_PAGE_HEAD}\n${stream} seq 3..4 (gap) after 101 attempts with its bytes held in backup custody (R2 copy not yet proven)${pageAction(NEXT_STEP_DEAD_LETTER, 'on-call-runbook-dead-letter')}`,
    ]);
    expect((await backupRows(stub)).map(row => row.key)).toEqual([key]);
  });

  it('does not ack a final delivery whose bytes are in neither R2 nor backup custody', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('queue-dlq-store-failed');
    const stub = getStreamDOStub(env, stream);
    await seedPendingRows(stub, stream, PENDING_MAX_ROWS);
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('dead_letter_backup_counters', {
        rows: DEAD_LETTER_BACKUP_MAX_ROWS,
        bytes: 0,
        conflicts: DEAD_LETTER_BACKUP_MAX_ROWS,
        unpaged: 0,
      })
    );
    const body = (await encodeAuditBatch(auditBatch(3, 4, stream))).buffer;
    const { batch, result } = await runFailingDlq([{ body, attempts: 101 }]);

    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[0].id }),
    ]);
    expect(pageTexts(http.requests)).toEqual([
      `${DLQ_PAGE_HEAD}\n${stream} seq 3..4 (gap, store_failed) after 101 attempts and its bytes could not be stored${pageAction(NEXT_STEP_DEAD_LETTER, 'on-call-runbook-dead-letter')}`,
    ]);
    expect(logs.events()).toEqual(
      expect.arrayContaining([
        'audit_relay.dead_letter_write_failed',
        'audit_relay.dead_letter_given_up',
      ])
    );
    expect(logs.lines.find(line => line.includes('dead_letter_write_failed'))).toContain(
      '"backup":"full"'
    );
    expect(logs.lines.find(line => line.includes('dead_letter_given_up'))).toContain(
      '"acked":false'
    );
  });

  it('acks a final delivery onto an occupied key only once custody holds the exact bytes', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('queue-dlq-occupied');
    const stub = getStreamDOStub(env, stream);
    await seedPendingRows(stub, stream, PENDING_MAX_ROWS);
    const { message, key, other } = await occupiedDelivery(stream, 101);

    const { result } = await runDlq(env, [message]);
    expect(result.explicitAcks).toEqual([message.id]);
    expect(pageTexts(http.requests)).toEqual([
      `${DLQ_PAGE_HEAD}\n${stream} seq 3..4 (gap) after 101 attempts with its bytes held in backup custody (R2 copy not yet proven)${pageAction(NEXT_STEP_DEAD_LETTER, 'on-call-runbook-dead-letter')}`,
    ]);
    const held = logs.lines.find(line => line.includes('dead_letter_backup_held'));
    expect(held).toContain('"stage":"readback"');
    expect(held).toContain('"error":"conflict_content"');
    expect(await storedBytes(key)).toEqual(other);
    expect((await backupRows(stub)).map(row => row.key)).toEqual([key]);
  });

  it('does not ack a final delivery onto an occupied key when custody cannot hold it', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('queue-dlq-occupied-full');
    const stub = getStreamDOStub(env, stream);
    await seedPendingRows(stub, stream, PENDING_MAX_ROWS);
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('dead_letter_backup_counters', {
        rows: DEAD_LETTER_BACKUP_MAX_ROWS,
        bytes: 0,
        conflicts: DEAD_LETTER_BACKUP_MAX_ROWS,
        unpaged: 0,
      })
    );
    const { message } = await occupiedDelivery(stream, 101);

    const { result } = await runDlq(env, [message]);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([expect.objectContaining({ msgId: message.id })]);
    expect(pageTexts(http.requests)).toEqual([
      `${DLQ_PAGE_HEAD}\n${stream} seq 3..4 (gap, store_failed) after 101 attempts and its bytes could not be stored${pageAction(NEXT_STEP_DEAD_LETTER, 'on-call-runbook-dead-letter')}`,
    ]);
    const failed = logs.lines.find(line => line.includes('dead_letter_write_failed'));
    expect(failed).toContain('"stage":"readback"');
    expect(failed).toContain('"backup":"full"');
  });

  it('keeps a waiting retry onto an occupied key on its unchanged path', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('queue-dlq-occupied-waiting');
    await seedPendingRows(getStreamDOStub(env, stream), stream, PENDING_MAX_ROWS);
    const { message } = await occupiedDelivery(stream, 1);
    const readBack = vi.spyOn(archive, 'readBackExact');

    const { result, retries } = await runDlq(env, [message]);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([expect.objectContaining({ msgId: message.id })]);
    expect(retries).toEqual([{ msgId: message.id, delaySeconds: 900 }]);
    expect(readBack).not.toHaveBeenCalled();
    expect(logs.events()).toContain('audit_relay.dead_letter_waiting');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_held');
  });

  it('logs and settles a final delivery when R2 and both StreamDO calls fail', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    vi.spyOn(StreamDO.prototype, 'retainDeadLetter').mockRejectedValue(new Error('object down'));
    vi.spyOn(StreamDO.prototype, 'claimOperatorPage').mockRejectedValue(new Error('object down'));

    const { batch, result } = await runFailingDlq([{ body: 'lost', attempts: 101 }]);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[0].id }),
    ]);
    expect(pageTexts(http.requests)).toEqual([]);
    expect(logs.lines.find(line => line.includes('dead_letter_write_failed'))).toContain(
      '"backup":"unavailable"'
    );
    const givenUp = logs.lines.find(line => line.includes('dead_letter_given_up'));
    expect(givenUp).toContain('"paged":false');
    expect(givenUp).toContain('"pageClaimFailed":"Error"');
    expect(givenUp).toContain('"acked":false');
  });

  it('acks batches archived without the hot copy and leaves the paging to the alarm', async () => {
    const stream = uniqueStream('queue-drop');
    const http = recordingFetch(request =>
      request.url === SLACK_WEBHOOK ? axiomOk() : new Response('unavailable', { status: 503 })
    );
    vi.stubGlobal('fetch', http.impl);

    const first = await runQueue('kilo-audit', [await encoded(stream)]);
    const second = await runQueue('kilo-audit', [
      (await encodeAuditBatch(auditBatch(3, 4, stream))).buffer,
    ]);

    for (const { result } of [first, second]) {
      expect(result.retryMessages).toEqual([]);
      expect(result.explicitAcks).toHaveLength(1);
    }
    expect(await listObjectKeys(`streams/${stream}/`)).toEqual([
      archiveObjectKey(stream, 2),
      archiveObjectKey(stream, 4),
    ]);
    // One inline call, then the stream leaves its rows to the alarm; a failure no alarm run has
    // confirmed yet pages nothing.
    expect(axiomRequests(http.requests)).toHaveLength(1);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('pages and acks a duplicate whose content differs from the archive', async () => {
    const stream = uniqueStream('queue-forged');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    await runQueue('kilo-audit', [await encoded(stream)]);

    const { result } = await runQueue('kilo-audit', [await encoded(stream)]);

    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks).toHaveLength(1);
    const pages = http.requests.filter(
      request => request.url === 'https://hooks.slack.test/audit-relay'
    );
    expect(pages.map(page => JSON.parse(page.body ?? '{}'))).toEqual([
      {
        text: page(
          `audit stream ${stream} received seq 1..2 again and it disagrees with the archive: content`,
          NEXT_STEP_DUPLICATE_MISMATCH,
          'on-call-runbook-archive'
        ),
      },
    ]);
  });

  it('pages and still retries a batch held behind a stalled gap', async () => {
    const stream = uniqueStream('queue-stalled');
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    // Above the custody cap, so the batch takes the gap path and the gap watch can stall.
    await seedPendingRows(getStreamDOStub(env, stream), stream, PENDING_MAX_ROWS);
    await runInDurableObject(getStreamDOStub(env, stream), async (_instance, state) => {
      await state.storage.put('gap', {
        expectedSeq: 1,
        since: Date.now() - GAP_PAGE_AFTER_MS,
        attempts: GAP_PAGE_ATTEMPTS - 1,
        paged: false,
      });
    });

    const { batch, result } = await runQueue('kilo-audit', [
      (await encodeAuditBatch(auditBatch(3, 5, stream))).buffer,
    ]);

    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[0].id }),
    ]);
    const pages = http.requests.filter(
      request => request.url === 'https://hooks.slack.test/audit-relay'
    );
    expect(pages).toHaveLength(1);
    const text = JSON.parse(pages[0].body ?? '{}').text as string;
    expect(text.startsWith(`bot: audit stream ${stream}: sequence 1 has waited `)).toBe(true);
    expect(text.endsWith(pageAction(NEXT_STEP_GAP, 'on-call-runbook-gap'))).toBe(true);
  });
});
