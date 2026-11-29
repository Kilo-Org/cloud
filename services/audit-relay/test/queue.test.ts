import { decodeAuditBatch, encodeAuditBatch } from '@kilocode/sts-contracts';
import {
  abortAllDurableObjects,
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';
import { archiveRetryDelaySeconds, deadLetterRetrySeconds } from '../src/queue';
import {
  GAP_PAGE_AFTER_MS,
  GAP_PAGE_ATTEMPTS,
  PENDING_MAX_ROWS,
  getStreamDOStub,
} from '../src/dos/StreamDO';
import { archiveObjectKey, deadLetterKey } from '../src/relay/archive';
import {
  SLACK_WEBHOOK,
  auditBatch,
  axiomOk,
  axiomRequests,
  env,
  listObjectKeys,
  pageTexts,
  pendingRows,
  recordingFetch,
  seedPendingRows,
  uniqueStream,
} from './helpers';

const DLQ_PAGE_HEAD =
  'bot: audit-relay gave up on message(s) from kilo-audit-dlq (at most one page per stream an hour; the rest are in the logs). A stream behind a lost batch stalls until it is re-sent:';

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

async function encoded(stream: string) {
  return (await encodeAuditBatch(auditBatch(1, 2, stream))).buffer;
}

async function storedBytes(key: string): Promise<Uint8Array> {
  const object = await env.AUDIT_ARCHIVE.get(key);
  if (!object) throw new Error(`object ${key} missing`);
  return new Uint8Array(await object.arrayBuffer());
}

describe('queue handler', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await abortAllDurableObjects();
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

      const { batch, result } = await runQueue(queue, [body.buffer]);

      expect(result.retryMessages).toEqual([]);
      expect(result.explicitAcks).toHaveLength(1);
      expect(await listObjectKeys(`streams/${stream}/`)).toEqual([]);
      const [message] = batch.messages;
      const key = deadLetterKey(null, message.timestamp, message.id);
      expect(await storedBytes(key)).toEqual(body);
      // Refused batches share the unknown bucket's hourly page with every other test here, so the
      // log line, which every refusal writes, is what this checks; a page carries the same text.
      const given = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"audit_relay.dead_letter_given_up"'))
        .map(line => JSON.parse(line));
      expect(given).toEqual([expect.objectContaining({ queue, stream, key, reason, toSeq: 2 })]);
      for (const page of pageTexts(http.requests)) {
        expect(page).toContain(`\n${stream} seq 1..2 (${reason}) after 1 attempts at ${key}`);
      }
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

  it("holds every batch of a stream that arrives ahead of its head and acks all of them", async () => {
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
      `${DLQ_PAGE_HEAD}\n${stream} seq 1..2 (duplicate_content) after 1 attempts at ${key}`,
    ]);
  });

  it('backs the archive retry off to 15 minutes, covering more than 5 hours in 24 retries', () => {
    const delays = Array.from({ length: 24 }, (_, index) => archiveRetryDelaySeconds(index + 1));
    expect(delays.slice(0, 5)).toEqual([60, 120, 240, 480, 900]);
    expect(delays.slice(4).every(delay => delay === 900)).toBe(true);
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBeGreaterThanOrEqual(5 * 3600);
  });

  it('retries a dead letter whose R2 write fails and pages nothing for it', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const failingEnv = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 unavailable');
        },
        head: async () => null,
      },
    };
    const batch = createMessageBatch('kilo-audit-dlq', [
      { id: crypto.randomUUID(), timestamp: new Date(), attempts: 3, body: 'lost' },
    ]);
    const ctx = createExecutionContext();
    await worker.queue?.(batch, failingEnv);
    await waitOnExecutionContext(ctx);
    const result = await getQueueResult(batch, ctx);

    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([
      expect.objectContaining({ msgId: batch.messages[0].id }),
    ]);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('pages a dead letter whose bytes still cannot be stored at its final delivery', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('queue-dlq-store-failed');
    const failingEnv = {
      ...env,
      AUDIT_ARCHIVE: {
        ...env.AUDIT_ARCHIVE,
        put: async () => {
          throw new Error('r2 unavailable');
        },
        head: async () => null,
      },
    };
    const body = (await encodeAuditBatch(auditBatch(3, 4, stream))).buffer;
    const batch = createMessageBatch('kilo-audit-dlq', [
      { id: crypto.randomUUID(), timestamp: new Date(), attempts: 101, body },
    ]);
    const ctx = createExecutionContext();
    await worker.queue?.(batch, failingEnv);
    await waitOnExecutionContext(ctx);
    const result = await getQueueResult(batch, ctx);

    expect(result.explicitAcks).toHaveLength(1);
    expect(pageTexts(http.requests)).toEqual([
      `${DLQ_PAGE_HEAD}\n${stream} seq 3..4 (gap, store_failed) after 101 attempts and its bytes could not be stored`,
    ]);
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
        text: `bot: audit stream ${stream} received seq 1..2 again and it disagrees with the archive: content`,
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
    expect(pages.map(page => JSON.parse(page.body ?? '{}'))).toEqual([
      {
        text: expect.stringMatching(
          new RegExp(
            `^bot: audit stream ${stream} has waited \\d+ s for seq 1 and turned away 10 later batches$`
          )
        ),
      },
    ]);
  });
});
